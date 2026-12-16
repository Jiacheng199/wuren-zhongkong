import { readFileSync, writeFileSync, renameSync } from 'node:fs'
import { join } from 'node:path'

type Totals = { calls: number; input: number; output: number; missing: number }
const count = (n: unknown): n is number => typeof n === 'number' && Number.isSafeInteger(n) && n >= 0

/** 只累加接口返回的用量，不保存请求或回复内容。 */
export function usageMeter(dir: string) {
  const file = join(dir, 'model-usage.json')
  const rows = new Map<string, Totals>()
  try {
    for (const [name, row] of JSON.parse(readFileSync(file, 'utf8')) as [string, Totals][]) {
      if (typeof name === 'string' && [row.calls, row.input, row.output, row.missing].every(count)) rows.set(name, row)
    }
  } catch { /* 首次运行或旧文件不可读 */ }
  let timer: ReturnType<typeof setTimeout> | undefined
  function flush() {
    if (!timer) return
    clearTimeout(timer)
    timer = undefined
    try {
      writeFileSync(file + '.tmp', JSON.stringify([...rows]), { mode: 0o600 })
      renameSync(file + '.tmp', file)
    } catch { /* 磁盘不可写时仍保留本次运行数据 */ }
  }
  function add(model: string, usage: unknown) {
    const name = rows.size >= 100 && !rows.has(model) ? '其他' : model
    const row = rows.get(name) ?? { calls: 0, input: 0, output: 0, missing: 0 }
    row.calls++
    const u = usage as { prompt_tokens?: unknown; completion_tokens?: unknown } | null
    if (count(u?.prompt_tokens) && count(u?.completion_tokens)) {
      row.input += u.prompt_tokens
      row.output += u.completion_tokens
    } else row.missing++
    rows.set(name, row)
    timer ??= setTimeout(flush, 5000)
  }
  return { add, flush, read: () => Array.from(rows, ([model, r]) => ({ model, ...r })) }
}
