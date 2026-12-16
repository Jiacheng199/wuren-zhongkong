import type { UsageSnapshot, UsageTotals } from '../../main/admin/usage'

export type Dimension = 'model' | 'feature'
const featureNames = { reply: '评论回复', explain: '讲解口令', media: '播素材判断', test: '接口测试' }
const empty = (): UsageTotals => ({ calls: 0, input: 0, output: 0, missing: 0, priced: 0, costE8: 0 })

function add(sum: UsageTotals, r: UsageTotals) {
  sum.calls += r.calls
  sum.input += r.input
  sum.output += r.output
  sum.missing += r.missing
  sum.priced += r.priced
  sum.costE8 += r.costE8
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
export const costText = (r: UsageTotals) =>
  !r.priced ? '—' : '¥' + money.format(r.costE8 / 1e8) + (r.priced < r.calls ? '*' : '')
