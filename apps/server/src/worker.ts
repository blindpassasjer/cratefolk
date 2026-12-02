// Entry point on Cloudflare Workers (see wrangler.jsonc and docs/cloudflare.md). The API is the same Hono app as on Docker; the web
// app is served by Workers static assets, so only /api/* reaches this code. Everything here stays within Cloudflare's free plan.
import { AsyncLocalStorage } from 'node:async_hooks'
import { createApi } from './app.js'
import { backfillCoverUrls } from './covers.js'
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

let ready = false

/**
 * Wires the server code to this isolate's bindings: migrations, the admin account and the encryption key. Every step is safe to
 * repeat, so a request that finds the isolate not yet ready runs them itself. A pending promise is never shared between requests:
 * Workers can't settle a promise in a request other than the one that created it, so if the first request were cut short, every
 * later one would wait on its promise forever.
 */
async function setup(env: Env): Promise<void> {
  // Plain variables and secrets are read through process.env by the shared code.
  for (const [name, value] of Object.entries(env)) if (typeof value === 'string') process.env[name] = value
  useD1(env.DB)
  if (ready) return
  await migrateD1()
  await ensureAdmin()
  await prepareKey()
  ready = true
}

const api = createApi({ compress: false }) // Cloudflare compresses responses at its edge

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    try {
      await setup(env)
    } catch (e) {
      // Usually a missing secret (ADMIN_EMAIL, ADMIN_PASSWORD). Say so instead of Cloudflare's bare 500, so the sign-in page shows it.
      // Names only, never values: shows whether a secret reached the Worker at all (for example one added under Build by mistake).
      const names = Object.keys(env).sort().join(', ')
      const message = `${e instanceof Error ? e.message : String(e)}. Settings this Worker can see: ${names || 'none'}`
      console.error('Setup failed:', e)
      return Response.json({ error: `Cratefolk isn't set up: ${message}` }, { status: 500 })
    }
    return requestContext.run(ctx, () => api.fetch(request, env, ctx as never))
  },

  // Cron trigger (wrangler.jsonc): clears expired sessions, reset links, login throttles and old activity.
  // Cron triggers (wrangler.jsonc). Every 6 hours: clear expired sessions, reset links, login throttles and old activity. Every minute:
  // look up the Discogs cover links of imported releases that have none yet, 15 at a time (paced, so about 17 seconds a run).
  async scheduled(event: { cron: string }, env: Env, ctx: ExecutionContext): Promise<void> {
    await setup(env)
    await requestContext.run(ctx, () =>
      event.cron === '* * * * *' ? backfillCoverUrls(15) : Promise.all([purgeExpiredSessions(), purgeOldEvents()]),
    )
  },
}
