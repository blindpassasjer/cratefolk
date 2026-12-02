import { api } from './api'

// Finds a cover on the Cover Art Archive for a Discogs release that has no cover link, through MusicBrainz, which links many releases
// to their Discogs page. It runs in the browser on purpose: MusicBrainz allows about one request a second per IP address, and a
// Cloudflare Worker shares its address with everyone else there, so the server would be turned away. A cover that's found is saved
// on the server, so each record is only looked up once; a record nothing was found for is not tried again in this browser for a week.

const MB = 'https://musicbrainz.org/ws/2'
const CAA = 'https://coverartarchive.org'
const GAP_MS = 1100
const MISS_KEY = 'cratefolk.coverMiss.'
const RETRY_AFTER_MS = 7 * 24 * 60 * 60 * 1000

export interface CoverHints {
  masterId?: number | null
  barcode?: string | null
}

let last = 0
let queue: Promise<unknown> = Promise.resolve()

/** Fetches JSON from MusicBrainz, one request at a time and at most one a second, as its rules ask. Null when nothing was found. */
function mb<T>(path: string): Promise<T | null> {
  const job = queue.then(async () => {
    const wait = last + GAP_MS - Date.now()
    if (wait > 0) await new Promise((r) => setTimeout(r, wait))
    last = Date.now()
    const res = await fetch(`${MB}${path}${path.includes('?') ? '&' : '?'}fmt=json`, { headers: { Accept: 'application/json' } })
    if (res.status === 404) return null
    if (!res.ok) throw new Error(`MusicBrainz answered ${res.status}`)
    return (await res.json()) as T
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
      .catch(() => null) // MusicBrainz busy or unreachable: tried again on the next visit
    lookups.set(releaseId, job)
  }
  return job
}
