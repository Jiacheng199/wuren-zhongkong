import { ROI_FRESH_MS, type LiveRoiView } from '@shared/liveRoi'

const CLOCK_SKEW_MS = 30_000
const ISO_TIME = /^\d{4}-\d{2}-\d{2}T(?:[01]\d|2[0-3]):\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isMoney(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
}

function timestamp(value: unknown): number {
  if (typeof value !== 'string' || !ISO_TIME.test(value)) return NaN
  // Date.parse 会把 2 月 30 日顺延到 3 月。
  if (new Date(value.slice(0, 10)).getUTCDate() !== Number(value.slice(8, 10))) return NaN
  return Date.parse(value)
}

export function selectLiveRoi(payload: unknown, roomId: string, now: number): LiveRoiView {
  if (typeof roomId !== 'string' || !/^\d{15,20}$/.test(roomId)) return { status: 'waiting' }
  if (!isRecord(payload) || !Array.isArray(payload.liveRooms)) return { status: 'missing' }

  let room: Record<string, unknown> | undefined
  for (const row of payload.liveRooms) {
    if (!isRecord(row) || row.roomId !== roomId) continue
    if (room) return { status: 'ambiguous' }
    room = row
  }
  if (!room || room.isLive !== true || room.roomStatus !== 'LIVING' || room.endedAt !== null) return { status: 'missing' }
  const { performanceSource, spendToday: spend, marketingRevenue } = room
  if (performanceSource !== 'live_room' && performanceSource !== 'uni_promotion_room') return { status: 'missing' }
  if (room.metricsAvailable !== true || !isMoney(spend)) return { status: 'missing' }

  // 按最早的时间失效，避免新快照延长旧场次状态或旧消耗的有效期。
  const observedAt = timestamp(room.observedAt)
  const times = [
    timestamp(payload.generatedAt),
    observedAt,
    room.sourceFreshnessAt === null ? observedAt : timestamp(room.sourceFreshnessAt),
    room.statusObservedAt === undefined ? observedAt : timestamp(room.statusObservedAt)
  ]
  if (!times.every(at => at <= now + CLOCK_SKEW_MS && now - at < ROI_FRESH_MS)) return { status: 'stale' }
  const data = { status: 'data', observedAt: Math.min(now, ...times), spend } as const

  // live_room 的 revenue 含自然成交，只有全域分场的支付成交能作备选。
  if (marketingRevenue == null && performanceSource === 'live_room') return data
  const amount = marketingRevenue ?? room.revenue
  if (!isMoney(amount)) return { status: 'missing' }
  const basis = marketingRevenue == null ? 'payment' : 'marketing'
  const roi = spend > 0 ? amount / spend : undefined
  return { ...data, basis, amount, ...(roi !== undefined && Number.isFinite(roi) && { roi }) }
}
