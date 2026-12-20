import { expect, it } from 'vitest'
import { readSpend, type SpendEvidence } from './spend'

// 合成哨兵总览，账户日汇总、平台展示 ROI、全场 GMV 均故意与下播净结算不同。
const from = Date.parse('2026-01-01T12:00:00.000Z')
const to = from + 3600000
const iso = (ms: number) => new Date(ms).toISOString()
const session = { id: 'local-1', state: 'ended' as const, startedAt: from, endedAt: to }
const binding = {
  sessionId: session.id, from, to, startedAt: from, endedAt: to, timezone: 'Asia/Shanghai',
  shopId: '11', accountId: 'internal', advertiserId: '9007199254740993', roomId: '33', awemeId: '44'
}
const account = {
  id: binding.accountId, advertiserId: binding.advertiserId, authStatus: 'authorized', accessRole: 'operator',
  spendToday: 800, revenue: 2400
}
const room = {
  accountId: account.id, roomId: binding.roomId, awemeId: binding.awemeId, startedAt: iso(from), endedAt: iso(to),
  roomStatus: 'FINISH', isLive: false, metricsAvailable: true, performanceSource: 'net_settlement',
  sourceFreshnessAt: iso(to + 1000), spendToday: 12.5, revenue: 50, roi: 9, gmv: 10000
}
const evidence: SpendEvidence = {
  scope: { shopId: binding.shopId, advertiserId: account.advertiserId },
  overview: { generatedAt: iso(to + 2000), accounts: [account], liveRooms: [room] }
}
const input = { ...session, binding, spendEvidence: evidence }
const read = (data: Parameters<typeof readSpend>[0]) => readSpend(data, '')
type Room = SpendEvidence['overview']['liveRooms'][number]
const withRooms = (...liveRooms: Room[]) =>
  read({ ...input, spendEvidence: { ...evidence, overview: { ...evidence.overview, liveRooms } } })
const noValues = { spendYuan: null, roi: null }

it('只读绑定账户的同场下播净结算，金额为元、ROI 为倍数，不返回任何账户信息', async () => {
  const result = await withRooms({ ...room, accountId: 'other', spendToday: 200 }, room)
  expect(result).toEqual({
    sessionId: session.id, from, to, status: 'ok', source: '千川哨兵', note: expect.stringContaining('净成交额'),
    spendYuan: 12.5, roi: 4
  })
  expect(await read(input)).toEqual(result)
  expect(await read({ ...input, binding: { ...binding, accountId: undefined } })).toEqual(result)
})

it('区分未接入、暂无记录、零消耗、零净成交及缺少同口径分子', async () => {
  expect(await read(session)).toMatchObject({ status: 'unavailable', ...noValues })
  expect(await withRooms()).toMatchObject({ status: 'missing', ...noValues })
  expect(await withRooms({ ...room, spendToday: 0 })).toMatchObject({ status: 'ok', spendYuan: 0, roi: null })
  expect(await withRooms({ ...room, revenue: 0 })).toMatchObject({ status: 'ok', roi: 0 })
  expect(await withRooms({ ...room, revenue: null })).toMatchObject({ status: 'ok', spendYuan: 12.5, roi: null })
})

it('时间相同也须独立核实本地场次、店铺、账户、抖音号、房间与外部场次', async () => {
  expect(await read({ ...input, binding: undefined })).toMatchObject(noValues)
  for (const conflict of [
    { sessionId: 'local-2' }, { from: from + 1 }, { to: to - 1 }, { startedAt: from - 1 }, { endedAt: to + 1 },
    { timezone: 'UTC' }, { shopId: undefined }, { shopId: '12' }, { roomId: '34' }, { awemeId: '45' },
    { advertiserId: '9007199254740992' }, { accountId: 'other' }, { externalSessionId: 'other' },
    { accountId: undefined, advertiserId: undefined }
  ]) expect(await read({ ...input, binding: { ...binding, ...conflict } })).toMatchObject(noValues)
  for (const state of ['live', 'cut'] as const) expect(await read({ ...input, state })).toMatchObject(noValues)
})

it('拒绝授权失效、重复账户、同一内部标识对应两个投放账户', async () => {
  for (const accounts of [[{ ...account, authStatus: 'revoked' }], [account, account], [account, { ...account, advertiserId: '55' }]]) {
    const result = await read({ ...input, spendEvidence: { ...evidence, overview: { ...evidence.overview, accounts } } })
    expect(result).toMatchObject({ status: 'unavailable', ...noValues })
  }
})

it('不拼接重开场次，不累加重复或冲突的结算，不用旧数据或错误口径补数', async () => {
  expect(await withRooms(room, room)).toMatchObject(noValues)
  expect(await withRooms(room, { ...room, spendToday: 5 })).toMatchObject(noValues)
  for (const change of [
    { accountId: 'other' }, { roomId: '34' }, { awemeId: '45' }, { startedAt: iso(from + 1) }, { endedAt: iso(to - 1) },
    { roomStatus: 'LIVING' }, { isLive: true }, { metricsAvailable: false }, { sourceFreshnessAt: null },
    { sourceFreshnessAt: iso(to - 1) }, { sourceFreshnessAt: iso(to + 3000) }, { startedAt: '2026-01-01 20:00:00' },
    { spendToday: null }, { spendToday: -1 }, { spendToday: Infinity }, { spendToday: NaN },
    ...['live_plan_session_delta', 'live_room', 'uni_promotion_room', 'unavailable'].map(performanceSource => ({ performanceSource }))
  ]) expect(await withRooms({ ...room, ...change })).toMatchObject({ status: 'missing', ...noValues })
})

it('北京时间跨日，不能由一条总览证明分日完整', async () => {
  const end = Date.parse('2026-01-01T16:30:00.000Z')
  const result = await read({
    ...input, endedAt: end, binding: { ...binding, to: end, endedAt: end },
    spendEvidence: { ...evidence, overview: { ...evidence.overview, generatedAt: iso(end + 2000),
      liveRooms: [{ ...room, endedAt: iso(end), sourceFreshnessAt: iso(end + 1000) }] } }
  })
  expect(result).toMatchObject({ status: 'missing', note: expect.stringContaining('跨北京'), ...noValues })
})
