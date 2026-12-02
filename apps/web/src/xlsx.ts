import { api } from './api'

interface SheetData {
  sheet: string
  file: string
  columns: Array<{ header: string; key: string; width: number }>
  rows: Array<Record<string, unknown>>
}

const XLSX = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'

/**
 * Downloads an Excel file. The server sends the rows (see the server's routes/export.ts) and the file is built here in the browser,
 * which keeps the server's work small enough for Cloudflare's free plan. ExcelJS is only loaded when someone exports.
 */
export async function downloadSheet(path: string): Promise<void> {
  const [{ default: ExcelJS }, data] = await Promise.all([import('exceljs'), api<SheetData>(path)])
  const wb = new ExcelJS.Workbook()
  wb.creator = 'Cratefolk'
  const ws = wb.addWorksheet(data.sheet)
  ws.columns = data.columns
  ws.addRows(data.rows.map((r) => (typeof r.link === 'string' && r.link ? { ...r, link: { text: r.link, hyperlink: r.link } } : r)))
  ws.getRow(1).font = { bold: true }
  ws.views = [{ state: 'frozen', ySplit: 1 }]
  ws.autoFilter = { from: { row: 1, column: 1 }, to: { row: 1, column: data.columns.length } }
  saveFile(new Blob([await wb.xlsx.writeBuffer()], { type: XLSX }), data.file)
}

/** Hands a file to the browser's download. */
export function saveFile(blob: Blob, name: string): void {
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = url
  a.download = name
  document.body.append(a)
  a.click()
  a.remove()
  setTimeout(() => URL.revokeObjectURL(url), 10_000)
}
