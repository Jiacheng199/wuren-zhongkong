import type { UsageFeature, UsageSnapshot, UsageTotals } from '../../main/admin/usage'

export type Dimension = 'model' | 'feature'
/** 三种东西收费的单位不一样，分开显示，不合计：语音识别按时长，对话模型按 Token，素材配音按字符 */
export type UsageKind = 'asr' | 'chat' | 'tts'
export const kindNames: Record<UsageKind, string> = { asr: '语音识别', chat: '对话模型', tts: '素材配音' }
const kindOf = (f: UsageFeature): UsageKind => (f === 'asr' || f === 'tts' ? f : 'chat')
const featureNames = { reply: '评论回复', explain: '讲解口令', media: '播素材判断', test: '接口测试', asr: '语音识别', tts: '素材配音' }
const empty = (): UsageTotals => ({ calls: 0, input: 0, output: 0, missing: 0, priced: 0, costE8: 0 })

function add(sum: UsageTotals, r: UsageTotals) {
  sum.calls += r.calls
  sum.input += r.input
  sum.output += r.output
  sum.missing += r.missing
  sum.priced += r.priced
  sum.costE8 += r.costE8
  if (r.seconds !== undefined) sum.seconds = (sum.seconds ?? 0) + r.seconds
  if (r.characters !== undefined) sum.characters = (sum.characters ?? 0) + r.characters
}

export function usageSummary(data: UsageSnapshot, period: number, by: Dimension) {
  const days = data.days.slice(-period)
  function series(name: string) {
    return { name, total: empty(), daily: days.map(day => ({ day, ...empty() })) }
  }
  const all = series('合计')
  const groups = new Map<string, typeof all>()
  for (const row of data.rows) {
    const i = days.indexOf(row.day)
    if (i < 0) continue
    const name = by === 'model' ? row.model : featureNames[row.feature]
    const group = groups.get(name) ?? series(name)
    groups.set(name, group)
    add(group.daily[i]!, row)
    add(group.total, row)
  }
  for (const group of groups.values()) {
    add(all.total, group.total)
    group.daily.forEach((d, i) => add(all.daily[i]!, d))
  }
  return { all, groups }
}

/** 只留一种用量，交给 usageSummary */
export const onlyKind = (data: UsageSnapshot, kind: UsageKind): UsageSnapshot => ({ ...data, rows: data.rows.filter(r => kindOf(r.feature) === kind) })

/** 一眼看的那张表：每种用量今天、本场、近 7 天各多少 */
export function usageOverview(data: UsageSnapshot) {
  const week = data.days.slice(-7)
  return (['asr', 'chat', 'tts'] as const).map(kind => {
    const sums = { kind, today: empty(), session: empty(), week: empty() }
    for (const r of data.rows) {
      if (kindOf(r.feature) !== kind) continue
      if (week.includes(r.day)) add(sums.week, r)
      if (r.day === week.at(-1)) add(sums.today, r)
    }
    for (const r of data.session?.rows ?? []) if (kindOf(r.feature) === kind) add(sums.session, r)
    return sums
  })
}

/** “2026-12-29T16:36” → “12 月 29 日 16:36”；旧版留下的只有日期 */
function whenText(at: string) {
  const [, month, day, time] = /^\d+-(\d+)-(\d+)(?:T(.+))?$/.exec(at) ?? []
  return `${Number(month)} 月 ${Number(day)} 日${time ? ' ' + time : ''}`
}
export const sessionFrom = (at: number) => whenText(new Date(at + 8 * 3600_000).toISOString().slice(0, 16))
/** 从什么时候开始记的。只有日期的，那一天多半只记了一部分 */
export function sinceText({ chat, speech }: UsageSnapshot['since']) {
  const from = (at: string) => `从 ${whenText(at)}${at.includes('T') ? ' 起' : '起（那天只记了一部分）'}`
  return (chat === speech ? `${from(chat)}在这台电脑上记录` : `语音识别${from(speech)}、对话模型${from(chat)}在这台电脑上记录`) +
    '，之前的和别的电脑上的不含。'
}
/** 超时、断线的次数比 Token 开始记得晚时要说明 */
export const lostSince = ({ chat, lost }: UsageSnapshot['since']) => (lost.slice(0, chat.length) > chat ? whenText(lost) : undefined)

const money = new Intl.NumberFormat('zh-CN', { minimumFractionDigits: 2, maximumFractionDigits: 8 })
export const tokens = (r: UsageTotals) => r.input + r.output
export const tokenText = (r: UsageTotals, amount = tokens(r)) =>
  r.missing === r.calls ? '—' : amount.toLocaleString('zh-CN') + (r.missing ? '*' : '')
/** 给人看的钱数：到分为止 */
export function aboutCost(r: UsageTotals) {
  if (!r.priced) return r.calls > r.missing ? '没有单价，算不出钱' : ''
  const cents = r.costE8 / 1e6
  const text = !cents ? '¥0' : cents < 1 ? '不到 ¥0.01' : '约 ¥' + (cents / 100).toFixed(2)
  return text + (r.priced < r.calls - r.missing ? '（有一部分算不出钱）' : '')
}
type Amount = Pick<UsageTotals, 'calls' | 'missing' | 'input' | 'output' | 'seconds' | 'characters'>
export function durationText(seconds: number) {
  const h = Math.floor(seconds / 3600)
  const m = Math.floor(seconds % 3600 / 60)
  return h ? `${h} 小时 ${m} 分` : m ? `${m} 分 ${seconds % 60} 秒` : `${seconds} 秒`
}
/** 只有语音、没有 Token 的行。语音的量可能正好是 0，看有没有这一项，不看大小 */
export const speechOnly = (r: Amount) => !(r.input + r.output) && (r.seconds !== undefined || r.characters !== undefined)
export const usageText = (r: Amount) => r.missing === r.calls ? '—' : amountText(r) + (r.missing ? '*' : '')
export function amountText(r: Amount) {
  const parts: string[] = []
  if (!speechOnly(r)) parts.push((r.input + r.output).toLocaleString('zh-CN') + ' Token')
  if (r.seconds !== undefined) parts.push(durationText(r.seconds))
  if (r.characters !== undefined) parts.push(r.characters.toLocaleString('zh-CN') + ' 字符')
  return parts.join('，')
}
/** 趋势图画哪一种量：有 Token 画 Token，只有语音时先画时长 */
export function trendUnit(total: UsageTotals): { label: string; of: (r: UsageTotals) => number } {
  if (!speechOnly(total)) return { label: 'Token', of: tokens }
  return total.seconds !== undefined ? { label: '时长', of: r => r.seconds ?? 0 } : { label: '字符', of: r => r.characters ?? 0 }
}
export const costText = (r: UsageTotals) =>
  !r.priced ? '—' : '¥' + money.format(r.costE8 / 1e8) + (r.priced < r.calls ? '*' : '')
