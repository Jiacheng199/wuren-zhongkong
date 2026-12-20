import type { RecapSession } from '@shared/recap'
import type { CellValue, SheetRows } from '../config/products'
import { readSpendFile } from './spendFile'

export interface SpendData {
  sessionId: string
  from: number
  to: number
  status: 'ok' | 'unavailable' | 'missing'
  source: string
  note: string
  spendYuan: number | null
  roi: number | null
}

// 主进程只在调用时合入 spendEvidence，不写入报表。scope 需独立核验，不能从本场 binding 复制。
// overview 取哨兵 GET /api/sentinel/dashboard?view=overview 的字段，不接受店铺备注或账户名作凭证。
export interface SpendEvidence {
  scope: { shopId: string; advertiserId: string; externalSessionId?: string }
  overview: {
    generatedAt: string
    accounts: { id: string; advertiserId: string; authStatus: string; accessRole: string }[]
    liveRooms: {
      accountId: string; roomId: string; awemeId: string
      startedAt: string | null; endedAt: string | null; sourceFreshnessAt: string | null
      roomStatus: string; isLive: boolean; metricsAvailable: boolean; performanceSource: string
      spendToday: number | null; revenue: number | null
    }[]
  }
}

type SpendSession = RecapSession & {
  binding?: {
    sessionId: string; from: number; to: number
    roomId: string; awemeId: string; startedAt: number; endedAt: number; timezone: string
    shopId?: string; accountId?: string; advertiserId?: string; externalSessionId?: string
  }
  spendEvidence?: SpendEvidence
}

const validId = (value: unknown) => typeof value === 'string' && /^[1-9]\d*$/.test(value)
const amount = (value: unknown): value is number =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= Number.MAX_SAFE_INTEGER

// 哨兵按上海时区解析平台时间，再用 toISOString 输出。拒绝无时区和自动纠正的非法日期。
function instant(value: string | null) {
  const ms = typeof value === 'string' ? Date.parse(value) : NaN
  return Number.isFinite(ms) && new Date(ms).toISOString() === value ? ms : NaN
}

// 中文指标名见巨量引擎开放平台 1804363488115850、1844129152007108。
// 直播间维度的消耗和净成交字段与哨兵 live-session-net-settlement.ts 一致。
function fileTime(cell: CellValue) {
  // read-excel-file 的日期是按 UTC 编码的 Excel 墙上时间，国内千川报表使用北京时间。
  if (cell instanceof Date && Number.isFinite(cell.getTime())) return cell.getTime() - 8 * 3600000
  const text = String(cell ?? '').trim()
  if (/^\d{13}$/.test(text)) return Number(text)
  const parts = /^(\d{4})[-/](\d{1,2})[-/](\d{1,2})[ T](\d{1,2}):(\d\d)(?::(\d\d))?(?:\.(\d{1,3}))?(Z|\+08:00)?$/.exec(text)
  if (!parts) return NaN
  const [, y, m, d, h, min, sec = '00', ms = '', zone] = parts
  const clock = [m, d, h].map(n => n!.padStart(2, '0'))
  return instant(`${y}-${clock[0]}-${clock[1]}T${clock[2]}:${min}:${sec}.${ms.padEnd(3, '0')}Z`) - (zone === 'Z' ? 0 : 8 * 3600000)
}

function metric(cell: CellValue) {
  const value = String(cell ?? '').trim()
  if (!value || /^(?:--?|暂无数据)$/.test(value)) return null
  if (!/^(?:\d+|\d{1,3}(?:,\d{3})+)(?:\.\d+)?$/.test(value) || !amount(Number(value.replaceAll(',', '')))) {
    throw new Error('千川消耗、净成交金额或 ROI 格式无效，请核对单位和原始数值。')
  }
  return Number(value.replaceAll(',', ''))
}

export async function parseSpendFiles(session: RecapSession, files: readonly { name: string; bytes: Buffer }[]) {
  if (files.length !== 1) throw new Error('请选择一份千川单场汇总报表。')
  const rows: SheetRows = await readSpendFile(files[0]!)
  if (session.state !== 'ended' || !session.id || !Number.isSafeInteger(session.startedAt) ||
      !Number.isSafeInteger(session.endedAt) || session.endedAt <= session.startedAt) throw new Error('请选择已完整下播的场次。')
  const [head, ...body] = rows.filter(row => row.some(v => String(v ?? '').trim()))
  if (!head || !body.length) throw new Error('千川表缺少表头或本场数据。')
  const headers = head.map(v => String(v ?? '').normalize('NFKC').replace(/\s/g, '').toLowerCase())
  if (headers.includes('') || new Set(headers).size !== headers.length) throw new Error('千川表列名为空或重复。')
  if (headers.some(h => /^(?:日期|时间粒度|统计日期|小时|分时|(?:投放|推广)?计划(?:id|名称)|素材id|商品id|订单id|订单号|stat_datetime|ad_id|material_id|product_id)$/.test(h))) {
    throw new Error('请选择单场直播间汇总，不能使用按日、分时、计划、素材、商品或订单明细。')
  }
  if (body.length !== 1 || body[0]!.length > headers.length) throw new Error('千川表需只有一条本场汇总，请排除重复行、其他场次和合计行。')
  const row = body[0]!
  if (row.some(v => typeof v === 'string' && /^(合计|汇总|总计|全天|全日|全店|全部账户)$/.test(v.trim()))) {
    throw new Error('请排除合计、全日、全店或多账户汇总。')
  }
  function column(...names: string[]) {
    const indices = headers.flatMap((h, i) => names.includes(h) ? [i] : [])
    if (indices.length > 1) throw new Error('同一指标出现多列，无法判定千川报表口径。')
    return indices[0]
  }
  function field(...names: string[]) {
    const index = column(...names)
    return index === undefined ? undefined : row[index]
  }
  function identifier(...names: string[]) {
    const cell = field(...names)
    if (cell == null || cell === '') return
    if (typeof cell !== 'string' && !(typeof cell === 'number' && Number.isSafeInteger(cell) && cell < 1e15)) {
      throw new Error('千川编号可能已丢失精度，请使用保留完整编号的原始导出文件。')
    }
    const id = String(cell).trim()
    if (!validId(id)) throw new Error('千川编号无效，请核对原始报表中的账户和场次编号。')
    return id
  }
  function label(...names: string[]) {
    const v = field(...names)
    if (v == null || v === '') return
    if (typeof v !== 'string' || !v.trim() || v.length > 100 || /[\x00-\x1f\u202a-\u202e\u2066-\u2069]/.test(v)) {
      throw new Error('店铺或抖音号名称无效。')
    }
    return v.trim()
  }
  const scope = field('统计范围', '统计维度', '数据维度')
  if (scope != null && !['本场', '直播间', '直播场次', '场次'].includes(String(scope))) {
    throw new Error('不是单场直播间数据，请勿使用全店或全日汇总。')
  }
  const zone = field('时区', 'timezone')
  if (zone && !['Asia/Shanghai', '北京时间', 'UTC+08:00', '+08:00'].includes(String(zone))) throw new Error('请选择北京时间的千川报表。')
  const startedAt = fileTime(field('开播时间', '直播开始时间', '开播时间(北京时间)', 'start_time'))
  const endedAt = fileTime(field('下播时间', '直播结束时间', '下播时间(北京时间)', 'end_time'))
  if (!(startedAt < endedAt)) throw new Error('缺少有效的开播和下播时间，无法排除全日数据。')
  if (endedAt <= session.startedAt || startedAt >= session.endedAt ||
      Math.abs(endedAt - session.endedAt) > 60000 || startedAt > session.startedAt + 60000) throw new Error('报表与所选直播时间不符。')
  const identity = {
    startedAt, endedAt, timezone: 'Asia/Shanghai',
    shopId: identifier('店铺id', 'shop_id'), shopName: label('店铺名称', '店铺名'),
    advertiserId: identifier('广告主id', '千川账户id', '投放账户id', '账户id', 'advertiser_id'),
    awemeId: identifier('抖音号id', 'aweme_id'), awemeName: label('抖音号名称', '抖音昵称', '抖音号昵称', 'aweme_name') ?? label('抖音号'),
    roomId: identifier('直播间id', 'room_id'), externalSessionId: identifier('场次id', '直播场次id')
  }
  if (!identity.shopId && !identity.shopName && !identity.awemeId && !identity.awemeName) throw new Error('缺少店铺或抖音号，无法核实投放归属。')
  if (!identity.roomId && !identity.externalSessionId && !identity.shopId && !identity.awemeId && !(identity.shopName && identity.awemeName)) {
    throw new Error('请提供含直播间编号、场次编号或可交叉核对主体的报表。')
  }
  const yuan = (...names: string[]) => names.flatMap(n => [n, n + '(元)'])
  const cost = column(...yuan('整体消耗', '千川消耗', '千川整体消耗', '巨量千川消耗'), 'stat_cost_for_roi2')
  if (cost === undefined) throw new Error('缺少千川消耗或全域整体消耗列，请选择千川直播间投放报表。')
  const spendYuan = metric(row[cost])
  if (spendYuan === null) throw new Error('本场消耗为空，不能按零消耗处理。')
  if (headers[cost]!.startsWith('整体') && !identity.advertiserId && !identity.awemeId && !identity.awemeName) {
    throw new Error('仅有整体消耗，缺少可核实千川来源的投放账户或抖音号。')
  }
  const net = column(...yuan('净成交金额', '千川净成交金额'), 'total_order_settle_amount_for_roi2_1h')
  const reported = metric(field('净成交roi', '千川净成交roi', 'total_prepay_and_pay_settle_roi2_1h'))
  // 综合经营表的普通净成交金额可能含全场自然成交，不与千川消耗相除。
  const attributed = net !== undefined && (headers[net]!.startsWith('千川') || headers[net]!.startsWith('total_') ||
    ((headers[cost]!.startsWith('整体') || headers[cost] === 'stat_cost_for_roi2') && reported !== null))
  const revenue = attributed ? metric(row[net]) : null
  const roi = revenue !== null && spendYuan > 0 ? revenue / spendYuan : null
  if ((spendYuan === 0 && reported) || (roi !== null && !amount(roi)) ||
      (roi !== null && reported !== null && Math.abs(roi - reported) > 0.005001)) {
    throw new Error('净成交 ROI 与金额、消耗不一致，请核对归因口径。')
  }
  const note = spendYuan === 0 ? '本场零消耗，不计算 ROI' : roi === null
    ? '仅有可核实的消耗，缺同口径投放净成交金额，不用全场成交推算 ROI'
    : '净成交 ROI 为本场千川净成交金额 ÷ 同口径消耗'
  const data: SpendData = { sessionId: session.id, from: session.startedAt, to: session.endedAt,
    status: 'ok', source: '千川投放报表', note: note + '。按北京时间核对开播与下播。', spendYuan, roi }
  return { identity, data }
}

/** 本机没有授权快照目录，不从 userData 的浏览器缓存或自行放入的文件推断授权。 */
export async function readSpend(session: SpendSession, _userDataDir: string): Promise<SpendData> {
  const { id: sessionId, startedAt: from, endedAt: to } = session
  const base = { sessionId, from, to, source: '千川哨兵', spendYuan: null, roi: null }
  const missing = (note: string): SpendData => ({ ...base, status: 'missing', note })
  const unavailable = (note: string): SpendData => ({ ...base, status: 'unavailable', note })
  if (session.state !== 'ended' || !sessionId || !Number.isSafeInteger(from) || !Number.isSafeInteger(to) || from <= 0 || to <= from) {
    return missing('没有完整的开播和下播时间')
  }
  const { binding: b, spendEvidence } = session
  if (!spendEvidence) return unavailable('未接入已授权的店铺与直播场次数据')

  try {
    const { scope, overview } = spendEvidence
    if (!b || b.sessionId !== sessionId || b.from !== from || b.to !== to ||
        b.startedAt !== from || b.endedAt !== to || b.timezone !== 'Asia/Shanghai') {
      return missing('本场与千川完整结算区间不一致或缺少北京时间绑定')
    }
    if (![b.shopId, b.awemeId, b.roomId].every(validId) || (!b.accountId && !b.advertiserId)) {
      return missing('无法核实本场的店铺、投放账户、抖音号和直播间')
    }
    if (scope?.shopId !== b.shopId || !validId(scope.advertiserId) ||
        (b.advertiserId !== undefined && scope.advertiserId !== b.advertiserId)) {
      return unavailable('本场店铺与投放账户不在已核验的授权范围内')
    }
    if (b.externalSessionId !== undefined && (!b.externalSessionId || b.externalSessionId !== scope.externalSessionId)) {
      return missing('外部场次编号未核实')
    }
    if (!Array.isArray(overview?.accounts) || !Array.isArray(overview.liveRooms)) return missing('缺少账户或直播间明细')
    const accounts = overview.accounts.filter(a => a.advertiserId === scope.advertiserId)
    const account = accounts[0]
    if (accounts.length !== 1 || typeof account?.id !== 'string' || !account.id || account.authStatus !== 'authorized' ||
        (b.accountId !== undefined && b.accountId !== account.id) ||
        !['owner', 'operator'].includes(account.accessRole) || overview.accounts.some(a => a.id === account.id && a !== account)) {
      return unavailable('无法确认唯一的已授权投放账户')
    }

    // 哨兵的 accountId 是内部账户标识。先关联 advertiserId，再核实房间、抖音号和完整区间。
    const rooms = overview.liveRooms.filter(r => r.accountId === account.id && r.roomId === b.roomId &&
      r.awemeId === b.awemeId && instant(r.startedAt) === from && instant(r.endedAt) === to)
    const room = rooms[0]
    if (!room) return missing('暂无同一投放账户、抖音号、直播间和完整起止时间的记录')
    if (rooms.length !== 1) return missing('同场记录重复，未累加')
    // 净结算按日分页。总览不含明细日期，无法排除跨日漏页。
    const shanghaiDay = (ms: number) => Math.floor((ms + 8 * 3600000) / 86400000)
    if (shanghaiDay(from) !== shanghaiDay(to)) return missing('跨北京时间零点，缺少完整分日结算明细')
    const observed = instant(room.sourceFreshnessAt)
    if (room.roomStatus !== 'FINISH' || room.isLive !== false || room.metricsAvailable !== true ||
        room.performanceSource !== 'net_settlement' || !(observed >= to && observed <= instant(overview.generatedAt))) {
      return missing('暂无覆盖本场的下播净结算，未采用日汇总、支付数据或计划估算')
    }

    // 仅 net_settlement 的房间 spendToday 对应本场 stat_cost_for_roi2，单位元。
    const spendYuan = room.spendToday
    if (!amount(spendYuan)) return missing('本场净结算未提供有效消耗')
    const ratio = spendYuan > 0 && amount(room.revenue) ? room.revenue / spendYuan : null
    const roi = amount(ratio) ? ratio : null
    const note = spendYuan === 0 ? '零消耗，不计算 ROI'
      : roi === null ? '缺少有效的同口径投放净成交额，无法计算 ROI'
      : 'ROI 为千川全域直播间 1 小时净成交额 ÷ 同场投放消耗'
    return { ...base, status: 'ok', spendYuan, roi, note: '仅本场绑定的单个投放账户，' + note }
  } catch {
    return unavailable('无法读取已授权的千川场次数据')
  }
}
