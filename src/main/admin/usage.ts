import { readFileSync, writeFileSync, renameSync } from 'node:fs'
import { join } from 'node:path'
import { count, estimateCost, speechCost, type ReportedUsage } from './usagePrice'

type Totals = {
  calls: number; input: number; output: number; missing: number
  /** 语音识别发出去的音频秒数，只有语音的行才有 */
  seconds?: number
  /** 语音合成的计费字符数，只有语音的行才有 */
  characters?: number
}
const features = ['reply', 'explain', 'media', 'test', 'asr', 'tts'] as const
export type UsageFeature = typeof features[number]
export type UsageTotals = Totals & { priced: number; costE8: number }
export type UsageRow = UsageTotals & { day: string; model: string; feature: UsageFeature }
export interface UsageSnapshot {
  days: string[]
  rows: UsageRow[]
  lifetime: (Totals & { model: string })[]
  storageError: boolean
}

export interface SpeechUsage {
  /** 一次识别连接或一次合成。同一个 task 分几次上报，每天只算一次 */
  task: string
  model: string
  url: string
  feature: 'asr' | 'tts'
  /** 新增的量：识别是整秒，合成是计费字符。没有就是服务端没返回 */
  amount?: number
}

const beijingTime = () => new Date(Date.now() + 8 * 3600_000)
const rowKey = (r: UsageRow) => [r.day, r.feature, r.model].join(':')
const valid = (r: Totals) =>
  r && [r.calls, r.input, r.output, r.missing, r.seconds ?? 0, r.characters ?? 0].every(count) && r.missing <= r.calls
const speechPart = ({ seconds, characters }: Totals) => ({ ...(seconds ? { seconds } : {}), ...(characters ? { characters } : {}) })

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
    // 只清 30 天以前的：零点刚过又被系统校时拨回去，零点后记的不能丢
    for (const [key, row] of daily) if (row.day < days[0]!) daily.delete(key)
  }
  try {
    for (const [name, row] of JSON.parse(readFileSync(file, 'utf8')) as [string, Totals][]) {
      if (typeof name !== 'string' || !valid(row)) continue
      const { calls, input, output, missing } = row
      rows.set(name, { calls, input, output, missing, ...speechPart(row) })
    }
  } catch (e) { if ((e as NodeJS.ErrnoException).code !== 'ENOENT') unreadable.add(file) }
  try {
    for (const r of JSON.parse(readFileSync(dailyFile, 'utf8')) as UsageRow[]) {
      if (!valid(r) || typeof r.day !== 'string' || typeof r.model !== 'string' || !features.includes(r.feature) ||
          !count(r.priced) || r.priced > r.calls - r.missing || !count(r.costE8) || (!r.priced && r.costE8)) continue
      const { day, model, feature, calls, input, output, missing, priced, costE8 } = r
      daily.set(rowKey(r), { day, model, feature, calls, input, output, missing, priced, costE8, ...speechPart(r) })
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
  function lifetimeRow(model: string) {
    const name = rows.size >= 100 && !rows.has(model) ? '其他' : model
    const row = rows.get(name) ?? { calls: 0, input: 0, output: 0, missing: 0 }
    rows.set(name, row)
    return { name, row }
  }
  function dailyRow(model: string, feature: UsageFeature) {
    const empty: UsageRow = { day: days.at(-1)!, model, feature, calls: 0, input: 0, output: 0, missing: 0, priced: 0, costE8: 0 }
    const row = daily.get(rowKey(empty)) ?? empty
    daily.set(rowKey(row), row)
    return row
  }
  const lastTask = new WeakMap<Totals, string>()
  function addSpeech({ task, model, url, feature, amount }: SpeechUsage) {
    if (amount !== undefined && !count(amount)) amount = undefined
    roll(beijingTime())
    const { name, row } = lifetimeRow(model)
    const bucket = dailyRow(name, feature)
    const cost = amount === undefined ? undefined : speechCost(model, url, amount)
    const unit = feature === 'asr' ? 'seconds' : 'characters'
    for (const r of [row, bucket]) {
      if (lastTask.get(r) !== task) {
        lastTask.set(r, task)
        r.calls++
        if (amount === undefined) r.missing++
        else if (r === bucket && cost !== undefined) bucket.priced++
      }
      if (amount) r[unit] = (r[unit] ?? 0) + amount
    }
    bucket.costE8 += cost ?? 0
    timer ??= setTimeout(flush, 5000)
  }
  function add(model: string, usage: unknown, feature?: UsageFeature, url = '') {
    const now = beijingTime()
    roll(now)
    const { name, row } = lifetimeRow(model)
    const u = usage as ReportedUsage | null
    function increment(r: Totals) {
      r.calls++
      if (count(u?.prompt_tokens) && count(u?.completion_tokens)) {
        r.input += u.prompt_tokens
        r.output += u.completion_tokens
      } else r.missing++
    }
    increment(row)
    if (feature) {
      const bucket = dailyRow(name, feature)
      increment(bucket)
      const cost = u ? estimateCost(model, url, u, now) : undefined
      if (cost !== undefined) {
        bucket.priced++
        bucket.costE8 += cost
      }
    }
    timer ??= setTimeout(flush, 5000)
  }
  const read = () => Array.from(rows, ([model, r]) => ({ model, ...r }))
  function recent(): UsageSnapshot {
    roll(beijingTime())
    return { days, rows: [...daily.values()], lifetime: read(), storageError: !!unreadable.size || writeFailed }
  }
  return { add, addSpeech, flush, read, recent }
}
