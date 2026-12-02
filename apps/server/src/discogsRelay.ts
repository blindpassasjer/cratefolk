// Cloudflare Workers only. Discogs limits requests per internet address, and a Worker's requests leave from addresses that Cloudflare
// shares with many other sites, so they are refused most of the time. On a Worker, every Discogs request is therefore made by the
// browser of the person using the app, from their own address:
//
//   1. The server code runs as usual. When it needs Discogs, discogsRequest asks this module for the answer.
//   2. If the browser has not fetched it yet, the request is noted and the API call ends with 428 and the request to make
//      (method, URL, body and, if the person has connected Discogs, their own token: never the server's DISCOGS_TOKEN).
//   3. The browser makes the request to Discogs, posts the answer to /api/discogs-relay, and sends the same API call again with the
//      same operation id. The server code runs again from the start and now finds the answer, and so on until it is done.
//
// Answers are kept per operation (one action in the browser) for a few minutes, so a request is never answered with an older
// operation's result. On Docker none of this is used: the server calls Discogs itself.
import crypto from 'node:crypto'
import { AsyncLocalStorage } from 'node:async_hooks'
import type { Context, MiddlewareHandler } from 'hono'
import { z } from 'zod'
import { runtime } from './config.js'
import { db, stmt } from './db.js'

export interface RelayRequest {
  key: string
  method: string
  url: string
  body?: string
  /** The token the browser should send: only ever the signed-in person's own. */
  token?: string
}

interface RelayStore {
  op: string | null
  c: Context
  need: RelayRequest | null
  /** A token the person sent in this request (connecting Discogs), which the browser may use. */
  offeredToken?: string
}

const store = new AsyncLocalStorage<RelayStore>()

const KEEP_MS = 10 * 60_000

/** True on a Worker while handling a browser's API call: Discogs requests go through the browser. */
export const relaying = () => runtime.worker && !!store.getStore()

export const offerToken = (token: string) => {
  const s = store.getStore()
  if (s) s.offeredToken = token
}

const userId = (s: RelayStore): number | null => (s.c.get('user') as { id: number } | undefined)?.id ?? null

/**
 * The browser's answer to a Discogs request, or (after noting what to fetch) a NeedFromBrowser error. `token` is the token the
 * server would have used; `ownToken` looks up the person's own connected token, which is what the browser sends instead.
 */
export async function relayedFetch(
  method: string,
  url: string,
  body: string | undefined,
  token: string | null | undefined,
  ownToken: (userId: number) => Promise<string | null>,
  Pause: new () => Error,
): Promise<Response> {
  const s = store.getStore()!
  const uid = userId(s)
  const key = crypto.createHash('sha256').update(`${method} ${url} ${body ?? ''}`).digest('hex')
  if (s.op && uid !== null) {
    const row = await db.get<{ status: number; body: string }>('SELECT status, body FROM discogs_relay WHERE op = ? AND key = ? AND user_id = ?', s.op, key, uid)
    if (row) return new Response(row.status === 204 ? null : row.body, { status: row.status })
  }
  // Which token may the browser use? The person's own, whether the server code passed it or would have used DISCOGS_TOKEN.
  const own = uid !== null ? await ownToken(uid) : null
  const browserToken = token && (token === own || token === s.offeredToken) ? token : (s.offeredToken ?? own ?? undefined)
  if (!s.need) s.need = { key, method, url, ...(body ? { body } : {}), ...(browserToken ? { token: browserToken } : {}) }
  throw new Pause()
}

/** Wraps the API on a Worker: sets up the relay for each call, and answers 428 with the request when the browser must fetch. */
export const relayMiddleware: MiddlewareHandler = async (c, next) => {
  if (!runtime.worker) return next()
  const s: RelayStore = { op: c.req.header('x-discogs-op') ?? null, c, need: null }
  await store.run(s, next)
  if (s.need) c.res = c.json({ error: 'Asking Discogs from your browser…', discogs: s.need }, 428)
}

const answerSchema = z.object({
  op: z.string().min(8).max(100),
  key: z.string().regex(/^[0-9a-f]{64}$/),
  status: z.number().int().min(100).max(599),
  body: z.string().max(2_000_000),
})

/** Stores the browser's answer to one Discogs request. Only the signed-in person's own operations can be answered. */
export async function saveAnswer(c: Context): Promise<Response> {
  const parsed = answerSchema.safeParse(await c.req.json().catch(() => null))
  if (!parsed.success) return c.json({ error: 'Not a Discogs answer' }, 400)
  const { op, key, status, body } = parsed.data
  const uid = (c.get('user') as { id: number }).id
  await db.batch([
    stmt('DELETE FROM discogs_relay WHERE created_at < ?', Date.now() - KEEP_MS),
    stmt('INSERT OR REPLACE INTO discogs_relay (op, key, user_id, status, body, created_at) VALUES (?, ?, ?, ?, ?, ?)', op, key, uid, status, body, Date.now()),
  ])
  return c.json({ ok: true })
}
