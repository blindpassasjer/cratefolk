import type { Context } from 'hono'
import { db, stmt, type Stmt } from './db.js'
import { runtime } from './config.js'
import { fetchRelease } from './discogs.js'

// Covers are not stored as files. A Discogs release links to its image on Discogs (releases.cover_url), and the browser loads it from
// there. A record added by hand keeps its photo, already resized to at most 600px by the browser, in the release_covers table.
// The cover endpoints still exist for hand-added photos and for releases cached before cover_url existed.

/** Older Docker installs kept covers as files; until a release has a cover_url, its file can still be served (see index.ts). */
type LegacyReader = (id: number) => Promise<Uint8Array | null>
let legacyReader: LegacyReader = async () => null
export const setLegacyCoverReader = (fn: LegacyReader) => {
  legacyReader = fn
}

/** Statements that store (or with null, remove) a hand-added record's photo and keep has_cover in step. */
export const manualCoverStmts = (id: number, image: Uint8Array | null): Stmt[] =>
  image
    ? [stmt('INSERT OR REPLACE INTO release_covers (release_id, image) VALUES (?, ?)', id, image), stmt('UPDATE releases SET has_cover = 1 WHERE id = ?', id)]
    : [stmt('DELETE FROM release_covers WHERE release_id = ?', id), stmt('UPDATE releases SET has_cover = 0 WHERE id = ?', id)]

// D1 hands BLOBs back as an array of numbers or an ArrayBuffer, better-sqlite3 as a Buffer.
const toBytes = (v: unknown): Uint8Array | null =>
  v instanceof Uint8Array ? v : v instanceof ArrayBuffer ? new Uint8Array(v) : Array.isArray(v) ? Uint8Array.from(v as number[]) : null

const refreshing = new Map<number, Promise<string | null>>()

/** Looks up the cover URL of a release cached before covers were linked, and saves it. */
export function refreshCoverUrl(id: number): Promise<string | null> {
  let job = refreshing.get(id)
  if (!job) {
    job = fetchRelease(id, 0)
      .then(async (r) => {
        // Without a token Discogs may leave images out; then an old cover file (if any) keeps being served.
        if (r.coverUrl) await db.run('UPDATE releases SET cover_url = ? WHERE id = ?', r.coverUrl, id)
        return r.coverUrl
      })
      .catch(() => null)
      .finally(() => refreshing.delete(id))
    refreshing.set(id, job)
  }
  return job
}

/** Answers a cover request for a release the caller may see: the stored photo, or a redirect to the image on Discogs. */
export async function serveCover(c: Context, id: number, cacheControl: string): Promise<Response> {
  const none = () => c.json({ error: 'No cover' }, 404, { 'Cache-Control': 'no-store' })
  const row = await db.get<{ coverUrl: string | null; hasCover: number }>('SELECT cover_url AS coverUrl, has_cover AS hasCover FROM releases WHERE id = ?', id)
  if (!row?.hasCover) return none()
  if (id < 0) {
    const stored = toBytes((await db.get<{ image: unknown }>('SELECT image FROM release_covers WHERE release_id = ?', id))?.image)
    const image = stored ?? (await legacyReader(id))
    return image ? c.body(image as Uint8Array<ArrayBuffer>, 200, { 'Content-Type': 'image/jpeg', 'Cache-Control': cacheControl }) : none()
  }
  if (row.coverUrl) return c.redirect(row.coverUrl, 302)
  const legacy = await legacyReader(id)
  if (legacy) {
    void refreshCoverUrl(id) // so the next request goes straight to Discogs
    return c.body(legacy as Uint8Array<ArrayBuffer>, 200, { 'Content-Type': 'image/jpeg', 'Cache-Control': cacheControl })
  }
  // On a Worker, links are looked up by the cron trigger (backfillCoverUrls), a few a minute: a page of covers looking them up all at
  // once would exceed Discogs' rate limit, and requests on a Worker can't share one pacing queue.
  if (runtime.worker) return none()
  const url = await refreshCoverUrl(id)
  return url ? c.redirect(url, 302) : none()
}

/**
 * Looks up the Discogs links of releases that have none yet (imported from an older installation), a few at a time and paced like
 * every Discogs request. A release Discogs has no image for is marked as having no cover, so it isn't looked up again.
 */
export async function backfillCoverUrls(limit: number): Promise<void> {
  const missing = await db.all<{ id: number }>('SELECT id FROM releases WHERE id > 0 AND has_cover = 1 AND cover_url IS NULL ORDER BY id LIMIT ?', limit)
  for (const { id } of missing) {
    try {
      const { coverUrl } = await fetchRelease(id, 0)
      if (coverUrl) await db.run('UPDATE releases SET cover_url = ? WHERE id = ?', coverUrl, id)
      else await db.run('UPDATE releases SET has_cover = 0 WHERE id = ?', id)
    } catch {
      return // Discogs is busy or unreachable: try again on the next run
    }
  }
}

/** Covers the browser may report, found on the Cover Art Archive through MusicBrainz (see coverLookup.ts in the web app). */
const FOUND_COVER = /^https:\/\/coverartarchive\.org\/(release|release-group)\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\/front-500$/

/**
 * Saves a cover the browser found elsewhere for a Discogs release that has no cover link. The lookup runs in the browser because
 * MusicBrainz, like Discogs, limits requests per IP address, and a Worker shares its address with everyone else on Cloudflare.
 * A link already saved is never replaced, so this can only fill a gap.
 */
export async function saveFoundCover(id: number, url: string): Promise<boolean> {
  if (id <= 0 || !FOUND_COVER.test(url)) return false
  const res = await db.run('UPDATE releases SET cover_url = ?, has_cover = 1 WHERE id = ? AND cover_url IS NULL', url, id)
  return res.changes > 0
}
