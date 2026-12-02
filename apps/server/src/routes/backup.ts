import crypto from 'node:crypto'
import { Hono, type Context } from 'hono'
import { z } from 'zod'
import { ensureAdmin, requireAdmin, requireUser, sha256, type AppEnv } from '../auth.js'
import { db, stmt, type Param } from '../db.js'

// Export and import of a whole installation, to move it between Docker and Cloudflare (or just to keep a backup).
// The browser does the heavy lifting: it fetches the tables page by page and saves them as one JSON file, and on import it reads that
// file and sends it back in small pieces. Each request stays small because Cloudflare's free plan allows 10 ms of CPU per request.
//
// Left out on purpose: sessions and reset links (everyone signs in again), and users' Discogs tokens, which are encrypted with the
// old installation's key (each user connects Discogs again; their records stay linked to it).

/** In the order they must be imported, parents before the tables that refer to them. */
const TABLES = [
  'users',
  'settings',
  'releases',
  'release_covers',
  'copies',
  'wishlist',
  'collections',
  'collection_copies',
  'shares',
  'trivia',
  'artist_trivia',
  'market_stats',
  'events',
  'discogs_removals',
] as const
type Table = (typeof TABLES)[number]
const isTable = (name: string): name is Table => (TABLES as readonly string[]).includes(name)

const PAGE = 200
export const BACKUP_FORMAT = 'cratefolk-backup'

// D1 hands BLOBs back as an array of numbers or an ArrayBuffer, better-sqlite3 as a Buffer. In the file they are base64.
const blobToBase64 = (v: unknown) =>
  Buffer.from(v instanceof Uint8Array ? v : v instanceof ArrayBuffer ? new Uint8Array(v) : Uint8Array.from(v as number[])).toString('base64')

function exportRow(table: Table, row: Record<string, unknown>): Record<string, unknown> {
  if (table === 'users') return { ...row, discogs_username: null, discogs_token: null }
  if (table === 'release_covers') return { ...row, image: blobToBase64(row.image) }
  return row
}

export const backupRoutes = new Hono<AppEnv>()

backupRoutes.get('/tables', requireUser, requireAdmin, (c) => c.json({ format: BACKUP_FORMAT, version: 1, tables: TABLES }))

/** One page of a table, in primary-key order. */
backupRoutes.get('/tables/:table', requireUser, requireAdmin, async (c) => {
  const table = c.req.param('table')
  if (!isTable(table)) return c.json({ error: 'Unknown table' }, 404)
  const offset = Math.max(0, Number(c.req.query('offset')) || 0)
  let rows = await db.all<Record<string, unknown>>(`SELECT * FROM ${table} ORDER BY rowid LIMIT ? OFFSET ?`, PAGE, offset)
  const more = rows.length === PAGE
  // Encryption key, import state and the like belong to this installation only.
  if (table === 'settings') rows = rows.filter((r) => r.key === 'registration_open')
  return c.json({ rows: rows.map((r) => exportRow(table, r)), more })
})

// ---- import ----

/** An installation is empty when nobody has added anything yet: only the admin account exists. */
async function isEmpty(): Promise<boolean> {
  const counts = await db.get<{ users: number; releases: number; copies: number; wishlist: number }>(
    'SELECT (SELECT COUNT(*) FROM users) AS users, (SELECT COUNT(*) FROM releases) AS releases, (SELECT COUNT(*) FROM copies) AS copies, (SELECT COUNT(*) FROM wishlist) AS wishlist',
  )
  return !!counts && counts.users <= 1 && !counts.releases && !counts.copies && !counts.wishlist
}

const importInProgress = async () => !!(await db.get("SELECT 1 FROM settings WHERE key = 'import_token'"))

/**
 * Starts an import: only into an empty installation (or to restart one that stopped halfway). Everything is cleared, including the
 * admin account and its session, so the rest of the import is authorised by a one-time token instead of a session.
 */
backupRoutes.post('/import/start', requireUser, requireAdmin, async (c) => {
  if (!(await isEmpty()) && !(await importInProgress())) {
    return c.json({ error: 'Importing only works into an installation that has no records yet' }, 409)
  }
  const token = crypto.randomBytes(32).toString('base64url')
  await db.batch([
    ...[...TABLES].reverse().map((t) => stmt(`DELETE FROM ${t}`)),
    stmt('DELETE FROM sessions'),
    stmt('DELETE FROM password_resets'),
    stmt('DELETE FROM sync_jobs'),
    stmt("INSERT INTO settings (key, value) VALUES ('import_token', ?)", sha256(token)),
  ])
  return c.json({ token })
})

async function importAuthorised(c: Context): Promise<boolean> {
  const token = c.req.header('x-import-token')
  if (!token) return false
  const row = await db.get<{ value: string }>("SELECT value FROM settings WHERE key = 'import_token'")
  if (!row) return false
  const a = Buffer.from(row.value)
  const b = Buffer.from(sha256(token))
  return a.length === b.length && crypto.timingSafeEqual(a, b)
}

const columnCache = new Map<Table, Set<string>>()
async function columnsOf(table: Table): Promise<Set<string>> {
  let cols = columnCache.get(table)
  if (!cols) {
    cols = new Set((await db.all<{ name: string }>('SELECT name FROM pragma_table_info(?)', table)).map((r) => r.name))
    columnCache.set(table, cols)
  }
  return cols
}

const rowsSchema = z.object({
  table: z.string(),
  rows: z.array(z.record(z.string(), z.union([z.string(), z.number(), z.null()]))).max(500),
})

/** Inserts one piece of a table. A file from an older version may lack newer columns; those get their defaults. */
backupRoutes.post('/import/rows', async (c) => {
  if (!(await importAuthorised(c))) return c.json({ error: 'No import is running' }, 403)
  const parsed = rowsSchema.safeParse(await c.req.json().catch(() => null))
  if (!parsed.success || !isTable(parsed.data.table)) return c.json({ error: 'Not a piece of a Cratefolk export' }, 400)
  const table = parsed.data.table
  const known = await columnsOf(table)
  const statements = parsed.data.rows.map((row) => {
    if (table === 'settings' && row.key !== 'registration_open') return null
    const cols = Object.keys(row).filter((k) => known.has(k))
    const values: Param[] = cols.map((k) => (table === 'release_covers' && k === 'image' ? Buffer.from(String(row[k]), 'base64') : row[k]))
    return stmt(`INSERT INTO ${table} (${cols.map((k) => `"${k}"`).join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`, ...values)
  })
  const valid = statements.filter((s) => s !== null)
  if (valid.length) await db.batch(valid)
  return c.json({ ok: true, imported: valid.length })
})

/** Ends the import. The admin account follows ADMIN_EMAIL / ADMIN_PASSWORD as always, so the admin can sign in straight away. */
backupRoutes.post('/import/finish', async (c) => {
  if (!(await importAuthorised(c))) return c.json({ error: 'No import is running' }, 403)
  await db.run("DELETE FROM settings WHERE key = 'import_token'")
  await ensureAdmin()
  return c.json({ ok: true })
})
