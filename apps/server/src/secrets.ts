import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { config, runtime } from './config.js'
import { db } from './db.js'

// Credentials we must be able to read back (users' Discogs tokens) are encrypted with AES-256-GCM.
// On Docker the key is generated on first use and kept in the data directory (SECRET_KEY overrides it), so it travels with your
// backups of data/ but is never in the database itself. A Cloudflare Worker has no data directory: there the key comes from the
// SECRET_KEY secret, or, without one, a random key made once and kept in the database (see prepareKey).
let key: Buffer | null = null

const fromPassphrase = (value: string) => crypto.createHash('sha256').update(value).digest()

function loadKey(): Buffer {
  if (process.env.SECRET_KEY?.trim()) return fromPassphrase(process.env.SECRET_KEY.trim())
  if (runtime.worker) throw new Error('Encryption key not loaded')
  const file = path.join(config.dataDir, 'secret.key')
  if (!fs.existsSync(file)) fs.writeFileSync(file, crypto.randomBytes(32).toString('base64'), { mode: 0o600 })
  return Buffer.from(fs.readFileSync(file, 'utf8').trim(), 'base64')
}

/**
 * Loads the key on a Worker. Keeping a generated key in the database protects tokens from anyone who only sees an export of the
 * other columns, not from someone who can read the whole database: set a SECRET_KEY secret if that matters to you.
 */
export async function prepareKey(): Promise<void> {
  if (key || !runtime.worker) return
  if (process.env.SECRET_KEY?.trim()) {
    key = fromPassphrase(process.env.SECRET_KEY.trim())
    return
  }
  await db.run("INSERT OR IGNORE INTO settings (key, value) VALUES ('secret_key', ?)", crypto.randomBytes(32).toString('base64'))
  const row = await db.get<{ value: string }>("SELECT value FROM settings WHERE key = 'secret_key'")
  key = Buffer.from(row!.value, 'base64')
}

export function encrypt(plain: string): string {
  key ??= loadKey()
  const iv = crypto.randomBytes(12)
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv)
  const data = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()])
  return [iv, cipher.getAuthTag(), data].map((b) => b.toString('base64')).join('.')
}

export function decrypt(stored: string): string {
  key ??= loadKey()
  const [iv, tag, data] = stored.split('.').map((b) => Buffer.from(b, 'base64')) as [Buffer, Buffer, Buffer]
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv)
  decipher.setAuthTag(tag)
  return Buffer.concat([decipher.update(data), decipher.final()]).toString('utf8')
}
