import type { Context } from 'hono'
import { db, stmt, type Stmt } from './db.js'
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
  const url = await refreshCoverUrl(id)
  return url ? c.redirect(url, 302) : none()
}
