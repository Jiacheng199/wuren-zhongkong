import { describe, expect, it } from 'vitest'
import { selectLiveRoi } from './liveRoi'

const now = Date.UTC(2027, 0, 1, 12)
const at = (age = 0) => new Date(now - age).toISOString()
const roomId = '1'.repeat(19)
const room = {
  roomId, isLive: true, roomStatus: 'LIVING', endedAt: null, metricsAvailable: true,
  observedAt: at(), sourceFreshnessAt: at(), statusObservedAt: at(),
  performanceSource: 'live_room', spendToday: 12.5, marketingRevenue: 50, revenue: 500, roi: 100
}
const snapshot = (...liveRooms: unknown[]) => ({ generatedAt: at(), liveRooms })
const select = (patch: Record<string, unknown>) => selectLiveRoi(snapshot({ ...room, ...patch }), roomId, now)

describe('selectLiveRoi', () => {
  it('只用当前场次的营销成交和消耗重算 ROI，结果不含场次和其他字段', () => {
    const other = { ...room, roomId: '2'.repeat(19), spendToday: 100 }
    expect(selectLiveRoi(snapshot(null, other, room), roomId, now)).toStrictEqual({
      status: 'data', observedAt: now, spend: 12.5, basis: 'marketing', amount: 50, roi: 4
    })
  })

  it('营销成交为空时只允许全域分场的支付成交，不取含自然成交的总额', () => {
    expect(select({ marketingRevenue: null })).toStrictEqual({ status: 'data', observedAt: now, spend: 12.5 })
    expect(select({ performanceSource: 'uni_promotion_room', marketingRevenue: undefined })).toMatchObject({
      status: 'data', basis: 'payment', amount: 500, roi: 40
    })
    expect(select({ performanceSource: 'uni_promotion_room', marketingRevenue: null })).toStrictEqual({
      status: 'data', observedAt: now, spend: 12.5, basis: 'payment', amount: 500, roi: 40
    })
  })

  it('零成交不换口径，零消耗不计算 ROI', () => {
    expect(select({ performanceSource: 'uni_promotion_room', marketingRevenue: 0 })).toStrictEqual({
      status: 'data', observedAt: now, spend: 12.5, basis: 'marketing', amount: 0, roi: 0
    })
    expect(select({ spendToday: 0 })).toStrictEqual({
      status: 'data', observedAt: now, spend: 0, basis: 'marketing', amount: 50
    })
    expect(select({ spendToday: 0, marketingRevenue: 0 })).toStrictEqual({
      status: 'data', observedAt: now, spend: 0, basis: 'marketing', amount: 0
    })
  })

  it('不把无权限、空快照或缺失场次当作零消耗', () => {
    const numericId = snapshot({ ...room, roomId: Number(roomId) })
    for (const payload of [null, { error: 'forbidden' }, { liveRooms: {} }, snapshot(), numericId]) {
      expect(selectLiveRoi(payload, roomId, now)).toStrictEqual({ status: 'missing' })
    }
    expect(select({ metricsAvailable: false, spendToday: 0, marketingRevenue: 0 })).toStrictEqual({ status: 'missing' })
  })

  it('只接受完整场次号，重复匹配不挑一条展示', () => {
    for (const id of ['', '1'.repeat(14), '1'.repeat(21), 'x'.repeat(19)]) {
      expect(selectLiveRoi(snapshot({ ...room, roomId: id }), id, now)).toStrictEqual({ status: 'waiting' })
    }
    expect(selectLiveRoi(snapshot(room, { ...room, spendToday: 0 }), roomId, now)).toStrictEqual({ status: 'ambiguous' })
    expect(selectLiveRoi(snapshot({ ...room, isLive: false }, room), roomId, now)).toStrictEqual({ status: 'ambiguous' })
  })

  it('拒绝已结束、非在播、无数据、净结算和计划推算的记录', () => {
    for (const patch of [
      { endedAt: at() }, { isLive: false }, { roomStatus: 'ENDED' }, { performanceSource: 'unavailable' },
      { performanceSource: 'net_settlement' }, { performanceSource: 'live_plan_session_delta' }
    ]) expect(select(patch)).toStrictEqual({ status: 'missing' })
  })

  it('拒绝格式错误或负数金额，不能因此改用支付成交', () => {
    const promotion = { performanceSource: 'uni_promotion_room' }
    expect(select({ spendToday: undefined })).toEqual({ status: 'missing' })
    expect(select({ ...promotion, marketingRevenue: null, revenue: undefined })).toEqual({ status: 'missing' })
    for (const bad of [-1, NaN, Infinity, '0', false]) {
      expect(select({ spendToday: bad })).toStrictEqual({ status: 'missing' })
      expect(select({ ...promotion, marketingRevenue: bad })).toStrictEqual({ status: 'missing' })
      expect(select({ ...promotion, marketingRevenue: null, revenue: bad })).toStrictEqual({ status: 'missing' })
    }
  })

  it('任一时间满三分钟、格式错误或比本机快超过 30 秒，均不返回金额', () => {
    for (const bad of [at(180_000), at(-30_001), 'bad', now, '2027-01-01 12:00:00 GMT']) {
      expect(selectLiveRoi({ ...snapshot(room), generatedAt: bad }, roomId, now)).toStrictEqual({ status: 'stale' })
      for (const key of ['observedAt', 'sourceFreshnessAt', 'statusObservedAt']) {
        expect(select({ [key]: bad })).toStrictEqual({ status: 'stale' })
      }
    }
    expect(select({ sourceFreshnessAt: at(179_999) })).toMatchObject({ status: 'data', observedAt: now - 179_999 })
  })

  it('容许服务端快 30 秒，按本机时间起算，不延长有效期', () => {
    const ahead = at(-30_000)
    const payload = {
      generatedAt: ahead,
      liveRooms: [{ ...room, observedAt: ahead, sourceFreshnessAt: ahead, statusObservedAt: '2027-01-01T20:00:30+08:00' }]
    }
    expect(selectLiveRoi(payload, roomId, now)).toMatchObject({ status: 'data', observedAt: now })
  })

  it('不接受会被自动顺延到下个月的日期', () => {
    const march = Date.UTC(2027, 2, 2, 12)
    const time = new Date(march).toISOString()
    const payload = {
      generatedAt: '2027-02-30T12:00:00Z',
      liveRooms: [{ ...room, observedAt: time, sourceFreshnessAt: time, statusObservedAt: time }]
    }
    expect(selectLiveRoi(payload, roomId, march)).toStrictEqual({ status: 'stale' })
  })

  it('旧快照缺少状态时间且来源时间为 null 时，沿用采集时间', () => {
    expect(select({ observedAt: at(1000), sourceFreshnessAt: null, statusObservedAt: undefined }))
      .toMatchObject({ status: 'data', observedAt: now - 1000 })
  })
})
