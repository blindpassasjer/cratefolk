// Entry point on Cloudflare Workers (see wrangler.jsonc and docs/cloudflare.md). The API is the same Hono app as on Docker; the web
// app is served by Workers static assets, so only /api/* reaches this code. Everything here stays within Cloudflare's free plan.
import { AsyncLocalStorage } from 'node:async_hooks'
import { createApi } from './app.js'
import { ensureAdmin, purgeExpiredSessions } from './auth.js'
import { setBackgroundKeeper } from './background.js'
import { runtime } from './config.js'
import { migrateD1, useD1, type D1Database } from './db.d1.js'
import { setSyncDispatcher } from './discogsSync.js'
import { purgeOldEvents } from './events.js'
import { prepareKey } from './secrets.js'

interface Env {
  DB: D1Database
  [name: string]: unknown
}
interface ExecutionContext {
  waitUntil(promise: Promise<unknown>): void
}

// The request's context, so code deep inside can hand work that outlives the response to waitUntil (see background.ts).
const requestContext = new AsyncLocalStorage<ExecutionContext>()

runtime.worker = true
setBackgroundKeeper((promise) => requestContext.getStore()?.waitUntil(promise))
// A sync runs in steps that the browser asks for (see syncStep), never in the background.
setSyncDispatcher(async () => {})

let ready: Promise<void> | null = null

/** Wires the server code to this isolate's bindings, once per isolate: migrations, the admin account and the encryption key. */
function setup(env: Env): Promise<void> {
  // Plain variables and secrets are read through process.env by the shared code.
  for (const [name, value] of Object.entries(env)) if (typeof value === 'string') process.env[name] = value
  useD1(env.DB)
  ready ??= (async () => {
    await migrateD1()
    await ensureAdmin()
    await prepareKey()
  })().catch((e) => {
    ready = null
    throw e
  })
  return ready
}

const api = createApi({ compress: false }) // Cloudflare compresses responses at its edge

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    try {
      await setup(env)
    } catch (e) {
      // Usually a missing secret (ADMIN_EMAIL, ADMIN_PASSWORD). Say so instead of Cloudflare's bare 500, so the sign-in page shows it.
      const message = e instanceof Error ? e.message : String(e)
      console.error('Setup failed:', e)
      return Response.json({ error: `Cratefolk isn't set up: ${message}` }, { status: 500 })
    }
    return requestContext.run(ctx, () => api.fetch(request, env, ctx as never))
  },

  // Cron trigger (wrangler.jsonc): clears expired sessions, reset links, login throttles and old activity.
  async scheduled(_event: unknown, env: Env, ctx: ExecutionContext): Promise<void> {
    await setup(env)
    await requestContext.run(ctx, () => Promise.all([purgeExpiredSessions(), purgeOldEvents()]))
  },
}
