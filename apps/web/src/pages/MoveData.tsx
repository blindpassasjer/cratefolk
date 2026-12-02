import { Download, Upload } from 'lucide-react'
import { useRef, useState } from 'react'
import { api, ApiError } from '../api'
import { useDialog, useToast } from '../notify'
import { saveFile } from '../xlsx'

const button =
  'flex items-center gap-2 rounded-md border border-ink-700 px-3 py-2 text-sm transition-colors hover:border-wax disabled:opacity-60'

interface Backup {
  format: string
  version: number
  exportedAt: string
  tables: Record<string, Array<Record<string, unknown>>>
}

/** Rows sent per request on import: small pieces keep each request within Cloudflare's free CPU limit. */
const PIECE_ROWS = 100
const PIECE_BYTES = 400_000

/**
 * Export everything to one file, and import such a file into an empty installation. This is how a Docker installation moves to
 * Cloudflare (or back), and it doubles as a backup. The work is done here in the browser, in small requests.
 */
export default function MoveData() {
  const toast = useToast()
  const { confirm } = useDialog()
  const [progress, setProgress] = useState<string | null>(null)
  const fileInput = useRef<HTMLInputElement>(null)
  const busy = progress !== null

  async function exportAll() {
    try {
      const { format, version, tables } = await api<{ format: string; version: number; tables: string[] }>('/backup/tables')
      const backup: Backup = { format, version, exportedAt: new Date().toISOString(), tables: {} }
      for (const table of tables) {
        const rows: Array<Record<string, unknown>> = []
        for (;;) {
          setProgress(`Exporting ${table.replace(/_/g, ' ')}… ${rows.length || ''}`)
          const page = await api<{ rows: Array<Record<string, unknown>>; more: boolean }>(`/backup/tables/${table}?offset=${rows.length}`)
          rows.push(...page.rows)
          if (!page.more) break
        }
        backup.tables[table] = rows
      }
      saveFile(new Blob([JSON.stringify(backup)], { type: 'application/json' }), `cratefolk-export-${backup.exportedAt.slice(0, 10)}.json`)
      toast.success('Export downloaded')
    } catch (e) {
      toast.error(e instanceof Error ? e.message : 'Export failed')
    } finally {
      setProgress(null)
    }
  }

  async function importFile(file: File) {
    let backup: Backup
    try {
      backup = JSON.parse(await file.text()) as Backup
      if (backup.format !== 'cratefolk-backup' || typeof backup.tables !== 'object') throw new Error()
    } catch {
      toast.error('That is not a Cratefolk export file')
      return
    }
    const records = backup.tables.releases?.length ?? 0
    const ok = await confirm({
      title: 'Import this export?',
      message: `This brings in ${backup.tables.users?.length ?? 0} account(s) and ${records} record(s) from ${backup.exportedAt.slice(0, 10)}. It only works while this installation has no records. Everyone signs in again afterwards, with the same password as before (the admin with ADMIN_PASSWORD), and connects Discogs again under Account.`,
      confirmLabel: 'Import',
    })
    if (!ok) return

    try {
      setProgress('Starting…')
      // In the order this installation imports them (parents first). Asked before starting: starting signs everyone out.
      const { tables } = await api<{ tables: string[] }>('/backup/tables')
      const { token } = await api<{ token: string }>('/backup/import/start', { method: 'POST' })
      const headers = { 'X-Import-Token': token }
      for (const table of tables) {
        const rows = backup.tables[table] ?? []
        for (let i = 0; i < rows.length; ) {
          // A piece is up to PIECE_ROWS rows, or fewer when they are large (cover photos).
          let end = i
          let bytes = 0
          while (end < rows.length && end - i < PIECE_ROWS && (end === i || bytes < PIECE_BYTES)) bytes += JSON.stringify(rows[end++]).length
          setProgress(`Importing ${table.replace(/_/g, ' ')}… ${end} of ${rows.length}`)
          await api('/backup/import/rows', { method: 'POST', headers, json: { table, rows: rows.slice(i, end) } })
          i = end
        }
      }
      setProgress('Finishing…')
      await api('/backup/import/finish', { method: 'POST', headers })
      toast.success('Import finished. Sign in again.')
      window.dispatchEvent(new Event('cratefolk:unauthorized'))
    } catch (e) {
      const message = e instanceof Error ? e.message : 'Import failed'
      toast.error(e instanceof ApiError && e.status === 409 ? message : `${message}. Press Import again to start over.`)
    } finally {
      setProgress(null)
    }
  }

  return (
    <section className="mb-6 break-inside-avoid space-y-4 rounded-xl border border-ink-800 bg-ink-900/60 p-5">
      <div>
        <h2 className="font-medium">Export and import</h2>
        <p className="mt-1 text-xs text-ink-500">
          Move this Cratefolk to another installation (for example from Docker to Cloudflare), or keep a backup. The export is one file
          with every account, record, crate, wishlist and share link, and photos of records added by hand. Passwords stay as they are;
          Discogs connections don't, so people connect Discogs again after an import. Import only works into an installation that has no
          records yet.
        </p>
      </div>
      <div className="flex flex-wrap gap-2">
        <button type="button" className={button} disabled={busy} onClick={() => void exportAll()}>
          <Download className="size-4 text-wax" /> Export everything
        </button>
        <button type="button" className={button} disabled={busy} onClick={() => fileInput.current?.click()}>
          <Upload className="size-4 text-wax" /> Import an export…
        </button>
        <input
          ref={fileInput}
          type="file"
          accept="application/json,.json"
          className="hidden"
          onChange={(e) => {
            const file = e.target.files?.[0]
            e.target.value = ''
            if (file) void importFile(file)
          }}
        />
      </div>
      {progress && <p className="text-xs text-ink-300">{progress}</p>}
    </section>
  )
}
