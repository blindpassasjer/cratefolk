import { background } from './background.js'
import { db, stmt, type Stmt } from './db.js'
import { runtime } from './config.js'
import { DiscogsError, OutOfRequests, discogsRequest, requestBudget } from './discogs.js'
import { relaying } from './discogsRelay.js'
import { ensureRelease } from './releases.js'
import { decrypt } from './secrets.js'

// Cratefolk's database stays the source of truth. Changes made here are pushed to the user's Discogs
// account in the background (adds, grades, notes). "Sync" then merges both sides per record: each copy
// remembers what Discogs held at the last sync, so whichever side changed since wins, and Cratefolk
// wins when both did. Deletions only sync when the user opts in.

interface Account {
  username: string
  token: string
  push: boolean
  /** Also carry deletions over to the other side. */
  deletes: boolean
}

export async function accountFor(userId: number): Promise<Account | null> {
  const row = await db.get('SELECT discogs_username AS username, discogs_token AS token, discogs_push AS push, discogs_sync_deletes AS deletes FROM users WHERE id = ?', userId) as { username: string | null; token: string | null; push: number; deletes: number } | undefined
  if (!row?.username || !row.token) return null
  try {
    return { username: row.username, token: decrypt(row.token), push: !!row.push, deletes: !!row.deletes }
  } catch (e) {
    // Key changed (for example SECRET_KEY changed) or data damaged: treat as not connected, but say so in the log.
    console.warn(`Discogs: the stored token of user ${userId} can't be decrypted (${(e as Error).message}); check SECRET_KEY`)
    return null
  }
}

// ---- grades ----

const GRADE_NAMES: Record<string, string> = {
  M: 'Mint (M)',
  NM: 'Near Mint (NM or M-)',
  'VG+': 'Very Good Plus (VG+)',
  VG: 'Very Good (VG)',
  'G+': 'Good Plus (G+)',
  G: 'Good (G)',
  F: 'Fair (F)',
  P: 'Poor (P)',
}

const gradeFromDiscogs = (value: string | undefined): string | null =>
  (value && /\((NM|M|VG\+|VG|G\+|G|F|P)(?: or M-)?\)/.exec(value)?.[1]) || null

// ---- Discogs calls ----

interface FieldIds {
  media?: number
  sleeve?: number
  notes?: number
}

const fieldCache = new Map<number, { at: number; ids: FieldIds }>()

/** Which of the user's custom collection fields hold grades and notes. */
async function fieldIds(userId: number, acct: Account): Promise<FieldIds> {
  const hit = fieldCache.get(userId)
  if (hit && Date.now() - hit.at < 3_600_000) return hit.ids
  const { fields } = await discogsRequest<{ fields: Array<{ id: number; name: string }> }>('GET', `/users/${acct.username}/collection/fields`, {
    token: acct.token,
    priority: 0,
  })
  const find = (name: string) => fields.find((f) => f.name.toLowerCase() === name)?.id
  const ids = { media: find('media condition'), sleeve: find('sleeve condition'), notes: find('notes') }
  fieldCache.set(userId, { at: Date.now(), ids })
  return ids
}

interface CopyValues {
  mediaCondition?: string | null
  sleeveCondition?: string | null
  notes?: string | null
}

async function setFields(userId: number, acct: Account, at: { folderId: number; releaseId: number; instanceId: number }, v: CopyValues) {
  const ids = await fieldIds(userId, acct)
  const base = `/users/${acct.username}/collection/folders/${at.folderId}/releases/${at.releaseId}/instances/${at.instanceId}/fields`
  const set = async (field: number | undefined, value: string | null | undefined) =>
    field && value !== undefined ? await discogsRequest('POST', `${base}/${field}`, { token: acct.token, priority: 0, body: { value: value ?? '' } }) : null
  // Discogs has no "ungraded" value to send, so a cleared grade is left as it was.
  const grade = (g: string | null | undefined) => (g ? GRADE_NAMES[g] : undefined)
  for (const job of [await set(ids.media, grade(v.mediaCondition)), await set(ids.sleeve, grade(v.sleeveCondition)), await set(ids.notes, v.notes)]) await job
}

/** Remembers what Discogs now holds for a copy's grades and notes, so the next sync can tell which side changed. */
async function saveSnapshot(copyId: number, v: { media?: string | null; sleeve?: string | null; notes?: string | null }): Promise<void> {
  const sets = ['synced_at = @at']
  if (v.media !== undefined) sets.push('sync_media = @media')
  if (v.sleeve !== undefined) sets.push('sync_sleeve = @sleeve')
  if (v.notes !== undefined) sets.push('sync_notes = @notes')
  await db.run(`UPDATE copies SET ${sets.join(', ')} WHERE id = @id`, { id: copyId, at: Date.now(), media: v.media ?? null, sleeve: v.sleeve ?? null, notes: v.notes ?? null })
}

const norm = (v: string | null | undefined) => v?.trim() || null

async function addToCollection(userId: number, acct: Account, copyId: number): Promise<void> {
  const copy = await db.get('SELECT release_id AS releaseId, media_condition AS mediaCondition, sleeve_condition AS sleeveCondition, notes, discogs_instance_id AS instanceId FROM copies WHERE id = ?', copyId) as (CopyValues & { releaseId: number; instanceId: number | null }) | undefined
  if (!copy || copy.instanceId || copy.releaseId <= 0) return
  const folderId = 1 // "Uncategorized", which every account has
  const res = await discogsRequest<{ instance_id: number }>('POST', `/users/${acct.username}/collection/folders/${folderId}/releases/${copy.releaseId}`, {
    token: acct.token,
    priority: 0,
  })
  // A new instance has no grades or notes on Discogs. Saying so right away means that, if setting them is cut short (on a Worker the
  // request goes through the browser), the copy counts as edited and the next push or sync sends them.
  await db.run('UPDATE copies SET discogs_instance_id = ?, discogs_folder_id = ?, sync_media = NULL, sync_sleeve = NULL, sync_notes = NULL, synced_at = ? WHERE id = ?', res.instance_id, folderId, Date.now(), copyId)
  await setFields(userId, acct, { folderId, releaseId: copy.releaseId, instanceId: res.instance_id }, copy)
  await saveSnapshot(copyId, { media: copy.mediaCondition ?? null, sleeve: copy.sleeveCondition ?? null, notes: norm(copy.notes) })
}

const addWant = async (userId: number, acct: Account, releaseId: number, notes?: string | null) => {
  await discogsRequest('PUT', `/users/${acct.username}/wants/${releaseId}`, { token: acct.token, priority: 0, ...(notes ? { body: { notes } } : {}) })
  await db.run('UPDATE wishlist SET discogs_synced = 1 WHERE user_id = ? AND release_id = ?', userId, releaseId)
}

// ---- remembering removals made here ----
// A record removed here would otherwise come straight back at the next sync, because it is still on Discogs.
// The removal is remembered so the sync neither re-imports it nor leaves it behind (if deletions are on, it is removed there too).

export const copyRemovalStmt = (copyId: number, userId: number): Stmt =>
  stmt(
    `INSERT OR IGNORE INTO discogs_removals (user_id, kind, release_id, instance_id, folder_id)
     SELECT user_id, 'copy', release_id, discogs_instance_id, discogs_folder_id FROM copies
     WHERE id = ? AND user_id = ? AND discogs_instance_id IS NOT NULL AND discogs_instance_id != 0`,
    copyId,
    userId,
  )

/** Call before a wishlist item is deleted. */
export const wishRemovalStmt = (userId: number, releaseId: number): Stmt =>
  stmt(
    `INSERT OR IGNORE INTO discogs_removals (user_id, kind, release_id)
     SELECT ?, 'want', ? WHERE EXISTS (SELECT 1 FROM wishlist WHERE user_id = ? AND release_id = ? AND discogs_synced = 1)`,
    userId,
    releaseId,
    userId,
    releaseId,
  )

/** Call before a copy is deleted. */
export const rememberCopyRemoval = async (copyId: number, userId: number): Promise<void> => {
  const s = copyRemovalStmt(copyId, userId)
  await db.run(s.sql, ...s.params)
}
export const rememberWishRemoval = async (userId: number, releaseId: number): Promise<void> => {
  const s = wishRemovalStmt(userId, releaseId)
  await db.run(s.sql, ...s.params)
}

/** Wishlisting a record again cancels an earlier remembered removal of it. */
export const forgetWishRemoval = async (userId: number, releaseId: number) =>
  await db.run("DELETE FROM discogs_removals WHERE user_id = ? AND kind = 'want' AND release_id = ?", userId, releaseId)

/** Disconnecting ends every link to that Discogs account. */
export const forgetLinksStmts = (userId: number): Stmt[] => [
  stmt('UPDATE copies SET discogs_instance_id = NULL, discogs_folder_id = NULL, sync_media = NULL, sync_sleeve = NULL, sync_notes = NULL, synced_at = NULL WHERE user_id = ?', userId),
  stmt('UPDATE wishlist SET discogs_synced = 0 WHERE user_id = ?', userId),
  stmt('DELETE FROM discogs_removals WHERE user_id = ?', userId),
]

// ---- background pushes, called after a change has been saved locally ----

async function inBackground(userId: number, what: string, job: (acct: Account) => Promise<unknown>): Promise<void> {
  // On a Worker Discogs is reached through the browser, which has already had its answer by now; the next Sync sends the change.
  if (relaying()) return
  const acct = await accountFor(userId)
  if (!acct?.push) return
  // A failed push never blocks or undoes the local change; a later Sync sends whatever is missing.
  try {
    await job(acct)
  } catch (e) {
    console.warn(`Discogs: could not ${what} for user ${userId}: ${(e as Error).message}`)
  }
}

export const pushNewCopy = (userId: number, copyId: number) => inBackground(userId, 'add a copy', (acct) => addToCollection(userId, acct, copyId))

export const pushWishlisted = async (userId: number, releaseId: number, notes?: string | null): Promise<void> => {
  if (releaseId > 0) await inBackground(userId, 'add to the wantlist', (acct) => addWant(userId, acct, releaseId, notes))
}

/** Called when a wishlisted record is acquired: it leaves the wantlist on Discogs too. */
export const pushUnwishlisted = async (userId: number, releaseId: number): Promise<void> => {
  if (releaseId <= 0) return
  await inBackground(userId, 'remove from the wantlist', async (acct) => {
    try {
      await discogsRequest('DELETE', `/users/${acct.username}/wants/${releaseId}`, { token: acct.token, priority: 0 })
    } catch (e) {
      if ((e as DiscogsError).status !== 404) throw e // not on the wantlist there is fine
    }
    await db.run("DELETE FROM discogs_removals WHERE user_id = ? AND kind = 'want' AND release_id = ?", userId, releaseId)
  })
}

/** Sends changed grades or notes of a copy that is linked to Discogs. Only the owner's account is touched. */
export async function pushCopyEdit(copyId: number, changed: CopyValues): Promise<void> {
  const copy = await db.get('SELECT user_id AS userId, release_id AS releaseId, discogs_instance_id AS instanceId, discogs_folder_id AS folderId FROM copies WHERE id = ?', copyId) as { userId: number; releaseId: number; instanceId: number | null; folderId: number | null } | undefined
  if (!copy?.instanceId || !copy.folderId) return
  await inBackground(copy.userId, 'update a copy', async (acct) => {
    await setFields(copy.userId, acct, { folderId: copy.folderId!, releaseId: copy.releaseId, instanceId: copy.instanceId! }, changed)
    // A cleared grade can't be cleared on Discogs, so its snapshot is left alone.
    await saveSnapshot(copyId, {
      media: changed.mediaCondition ? changed.mediaCondition : undefined,
      sleeve: changed.sleeveCondition ? changed.sleeveCondition : undefined,
      notes: changed.notes !== undefined ? norm(changed.notes) : undefined,
    })
  })
}

// ---- pushes from the browser (Cloudflare Workers) ----
// A Worker can't reach Discogs itself, so the pushes above can't run in the background there. Instead the browser calls
// pushPending after each change: it looks for whatever is here but not yet on Discogs and sends it, through the browser like any
// other Discogs request. Everything it does is idempotent, so a call that is cut short is simply made again.

export interface PushResult {
  /** Out of requests for this call: the browser calls again (passing `skip` back) to carry on. */
  more: boolean
  pushed: number
  /** Changes Discogs refused in this round, so the next call doesn't try them again. The next sync tries them again. */
  skip: string[]
}

// As for a sync step: Cloudflare's free plan allows 50 outside requests per invocation.
const PUSH_REQUESTS = 40

interface EditedCopy {
  id: number
  releaseId: number
  instanceId: number
  folderId: number
  media: string | null
  sleeve: string | null
  notes: string | null
  syncMedia: string | null
  syncSleeve: string | null
  syncNotes: string | null
}

// SQLite's TRIM only trims spaces by default; norm() trims all whitespace, so the comparison must too.
const SQL_NORM_NOTES = "NULLIF(TRIM(notes, ' ' || char(9, 10, 13)), '')"

export async function pushPending(userId: number, skip: string[] = []): Promise<PushResult> {
  const result: PushResult = { more: false, pushed: 0, skip: [...skip] }
  // On Docker every change is pushed in the background as it is made.
  if (!runtime.worker) return result
  const acct = await accountFor(userId)
  if (!acct?.push) return result
  // A running sync sends everything itself; pushing alongside it could add a record twice.
  const status = await syncStatus(userId)
  if (status?.running) return result

  const skipped = new Set(skip)
  const attempt = async (key: string, job: () => Promise<unknown>) => {
    if (skipped.has(key)) return
    try {
      await job()
      result.pushed++
    } catch (e) {
      rethrowPause(e)
      console.warn(`Discogs: could not push ${key} for user ${userId}: ${(e as Error).message}`)
      skipped.add(key)
      result.skip.push(key)
    }
  }

  try {
    await requestBudget.run({ left: PUSH_REQUESTS }, async () => {
      // Grades and notes changed here since Discogs last saw them. A cleared grade can't be cleared on Discogs, so it is left alone.
      const edited = await db.all(
        `SELECT id, release_id AS releaseId, discogs_instance_id AS instanceId, discogs_folder_id AS folderId,
                media_condition AS media, sleeve_condition AS sleeve, notes,
                sync_media AS syncMedia, sync_sleeve AS syncSleeve, sync_notes AS syncNotes
         FROM copies
         WHERE user_id = ? AND discogs_instance_id IS NOT NULL AND discogs_instance_id != 0 AND discogs_folder_id IS NOT NULL AND synced_at IS NOT NULL
           AND ((media_condition IS NOT NULL AND media_condition IS NOT sync_media)
             OR (sleeve_condition IS NOT NULL AND sleeve_condition IS NOT sync_sleeve)
             OR ${SQL_NORM_NOTES} IS NOT sync_notes)
         ORDER BY id`,
        userId,
      ) as EditedCopy[]
      for (const c of edited) {
        await attempt(`e${c.id}`, async () => {
          const changed: CopyValues = {}
          if (c.media && c.media !== c.syncMedia) changed.mediaCondition = c.media
          if (c.sleeve && c.sleeve !== c.syncSleeve) changed.sleeveCondition = c.sleeve
          if (norm(c.notes) !== c.syncNotes) changed.notes = norm(c.notes)
          await setFields(userId, acct, { folderId: c.folderId, releaseId: c.releaseId, instanceId: c.instanceId }, changed)
          await saveSnapshot(c.id, { media: changed.mediaCondition, sleeve: changed.sleeveCondition, notes: changed.notes })
        })
      }

      // New copies. Only once a sync has gone through: until then a copy here may already be on Discogs, and the sync matches it
      // to that one instead of adding it twice.
      if (status?.finishedAt && !status.error) {
        const copies = await db.all('SELECT id FROM copies WHERE user_id = ? AND discogs_instance_id IS NULL AND release_id > 0 ORDER BY id', userId) as Array<{ id: number }>
        for (const c of copies) await attempt(`c${c.id}`, () => addToCollection(userId, acct, c.id))
      }

      // New wishlist items (adding a want that is already there changes nothing).
      const wishes = await db.all('SELECT release_id AS releaseId, notes FROM wishlist WHERE user_id = ? AND discogs_synced = 0 AND release_id > 0 ORDER BY release_id', userId) as Array<{ releaseId: number; notes: string | null }>
      for (const w of wishes) await attempt(`w${w.releaseId}`, () => addWant(userId, acct, w.releaseId, w.notes))

      // Removals. A wishlisted record that was acquired always leaves the wantlist; anything else removed here only with deletions on.
      const removals = await db.all(
        `SELECT r.id, r.kind, r.release_id AS releaseId, r.instance_id AS instanceId, r.folder_id AS folderId,
                EXISTS (SELECT 1 FROM copies c WHERE c.user_id = r.user_id AND c.release_id = r.release_id) AS owned,
                EXISTS (SELECT 1 FROM wishlist w WHERE w.user_id = r.user_id AND w.release_id = r.release_id) AS wished
         FROM discogs_removals r WHERE r.user_id = ? ORDER BY r.id`,
        userId,
      ) as Array<{ id: number; kind: 'copy' | 'want'; releaseId: number; instanceId: number | null; folderId: number | null; owned: number; wished: number }>
      for (const r of removals) {
        if (r.kind === 'want' && (r.wished || !(acct.deletes || r.owned))) continue
        if (r.kind === 'copy' && (!acct.deletes || !r.instanceId)) continue
        await attempt(`r${r.id}`, async () => {
          const path = r.kind === 'want'
            ? `/users/${acct.username}/wants/${r.releaseId}`
            : `/users/${acct.username}/collection/folders/${r.folderId ?? 1}/releases/${r.releaseId}/instances/${r.instanceId}`
          try {
            await discogsRequest('DELETE', path, { token: acct.token, priority: 0 })
          } catch (e) {
            if ((e as DiscogsError).status !== 404) throw e // already gone there is fine
          }
          await db.run('DELETE FROM discogs_removals WHERE id = ?', r.id)
        })
      }
    })
  } catch (e) {
    if (!(e instanceof OutOfRequests)) throw e
    result.more = true
  }
  return result
}

// ---- full sync ----

export interface SyncStatus {
  running: boolean
  phase: string
  done: number
  total: number
  /** Copies and wishlist items created here from Discogs, copies matched to ones already here, and items sent to Discogs. */
  imported: number
  linked: number
  pushed: number
  /** Copies whose grades or notes were brought in line, and records removed (here or on Discogs) to match the other side. */
  updated: number
  removed: number
  /** Records Discogs no longer has (or that failed to load). */
  skipped: number
  error?: string
  startedAt?: number
  finishedAt?: number
  /** Cloudflare Workers: the sync paused to stay within the request limits; the browser asks for the next step. */
  more?: boolean
  /** The phase reached, and the record within it, so a sync that runs in steps doesn't redo work. */
  stage?: number
  cursor?: number
}

/** The Discogs collection and wantlist as read so far, kept between steps so each page is only fetched once. */
interface ReadCache {
  [path: string]: { items: unknown[]; nextPage: number; pages: number; total: number } | undefined
}

// Progress lives in the sync_jobs table rather than in memory, so any server instance (or Worker) can report it.
// A job that stops reporting (the process died mid-sync) counts as finished after this long.
const STALE_MS = 2 * 60_000

export async function syncStatus(userId: number): Promise<SyncStatus | null> {
  const row = await db.get<{ status: string; updatedAt: number }>('SELECT status, updated_at AS updatedAt FROM sync_jobs WHERE user_id = ?', userId)
  if (!row) return null
  const status = JSON.parse(row.status) as SyncStatus
  if (status.running && Date.now() - row.updatedAt > STALE_MS) return { ...status, running: false, error: status.error ?? 'The sync was interrupted' }
  return status
}

const saveStatus = (userId: number, status: SyncStatus) =>
  db.run('INSERT OR REPLACE INTO sync_jobs (user_id, status, updated_at) VALUES (?, ?, ?)', userId, JSON.stringify(status), Date.now())

/** How a started sync gets run: in the background (Node), or in steps the browser asks for (Cloudflare Workers, see syncStep). */
type SyncDispatcher = (userId: number) => Promise<void>
let dispatch: SyncDispatcher = async (userId) => {
  background(runSyncJob(userId), 'Discogs sync')
}
export const setSyncDispatcher = (fn: SyncDispatcher) => {
  dispatch = fn
}

const NEW_STATUS = (): SyncStatus => ({ running: true, startedAt: Date.now(), phase: 'Starting', done: 0, total: 0, imported: 0, linked: 0, pushed: 0, updated: 0, removed: 0, skipped: 0 })

export async function startSync(userId: number): Promise<boolean> {
  const acct = await accountFor(userId)
  if (!acct || (await syncStatus(userId))?.running) return false
  await saveStatus(userId, { ...NEW_STATUS(), more: runtime.worker })
  await db.run('UPDATE sync_jobs SET cache = NULL WHERE user_id = ?', userId)
  await dispatch(userId)
  return true
}

// Cloudflare's free plan allows 50 outside requests per invocation; a few are left for anything else the request does.
const STEP_REQUESTS = 40

/**
 * Runs one step of a sync on a Cloudflare Worker: as much as fits in STEP_REQUESTS Discogs requests. The step saves where it got to and
 * reports `more`, and the browser asks for the next step until the sync is done. If the page is closed, the sync is reported as
 * interrupted after a couple of minutes and can simply be started again; everything done so far is kept.
 */
export async function syncStep(userId: number): Promise<SyncStatus | null> {
  const status = await syncStatus(userId)
  if (!runtime.worker || !status?.running || !status.more) return status
  await requestBudget.run({ left: STEP_REQUESTS }, () => runSyncJob(userId))
  return syncStatus(userId)
}

/** Does the sync itself and keeps its progress saved. Called by whatever `dispatch` hands the job to. */
export async function runSyncJob(userId: number): Promise<void> {
  const status = (await syncStatus(userId)) ?? NEW_STATUS()
  status.more = false
  const row = await db.get<{ cache: string | null }>('SELECT cache FROM sync_jobs WHERE user_id = ?', userId)
  const cache = (row?.cache ? JSON.parse(row.cache) : {}) as ReadCache
  const saveCache = () => db.run('UPDATE sync_jobs SET cache = ? WHERE user_id = ?', JSON.stringify(cache), userId)
  const timer = setInterval(() => void saveStatus(userId, status).catch(() => {}), 1500)
  let paused = false
  try {
    const acct = await accountFor(userId)
    if (!acct) throw new Error('Connect your Discogs account first')
    await runSync(userId, acct, status, cache, saveCache)
  } catch (e) {
    if (e instanceof OutOfRequests) paused = true
    else status.error = (e as Error).message || 'Sync failed'
  } finally {
    clearInterval(timer)
    if (paused) {
      status.more = true
      await saveStatus(userId, status)
    } else {
      status.running = false
      status.finishedAt = Date.now()
      await saveStatus(userId, status)
      await db.run('UPDATE sync_jobs SET cache = NULL WHERE user_id = ?', userId)
    }
  }
}

type Page = { pagination: { pages: number; items: number } } & Record<string, unknown>

async function readAll<T>(acct: Account, path: string, key: string, status: SyncStatus, cache: ReadCache, saveCache: () => Promise<unknown>): Promise<T[]> {
  const read = (cache[path] ??= { items: [], nextPage: 1, pages: 1, total: 0 })
  while (read.nextPage <= read.pages) {
    const res = await discogsRequest<Page>('GET', path, { token: acct.token, priority: 0, params: { page: String(read.nextPage), per_page: '100' } })
    read.items.push(...((res[key] as unknown[] | undefined) ?? []))
    read.pages = Math.max(1, res.pagination.pages)
    read.total = res.pagination.items
    read.nextPage++
    status.total = read.total
    status.done = read.items.length
    await saveCache()
  }
  return read.items as T[]
}

/** What the collection and wantlist pages say about each release; cover_image is a link to its cover on Discogs. */
interface BasicInformation {
  cover_image?: string
}

interface CollectionItem {
  id: number
  basic_information?: BasicInformation
  instance_id: number
  folder_id: number
  date_added?: string
  notes?: Array<{ field_id: number; value: string }>
}

interface WantItem {
  id: number
  basic_information?: BasicInformation
  notes?: string
}

interface LocalCopy {
  id: number
  releaseId: number
  media: string | null
  sleeve: string | null
  notes: string | null
  syncMedia: string | null
  syncSleeve: string | null
  syncNotes: string | null
  syncedAt: number | null
  instanceId: number
  folderId: number
}

const COPY_COLUMNS = `id, release_id AS releaseId, media_condition AS media, sleeve_condition AS sleeve, notes,
  sync_media AS syncMedia, sync_sleeve AS syncSleeve, sync_notes AS syncNotes, synced_at AS syncedAt,
  discogs_instance_id AS instanceId, discogs_folder_id AS folderId`

const sqliteTime = (iso: string | undefined) => (iso && !Number.isNaN(Date.parse(iso)) ? new Date(iso).toISOString().slice(0, 19).replace('T', ' ') : null)

type Action = 'keep' | 'pull' | 'push'

/**
 * Decides which side wins for one field. `s` is what Discogs held at the last sync (undefined if there was none):
 * a side that changed since then wins, and Cratefolk wins if both did. Without a snapshot Cratefolk wins unless it is blank.
 * A grade can't be cleared on Discogs, so a blank grade here never overwrites one there.
 */
function decide(l: string | null, r: string | null, s: string | null | undefined, isGrade: boolean): Action {
  if (l === r) return 'keep'
  if (isGrade && l === null) return s === undefined || r !== s ? 'pull' : 'keep'
  if (s === undefined) return l !== null ? 'push' : 'pull'
  if (l !== s) return 'push'
  return r !== s ? 'pull' : 'keep'
}

const FIELDS = ['media', 'sleeve', 'notes'] as const
type Field = (typeof FIELDS)[number]

// The phases after reading, in order. A sync that runs in steps skips the ones already done (status.stage).
const REMOVALS = 0
const COPIES = 1
const WANTS = 2
const PUSH = 3
const PUSH_WANTS = 4

/** Passes OutOfRequests on, so a paused step is never mistaken for a record that failed. */
const rethrowPause = (e: unknown) => {
  if (e instanceof OutOfRequests) throw e
}

const dropFirst = <T>(list: T[], match: (item: T) => boolean) => {
  const i = list.findIndex(match)
  if (i >= 0) list.splice(i, 1)
}

async function runSync(userId: number, acct: Account, status: SyncStatus, cache: ReadCache, saveCache: () => Promise<unknown>): Promise<void> {
  const stage = status.stage ?? REMOVALS
  const ids = await fieldIds(userId, acct)
  const fieldId: Record<Field, number | undefined> = { media: ids.media, sleeve: ids.sleeve, notes: ids.notes }

  status.phase = 'Reading your Discogs collection'
  const items = await readAll<CollectionItem>(acct, `/users/${acct.username}/collection/folders/0/releases`, 'releases', status, cache, saveCache)
  status.phase = 'Reading your Discogs wantlist'
  const wants = await readAll<WantItem>(acct, `/users/${acct.username}/wants`, 'wants', status, cache, saveCache)
  await saveCoverLinks([...items, ...wants])
  const remoteInstances = new Set(items.map((i) => i.instance_id))
  const wantIds = new Set(wants.map((w) => w.id))

  // What has been removed on Discogs since the last sync: linked records that are no longer there.
  const linked = await db.all(`SELECT ${COPY_COLUMNS} FROM copies WHERE user_id = ? AND discogs_instance_id IS NOT NULL`, userId) as LocalCopy[]
  // Only worked out before those phases: later, copies sent to Discogs in this sync are missing from what was read at the start.
  const goneCopies = stage <= COPIES ? linked.filter((c) => !remoteInstances.has(c.instanceId)) : []
  const syncedWishes = await db.all('SELECT id, release_id AS releaseId FROM wishlist WHERE user_id = ? AND discogs_synced = 1', userId) as Array<{ id: number; releaseId: number }>
  const goneWishes = stage <= WANTS ? syncedWishes.filter((w) => !wantIds.has(w.releaseId)) : []
  if (acct.deletes && stage === REMOVALS) {
    // An empty or short answer from Discogs (an error, the wrong account) must never wipe local records.
    const tooMany = (gone: number, total: number) => gone > 5 && gone > total * 0.3
    if (tooMany(goneCopies.length, linked.length) || tooMany(goneWishes.length, syncedWishes.length)) {
      throw new Error(
        `Discogs is missing ${goneCopies.length} of your ${linked.length} linked records and ${goneWishes.length} of ${syncedWishes.length} wishlist items. Nothing was changed. Check that the right Discogs account is connected, or turn off "Also sync deletions".`,
      )
    }
  }

  // Removals made here. They are carried out on Discogs only with deletions on; either way the record is not re-imported.
  const removals = await db.all('SELECT id, kind, release_id AS releaseId, instance_id AS instanceId, folder_id AS folderId FROM discogs_removals WHERE user_id = ?', userId) as Array<{
    id: number
    kind: 'copy' | 'want'
    releaseId: number
    instanceId: number
    folderId: number | null
  }>
  const removedInstances = new Set(removals.filter((r) => r.kind === 'copy').map((r) => r.instanceId))
  const removedWants = new Set(removals.filter((r) => r.kind === 'want').map((r) => r.releaseId))
  if (acct.deletes && stage <= REMOVALS) {
    status.phase = 'Removing deleted records from Discogs'
    status.done = 0
    status.total = removals.length
    for (const r of removals) {
      status.done++
      try {
        if (r.kind === 'copy' && remoteInstances.has(r.instanceId)) {
          await discogsRequest('DELETE', `/users/${acct.username}/collection/folders/${r.folderId ?? 1}/releases/${r.releaseId}/instances/${r.instanceId}`, { token: acct.token, priority: 0 })
          // Gone from what was read too, so a later step doesn't take it for a record to import.
          dropFirst(items, (i) => i.instance_id === r.instanceId)
          status.removed++
        } else if (r.kind === 'want' && wantIds.has(r.releaseId) && !await db.get('SELECT 1 FROM wishlist WHERE user_id = ? AND release_id = ?', userId, r.releaseId)) {
          await discogsRequest('DELETE', `/users/${acct.username}/wants/${r.releaseId}`, { token: acct.token, priority: 0 })
          dropFirst(wants, (w) => w.id === r.releaseId)
          status.removed++
        }
        await saveCache()
        await db.run('DELETE FROM discogs_removals WHERE id = ?', r.id)
      } catch (e) {
        rethrowPause(e)
        status.skipped++ // kept, and tried again next time
      }
    }
  }

  if (stage < COPIES) {
    status.stage = COPIES
    status.cursor = 0
  }

  // In steps, each phase carries on from the record it had reached (status.cursor): what was read at the start no longer matches
  // Discogs for records whose grades were sent there, so they must not be compared again.
  if (stage <= COPIES) {
    status.phase = 'Comparing your collections'
    status.total = items.length
    const localByInstance = new Map(linked.map((c) => [c.instanceId, c]))
    for (let i = status.cursor ?? 0; i < items.length; i++) {
      const it = items[i]!
      status.cursor = i
      status.done = i + 1
      if (removedInstances.has(it.instance_id)) continue
      const value = (field: number | undefined) => it.notes?.find((n) => n.field_id === field)?.value
      const remote: Record<Field, string | null> = {
        media: gradeFromDiscogs(value(ids.media)),
        sleeve: gradeFromDiscogs(value(ids.sleeve)),
        notes: norm(value(ids.notes)),
      }

      let local = localByInstance.get(it.instance_id)
      if (!local) {
        try {
          await ensureRelease(it.id, userId, { skipTrivia: runtime.worker })
        } catch (e) {
          rethrowPause(e)
          status.skipped++
          continue
        }
        // A copy added here before connecting is matched to its Discogs instance instead of being duplicated.
        const unlinked = await db.get('SELECT id FROM copies WHERE user_id = ? AND release_id = ? AND discogs_instance_id IS NULL ORDER BY id LIMIT 1', userId, it.id) as { id: number } | undefined
        if (unlinked) {
          await db.run('UPDATE copies SET discogs_instance_id = ?, discogs_folder_id = ? WHERE id = ?', it.instance_id, it.folder_id, unlinked.id)
          local = await db.get(`SELECT ${COPY_COLUMNS} FROM copies WHERE id = ?`, unlinked.id) as LocalCopy
          status.linked++
        } else {
          await db.run(
            `INSERT INTO copies (user_id, release_id, media_condition, sleeve_condition, notes, discogs_instance_id, discogs_folder_id, added_at,
                                 sync_media, sync_sleeve, sync_notes, synced_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, COALESCE(?, datetime('now')), ?, ?, ?, ?)`, userId, it.id, remote.media, remote.sleeve, remote.notes, it.instance_id, it.folder_id, sqliteTime(it.date_added), remote.media, remote.sleeve, remote.notes, Date.now())
          status.imported++
          continue
        }
      }

      // Both sides have the copy: bring grades and notes in line.
      const l: Record<Field, string | null> = { media: local.media, sleeve: local.sleeve, notes: norm(local.notes) }
      const s: Record<Field, string | null | undefined> =
        local.syncedAt === null ? { media: undefined, sleeve: undefined, notes: undefined } : { media: local.syncMedia, sleeve: local.syncSleeve, notes: local.syncNotes }
      const pull: Partial<Record<Field, string | null>> = {}
      const push: Partial<Record<Field, string | null>> = {}
      const snap: Record<Field, string | null> = { media: remote.media, sleeve: remote.sleeve, notes: remote.notes }
      for (const f of FIELDS) {
        const action = decide(l[f], remote[f], s[f], f !== 'notes')
        if (action === 'pull') {
          pull[f] = remote[f]
          snap[f] = remote[f]
        } else if (action === 'push' && acct.push && fieldId[f]) {
          push[f] = l[f]
          snap[f] = l[f]
        } else if (action === 'keep') snap[f] = l[f]
      }
      if (Object.keys(pull).length) {
        const col = { media: 'media_condition', sleeve: 'sleeve_condition', notes: 'notes' } as const
        for (const f of Object.keys(pull) as Field[]) await db.run(`UPDATE copies SET ${col[f]} = ? WHERE id = ?`, pull[f] ?? null, local.id)
      }
      if (Object.keys(push).length) {
        try {
          await setFields(userId, acct, { folderId: local.folderId, releaseId: local.releaseId, instanceId: local.instanceId }, {
            mediaCondition: push.media,
            sleeveCondition: push.sleeve,
            notes: push.notes,
          })
        } catch (e) {
          rethrowPause(e)
          status.skipped++
          continue // snapshot untouched, so the next sync tries again
        }
      }
      if (Object.keys(pull).length || Object.keys(push).length) status.updated++
      await saveSnapshot(local.id, snap)
    }

    // Records that were on Discogs at the last sync and are gone now were removed there.
    if (acct.deletes) {
      for (const c of goneCopies) {
        await db.run('DELETE FROM copies WHERE id = ? AND user_id = ?', c.id, userId)
        status.removed++
      }
    }
    status.stage = WANTS
    status.cursor = 0
  }

  if (stage <= WANTS) {
    status.phase = 'Comparing your wishlists'
    status.total = wants.length
    for (let i = status.cursor ?? 0; i < wants.length; i++) {
      const w = wants[i]!
      status.cursor = i
      status.done = i + 1
      if (removedWants.has(w.id)) continue
      if ((await db.run('UPDATE wishlist SET discogs_synced = 1 WHERE user_id = ? AND release_id = ?', userId, w.id)).changes) continue
      if (await db.get('SELECT 1 FROM copies WHERE user_id = ? AND release_id = ?', userId, w.id)) continue // already owned here
      try {
        await ensureRelease(w.id, userId, { skipTrivia: runtime.worker })
      } catch (e) {
        rethrowPause(e)
        status.skipped++
        continue
      }
      const info = await db.run('INSERT OR IGNORE INTO wishlist (user_id, release_id, notes, discogs_synced) VALUES (?, ?, ?, 1)', userId, w.id, w.notes?.trim() || null)
      status.imported += info.changes
    }
    if (acct.deletes) {
      for (const w of goneWishes) {
        await db.run('DELETE FROM wishlist WHERE id = ? AND user_id = ?', w.id, userId)
        status.removed++
      }
    }
    status.stage = PUSH
    status.cursor = 0
  }

  if (!acct.push) return
  status.phase = 'Sending records to Discogs'
  // Copies first, then wishlist items, each in ID order; status.cursor is the last ID tried, so in steps a record Discogs refuses
  // is not tried again in the same sync.
  if (status.stage === PUSH) {
    const copies = await db.all('SELECT id FROM copies WHERE user_id = ? AND discogs_instance_id IS NULL AND release_id > 0 AND id > ? ORDER BY id', userId, status.cursor ?? 0) as Array<{ id: number }>
    status.done = 0
    status.total = copies.length
    for (const c of copies) {
      await send(status, () => addToCollection(userId, acct, c.id))
      status.cursor = c.id
    }
    status.stage = PUSH_WANTS
    status.cursor = 0
  }
  // Wishlist items that were never on Discogs (items removed there stay removed: they are marked as synced).
  const wishes = await db.all('SELECT release_id AS releaseId, notes FROM wishlist WHERE user_id = ? AND discogs_synced = 0 AND release_id > ? ORDER BY release_id', userId, status.cursor ?? 0) as Array<{ releaseId: number; notes: string | null }>
  status.done = 0
  status.total = wishes.length
  for (const w of wishes) {
    await send(status, () => addWant(userId, acct, w.releaseId, w.notes))
    status.cursor = w.releaseId
  }
}

/** Sends one record to Discogs. One record Discogs refuses must not stop the rest; it is counted as skipped. */
async function send(status: SyncStatus, job: () => Promise<unknown>): Promise<void> {
  try {
    await job()
    status.pushed++
  } catch (e) {
    rethrowPause(e)
    status.skipped++
  }
  status.done++
}

/**
 * The collection and wantlist pages already link each release's cover, so saving those links means covers never need a request per
 * release. Only releases without a link yet are changed. Discogs answers a placeholder image for releases that have none, which is skipped.
 */
async function saveCoverLinks(items: Array<{ id: number; basic_information?: BasicInformation }>): Promise<void> {
  const links = new Map<number, string>()
  for (const it of items) {
    const url = it.basic_information?.cover_image
    if (url && /^https:\/\/i\.discogs\.com\//.test(url)) links.set(it.id, url)
  }
  const updates = [...links].map(([id, url]) => stmt('UPDATE releases SET cover_url = ?, has_cover = 1 WHERE id = ? AND cover_url IS NULL', url, id))
  for (let i = 0; i < updates.length; i += 50) await db.batch(updates.slice(i, i + 50))
}
