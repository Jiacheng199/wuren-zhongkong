import { lstat, open } from 'node:fs/promises'
import { join } from 'node:path'
import type { RecapSession } from '@shared/recap'
import type { SheetRows } from '../config/products'
import { readSpendFile as readReportSheet } from './spendFile'

interface Activity {
  cartIndex: number
  clicks?: number
  orders?: number
  salesYuan?: number
}

export interface BusinessData {
  sessionId: string
  from: number
  to: number
  status: 'ok' | 'unavailable' | 'missing'
  source: string
  note: string
  gmvYuan?: number
  orders?: number
  averageOrderYuan?: number
  viewers?: number
  peakOnline?: number
  averageStaySec?: number
  exposures?: number
  clickRate?: number
  conversionRate?: number
  products?: (Activity & { units?: number })[]
  events?: (Activity & { at: number })[]
}

type ReportFile = { name: string; bytes: Buffer }
type Row = Record<string, string>
interface Identity {
  startedAt: number
  endedAt: number
  timezone: string
  roomId?: string
  awemeId?: string
  awemeName?: string
  shopId?: string
  shopName?: string
  externalSessionId?: string
}
type Binding = Identity & { sessionId: string; from: number; to: number; accountId?: string; advertiserId?: string }
type BusinessSession = RecapSession & { binding?: Binding }
const MiB = 1024 * 1024
const id = (s: unknown): s is string => typeof s === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,99}$/.test(s) && !/^(0+|default|null|undefined|unknown|nan|\d+e\d+)$/i.test(s)
const count = (s?: string) => s && /^\d+$/.test(s) && Number.isSafeInteger(Number(s)) ? Number(s) : undefined
const decimal = (s?: string) => s && /^\d+(?:\.\d+)?$/.test(s) && Number(s) <= Number.MAX_SAFE_INTEGER ? Number(s) : undefined
const complete = (s: RecapSession) => !!s.id && s.state === 'ended' && Number.isSafeInteger(s.startedAt) &&
  Number.isSafeInteger(s.endedAt) && s.startedAt > 0 && s.endedAt > s.startedAt

// 项目脱敏清单可核实开播时间、成交金额、成交件数、人均观看时长、售出/库存等标签。
// 不把观看人次、平均在线、观看成交率、分钟商品点击次数当人数、峰值、点击成交率或点事件。
const aliases: Record<string, string> = {
  店铺名: '店铺名称', 抖音号名称: '抖音昵称', 抖音号昵称: '抖音昵称',
  场次ID: '平台场次ID', 直播场次ID: '平台场次ID', 直播开始时间: '开播时间', 直播结束时间: '下播时间',
  数据维度: '统计范围', 统计维度: '统计范围', 统计周期: '统计范围', 时间粒度: '统计范围',
  购物车序号: '链接序号', 商品链接序号: '链接序号', 链接号: '链接序号',
  'GMV': '成交金额', 直播间成交金额: '成交金额', 累计成交金额: '成交金额', 累计成交件数: '成交件数',
  最高同时在线人数: '峰值在线人数', 最高在线人数: '峰值在线人数', 人均观看时长: '平均停留时长',
  商品点击成交转化率: '商品点击成交率', '商品点击-成交转化率': '商品点击成交率'
}

function header(value: unknown) {
  const text = String(value ?? '').normalize('NFKC').replace(/\s/g, '').replace(/id$/i, 'ID').replace(/^gmv/i, 'GMV')
  const unit = text.match(/\((?:元|分|秒|%|0-1|北京时间)\)$/)?.[0] ?? ''
  const key = text.slice(0, text.length - unit.length)
  return (Object.hasOwn(aliases, key) ? aliases[key] : key) + unit
}

function records(rows: SheetRows): Row[] {
  const [head, ...body] = rows.filter(row => row.some(v => String(v ?? '').trim()))
  if (!head || !body.length) throw new Error('报表缺少表头或有效数据。')
  const keys = head.map(header)
  const unique = keys.map(k => k.replace(/\((?:元|分|秒|%|0-1|北京时间)\)$/, ''))
  if (keys.includes('') || new Set(unique).size !== keys.length) throw new Error('表头为空或同一指标出现多列，无法确定口径。')
  if (keys.some(k => /^(?:日期|统计日期|数据日期|小时|分时|计划ID|素材ID|整体消耗|千川|投放账户|广告主ID|订单ID|订单号|订单编号|子订单号|收件人|买家|收货|手机号|电话|用户ID)/.test(k)))
    throw new Error('请选单场直播经营或商品汇总，不支持按日、投放或个人订单明细。')
  const beijing = keys.some(k => k === '开播时间(北京时间)' || k === '下播时间(北京时间)')
  return body.map(cells => {
    if (cells.length > keys.length) throw new Error('报表数据列数和表头不符。')
    const r: Row = Object.create(null)
    keys.forEach((key, i) => {
      const v = cells[i]
      const k = key.replace(/\(北京时间\)$/, '')
      // 数值型长编号在 Excel 中可能早已丢位，不能用四舍五入后的值匹配。
      if (k.endsWith('ID') && typeof v === 'number' && (!Number.isSafeInteger(v) || v >= 1e15))
        throw new Error('报表编号可能丢失精度，请选保留原始编号的导出表。')
      const t = v instanceof Date && Number.isFinite(v.getTime()) ? v.toISOString().slice(0, -1) : String(v ?? '').trim()
      // 表格库不保留百分比显示格式，数值 0.5 无法区分 0.5% 与 50%。
      if (typeof v === 'number' && k.endsWith('(%)')) r[k] = '--'
      else r[k] = /^\d{1,3}(,\d{3})+(\.\d+)?$/.test(t) && !k.endsWith('ID') ? t.replaceAll(',', '') : t
    })
    const unit = r['金额单位']
    if (unit && (!['元', '分'].includes(unit) || keys.some(k => k.endsWith(unit === '元' ? '(分)' : '(元)')) ||
        unit === '分' && ['客单价', '成交金额', '成交金额增量'].some(k => /[￥¥元]/.test(r[k] ?? ''))))
      throw new Error('报表金额单位无法确认或相互冲突，请核对元和分。')
    if (beijing) {
      if (r['时区'] && zoneName(r['时区']) !== 'Asia/Shanghai') throw new Error('表头与报表标注的时区冲突。')
      r['时区'] = 'Asia/Shanghai'
    }
    return r
  })
}

function zoneName(zone: string) {
  if (['北京时间', 'UTC+08:00', 'Asia/Shanghai', '+08:00'].includes(zone)) return 'Asia/Shanghai'
  if (['UTC', 'Z', 'Etc/UTC'].includes(zone)) return 'UTC'
}

/** Excel 日期没有时区，表内需有时区标注或时间本身的明确偏移。 */
function instant(s: string | undefined, zone: string) {
  if (!s) return
  if (/^\d{13}$/.test(s)) return Number(s)
  const m = /^(\d{4})[-/](\d\d?)[-/](\d\d?)[ T](\d\d?):(\d\d)(?::(\d\d))?(?:\.(\d{1,3}))?(Z|\+08:00)?$/.exec(s)
  if (!m) return
  const date = [m[1], m[2]!.padStart(2, '0'), m[3]!.padStart(2, '0')].join('-')
  const time = [m[4]!.padStart(2, '0'), m[5], m[6] ?? '00'].join(':')
  const iso = date + 'T' + time + '.' + (m[7] ?? '').padEnd(3, '0') + 'Z'
  const utc = Date.parse(iso)
  if (Number.isFinite(utc) && new Date(utc).toISOString() === iso)
    return utc - (m[8] === '+08:00' || (!m[8] && zone === 'Asia/Shanghai') ? 28800000 : 0)
}

function identityOf(r: Row): Identity {
  if ('统计范围' in r && !['本场', '单场', '场次', '直播场次', '直播间'].includes(r['统计范围']!))
    throw new Error('需要单场直播数据，不能使用全店或全日汇总。')
  const start = r['开播时间']
  const end = r['下播时间']
  if (!start || !end) throw new Error('缺少实际开播或下播时间，无法核实单场范围。')
  const zone = start.match(/(Z|\+08:00)$/)?.[1]
  const timezone = zoneName(r['时区'] || (zone && end.endsWith(zone) ? zone : ''))
  if (!timezone) throw new Error('缺少可核对的时区，请使用标明北京时间或 UTC 的报表。')
  const startedAt = instant(start, timezone)
  const endedAt = instant(end, timezone)
  if (!startedAt || !endedAt || startedAt >= endedAt) throw new Error('开播或下播时间无效。')
  if (r['统计截止时间'] && (instant(r['统计截止时间'], timezone) ?? 0) < endedAt)
    throw new Error('报表统计截止时间不足以覆盖本场下播。')
  const result: Identity = { startedAt, endedAt, timezone }
  for (const [field, value] of [
    ['shopId', r['店铺ID']], ['awemeId', r['抖音号ID']], ['roomId', r['直播间ID']], ['externalSessionId', r['平台场次ID']],
    ['shopName', r['店铺名称']], ['awemeName', r['抖音昵称'] || r['抖音号']]
  ] as const) {
    if (!value || /^(?:-+|未知|暂无|未提供|\*+)$/.test(value)) continue
    if (field.endsWith('Id') ? !id(value) : value.length > 100 || /[\x00-\x1f\u202a-\u202e\u2066-\u2069]/.test(value))
      throw new Error('报表中的店铺、账号或场次标识无效。')
    result[field] = value
  }
  if (!result.shopId && !result.shopName && !result.awemeId && !result.awemeName)
    throw new Error('缺少可核对的店铺或抖音号。')
  if (!result.roomId && !result.externalSessionId && !result.shopId && !result.awemeId && !(result.shopName && result.awemeName))
    throw new Error('缺少直播间或场次编号，也没有可交叉核实的店铺和抖音号。')
  return result
}

// 金额先按分校验与累加。无币种单位时不把裸数字当元。
function cents(r: Row, key: string) {
  if (r[key + '(分)']) return count(r[key + '(分)'])
  const raw = r[key + '(元)'] || r[key]
  if (!raw) return
  if (r[key] && !/^[￥¥]|元$/.test(raw)) {
    if (r['金额单位'] === '分') return count(raw)
    if (r['金额单位'] !== '元') return
  }
  const match = /^[￥¥]?\s*(\d+|\d{1,3}(?:,\d{3})+)(?:\.(\d{1,2}))?元?$/.exec(raw)
  if (match) return count(match[1]!.replaceAll(',', '') + (match[2] ?? '').padEnd(2, '0'))
}

const yuan = (n?: number) => n === undefined ? undefined : n / 100

function rate(r: Row, name: string, clicks: number | undefined, base: number | undefined, formula: string, notes: string[]) {
  const pct = r[name + '(%)'] || r[name]
  if (pct || r[name + '(0-1)']) {
    const value = pct ? (pct.endsWith('%') || r[name + '(%)'] ? decimal(pct.replace(/%$/, '')) : undefined) : decimal(r[name + '(0-1)'])
    if (value !== undefined && value <= (pct ? 100 : 1)) return pct ? value / 100 : value
    return
  }
  if (clicks === undefined || !base || clicks > base) return
  notes.push(name + '按' + formula + '推算')
  return clicks / base
}

function duration(r: Row) {
  if (r['平均停留时长(秒)']) return decimal(r['平均停留时长(秒)'])
  const value = r['平均停留时长'] ?? ''
  const clock = /^(\d+):([0-5]\d):([0-5]\d)$/.exec(value)
  if (clock) return count(String(Number(clock[1]) * 3600 + Number(clock[2]) * 60 + Number(clock[3])))
  const m = /^(?:(\d+)分)?(\d+(?:\.\d+)?)秒$/.exec(value)
  if (m) return decimal(String(Number(m[1] ?? 0) * 60 + Number(m[2])))
}

function overview(r: Row, notes: string[]) {
  const exposures = count(r['商品曝光次数'])
  return {
    gmvYuan: yuan(cents(r, '成交金额')),
    orders: count(r['成交订单数']),
    averageOrderYuan: yuan(cents(r, '客单价')),
    viewers: count(r['观看人数']),
    peakOnline: count(r['峰值在线人数']),
    averageStaySec: duration(r),
    exposures,
    clickRate: rate(r, '商品点击率', count(r['商品点击次数']), exposures, '商品点击次数÷商品曝光次数', notes),
    conversionRate: rate(r, '商品点击成交率', count(r['商品点击成交人数']), count(r['商品点击人数']), '商品点击成交人数÷商品点击人数', notes)
  }
}

function sum(a?: number, b?: number) {
  if (a !== undefined && b !== undefined && Number.isSafeInteger(a + b)) return a + b
}

/** 只读有独立增量编号的点事件。累计快照和分钟区间都不能当作开讲瞬间的成交。 */
function deltas(rows: Row[], b: Identity, excluded: Set<number>, notes: string[]) {
  const seen = new Map<string, string>()
  const points = new Map<string, { cartIndex: number; at: number; clicks?: number; orders?: number; fen?: number }>()
  for (const r of rows) {
    const cartIndex = count(r['链接序号'])
    if (cartIndex && excluded.has(cartIndex)) continue
    const time = r['发生时间']
    const at = time && (/^\d{13}$/.test(time) || /\d\d?:\d\d:\d\d/.test(time)) ? instant(time, b.timezone) : undefined
    const key = r['增量ID']
    const clicks = count(r['点击次数增量'])
    const orders = count(r['成交订单数增量'])
    const fen = cents(r, '成交金额增量')
    if (!cartIndex || !id(key) || !at || at < b.startedAt || at >= b.endedAt ||
        (clicks === undefined && orders === undefined && fen === undefined)) {
      notes.push('分时记录缺少可核验的增量或时间越界，未用于讲解分析')
      return []
    }
    const value = JSON.stringify([cartIndex, at, clicks, orders, fen])
    if (seen.has(key)) {
      if (seen.get(key) === value) continue
      notes.push('同一增量编号有冲突，未用于讲解分析')
      return []
    }
    seen.set(key, value)
    const stamp = cartIndex + ':' + at
    const prev = points.get(stamp)
    points.set(stamp, prev ? {
      cartIndex, at, clicks: sum(prev.clicks, clicks), orders: sum(prev.orders, orders), fen: sum(prev.fen, fen)
    } : { cartIndex, at, clicks, orders, fen })
  }
  return [...points.values()].map(({ fen, ...event }) => ({ ...event, salesYuan: yuan(fen) })).sort((a, b) => a.at - b.at || a.cartIndex - b.cartIndex)
}

function links(rows: Row[], events: Row[], b: Identity, notes: string[]) {
  const ids = new Map<number, string>()
  const excluded = new Set<number>()
  const items = new Map<number, Activity & { units?: number }>()
  for (const r of [...rows, ...events]) {
    const i = count(r['链接序号'])
    if (!i) throw new Error('存在未标明购物车链接号的商品或合计行，请选单场链接明细。')
    const product = r['商品ID']
    if (!id(product) || (ids.has(i) && ids.get(i) !== product)) excluded.add(i)
    else ids.set(i, product)
  }
  for (const r of rows) {
    const cartIndex = count(r['链接序号'])
    if (!cartIndex || excluded.has(cartIndex)) continue
    const sold = r['统计范围'] ? /^(\d+)\s*\/\s*\d+$/.exec(r['售出/库存'] ?? '')?.[1] : undefined
    const units = count(r['成交件数'] || sold)
    if (sold && r['成交件数'] && units !== count(sold)) excluded.add(cartIndex)
    if (sold && !r['成交件数'] && !notes.includes('销量取本场售出件数，未计库存')) notes.push('销量取本场售出件数，未计库存')
    const salesYuan = yuan(cents(r, '成交金额'))
    const clicks = count(r['商品点击次数'])
    const orders = count(r['成交订单数'])
    if ([units, salesYuan, clicks, orders].every(n => n === undefined)) continue
    const item = { cartIndex, units, salesYuan, clicks, orders }
    if (items.has(cartIndex) && JSON.stringify(items.get(cartIndex)) !== JSON.stringify(item)) excluded.add(cartIndex)
    else items.set(cartIndex, item)
  }
  if (excluded.size) notes.push('商品标识缺失、换品或数据冲突的链接已排除')
  const products = [...items.values()].filter(p => !excluded.has(p.cartIndex)).sort((a, b) => a.cartIndex - b.cartIndex)
  return { products, events: deltas(events, b, excluded, notes) }
}

function combine(a: Identity, b: Identity): Identity {
  const keys = ['shopId', 'awemeId', 'roomId', 'externalSessionId', 'shopName', 'awemeName'] as const
  if (a.startedAt !== b.startedAt || a.endedAt !== b.endedAt || a.timezone !== b.timezone ||
      keys.some(k => a[k] && b[k] && a[k] !== b[k]))
    throw new Error('报表包含不同店铺、账号或场次，请只选同一场的文件。')
  if (!keys.some(k => k.endsWith('Id') && a[k] && a[k] === b[k]) && !(a.shopName && b.shopName && a.awemeName && b.awemeName))
    throw new Error('报表之间没有可交叉核对的共同主体或场次编号。')
  return { ...a, ...b }
}

function sameBinding(b: Binding, v: Identity) {
  return b.roomId === v.roomId && b.shopId === v.shopId && b.awemeId === v.awemeId &&
    b.externalSessionId === v.externalSessionId && b.timezone === v.timezone &&
    b.startedAt === v.startedAt && b.endedAt === v.endedAt
}

function kindOf(r: Row) {
  if ('增量ID' in r || '发生时间' in r || Object.keys(r).some(k => k.includes('增量'))) return 'events'
  if (['商品ID', '商品编号', '链接序号', '商品名称', '商品标题', '商品序号', '商品链接', '售出/库存', 'SKU'].some(k => k in r))
    return 'products'
  return 'summary'
}

async function parse(session: BusinessSession, files: readonly ReportFile[], auto?: Binding) {
  if (!complete(session)) throw new Error('请选择有完整开播和下播时间的历史场次。')
  if (!files.length || files.length > 3 || files.some(f => !Buffer.isBuffer(f.bytes) || !f.bytes.length || f.bytes.length > 8 * MiB) ||
      files.reduce((n, f) => n + f.bytes.length, 0) > 16 * MiB)
    throw new Error('请选择 1 至 3 份非空报表，每份不超过 8 MB，合计不超过 16 MB。')

  let identity: Identity | undefined
  const groups: Record<'summary' | 'products' | 'events', Row[]> = { summary: [], products: [], events: [] }
  for (const file of files) {
    const rows = records(await readReportSheet(file))
    const kind = kindOf(rows[0]!)
    if (kind !== 'summary' && (!('链接序号' in rows[0]!) || !('商品ID' in rows[0]!)))
      throw new Error('商品报表缺少明确的购物车链接序号或商品 ID，不能按行号匹配。')
    for (const r of rows) {
      const current = identityOf(r)
      // 自动读取可从已授权的历史集合中选取完整相符的记录。手选时整份表必须属于一场。
      if (auto && !sameBinding(auto, current)) continue
      identity = identity ? combine(identity, current) : current
      groups[kind].push(r)
    }
  }
  if (!identity) throw new Error('没有与本场店铺、账号、直播间和起止一致的记录。')
  const { id: sessionId, startedAt: from, endedAt: to, binding } = session
  if (identity.endedAt <= from || identity.startedAt >= to || Math.abs(identity.endedAt - to) > 60000 || identity.startedAt > from + 60000)
    throw new Error('报表与所选场次时间不符，请核对直播场次。')
  if (binding && (binding.sessionId !== sessionId || binding.from !== from || binding.to !== to || !sameBinding(binding, identity)))
    throw new Error('报表与本场已确认的店铺、直播间、账号或时间不符。')

  const notes: string[] = []
  const { summary, products, events } = groups
  const row = summary[0]
  if (row && summary.some(r => JSON.stringify(r) !== JSON.stringify(row)))
    throw new Error('同场存在多条不同的经营汇总，不能累加或选择其中一条。')
  const fields = row ? overview(row, notes) : {}
  const detail = links(products, events, identity, notes)
  const data: BusinessData = {
    sessionId, from, to, source: auto ? '本机经营报表' : '抖音直播经营报表', status: 'ok', note: '', ...fields
  }
  if (detail.products.length) data.products = detail.products
  if (detail.events.length) data.events = detail.events.filter(e => e.at >= from && e.at < to)
  if (!data.products && !data.events?.length && !Object.values(fields).some(n => n !== undefined))
    throw new Error(notes[0] ?? '没有可核实的单场指标，请检查成交金额单位、人数及商品明细列。')
  notes.unshift('单场报表原值，金额为元，成交转化按商品点击成交口径')
  if (!row) notes.push('缺少本场经营汇总')
  else {
    const missing = [
      [data.gmvYuan, '成交金额'], [data.orders, '订单数'], [data.averageOrderYuan, '客单价'], [data.viewers, '观看人数'],
      [data.peakOnline, '峰值在线'], [data.averageStaySec, '平均停留'], [data.exposures, '商品曝光'],
      [data.clickRate, '点击率'], [data.conversionRate, '点击成交率']
    ].filter(([v]) => v === undefined).map(([, label]) => label)
    if (missing.length) notes.push('缺列或口径不明的指标有' + missing.join('、'))
  }
  if (!data.products) notes.push('缺少本场链接汇总')
  if (!data.events?.length) notes.push('缺少可去重的分时增量')
  data.note = notes.join('。')
  return { identity, data }
}

/** A 负责系统选文件和预览确认。仅用文件扩展名判断格式，不返回文件名、原始行或无关字段。 */
export async function parseBusinessFiles(session: RecapSession, files: readonly ReportFile[]) {
  return parse(session, files)
}

/** 仅复核固定来源中与独立绑定严格一致的历史行。不扫描下载目录，也不把手选的数据再加一次。 */
export async function readBusiness(session: BusinessSession, userDataDir: string): Promise<BusinessData> {
  const { id: sessionId, startedAt: from, endedAt: to, binding: b } = session
  const gap = (status: 'missing' | 'unavailable', note: string): BusinessData =>
    ({ sessionId, from, to, source: '本机经营报表', status, note })
  if (!complete(session)) return gap('missing', '缺少完整的开播和下播时间')
  if (!b || !id(b.roomId) || !id(b.awemeId) || !id(b.shopId) ||
      [b.externalSessionId, b.accountId, b.advertiserId].some(v => v !== undefined && !id(v)))
    return gap('unavailable', '缺少本场店铺、抖音号或直播间的可信绑定')
  if (b.sessionId !== sessionId || b.from !== from || b.to !== to || b.startedAt !== from || b.endedAt !== to || !zoneName(b.timezone))
    return gap('missing', '绑定场次、时间范围或时区不符')
  const dir = join(userDataDir, 'business')
  const files: ReportFile[] = []
  let total = 0
  try {
    if (!(await lstat(dir)).isDirectory()) return gap('unavailable', '经营报表目录不可用')
    for (const title of ['直播经营', '商品成交', '商品增量']) {
      let found = false
      for (const ext of ['csv', 'xlsx']) {
        const name = title + '.' + ext
        const path = join(dir, name)
        const info = await lstat(path).catch((e: NodeJS.ErrnoException) => {
          if (e.code !== 'ENOENT') throw e
        })
        if (!info) continue
        total += info.size
        if (found || !info.isFile() || !info.size || info.size > 8 * MiB || total > 16 * MiB)
          return gap('unavailable', '报表重复、为空、过大或不是普通文件')
        found = true
        const file = await open(path, 'r')
        try {
          const current = await file.stat()
          const bytes = Buffer.alloc(info.size)
          if (current.dev !== info.dev || current.ino !== info.ino || current.size !== info.size ||
              (await file.read(bytes)).bytesRead !== info.size || (await file.stat()).size !== info.size)
            return gap('unavailable', '报表在读取时发生变化')
          files.push({ name, bytes })
        } finally {
          await file.close()
        }
      }
    }
  } catch {
    return gap('unavailable', '本机未接入可读的经营报表')
  }
  if (!files.length) return gap('unavailable', '本机未接入经营报表')
  try {
    return (await parse(session, files, b)).data
  } catch (err) {
    return gap('missing', err instanceof Error ? err.message : '无法核实本场经营数据')
  }
}
