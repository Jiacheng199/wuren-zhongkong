import { readFileSync, writeFileSync, renameSync } from 'node:fs'
import { join } from 'node:path'
import { count, estimateCost, type ReportedUsage } from './usagePrice'

type Totals = { calls: number; input: number; output: number; missing: number }
const features = ['reply', 'explain', 'media', 'test'] as const
export type UsageFeature = typeof features[number]
export type UsageTotals = Totals & { priced: number; costE8: number }
export type UsageRow = UsageTotals & { day: string; model: string; feature: UsageFeature }
export interface UsageSnapshot {
  days: string[]
  rows: UsageRow[]
  lifetime: (Totals & { model: string })[]
  storageError: boolean
}

const beijingTime = () => new Date(Date.now() + 8 * 3600_000)
const rowKey = (r: UsageRow) => [r.day, r.feature, r.model].join(':')
const valid = (r: Totals) => r && [r.calls, r.input, r.output, r.missing].every(count) && r.missing <= r.calls

/** 只累加接口返回的用量，不保存请求或回复内容。 */
export function usageMeter(dir: string) {
  const file = join(dir, 'model-usage.json')
  // 旧累计没有日期和用途。保留原格式供管理后台使用，不把历史用量归到升级当天。
  const dailyFile = join(dir, 'model-usage-daily.json')
  const rows = new Map<string, Totals>()
  const daily = new Map<string, UsageRow>()
  const unreadable = new Set<string>()
  let writeFailed = false
  let days: string[] = []
  function roll(now: Date) {
    const today = now.toISOString().slice(0, 10)
    if (days.at(-1) === today) return
    days = Array.from({ length: 30 }, (_, i) => new Date(now.getTime() - (29 - i) * 86400_000).toISOString().slice(0, 10))
    for (const [key, row] of daily) if (!days.includes(row.day)) daily.delete(key)
  }
  try {
    for (const [name, row] of JSON.parse(readFileSync(file, 'utf8')) as [string, Totals][]) {
      if (typeof name !== 'string' || !valid(row)) continue
      const { calls, input, output, missing } = row
      rows.set(name, { calls, input, output, missing })
    }
  } catch (e) { if ((e as NodeJS.ErrnoException).code !== 'ENOENT') unreadable.add(file) }
  try {
    for (const r of JSON.parse(readFileSync(dailyFile, 'utf8')) as UsageRow[]) {
      if (!valid(r) || typeof r.day !== 'string' || typeof r.model !== 'string' || !features.includes(r.feature) ||
          !count(r.priced) || r.priced > r.calls - r.missing || !count(r.costE8) || (!r.priced && r.costE8)) continue
      const { day, model, feature, calls, input, output, missing, priced, costE8 } = r
      daily.set(rowKey(r), { day, model, feature, calls, input, output, missing, priced, costE8 })
    }
  } catch (e) { if ((e as NodeJS.ErrnoException).code !== 'ENOENT') unreadable.add(dailyFile) }
  roll(beijingTime())
  let timer: ReturnType<typeof setTimeout> | undefined
  function save(path: string, data: unknown) {
    if (unreadable.has(path)) return
    try {
      writeFileSync(path + '.tmp', JSON.stringify(data), { mode: 0o600 })
      renameSync(path + '.tmp', path)
    } catch { writeFailed = true }
  }
  function flush() {
    if (!timer) return
    clearTimeout(timer)
    timer = undefined
    writeFailed = false
    save(file, [...rows])
    save(dailyFile, [...daily.values()])
  }
  function add(model: string, usage: unknown, feature?: UsageFeature, url = '') {
    const now = beijingTime()
    roll(now)
    const name = rows.size >= 100 && !rows.has(model) ? '其他' : model
    const row = rows.get(name) ?? { calls: 0, input: 0, output: 0, missing: 0 }
    const u = usage as ReportedUsage | null
    function increment(r: Totals) {
      r.calls++
      if (count(u?.prompt_tokens) && count(u?.completion_tokens)) {
        r.input += u.prompt_tokens
        r.output += u.completion_tokens
      } else r.missing++
    }
    increment(row)
    rows.set(name, row)
    if (feature) {
      const empty = { day: days.at(-1)!, model: name, feature, calls: 0, input: 0, output: 0, missing: 0, priced: 0, costE8: 0 }
      const key = rowKey(empty)
      const bucket = daily.get(key) ?? empty
      increment(bucket)
      const cost = u ? estimateCost(model, url, u, now) : undefined
      if (cost !== undefined) {
        bucket.priced++
        bucket.costE8 += cost
      }
      daily.set(key, bucket)
    }
    timer ??= setTimeout(flush, 5000)
  }
  const read = () => Array.from(rows, ([model, r]) => ({ model, ...r }))
  function recent(): UsageSnapshot {
    roll(beijingTime())
    return { days, rows: [...daily.values()], lifetime: read(), storageError: !!unreadable.size || writeFailed }
  }
  return { add, flush, read, recent }
}
