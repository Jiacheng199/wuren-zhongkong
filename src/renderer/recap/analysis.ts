import type { BusinessData, RecapReport, SpendData } from '@shared/recap'

interface Analysis {
  title: string
  notes: string[]
  metrics: [string, string][]
  columns: string[]
  rows: string[][]
  detail: string[]
}

const missing = '暂无数据'
const unavailable = '未接入'
const valid = (n: unknown): n is number => typeof n === 'number' && Number.isFinite(n) && n >= 0
const value = (n: unknown, unit: string, fallback = missing) => {
  if (!valid(n)) return fallback
  if (unit === '%') return n <= 1 ? (n * 100).toFixed(2) + '%' : fallback
  if (unit === '元' || unit === '倍') return n.toFixed(2) + ' ' + unit
  return unit === '秒' || Number.isSafeInteger(n) ? n + ' ' + unit : fallback
}
const gap = (d?: BusinessData | SpendData) => !d || d.status === 'unavailable' ? unavailable : missing
const source = (label: string, d?: BusinessData | SpendData) =>
  [label, d?.source, d?.status !== 'ok' && gap(d), d?.note, d?.source.startsWith('手动导入') && '自动读取未接入'].filter(Boolean).join(' · ')

type Product = NonNullable<BusinessData['products']>[number]
type Event = NonNullable<BusinessData['events']>[number]

function rank(products: Product[], key: 'units' | 'salesYuan') {
  const ordered = products.map((p) => p[key]).filter(valid).sort((a, b) => b - a)
  return (n: Product[typeof key]) => valid(n) ? String(ordered.indexOf(n) + 1) : '—'
}

function business(r: RecapReport, data: BusinessData | undefined, products: Product[]): Analysis {
  const spend = r.spend?.status === 'ok' ? r.spend : undefined
  const metric = (n: unknown, unit: string) => value(n, unit, gap(r.business))
  const units = rank(products, 'units')
  const sales = rank(products, 'salesYuan')
  return {
    title: '直播经营',
    notes: [source('经营数据', r.business), source('千川', r.spend),
      ...(r.importError ? [r.importError] : []),
      ...(!r.business && !r.spend ? ['本场尚无可核实的外部直播间与账号关联，无法匹配经营和投放数据。'] : [])],
    metrics: [
      ['GMV', metric(data?.gmvYuan, '元')], ['订单数', metric(data?.orders, '单')], ['客单价', metric(data?.averageOrderYuan, '元')],
      ['观看人数', metric(data?.viewers, '人')], ['峰值在线', metric(data?.peakOnline, '人')], ['平均停留', metric(data?.averageStaySec, '秒')],
      ['商品曝光', metric(data?.exposures, '次')], ['点击率', metric(data?.clickRate, '%')], ['成交转化率', metric(data?.conversionRate, '%')],
      ['千川消耗', value(spend?.spendYuan, '元', gap(r.spend))],
      ['千川 ROI', spend?.spendYuan === 0 ? '零消耗，不计算' : value(spend?.roi, '倍', gap(r.spend))]
    ],
    columns: ['链接', '销量排名', '销量', '销售额排名', '销售额', '点击', '订单'],
    rows: products.map((p) => [p.cartIndex + ' 号', units(p.units), value(p.units, '件'), sales(p.salesYuan), value(p.salesYuan, '元'), value(p.clicks, '次'), value(p.orders, '单')]),
    detail: [products.length ? '仅对有数据的链接排名，同值并列。' : '链接销量与销售额排名 · ' + gap(r.business)]
  }
}

function timestamp(at: number) {
  const d = new Date(at)
  const two = (n: number) => String(n).padStart(2, '0')
  return `${two(d.getMonth()+1)}-${two(d.getDate())} ${two(d.getHours())}:${two(d.getMinutes())}:${two(d.getSeconds())}.${String(d.getMilliseconds()).padStart(3, '0')}`
}

function presenter(r: RecapReport, data: BusinessData | undefined, products: Product[]): Analysis {
  const { startedAt, endedAt } = r.session
  const talks = r.saved?.talks
  const starts = (talks?.starts ?? []).filter((s) => s.from >= startedAt && s.from <= endedAt)
  const closed = starts.filter((s): s is typeof s & { to: number } => s.to !== undefined && s.to <= endedAt)
  const incomplete = talks?.interrupted || starts.length !== talks?.starts.length || closed.length !== starts.length
  const detail: string[] = []
  const rows: string[][] = []
  const indices = new Set([...starts, ...r.products, ...products].map((p) => p.cartIndex))
  const legacy = r.saved ? r.saved.explains : r.logsMissing ? null : r.products.reduce((sum, p) => sum + p.count, 0)
  const count = (n: number, software?: number | null) => talks
    ? (n || !incomplete ? value(n, '次') : missing)
    : valid(software) ? value(software, '次') + '（软件）' : missing
  const duration = (segments: typeof closed) => segments.length
    ? value(segments.reduce((sum, s) => sum + s.to - s.from, 0) / 1000, '秒') : missing
  for (const index of indices) {
    const segments = closed.filter((s) => s.cartIndex === index)
    const events = new Map<number, Event>()
    let duplicate = false
    for (const event of data?.events ?? []) {
      if (event.cartIndex !== index || !segments.some((s) => s.from <= event.at && event.at < s.to)) continue
      if (events.has(event.at)) duplicate = true
      events.set(event.at, event)
    }
    const total = (key: 'clicks' | 'orders' | 'salesYuan', unit: string) => {
      if (!events.size || duplicate) return gap(r.business)
      let sum = 0
      for (const event of events.values()) {
        const n = event[key]
        if (!valid(n)) return missing
        sum += n
      }
      return value(sum, unit)
    }
    const software = r.products.find((p) => p.cartIndex === index)?.count
    rows.push([index + ' 号', count(starts.filter((s) => s.cartIndex === index).length, software),
      duration(segments), total('clicks', '次'), total('orders', '单'), total('salesYuan', '元')])
    if (duplicate) detail.push(index + ' 号存在重复时间记录，已排除同期数据。')
    for (const s of segments) detail.push(`${index} 号 · ${timestamp(s.from)} – ${timestamp(s.to)}`)
  }
  return {
    title: '主播表现',
    notes: [
      talks ? '按页面可见的讲解状态变化计次，续弹不计。有效时长按起止可核实的片段估算，无法判断主播实际说话时长。'
        : valid(legacy) ? '缺少讲解起止记录，仅列本机记录的软件切换次数。' : '缺少可核实的讲解记录，无法统计次数和时长。',
      ...(incomplete && talks ? ['存在未核实或未结束的片段，仅统计可确认部分。'] : []),
      '同期数据按上方经营来源，仅统计同链接讲解开始至结束前的增量，不代表主播带来的成交。',
      ...(!data?.events?.length ? ['分时点击与成交 · ' + gap(r.business)] : [])
    ],
    metrics: [['本场讲解', count(starts.length, legacy)], ['有效讲解时长', duration(closed)], ['完整片段', talks ? closed.length + ' 段' : missing]],
    columns: ['链接', '讲解次数', '有效时长', '同期点击', '同期订单', '同期销售额'],
    rows, detail
  }
}

export function analysis(r: RecapReport): Analysis[] {
  if (r.session.state !== 'ended') return []
  const data = r.business?.status === 'ok' ? r.business : undefined
  const products = [...(data?.products ?? [])].sort((a, b) => (b.units ?? -1) - (a.units ?? -1) || a.cartIndex - b.cartIndex)
  return [business(r, data, products), presenter(r, data, products)]
}
