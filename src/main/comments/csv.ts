/**
 * 评论记录 CSV 的格式：带 BOM 的 UTF-8、\r\n 换行，Windows 上 Excel 双击打开不乱码。
 * 转义按 RFC 4180；以 = + - @ 制表符 回车 开头的文字单元格前面加单引号，防止 Excel 当成公式执行（OWASP 通行做法）。
 */

export const CSV_BOM = '\ufeff'
export const CSV_EOL = '\r\n'

/** 表头。以后加列只往后加；续写旧文件时按旧文件的表头写，旧文件没有的列不写 */
export const RECORD_COLUMNS = ['时间', '开播后第几分钟', '昵称', '内容', '类型', '归类', '是否标红', '标红原因', '软件回复', '回复状态', '评论标识'] as const

/** 防公式注入：文字单元格以这些字符开头时前面加单引号 */
export function guardFormula(text: string): string {
  return /^[=+\-@\t\r]/.test(text) ? `'${text}` : text
}

export function escapeCell(value: string): string {
  return /[",\r\n]|^\s|\s$/.test(value) ? `"${value.replace(/"/g, '""')}"` : value
}

export function csvLine(cells: readonly string[]): string {
  return cells.map(escapeCell).join(',') + CSV_EOL
}

/** 解析 CSV（只用来读回我们自己写的文件：续写时恢复条数和去重记录） */
export function parseCsv(content: string): string[][] {
  const text = content.startsWith(CSV_BOM) ? content.slice(1) : content
  const rows: string[][] = []
  let row: string[] = []
  let cell = ''
  let quoted = false
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!
    if (quoted) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          cell += '"'
          i++
        } else quoted = false
      } else cell += ch
      continue
    }
    if (ch === '"' && cell === '') quoted = true
    else if (ch === ',') {
      row.push(cell)
      cell = ''
    } else if (ch === '\r' || ch === '\n') {
      if (ch === '\r' && text[i + 1] === '\n') i++
      row.push(cell)
      rows.push(row)
      row = []
      cell = ''
    } else cell += ch
  }
  if (cell !== '' || row.length > 0) {
    row.push(cell)
    rows.push(row)
  }
  return rows
}

const pad = (n: number, width = 2): string => String(n).padStart(width, '0')

/** 本地时间 2026-12-12 13:26:05 */
export function formatLocalTime(at: number): string {
  const d = new Date(at)
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`
}

/** formatLocalTime 的反过程；格式不对返回 undefined */
export function parseLocalTime(text: string): number | undefined {
  const m = /^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2}):(\d{2})$/.exec(text)
  if (!m) return undefined
  const [, y, mo, d, h, mi, s] = m.map(Number) as [number, number, number, number, number, number, number]
  return new Date(y, mo - 1, d, h, mi, s).getTime()
}

/** 文件名：评论-2026-12-12-1326.csv（开播的本地日期和时间） */
export function recordFileName(liveStartedAt: number, suffix = 0): string {
  const d = new Date(liveStartedAt)
  const base = `评论-${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}`
  return suffix > 0 ? `${base}-${suffix + 1}.csv` : `${base}.csv`
}

export const RECORD_FILE_PATTERN = /^评论-\d{4}-\d{2}-\d{2}-\d{4}(-\d+)?\.csv$/

export const OWN_REPLY = '这条是软件发出的回复'

function statusPriority(status: string): number {
  if (status === OWN_REPLY) return 6
  if (status.startsWith('已发送')) return 5
  if (/^发送失败|^没发出去|^发送后未能确认|^已取消|已作废|^被拦下/.test(status)) return 4
  if (/^(已提出|模型起草中|发送中|倒数中|等运营确认)/.test(status)) return 2
  if (!status) return -1
  if (/仅记录|原因待查/.test(status)) return 0
  return 3
}

/** 只合并同一场文件里有相同消息编号的行。保留首次采集时间和最明确的处理结果。 */
export function distinctComments(header: string[], data: string[][]): string[][] {
  const id = header.indexOf('评论标识')
  if (id < 0) return data
  const status = header.indexOf('回复状态')
  const first = new Map<string, number>()
  const rows: string[][] = []
  for (const row of data) {
    const key = row[id]?.trim()
    if (!key || /^(?:0|-|null|undefined)$/i.test(key)) {
      rows.push(row)
      continue
    }
    const index = first.get(key)
    if (index === undefined) {
      first.set(key, rows.length)
      rows.push(row)
    } else if (status >= 0 && statusPriority(row[status] ?? '') > statusPriority(rows[index]![status] ?? '')) {
      const merged = rows[index]!.slice()
      merged[status] = row[status]!
      rows[index] = merged
    }
  }
  return rows
}

export function parseRecording(csv: string) {
  const [header = [], ...data] = parseCsv(csv)
  const rows = distinctComments(header, data)
  return { header, rows, merged: rows.length !== data.length }
}
