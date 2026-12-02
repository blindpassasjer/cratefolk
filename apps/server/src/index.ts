import fs from 'node:fs'
import path from 'node:path'
import { serve } from '@hono/node-server'
import { serveStatic } from '@hono/node-server/serve-static'
import { createApi } from './app.js'
import { ensureAdmin, purgeExpiredSessions } from './auth.js'
import { config } from './config.js'
import { refreshCoverUrl, setLegacyCoverReader } from './covers.js'
import { db, stmt } from './db.js'
import { openNodeDatabase } from './db.node.js'
import { purgeOldEvents } from './events.js'

for (const name of ['ADMIN_EMAIL', 'ADMIN_PASSWORD']) {
  if (!process.env[name]?.trim()) {
    console.error(`Missing required environment variable ${name}`)
    process.exit(1)
  }
}

openNodeDatabase()
await ensureAdmin()
const purge = () => Promise.all([purgeExpiredSessions(), purgeOldEvents()]).catch((e: Error) => console.warn(`Cleanup failed: ${e.message}`))
await purge()
setInterval(purge, 6 * 3_600_000).unref()
await adoptCoverFiles()

const app = createApi()

// In production the server also serves the built web app (SPA fallback to index.html).
if (fs.existsSync(path.join(config.webDir, 'index.html'))) {
  const root = path.relative(process.cwd(), config.webDir)
  const indexHtml = fs.readFileSync(path.join(config.webDir, 'index.html'), 'utf8')
  app.use('/*', serveStatic({ root }))
  app.get('*', (c) => c.html(indexHtml))
}

serve({ fetch: app.fetch, port: config.port }, ({ port }) => {
  console.log(`Cratefolk listening on http://localhost:${port}`)
})

/**
 * Up to 0.7, covers were files in data/covers. Photos of hand-added records move into the database, and Discogs releases get the
 * link to their image on Discogs, looked up in the background at Discogs' own pace. Until a release has its link, its old file is
 * served. The files are left where they are, so nothing is lost; once every release has a link, data/covers can be deleted.
 */
async function adoptCoverFiles(): Promise<void> {
  const dir = path.join(config.dataDir, 'covers')
  if (!fs.existsSync(dir)) return
  const file = (id: number) => path.join(dir, `${id}.jpg`)
  setLegacyCoverReader(async (id) => (fs.existsSync(file(id)) ? new Uint8Array(await fs.promises.readFile(file(id))) : null))

  const manual = await db.all<{ id: number }>(
    'SELECT id FROM releases WHERE id < 0 AND has_cover = 1 AND id NOT IN (SELECT release_id FROM release_covers)',
  )
  const moves = manual.filter((r) => fs.existsSync(file(r.id))).map((r) => stmt('INSERT INTO release_covers (release_id, image) VALUES (?, ?)', r.id, fs.readFileSync(file(r.id))))
  if (moves.length) {
    await db.batch(moves)
    console.log(`Moved ${moves.length} cover photo(s) of hand-added records into the database`)
  }

  const missing = await db.all<{ id: number }>('SELECT id FROM releases WHERE id > 0 AND has_cover = 1 AND cover_url IS NULL ORDER BY id')
  if (!missing.length) return
  console.log(`Looking up Discogs cover links for ${missing.length} release(s) in the background`)
  void (async () => {
    for (const r of missing) await refreshCoverUrl(r.id)
    console.log('Finished looking up Discogs cover links')
  })()
}
