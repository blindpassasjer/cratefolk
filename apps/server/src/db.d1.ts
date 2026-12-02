import { migrations } from './migrations.js'
import { db, setDriver, stmt, type Param, type RunResult, type Stmt } from './db.js'

// The parts of Cloudflare's D1 binding this file uses, declared here so the server needs no Workers type package.
interface D1Meta {
  changes?: number
  last_row_id?: number
}
interface D1Statement {
  bind(...values: unknown[]): D1Statement
  first(): Promise<unknown>
  all(): Promise<{ results: unknown[] }>
  run(): Promise<{ meta: D1Meta }>
}
export interface D1Database {
  prepare(sql: string): D1Statement
  batch(statements: D1Statement[]): Promise<Array<{ meta: D1Meta }>>
}

// D1 takes ArrayBuffers for BLOBs and doesn't know undefined or bigint.
const bind = (params: Param[]) =>
  params.map((p) => (p === undefined ? null : typeof p === 'bigint' ? Number(p) : p instanceof Uint8Array ? p.slice().buffer : p))
const result = (meta: D1Meta): RunResult => ({ changes: meta.changes ?? 0, lastInsertRowid: Number(meta.last_row_id ?? 0) })

/** Cloudflare D1 is SQLite too, so the SQL is the same. Its only atomic unit is `batch`, which is why the server code is written around it. */
export function useD1(d1: D1Database): void {
  const prepare = (sql: string, params: Param[]) => d1.prepare(sql).bind(...bind(params))
  setDriver({
    get: async (sql, params) => (await prepare(sql, params).first()) ?? undefined,
    all: async (sql, params) => (await prepare(sql, params).all()).results,
    run: async (sql, params) => result((await prepare(sql, params).run()).meta),
    batch: async (stmts: Stmt[]) => (await d1.batch(stmts.map((s) => prepare(s.sql, s.params)))).map((r) => result(r.meta)),
  })
}

/** A migration as single statements (D1 runs one statement per prepare), without its comments. */
const statements = (migration: string) =>
  migration
    .split('\n')
    .filter((line) => !line.trim().startsWith('--'))
    .join('\n')
    .split(/;\s*(?:\n|$)/)
    .map((s) => s.trim())
    .filter(Boolean)

/**
 * Brings the D1 database up to date with the same migrations as Docker. Each migration and its version bump run as one batch, so a
 * migration applies fully or not at all. Two isolates starting at once may race; the loser's batch fails and it re-reads the version.
 */
export async function migrateD1(): Promise<void> {
  await db.run('CREATE TABLE IF NOT EXISTS cratefolk_schema (id INTEGER PRIMARY KEY CHECK (id = 1), version INTEGER NOT NULL)')
  await db.run('INSERT OR IGNORE INTO cratefolk_schema (id, version) VALUES (1, 0)')
  const version = async () => (await db.get<{ version: number }>('SELECT version FROM cratefolk_schema WHERE id = 1'))!.version
  for (let v = await version(); v < migrations.length; v = await version()) {
    try {
      await db.batch([...statements(migrations[v]!).map((sql) => stmt(sql)), stmt('UPDATE cratefolk_schema SET version = ? WHERE id = 1 AND version = ?', v + 1, v)])
    } catch (e) {
      if ((await version()) === v) throw e
    }
  }
}
