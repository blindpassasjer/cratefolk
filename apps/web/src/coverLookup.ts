import { api } from './api'

// Finds a cover on the Cover Art Archive for a Discogs release that has no cover link, through MusicBrainz, which links many releases
// to their Discogs page. It runs in the browser on purpose: MusicBrainz allows about one request a second per IP address, and a
// Cloudflare Worker shares its address with everyone else there, so the server would be turned away. A cover that's found is saved
// on the server, so each record is only looked up once; a record nothing was found for is not tried again in this browser for a week.

const MB = 'https://musicbrainz.org/ws/2'
const CAA = 'https://coverartarchive.org'
const GAP_MS = 1100
// v2: lookups before it gave up on the first busy answer from MusicBrainz, and remembered that as "no cover".
const MISS_KEY = 'cratefolk.coverMiss2.'
const TRIES = 4
const RETRY_AFTER_MS = 7 * 24 * 60 * 60 * 1000

export interface CoverHints {
  masterId?: number | null
  barcode?: string | null
  artist?: string | null
  title?: string | null
}

let last = 0
let queue: Promise<unknown> = Promise.resolve()

const pause = (ms: number) => new Promise((r) => setTimeout(r, ms))

/**
 * Fetches JSON from MusicBrainz, one request at a time and at most one a second, as its rules ask. Null when nothing was found.
 * MusicBrainz often answers 503 when it is busy or the address has asked too often; that is retried after a growing pause.
 */
function mb<T>(path: string): Promise<T | null> {
  const job = queue.then(async () => {
    for (let attempt = 1; ; attempt++) {
      const wait = last + GAP_MS - Date.now()
      if (wait > 0) await pause(wait)
      last = Date.now()
      const res = await fetch(`${MB}${path}${path.includes('?') ? '&' : '?'}fmt=json`, { headers: { Accept: 'application/json' } })
      if (res.status === 404) return null
      if (res.ok) return (await res.json()) as T
      if ((res.status !== 503 && res.status !== 429) || attempt >= TRIES) throw new Error(`MusicBrainz answered ${res.status}`)
      last = Date.now() + 2000 * 2 ** (attempt - 1) // 2s, 4s, 8s, and later requests wait too
    }
  })
  queue = job.catch(() => undefined)
  return job
}

/** Whether the image loads, which is all an <img> needs; the archive answers 404 when there is no front cover. */
const loads = (url: string) =>
  new Promise<boolean>((resolve) => {
    const img = new Image()
    img.referrerPolicy = 'no-referrer'
    img.onload = () => resolve(true)
    img.onerror = () => resolve(false)
    img.src = url
  })

const front = (kind: 'release' | 'release-group', mbid: string) => `${CAA}/${kind}/${mbid}/front-500`

/** A Discogs name without its "(2)" disambiguation number or trailing "*", quoted for a MusicBrainz search. */
const term = (v: string) => `"${v.replace(/\s*\(\d+\)$/, '').replace(/\*$/, '').replace(/["\\]/g, ' ').trim()}"`

type UrlLookup = { relations?: Array<{ release?: { id: string }; 'release_group'?: { id: string } }> }

async function find(releaseId: number, hints: CoverHints): Promise<string | null> {
  // 1. The exact pressing, linked to its Discogs page on MusicBrainz.
  const byUrl = await mb<UrlLookup>(`/url?resource=${encodeURIComponent(`https://www.discogs.com/release/${releaseId}`)}&inc=release-rels`)
  const releases = (byUrl?.relations ?? []).flatMap((r) => (r.release ? [r.release.id] : []))
  // 2. The same pressing found by its barcode.
  const digits = hints.barcode?.replace(/\D/g, '')
  if (!releases.length && digits && digits.length >= 8) {
    const found = await mb<{ releases?: Array<{ id: string; score?: number }> }>(`/release?query=barcode:${digits}&limit=3`)
    releases.push(...(found?.releases ?? []).filter((r) => (r.score ?? 0) >= 90).map((r) => r.id))
  }
  for (const id of releases.slice(0, 3)) if (await loads(front('release', id))) return front('release', id)

  // 3. Any edition of the album: the release group of a matched release, or the one linked to the Discogs master.
  let group: string | undefined
  if (releases[0]) group = (await mb<{ 'release-group'?: { id: string } }>(`/release/${releases[0]}?inc=release-groups`))?.['release-group']?.id
  if (!group && hints.masterId) {
    const byMaster = await mb<UrlLookup>(`/url?resource=${encodeURIComponent(`https://www.discogs.com/master/${hints.masterId}`)}&inc=release-group-rels`)
    group = byMaster?.relations?.find((r) => r.release_group)?.release_group?.id
  }
  if (group && (await loads(front('release-group', group)))) return front('release-group', group)

  // 4. The album found by artist and title, for records MusicBrainz hasn't linked to Discogs.
  if (hints.artist && hints.title) {
    const q = encodeURIComponent(`releasegroup:${term(hints.title)} AND artist:${term(hints.artist)}`)
    const found = await mb<{ 'release-groups'?: Array<{ id: string; score?: number }> }>(`/release-group?query=${q}&limit=3`)
    for (const g of (found?.['release-groups'] ?? []).filter((g) => (g.score ?? 0) >= 90 && g.id !== group))
      if (await loads(front('release-group', g.id))) return front('release-group', g.id)
  }
  return null
}

const missedRecently = (id: number) => {
  try {
    return Date.now() - Number(localStorage.getItem(MISS_KEY + id) ?? 0) < RETRY_AFTER_MS
  } catch {
    return false
  }
}

const rememberMiss = (id: number) => {
  try {
    localStorage.setItem(MISS_KEY + id, String(Date.now()))
  } catch {
    // Storage may be unavailable (private browsing); then the record is simply looked up again next time.
  }
}

const lookups = new Map<number, Promise<string | null>>()

/** A cover for a Discogs release that has none, or null. `save` stores what is found on the server (off on shared pages). */
export function lookUpCover(releaseId: number, hints: CoverHints, save: boolean): Promise<string | null> {
  if (releaseId <= 0 || missedRecently(releaseId)) return Promise.resolve(null)
  let job = lookups.get(releaseId)
  if (!job) {
    job = find(releaseId, hints)
      .then(async (url) => {
        if (!url) rememberMiss(releaseId)
        else if (save) await api(`/releases/${releaseId}/cover-url`, { method: 'PUT', json: { url } }).catch(() => undefined)
        return url
      })
      .catch(() => {
        lookups.delete(releaseId) // MusicBrainz busy or unreachable: tried again when the cover is next shown
        return null
      })
    lookups.set(releaseId, job)
  }
  return job
}
