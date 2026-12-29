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
  /** 从什么时候开始记的，北京时间。只有日期的是旧版留下的，那时没记几点 */
  since: UsageSince
  /** 正在播的这一场；没在播就是最近一场 */
  session?: { live: boolean; from: number; rows: SessionRow[] }
}
export interface UsageSince {
  /** 对话模型 */
  chat: string
  /** 语音识别和素材配音 */
  speech: string
  /** 超时、断线这些没拿到用量的次数 */
  lost: string
}
type SessionRow = UsageTotals & { feature: UsageFeature }
/** 总累计没有费用，每天的和本场的有 */
type AnyRow = Totals & { priced?: number; costE8?: number }
/** 一场直播。from：这一场从几点开始记（软件开得晚就比开播晚）；at：最近一次还在播的时间 */
interface Session { from: number; at: number; ended: boolean; rows: SessionRow[] }

export interface SpeechUsage {
  /** 一次识别连接或一次合成。同一个 task 分几次上报，每天只算一次 */
  task: string
  model: string
  url: string
  feature: 'asr' | 'tts'
  /** 新增的量：识别是整秒，对账后往回扣的是负数；合成是计费字符。没有就是服务端没返回 */
  amount?: number
}

const beijingTime = () => new Date(Date.now() + 8 * 3600_000)
const rowKey = (r: UsageRow) => [r.day, r.feature, r.model].join(':')
const valid = (r: Totals) =>
  r && [r.calls, r.input, r.output, r.missing, r.seconds ?? 0, r.characters ?? 0].every(count) && r.missing <= r.calls
const validPriced = (r: UsageTotals) =>
  valid(r) && features.includes((r as SessionRow).feature) && count(r.priced) && r.priced <= r.calls - r.missing && count(r.costE8) && !(!r.priced && r.costE8)
const isSpeech = (r: SessionRow) => r.feature === 'asr' || r.feature === 'tts'
const speechPart = ({ seconds, characters }: Totals) => ({ ...(seconds !== undefined ? { seconds } : {}), ...(characters !== undefined ? { characters } : {}) })

/** 软件中途重开，隔这么久以内算同一场（和话术记录、评论记录一样） */
const RESUME_MS = 30 * 60_000
/** 下播后识别还要收尾：这么久以内报来的语音仍算上一场 */
const TAIL_MS = 10_000

/** 只累加接口返回的用量，不保存请求或回复内容。 */
export function usageMeter(dir: string) {
  const file = join(dir, 'model-usage.json')
  // 旧累计没有日期和用途。保留原格式供管理后台使用，不把历史用量归到升级当天。
  const dailyFile = join(dir, 'model-usage-daily.json')
  // 从几点开始记的、本场用了多少。单独一个文件：上面两个的格式不变，旧版照样读得了
  const infoFile = join(dir, 'model-usage-info.json')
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
      if (!validPriced(r) || typeof r.day !== 'string' || typeof r.model !== 'string') continue
      const { day, model, feature, calls, input, output, missing, priced, costE8 } = r
      daily.set(rowKey(r), { day, model, feature, calls, input, output, missing, priced, costE8, ...speechPart(r) })
    }
  } catch (e) { if ((e as NodeJS.ErrnoException).code !== 'ENOENT') unreadable.add(dailyFile) }
  roll(beijingTime())
  // 旧版没记几点开始的，只知道最早有哪一天
  const firstDay = (speech: boolean) => [...daily.values()].filter(r => isSpeech(r) === speech).map(r => r.day).sort()[0]
  const started = beijingTime().toISOString().slice(0, 16)
  let since: UsageSince = { chat: firstDay(false) ?? started, speech: firstDay(true) ?? started, lost: started }
  let session: Session | undefined
  let live = false
  let hadInfo = false
  try {
    const info = JSON.parse(readFileSync(infoFile, 'utf8')) as { since: UsageSince; session?: Session }
    if ([info.since.chat, info.since.speech, info.since.lost].every(t => /^\d{4}-\d\d-\d\d(T\d\d:\d\d)?$/.test(t))) {
      since = info.since
      hadInfo = true
    }
    const s = info.session
    if (s && count(s.from) && count(s.at) && Array.isArray(s.rows)) session = { from: s.from, at: s.at, ended: s.ended === true, rows: s.rows.filter(validPriced) }
  } catch {
    // 没有这个文件、或者坏了：按上面推出来的算。累计的量不在这里，丢不了
  }
  let timer: ReturnType<typeof setTimeout> | undefined
  /** 在播时每分钟写一次盘：很久没有新用量时，盘上也看得出刚才还在播 */
  let beat: ReturnType<typeof setInterval> | undefined
  function save(path: string, data: unknown) {
    if (unreadable.has(path)) return
    try {
      writeFileSync(path + '.tmp', JSON.stringify(data), { mode: 0o600 })
      renameSync(path + '.tmp', path)
    } catch { writeFailed = true }
  }
  const saveInfo = () => save(infoFile, { since, session })
  if (!hadInfo) saveInfo()
  function flush() {
    if (!timer && !live) return
    clearTimeout(timer)
    timer = undefined
    if (session && live) session.at = Date.now()
    writeFailed = false
    save(file, [...rows])
    save(dailyFile, [...daily.values()])
    saveInfo()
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
  /**
   * 这一笔算进哪一场。不在播就不算进任何一场，只有语音识别刚下播时的收尾算进上一场。
   * 对话模型不留这个尾巴：下播后给评论归类要连发很多批，只收进来头几批，拿上一场的数对账就不准了
   */
  function sessionRow(feature: UsageFeature): SessionRow | undefined {
    if (!session || (!live && (feature !== 'asr' || Date.now() - session.at > TAIL_MS))) return
    let row = session.rows.find(r => r.feature === feature)
    if (!row) session.rows.push(row = { feature, calls: 0, input: 0, output: 0, missing: 0, priced: 0, costE8: 0 })
    return row
  }
  /** 跟着引擎的开播时间走，每次状态变化都会叫；校正开播时间不算新的一场 */
  function setLive(startedAt: number | undefined, source?: string) {
    const now = Date.now()
    const was = live
    live = startedAt !== undefined
    if (live && !was && (!session || session.ended || now - session.at > RESUME_MS || (source === 'page' && startedAt! > session.at))) {
      session = { from: now, at: now, ended: false, rows: [] }
    }
    if (!session || (!live && !was)) return
    session.at = now
    session.ended = !live
    if (live === was) return
    timer ??= setTimeout(flush, 5000)
    clearInterval(beat)
    if (live) beat = setInterval(flush, 60_000)
  }
  const rowsFor = (total: Totals, name: string, feature?: UsageFeature): AnyRow[] =>
    [total, feature && dailyRow(name, feature), feature && sessionRow(feature)].filter(r => r !== undefined)
  const lastTask = new WeakMap<Totals, string>()
  function addSpeech({ task, model, url, feature, amount }: SpeechUsage) {
    if (amount !== undefined && !count(feature === 'asr' ? Math.abs(amount) : amount)) amount = undefined
    roll(beijingTime())
    const { name, row } = lifetimeRow(model)
    const cost = amount === undefined ? undefined : speechCost(model, url, amount)
    const unit = feature === 'asr' ? 'seconds' : 'characters'
    for (const r of rowsFor(row, name, feature)) {
      if (lastTask.get(r) !== task) {
        lastTask.set(r, task)
        r.calls++
        if (amount === undefined) r.missing++
        else if (r.priced !== undefined && cost !== undefined) r.priced++
      }
      if (amount !== undefined) r[unit] = Math.max(0, (r[unit] ?? 0) + amount)
      if (r.costE8 !== undefined && cost !== undefined) r.costE8 = Math.max(0, r.costE8 + cost)
    }
    timer ??= setTimeout(flush, 5000)
  }
  function add(model: string, usage: unknown, feature?: UsageFeature, url = '') {
    const now = beijingTime()
    roll(now)
    const { name, row } = lifetimeRow(model)
    const u = usage as ReportedUsage | null
    const cost = u ? estimateCost(model, url, u, now) : undefined
    for (const r of rowsFor(row, name, feature)) {
      r.calls++
      if (count(u?.prompt_tokens) && count(u?.completion_tokens)) {
        r.input += u.prompt_tokens
        r.output += u.completion_tokens
      } else r.missing++
      if (r.priced !== undefined && r.costE8 !== undefined && cost !== undefined) {
        r.priced++
        r.costE8 += cost
      }
    }
    timer ??= setTimeout(flush, 5000)
  }
  const read = () => Array.from(rows, ([model, r]) => ({ model, ...r }))
  function recent(): UsageSnapshot {
    roll(beijingTime())
    return {
      days, rows: [...daily.values()], lifetime: read(), storageError: !!unreadable.size || writeFailed, since,
      ...(session ? { session: { live, from: session.from, rows: session.rows } } : {})
    }
  }
  return { add, addSpeech, setLive, flush, read, recent }
}
