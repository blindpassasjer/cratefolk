import { AsyncLocalStorage } from 'node:async_hooks'
import { config, runtime } from './config.js'
import { db } from './db.js'
import { decrypt } from './secrets.js'
import { offerToken, relayedFetch, relaying } from './discogsRelay.js'

/** DISCOGS_API_BASE is only for tests against a stand-in Discogs. */
const base = () => process.env.DISCOGS_API_BASE || 'https://api.discogs.com'
const USER_AGENT = 'Cratefolk/0.0.1 +https://github.com/blindpassasjer/cratefolk'

export class DiscogsError extends Error {
  constructor(
    message: string,
    public status: number,
  ) {
    super(message)
  }
}

// Discogs allows 60 requests/min with a token and 25 without. Requests run one at a time,
// spaced out so we stay under that, and 429s are retried after the server's Retry-After.
// Interactive requests (priority 1) jump ahead of background ones (priority 0).
const gapFor = (token: string | null | undefined) => (token || config.discogsToken ? 1100 : 2500)
const queue: Array<{ priority: number; gap: number; run: () => Promise<void> }> = []
let pumping = false
let lastStart = 0

async function pump(): Promise<void> {
  if (pumping) return
  pumping = true
  while (queue.length) {
    let next = 0
    for (let i = 1; i < queue.length; i++) if (queue[i]!.priority > queue[next]!.priority) next = i
    const job = queue.splice(next, 1)[0]!
    const wait = lastStart + job.gap - Date.now()
    if (wait > 0) await new Promise((r) => setTimeout(r, wait))
    lastStart = Date.now()
    await job.run()
  }
  pumping = false
}

// A Cloudflare Worker can't share one pacing queue between requests (a promise can't be settled from another request), so there each
// call just waits for its own slot. A sync step runs in a single request, so its own requests are still spaced out.
async function paced<T>(task: () => Promise<T>, gap: number): Promise<T> {
  const wait = lastStart + gap - Date.now()
  lastStart = Date.now() + Math.max(wait, 0)
  if (wait > 0) await new Promise((r) => setTimeout(r, wait))
  return task()
}

function schedule<T>(task: () => Promise<T>, priority: number, gap = gapFor(null)): Promise<T> {
  if (runtime.worker) return paced(task, gap)
  return new Promise<T>(async (resolve, reject) => {
    queue.push({ priority, gap, run: () => task().then(resolve, reject) })
    void await pump()
  })
}

/** Requests use the server's DISCOGS_TOKEN unless a user's own token is given. */
const headers = (token?: string | null): Record<string, string> => {
  const t = token || config.discogsToken
  return { 'User-Agent': USER_AGENT, ...(t ? { Authorization: `Discogs token=${t}` } : {}) }
}

const TIMEOUT_MS = 20_000

/**
 * Cloudflare's free plan allows 50 outside requests per invocation. A Discogs sync on a Worker runs inside a budget (see discogsSync.ts):
 * once it is used up, the next Discogs request throws OutOfRequests, and the sync carries on in the next request from the browser.
 */
export class OutOfRequests extends Error {
  constructor() {
    super('Out of requests for this step')
  }
}
export const requestBudget = new AsyncLocalStorage<{ left: number }>()
const spend = () => {
  const budget = requestBudget.getStore()
  if (!budget) return
  if (budget.left <= 0) throw new OutOfRequests()
  budget.left--
}

/**
 * Keeps the last failed Discogs response (status, path and the start of its body) in settings, so a problem on a Worker, whose logs
 * are only in the Cloudflare dashboard, can be looked up in the database. Never includes the token.
 */
function noteFailure(url: URL | string, detail: string): void {
  const path = new URL(url).pathname
  void db
    .run("INSERT OR REPLACE INTO settings (key, value) VALUES ('discogs_last_error', ?)", `${new Date().toISOString()} ${path} ${detail}`.slice(0, 500))
    .catch(() => {})
}

/**
 * On a Worker every request paces itself, so many at once (a wishlist page refreshing prices, say) can run past Discogs' 60 a minute.
 * Each refused request counts against the limit too, so after a 429 no request goes to Discogs until the cooldown has passed, and a
 * 429 is not retried within the request. The cooldown lives in the database because requests run in separate isolates.
 */
const COOLDOWN_KEY = 'discogs_cooldown_until'
async function coolingDown(): Promise<boolean> {
  if (!runtime.worker) return false
  const row = await db.get<{ value: string }>('SELECT value FROM settings WHERE key = ?', COOLDOWN_KEY).catch(() => undefined)
  return !!row && Number(row.value) > Date.now()
}
async function coolDown(seconds: number): Promise<void> {
  if (!runtime.worker) return
  await db.run('INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)', COOLDOWN_KEY, String(Date.now() + seconds * 1000)).catch(() => {})
}

/** The person's own connected token, which their browser may send to Discogs. */
async function ownToken(userId: number): Promise<string | null> {
  const row = await db.get<{ token: string | null }>('SELECT discogs_token AS token FROM users WHERE id = ?', userId)
  if (!row?.token) return null
  try {
    return decrypt(row.token)
  } catch {
    return null
  }
}

/** A hung or unreachable Discogs must not block the queue, and surfaces as a 502 rather than a crash. */
const fetchDiscogs = async (url: URL | string, token?: string | null, init: RequestInit = {}) => {
  // On a Worker the person's browser asks Discogs (see discogsRelay.ts).
  if (relaying()) return relayedFetch(init.method ?? 'GET', String(url), init.body as string | undefined, token, ownToken, OutOfRequests)
  if (await coolingDown()) return new Response(null, { status: 429 })
  const res = await fetch(url, {
    ...init,
    headers: { ...headers(token), ...(init.body ? { 'Content-Type': 'application/json' } : {}) },
    signal: AbortSignal.timeout(TIMEOUT_MS),
  }).catch((e: unknown) => {
    noteFailure(url, `unreachable: ${e instanceof Error ? e.message : String(e)}`)
    throw new DiscogsError('Could not reach Discogs', 502)
  })
  if (res.status === 429) await coolDown(Math.max(Number(res.headers.get('retry-after')) || 0, 60))
  if (!res.ok && res.status !== 404) {
    const h = (name: string) => res.headers.get(name) ?? '?'
    const limit = `limit ${h('x-discogs-ratelimit')}, used ${h('x-discogs-ratelimit-used')}, left ${h('x-discogs-ratelimit-remaining')}, retry-after ${h('retry-after')}`
    noteFailure(url, `${res.status} (${limit}, ${token || config.discogsToken ? 'with' : 'without'} token): ${(await res.clone().text().catch(() => '')).slice(0, 200)}`)
  }
  return res
}

/** Node retries a 429 after a pause (its queue paces everything); a Worker waits for the cooldown instead. */
const MAX_RETRIES = () => (runtime.worker ? 0 : 3)

export interface RequestOptions {
  params?: Record<string, string>
  body?: unknown
  /** A user's own token; defaults to the server's. */
  token?: string | null
  priority?: number
}

/** Calls the Discogs API. Returns undefined for empty (204) responses. */
export async function discogsRequest<T = unknown>(method: string, path: string, opts: RequestOptions = {}): Promise<T> {
  const url = new URL(base() + path)
  for (const [k, v] of Object.entries(opts.params ?? {})) if (v) url.searchParams.set(k, v)
  const init: RequestInit = { method, ...(opts.body !== undefined ? { body: JSON.stringify(opts.body) } : {}) }

  for (let attempt = 0; ; attempt++) {
    spend()
    const res = relaying() ? await fetchDiscogs(url, opts.token, init) : await schedule(() => fetchDiscogs(url, opts.token, init), opts.priority ?? 1, gapFor(opts.token))
    if (res.status === 429 && attempt < MAX_RETRIES()) {
      const retryAfter = Number(res.headers.get('retry-after')) || 5
      await new Promise((r) => setTimeout(r, retryAfter * 1000))
      continue
    }
    if (res.status === 400) throw new DiscogsError('Discogs rejected the request', 400)
    if (res.status === 404) throw new DiscogsError('Not found on Discogs', 404)
    if (res.status === 401 && relaying()) throw new DiscogsError('Connect your Discogs account under Account to use Discogs here', 400)
    if (res.status === 401) throw new DiscogsError('Discogs rejected the token', 502)
    if (res.status === 429) throw new DiscogsError('Discogs is busy right now. Try again in a minute.', 503)
    if (!res.ok) throw new DiscogsError(`Discogs returned ${res.status}`, 502)
    const text = await res.text()
    return (text ? JSON.parse(text) : undefined) as T
  }
}

const getJson = <T>(path: string, params: Record<string, string> = {}, priority = 1) =>
  discogsRequest<T>('GET', path, { params, priority })

/** Checks a user's personal access token and returns the Discogs username it belongs to. */
export async function verifyToken(token: string): Promise<string> {
  for (let attempt = 0; ; attempt++) {
    offerToken(token)
    const res = relaying() ? await fetchDiscogs(`${base()}/oauth/identity`, token) : await schedule(() => fetchDiscogs(`${base()}/oauth/identity`, token), 1, gapFor(token))
    if (res.status === 429 && attempt < MAX_RETRIES()) {
      await new Promise((r) => setTimeout(r, (Number(res.headers.get('retry-after')) || 5) * 1000))
      continue
    }
    if (res.status === 429) throw new DiscogsError('Discogs is busy right now. Try again in a minute.', 503)
    if (res.status === 401) throw new DiscogsError('Discogs rejected the token', 401)
    if (!res.ok) throw new DiscogsError(`Discogs returned ${res.status}`, 502)
    return ((await res.json()) as { username: string }).username
  }
}

/** Discogs disambiguates duplicate names with a numeric suffix, e.g. "Nirvana (2)". */
const cleanName = (name: string) => name.replace(/\s\(\d+\)$/, '').trim()

interface SearchResult {
  id: number
  masterId: number | null
  artist: string
  title: string
  year: number | null
  country: string | null
  format: string
  label: string | null
  catno: string | null
  barcode: string | null
  thumb: string | null
}

export interface SearchResponse {
  results: SearchResult[]
  page: number
  pages: number
  items: number
}

interface RawSearch {
  pagination: { page: number; pages: number; items: number }
  results: Array<{
    id: number
    master_id?: number
    title: string
    year?: string
    country?: string
    format?: string[]
    label?: string[]
    catno?: string
    barcode?: string[]
    thumb?: string
  }>
}

export interface SearchParams {
  q?: string
  catno?: string
  barcode?: string
  page?: number
  allFormats?: boolean
}

export async function searchReleases(p: SearchParams): Promise<SearchResponse> {
  const raw = await getJson<RawSearch>('/database/search', {
    type: 'release',
    q: p.q ?? '',
    catno: p.catno ?? '',
    barcode: p.barcode ?? '',
    format: p.allFormats ? '' : 'Vinyl',
    page: String(p.page ?? 1),
    per_page: '25',
  })
  return {
    page: raw.pagination.page,
    pages: raw.pagination.pages,
    items: raw.pagination.items,
    results: raw.results.map((r) => {
      // Search titles look like "Artist - Title"
      const sep = r.title.indexOf(' - ')
      const [artist, title] = sep === -1 ? ['', r.title] : [r.title.slice(0, sep), r.title.slice(sep + 3)]
      return {
        id: r.id,
        masterId: r.master_id || null,
        artist: cleanName(artist),
        title,
        year: r.year ? Number(r.year) || null : null,
        country: r.country ?? null,
        format: (r.format ?? []).join(', '),
        label: r.label?.[0] ? cleanName(r.label[0]) : null,
        catno: r.catno && r.catno !== 'none' ? r.catno : null,
        barcode: r.barcode?.[0] ?? null,
        thumb: r.thumb || null,
      }
    }),
  }
}

interface RawRelease {
  id: number
  master_id?: number
  title: string
  year?: number
  country?: string
  artists?: Array<{ name: string; join?: string }>
  labels?: Array<{ name: string; catno?: string }>
  formats?: Array<{ name: string; qty?: string; descriptions?: string[]; text?: string }>
  genres?: string[]
  styles?: string[]
  tracklist?: Array<{ position: string; type_: string; title: string; duration: string }>
  identifiers?: Array<{ type: string; value: string }>
  images?: Array<{ type: string; uri: string }>
  notes?: string
}

export interface ParsedRelease {
  id: number
  masterId: number | null
  title: string
  artist: string
  year: number | null
  country: string | null
  label: string | null
  catno: string | null
  barcode: string | null
  format: string
  genres: string[]
  styles: string[]
  tracklist: Array<{ position: string; title: string; duration: string }>
  notes: string | null
  coverUrl: string | null
}

function parseRelease(raw: RawRelease): ParsedRelease {
  const artists = raw.artists ?? []
  const artist = artists
    .map((a, i) => {
      const join = a.join?.trim()
      const sep = i === artists.length - 1 || !join ? '' : join === ',' ? ', ' : ` ${join} `
      return cleanName(a.name) + sep
    })
    .join('')

  const format = (raw.formats ?? [])
    .map((f) => {
      const qty = Number(f.qty) > 1 ? `${f.qty}×` : ''
      return [qty + f.name, ...(f.descriptions ?? [])].join(', ')
    })
    .join(' + ')

  const label = raw.labels?.[0]
  const catno = label?.catno && label.catno !== 'none' ? label.catno : null
  const primary = raw.images?.find((i) => i.type === 'primary') ?? raw.images?.[0]

  return {
    id: raw.id,
    masterId: raw.master_id || null,
    title: raw.title,
    artist,
    year: raw.year || null,
    country: raw.country ?? null,
    label: label ? cleanName(label.name) : null,
    catno,
    barcode: raw.identifiers?.find((i) => i.type === 'Barcode')?.value ?? null,
    format,
    genres: raw.genres ?? [],
    styles: raw.styles ?? [],
    tracklist: (raw.tracklist ?? [])
      .filter((t) => t.type_ === 'track' || t.type_ === 'index')
      .map((t) => ({ position: t.position, title: t.title, duration: t.duration })),
    notes: raw.notes?.trim() || null,
    coverUrl: primary?.uri ?? null,
  }
}

export async function fetchRelease(id: number, priority = 1): Promise<ParsedRelease> {
  return parseRelease(await getJson<RawRelease>(`/releases/${id}`, {}, priority))
}

// Currencies Discogs accepts for marketplace prices.
export const MARKET_CURRENCIES = ['USD', 'EUR', 'GBP', 'CAD', 'AUD', 'JPY', 'CHF', 'MXN', 'BRL', 'NZD', 'SEK', 'DKK', 'ZAR'] as const
export type Currency = (typeof MARKET_CURRENCIES)[number]
// What users can pick. NOK isn't a Discogs marketplace currency, so market lookups for it use EUR instead.
export const CURRENCIES = [...MARKET_CURRENCIES, 'NOK'] as const

export const marketCurrency = (currency: string): Currency =>
  (MARKET_CURRENCIES as readonly string[]).includes(currency) ? (currency as Currency) : 'EUR'

export interface MarketStats {
  numForSale: number
  lowestPrice: number | null
}

/** Copies for sale and the lowest asking price. The API has no way to list individual listings. */
export async function fetchMarketStats(releaseId: number, currency: Currency): Promise<MarketStats> {
  const raw = await getJson<{ num_for_sale?: number; lowest_price?: { value: number } | null }>(
    `/marketplace/stats/${releaseId}`,
    { curr_abbr: currency },
    0,
  )
  return { numForSale: raw.num_for_sale ?? 0, lowestPrice: raw.lowest_price?.value ?? null }
}
