import type { UsageSnapshot, UsageTotals } from '../../main/admin/usage'

export type Dimension = 'model' | 'feature'
const featureNames = { reply: '评论回复', explain: '讲解口令', media: '播素材判断', test: '接口测试', asr: '语音识别', tts: '素材配音' }
const empty = (): UsageTotals => ({ calls: 0, input: 0, output: 0, missing: 0, priced: 0, costE8: 0 })

function add(sum: UsageTotals, r: UsageTotals) {
  sum.calls += r.calls
  sum.input += r.input
  sum.output += r.output
  sum.missing += r.missing
  sum.priced += r.priced
  sum.costE8 += r.costE8
  if (r.seconds) sum.seconds = (sum.seconds ?? 0) + r.seconds
  if (r.characters) sum.characters = (sum.characters ?? 0) + r.characters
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

const money = new Intl.NumberFormat('zh-CN', { minimumFractionDigits: 2, maximumFractionDigits: 8 })
export const tokens = (r: UsageTotals) => r.input + r.output
export const tokenText = (r: UsageTotals, amount = tokens(r)) =>
  r.missing === r.calls ? '—' : amount.toLocaleString('zh-CN') + (r.missing ? '*' : '')
type Amount = Pick<UsageTotals, 'calls' | 'missing' | 'input' | 'output' | 'seconds' | 'characters'>
export function durationText(seconds: number) {
  const h = Math.floor(seconds / 3600)
  const m = Math.floor(seconds % 3600 / 60)
  return h ? `${h} 小时 ${m} 分` : m ? `${m} 分 ${seconds % 60} 秒` : `${seconds} 秒`
}
/** 只有语音、没有 Token 的行 */
export const speechOnly = (r: Amount) => !(r.input + r.output) && !!(r.seconds || r.characters)
export function usageText(r: Amount) {
  if (r.missing === r.calls) return '—'
  const parts: string[] = []
  if (!speechOnly(r)) parts.push((r.input + r.output).toLocaleString('zh-CN') + ' Token')
  if (r.seconds) parts.push(durationText(r.seconds))
  if (r.characters) parts.push(r.characters.toLocaleString('zh-CN') + ' 字符')
  return parts.join('，') + (r.missing ? '*' : '')
}
/** 趋势图画哪一种量：混在一起时画 Token */
export function trendUnit(total: UsageTotals): { label: string; of: (r: UsageTotals) => number } {
  if (speechOnly(total) && total.seconds && !total.characters) return { label: '时长', of: r => r.seconds ?? 0 }
  if (speechOnly(total) && total.characters && !total.seconds) return { label: '字符', of: r => r.characters ?? 0 }
  return { label: 'Token', of: tokens }
}
export const costText = (r: UsageTotals) =>
  !r.priced ? '—' : '¥' + money.format(r.costE8 / 1e8) + (r.priced < r.calls ? '*' : '')
