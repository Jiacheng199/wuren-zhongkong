import type { RecapSession } from '@shared/recap'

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
