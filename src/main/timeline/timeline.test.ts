import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ActionRecord, ActionRequest, ActionStatus, Alert, EngineState, SessionConfig, TimelineRule, UpcomingItem } from '@shared/types'
import { defaultConfig } from '../config/sanitize'
import { createTimeline } from './index'
import { buildRequest, MINUTE, timedDueTimes } from './schedule'

const T0 = Date.UTC(2026, 11, 13, 12, 0, 0)

function fakeEngine(patch: Partial<EngineState> = {}) {
  const state: EngineState = {
    mode: 'running',
    levels: { F1: 'confirm', F2: 'hint', F3: 'confirm' },
    upcoming: [],
    pending: [],
    recent: [],
    alerts: [],
    mic: { ok: true, level: 0, speaking: false },
    ...patch
  }
  const submitted: ActionRequest[] = []
  const records: ActionRecord[] = []
  const alerts: Omit<Alert, 'id' | 'at'>[] = []
  const upcomingCalls: UpcomingItem[][] = []
  const listeners = new Set<(s: EngineState) => void>()
  const waiting = (st: ActionStatus): boolean => st === 'pendingConfirm' || st === 'countdown'
  const sync = (): void => {
    state.pending = records.filter((r) => waiting(r.status))
    state.recent = records.filter((r) => !waiting(r.status)).slice(-20).reverse()
    listeners.forEach((l) => l(state))
  }
  const engine = {
    state,
    submitted,
    records,
    alerts,
    upcomingCalls,
    /** 下一次 submit 给的状态；默认按档位：提示档 hinted，确认档 pendingConfirm */
    nextStatus: undefined as ActionStatus | undefined,
    getState: () => state,
    subscribe(l: (s: EngineState) => void) {
      listeners.add(l)
      return () => listeners.delete(l)
    },
    submit(req: ActionRequest): ActionRecord {
      submitted.push(req)
      const status = engine.nextStatus ?? (req.level === 'hint' ? 'hinted' : 'pendingConfirm')
      const rec: ActionRecord = { ...req, id: `a${submitted.length}`, createdAt: Date.now(), status, statusAt: Date.now() }
      records.push(rec)
      sync()
      return rec
    },
    /** 模拟引擎把某条记录改成新状态（确认后执行成功、被取消……） */
    setStatus(id: string, status: ActionStatus) {
      const r = records.find((x) => x.id === id)!
      r.status = status
      r.statusAt = Date.now()
      sync()
    },
    setUpcoming(items: UpcomingItem[]) {
      // 和真引擎一样：保留已跳过的标记
      const skipped = new Set(state.upcoming.filter((u) => u.skipped).map((u) => u.id))
      state.upcoming = items.map((u) => (skipped.has(u.id) ? { ...u, skipped: true } : u))
      upcomingCalls.push(state.upcoming)
    },
    raiseAlert(a: Omit<Alert, 'id' | 'at'>) {
      alerts.push(a)
    },
    skip(id: string) {
      state.upcoming = state.upcoming.map((u) => (u.id === id ? { ...u, skipped: true } : u))
    }
  }
  return engine
}

const rule = (id: string, trigger: TimelineRule['trigger'], action: TimelineRule['action'], name = id): TimelineRule => ({ id, name, enabled: true, trigger, action })

function makeConfig(timeline: TimelineRule[]): SessionConfig {
  return {
    ...defaultConfig(),
    products: [
      { id: 'p1', cartIndex: 1, title: '冬季小白鞋', shortName: '小白鞋', aliases: [], price: 199, stock: 300, priceMin: 89, priceMax: 259, flashPrice: 99, flashStock: 50 },
      { id: 'p3', cartIndex: 3, title: '保温杯', aliases: [], price: 89 }
    ],
    timeline
  }
}

beforeEach(() => {
  vi.useFakeTimers()
  vi.setSystemTime(T0)
})
afterEach(() => vi.useRealTimers())

function setup(timeline: TimelineRule[], patch: Partial<EngineState> = {}, extra: Record<string, number> = {}) {
  const engine = fakeEngine(patch)
  let config = makeConfig(timeline)
  const tl = createTimeline({ engine, getConfig: () => config, now: () => Date.now(), ...extra })
  return { engine, tl, setConfig: (c: SessionConfig) => (config = c) }
}

describe('timedDueTimes', () => {
  it('第 N 分钟、每隔 N 分钟', () => {
    expect(timedDueTimes({ type: 'atMinute', minute: 10 }, 0, 0, 60 * MINUTE)).toEqual([10 * MINUTE])
    expect(timedDueTimes({ type: 'everyMinutes', minutes: 15 }, 0, 0, 60 * MINUTE)).toEqual([15, 30, 45, 60].map((m) => m * MINUTE))
    expect(timedDueTimes({ type: 'everyMinutes', minutes: 10, startMinute: 0 }, 0, 25 * MINUTE, 40 * MINUTE)).toEqual([30, 40].map((m) => m * MINUTE))
    expect(timedDueTimes({ type: 'onlineAbove', count: 100 }, 0, 0, 60 * MINUTE)).toEqual([])
  })
})

describe('buildRequest', () => {
  const cfg = makeConfig([])
  const levels = { F1: 'confirm', F2: 'hint', F3: 'off' } as const
  it('秒杀：档位取 F1，价格取商品表，说明给人看', () => {
    const r = buildRequest(rule('r', { type: 'atMinute', minute: 10 }, { kind: 'flashStart', productId: 'p1', durationMinutes: 5 }, '十分钟秒杀'), 'main', cfg, levels)
    expect(r).toEqual({
      ok: true,
      request: {
        kind: 'flashStart',
        feature: 'F1',
        level: 'confirm',
        reason: { type: 'timeline', ruleId: 'r', ruleName: '十分钟秒杀' },
        productId: 'p1',
        cartIndex: 1,
        toPrice: 99,
        fromPrice: 199,
        toStock: 50,
        summary: '1 号小白鞋 开始秒杀：199 → 99 元，库存 50，持续 5 分钟（开播第 10 分钟）'
      }
    })
    const end = buildRequest(rule('r', { type: 'atMinute', minute: 10 }, { kind: 'flashStart', productId: 'p1' }, '十分钟秒杀'), 'end', cfg, levels)
    expect(end.ok && end.request).toMatchObject({ kind: 'flashEnd', toPrice: 199, fromPrice: 99, toStock: 300, summary: '1 号小白鞋 结束秒杀：恢复原价 99 → 199 元，库存恢复 300（「十分钟秒杀」到时间）' })
  })
  it('功能关掉时安静跳过；配错时说明原因', () => {
    expect(buildRequest(rule('r', { type: 'atMinute', minute: 1 }, { kind: 'grantLuckyBag', targetName: '福袋' }), 'main', cfg, levels)).toMatchObject({ ok: false, skip: true })
    expect(buildRequest(rule('r', { type: 'atMinute', minute: 1 }, { kind: 'flashStart', productId: 'p3' }), 'main', cfg, levels)).toEqual({ ok: false, skip: false, why: '3 号保温杯 没有秒杀价' })
    expect(buildRequest(rule('r', { type: 'atMinute', minute: 1 }, { kind: 'explain', productId: 'nope' }), 'main', cfg, levels)).toEqual({ ok: false, skip: false, why: '商品表里没有商品 nope' })
    expect(buildRequest(rule('r', { type: 'atMinute', minute: 1 }, { kind: 'grantCoupon' }), 'main', { ...cfg }, { ...levels, F3: 'hint' })).toMatchObject({ ok: false, why: '没填要发的优惠券名称' })
  })
  it('提词屏提醒不看档位', () => {
    const r = buildRequest(rule('r', { type: 'onlineAbove', count: 500 }, { kind: 'prompterNotice', notice: '欢迎新进来的朋友' }), 'main', cfg, levels)
    expect(r.ok && r.request).toMatchObject({ feature: 'F4', level: 'hint', summary: '提醒主播：欢迎新进来的朋友（在线人数超过 500）' })
  })
})

describe('createTimeline', () => {
  it('没开播什么都不做；开播后按开播时间到点提交', () => {
    const { engine, tl } = setup([rule('bag', { type: 'atMinute', minute: 10 }, { kind: 'grantLuckyBag', targetName: '整点福袋' })])
    tl.start()
    vi.advanceTimersByTime(20 * MINUTE)
    expect(engine.submitted).toEqual([])

    engine.state.liveStartedAt = Date.now()
    vi.advanceTimersByTime(10 * MINUTE - 1000)
    expect(engine.submitted).toEqual([])
    vi.advanceTimersByTime(1000)
    expect(engine.submitted).toHaveLength(1)
    expect(engine.submitted[0]).toMatchObject({ kind: 'grantLuckyBag', feature: 'F3', level: 'confirm', targetName: '整点福袋', reason: { type: 'timeline', ruleId: 'bag' } })
    vi.advanceTimersByTime(30 * MINUTE)
    expect(engine.submitted).toHaveLength(1)
    tl.stop()
  })

  it('每隔 N 分钟：每次到点提交一次，不重复', () => {
    const { engine, tl } = setup([rule('c', { type: 'everyMinutes', minutes: 5 }, { kind: 'grantCoupon', targetName: '满199减20' })], { liveStartedAt: T0 })
    tl.start()
    vi.advanceTimersByTime(21 * MINUTE)
    expect(engine.submitted.map((r) => r.summary)).toEqual(Array(4).fill('发放优惠券「满199减20」（每 5 分钟）'))
    tl.stop()
  })

  it('软件晚启动：早就错过的不补，刚错过 1 分钟以内的补上', () => {
    const { engine, tl } = setup(
      [
        rule('old', { type: 'atMinute', minute: 5 }, { kind: 'grantLuckyBag', targetName: 'A' }),
        rule('just', { type: 'atMinute', minute: 30 }, { kind: 'grantLuckyBag', targetName: 'B' })
      ],
      { liveStartedAt: T0 - 30 * MINUTE - 20_000 }
    )
    tl.start()
    expect(engine.submitted.map((r) => r.targetName)).toEqual(['B'])
    tl.stop()
  })

  it('把未来 5 分钟要做的事交给引擎；被跳过的不提交', () => {
    const { engine, tl } = setup(
      [
        rule('a', { type: 'atMinute', minute: 3 }, { kind: 'grantLuckyBag', targetName: '三分钟福袋' }),
        rule('b', { type: 'atMinute', minute: 4 }, { kind: 'prompterNotice', notice: '准备上秒杀' }),
        rule('far', { type: 'atMinute', minute: 30 }, { kind: 'grantLuckyBag', targetName: '远的' })
      ],
      { liveStartedAt: T0 }
    )
    tl.start()
    expect(engine.state.upcoming.map((u) => [u.ruleId, u.dueAt - T0, u.summary])).toEqual([
      ['a', 3 * MINUTE, '发放福袋「三分钟福袋」（开播第 3 分钟）'],
      ['b', 4 * MINUTE, '提醒主播：准备上秒杀（开播第 4 分钟）']
    ])
    engine.skip(engine.state.upcoming[0]!.id)
    vi.advanceTimersByTime(5 * MINUTE)
    expect(engine.submitted.map((r) => r.kind)).toEqual(['prompterNotice'])
    expect(engine.state.upcoming).toEqual([])
    // 只有列表变化时才通知引擎，不是每秒都发
    expect(engine.upcomingCalls.length).toBeLessThan(6)
    tl.stop()
  })

  it('在线人数超过 N：要连续 30 秒才触发，阈值附近来回跳不重复触发', () => {
    const { engine, tl } = setup([rule('o', { type: 'onlineAbove', count: 500 }, { kind: 'grantLuckyBag', targetName: '人气福袋' })], { liveStartedAt: T0, onlineCount: 100 })
    tl.start()
    engine.state.onlineCount = 520
    vi.advanceTimersByTime(10_000)
    engine.state.onlineCount = 490 // 掉下来，计时重来
    vi.advanceTimersByTime(1000)
    engine.state.onlineCount = 510
    vi.advanceTimersByTime(29_000)
    expect(engine.submitted).toEqual([])
    vi.advanceTimersByTime(2000) // 每秒看一次，从第一次看到超过算起满 30 秒
    expect(engine.submitted).toHaveLength(1)
    expect(engine.submitted[0]!.summary).toBe('发放福袋「人气福袋」（在线人数超过 500）')

    // 在 480–520 之间来回跳：没跌破 450（90%），不再触发
    for (let i = 0; i < 20; i++) {
      engine.state.onlineCount = i % 2 ? 480 : 520
      vi.advanceTimersByTime(40_000)
    }
    expect(engine.submitted).toHaveLength(1)

    // 跌破 450 再涨回去，可以再触发
    engine.state.onlineCount = 400
    vi.advanceTimersByTime(1000)
    engine.state.onlineCount = 600
    vi.advanceTimersByTime(31_000)
    expect(engine.submitted).toHaveLength(2)
    tl.stop()
  })

  it('讲到某个商品：切换过去时触发一次；开始看时已经在讲的不算', () => {
    const { engine, tl } = setup([rule('e', { type: 'onProduct', productId: 'p3' }, { kind: 'prompterNotice', notice: '提醒保温杯赠品' })], {
      liveStartedAt: T0,
      currentExplain: { cartIndex: 3 }
    })
    tl.start()
    vi.advanceTimersByTime(5000)
    expect(engine.submitted).toEqual([])
    engine.state.currentExplain = { cartIndex: 1, productId: 'p1' }
    vi.advanceTimersByTime(1000)
    engine.state.currentExplain = { cartIndex: 3 }
    vi.advanceTimersByTime(5000)
    expect(engine.submitted.map((r) => r.summary)).toEqual(['提醒主播：提醒保温杯赠品（讲到 3 号保温杯）'])
    tl.stop()
  })

  it('规则配错：告警，不提交；功能关闭：安静跳过；停用的规则不管', () => {
    const { engine, tl } = setup(
      [
        rule('bad', { type: 'atMinute', minute: 1 }, { kind: 'explain', productId: 'gone' }, '讲解已下架商品'),
        rule('off', { type: 'atMinute', minute: 1 }, { kind: 'flashStart', productId: 'p1' }),
        { ...rule('dis', { type: 'atMinute', minute: 1 }, { kind: 'grantLuckyBag', targetName: 'x' }), enabled: false }
      ],
      { liveStartedAt: T0, levels: { F1: 'off', F2: 'hint', F3: 'hint' } }
    )
    tl.start()
    vi.advanceTimersByTime(2 * MINUTE)
    expect(engine.submitted).toEqual([])
    expect(engine.alerts).toEqual([{ code: 'other', feature: 'F0', key: 'bad', message: '直播脚本「讲解已下架商品」没执行：商品表里没有商品 gone' }])
    tl.stop()
  })

  it('秒杀：确认并执行成功后，从成功那一刻算持续时间，到时间恢复原价和库存', () => {
    const { engine, tl } = setup([rule('f', { type: 'atMinute', minute: 2 }, { kind: 'flashStart', productId: 'p1', durationMinutes: 2 })], { liveStartedAt: T0 })
    tl.start()
    // 开始还没到点时，“即将执行”里能看到开始和预计的结束
    expect(engine.state.upcoming.map((u) => [u.id, u.dueAt - T0])).toEqual([
      ['f@0', 2 * MINUTE],
      ['f@0#end', 4 * MINUTE]
    ])
    vi.advanceTimersByTime(2 * MINUTE)
    expect(engine.submitted.map((r) => [r.kind, r.toPrice, r.toStock])).toEqual([['flashStart', 99, 50]])
    // 等确认期间不显示恢复，也不安排恢复
    vi.advanceTimersByTime(1000)
    expect(engine.state.upcoming).toEqual([])
    vi.advanceTimersByTime(29_000)
    engine.setStatus('a1', 'succeeded') // 开始后 30 秒才确认执行成功
    vi.advanceTimersByTime(1000)
    expect(engine.state.upcoming.map((u) => [u.id, u.dueAt - T0])).toEqual([['f@0#end', 4 * MINUTE + 30_000]])
    vi.advanceTimersByTime(2 * MINUTE - 2000)
    expect(engine.submitted).toHaveLength(1)
    vi.advanceTimersByTime(2000)
    expect(engine.submitted.map((r) => [r.kind, r.toPrice, r.toStock])).toEqual([
      ['flashStart', 99, 50],
      ['flashEnd', 199, 300]
    ])
    tl.stop()
  })

  it('秒杀开始被拦下、被取消、过期没人确认、执行失败：都不恢复原价，“即将执行”里也不显示', () => {
    for (const how of ['blocked-now', 'cancelled', 'expired', 'failed'] as const) {
      const { engine, tl } = setup([rule('f', { type: 'atMinute', minute: 1 }, { kind: 'flashStart', productId: 'p1', durationMinutes: 2 })], { liveStartedAt: Date.now() })
      tl.start()
      if (how === 'blocked-now') engine.nextStatus = 'blocked'
      vi.advanceTimersByTime(MINUTE)
      expect(engine.submitted).toHaveLength(1)
      if (how !== 'blocked-now') {
        vi.advanceTimersByTime(5000)
        engine.setStatus('a1', how)
      }
      for (let i = 0; i < 10 * 60; i++) {
        vi.advanceTimersByTime(1000)
        expect(engine.state.upcoming.filter((u) => u.id.endsWith('#end'))).toEqual([])
      }
      expect(engine.submitted.map((r) => r.kind)).toEqual(['flashStart'])
      tl.stop()
    }
  })

  it('秒杀开始一直没有结果（引擎没回音）：等 10 分钟后放弃，不恢复', () => {
    const { engine, tl } = setup([rule('f', { type: 'atMinute', minute: 1 }, { kind: 'flashStart', productId: 'p1', durationMinutes: 2 })], { liveStartedAt: T0 })
    tl.start()
    vi.advanceTimersByTime(MINUTE)
    vi.advanceTimersByTime(11 * MINUTE)
    engine.setStatus('a1', 'succeeded') // 太晚了，不认
    vi.advanceTimersByTime(5 * MINUTE)
    expect(engine.submitted.map((r) => r.kind)).toEqual(['flashStart'])
    tl.stop()
  })

  it('提示档的秒杀：开始只提醒，到时间同样提醒恢复原价', () => {
    const { engine, tl } = setup([rule('f', { type: 'atMinute', minute: 1 }, { kind: 'flashStart', productId: 'p1', durationMinutes: 2 })], {
      liveStartedAt: T0,
      levels: { F1: 'hint', F2: 'hint', F3: 'hint' }
    })
    tl.start()
    vi.advanceTimersByTime(3 * MINUTE)
    expect(engine.submitted.map((r) => [r.kind, r.level])).toEqual([
      ['flashStart', 'hint'],
      ['flashEnd', 'hint']
    ])
    tl.stop()
  })

  it('秒杀开始被跳过，结束也不做', () => {
    const { engine, tl } = setup([rule('f', { type: 'atMinute', minute: 2 }, { kind: 'flashStart', productId: 'p1', durationMinutes: 2 })], { liveStartedAt: T0 })
    tl.start()
    engine.skip('f@0')
    vi.advanceTimersByTime(10 * MINUTE)
    expect(engine.submitted).toEqual([])
    tl.stop()
  })

  it('秒杀成功后跳过“恢复原价”：不提交恢复', () => {
    const { engine, tl } = setup([rule('f', { type: 'atMinute', minute: 1 }, { kind: 'flashStart', productId: 'p1', durationMinutes: 2 })], { liveStartedAt: T0 })
    tl.start()
    vi.advanceTimersByTime(MINUTE)
    engine.setStatus('a1', 'succeeded')
    vi.advanceTimersByTime(1000)
    engine.skip('f@0#end')
    vi.advanceTimersByTime(5 * MINUTE)
    expect(engine.submitted.map((r) => r.kind)).toEqual(['flashStart'])
    tl.stop()
  })

  it('开播时间来回跳几秒到几十秒：没有任何规则重复触发，秒杀恢复后不会再被改成秒杀价', () => {
    const { engine, tl } = setup(
      [
        rule('bag', { type: 'atMinute', minute: 1 }, { kind: 'grantLuckyBag', targetName: '开场福袋' }),
        rule('coupon', { type: 'everyMinutes', minutes: 5 }, { kind: 'grantCoupon', targetName: '满199减20' }),
        rule('flash', { type: 'atMinute', minute: 3 }, { kind: 'flashStart', productId: 'p1', durationMinutes: 1 }),
        rule('tip', { type: 'atMinute', minute: 4 }, { kind: 'prompterNotice', notice: '提醒关注' })
      ],
      { liveStartedAt: T0 }
    )
    tl.start()
    // 每 3 秒开播时间随机漂移 -50 ~ +50 秒（页面计时卡顿、估算偏差），跑 31 分钟
    let seed = 7
    const rand = (): number => ((seed = (seed * 16807) % 2147483647) / 2147483647)
    for (let i = 0; i < (31 * 60) / 3; i++) {
      engine.state.liveStartedAt = T0 + Math.round((rand() * 2 - 1) * 50_000)
      vi.advanceTimersByTime(3000)
      const start = engine.records.find((r) => r.kind === 'flashStart' && r.status === 'pendingConfirm')
      if (start) engine.setStatus(start.id, 'succeeded')
    }
    const count = (ruleId: string, kind?: string): number =>
      engine.submitted.filter((r) => r.reason.type === 'timeline' && r.reason.ruleId === ruleId && (!kind || r.kind === kind)).length
    expect(count('bag')).toBe(1)
    expect(count('tip')).toBe(1)
    expect(count('flash', 'flashStart')).toBe(1)
    expect(count('flash', 'flashEnd')).toBe(1)
    // 每 5 分钟：第 5、10、15、20、25、30 分钟，每次一张，不多不少
    expect(count('coupon')).toBe(6)
    tl.stop()
  })

  it('新的一场才重算：先变成没开播再开播，或开播时间差了 2 分钟以上', () => {
    const { engine, tl } = setup([rule('a', { type: 'atMinute', minute: 1 }, { kind: 'grantLuckyBag', targetName: 'A' })], { liveStartedAt: T0 })
    tl.start()
    vi.advanceTimersByTime(2 * MINUTE)
    expect(engine.submitted).toHaveLength(1)
    // 差 90 秒：还算同一场，不重发
    engine.state.liveStartedAt = T0 + 90_000
    vi.advanceTimersByTime(MINUTE)
    expect(engine.submitted).toHaveLength(1)
    // 下播再开播：新的一场
    engine.state.liveStartedAt = undefined
    vi.advanceTimersByTime(1000)
    engine.state.liveStartedAt = Date.now()
    vi.advanceTimersByTime(MINUTE)
    expect(engine.submitted).toHaveLength(2)
    // 一下子差了 10 分钟：新的一场
    engine.state.liveStartedAt = Date.now() + 10 * MINUTE - 30_000
    vi.advanceTimersByTime(11 * MINUTE)
    expect(engine.submitted).toHaveLength(3)
    tl.stop()
    expect(engine.state.upcoming).toEqual([])
    vi.advanceTimersByTime(5 * MINUTE)
    expect(engine.submitted).toHaveLength(3)
  })

  it('运行中改配置，下一秒就按新配置算', () => {
    const { engine, tl, setConfig } = setup([], { liveStartedAt: T0 })
    tl.start()
    setConfig(makeConfig([rule('n', { type: 'atMinute', minute: 1 }, { kind: 'grantLuckyBag', targetName: '新福袋' })]))
    vi.advanceTimersByTime(1000)
    expect(engine.state.upcoming.map((u) => u.ruleId)).toEqual(['n'])
    tl.stop()
  })
})

describe('开播时间手动校正', () => {
  const rules = (): TimelineRule[] => [
    rule('m5', { type: 'atMinute', minute: 5 }, { kind: 'prompterNotice', notice: '第 5 分钟提醒' }, '五分钟提醒'),
    rule('m15', { type: 'atMinute', minute: 15 }, { kind: 'prompterNotice', notice: '第 15 分钟提醒' }, '十五分钟提醒'),
    rule('every4', { type: 'everyMinutes', minutes: 4 }, { kind: 'prompterNotice', notice: '求关注' }, '每 4 分钟求关注')
  ]
  function make(patch: Partial<EngineState>) {
    const engine = fakeEngine(patch)
    const logs: string[] = []
    const tl = createTimeline({ engine, getConfig: () => makeConfig(rules()), now: () => Date.now(), log: (e) => (logs.push(e.summary + (e.detail ? ` | ${e.detail}` : '')), { ...e, id: 'l', at: Date.now() }) })
    const fired = (id: string): number => engine.submitted.filter((r) => r.reason.type === 'timeline' && r.reason.ruleId === id).length
    /** 运营在控制台填“已经播了 N 分钟” */
    const correct = (minutes: number): void => {
      engine.state.liveStartedAt = Date.now() - minutes * MINUTE
      engine.state.liveStartSource = 'manual'
    }
    return { engine, tl, logs, fired, correct }
  }

  it('开播 10 分钟后才开软件，再校正 10 分钟：第 5 分钟的不补，第 15 分钟的按时触发，循环规则从下一次开始', () => {
    // 软件开起来时真实已经播了 10 分钟，但页面上没有时长，只能从看到“直播中”算起
    const { engine, tl, logs, fired, correct } = make({ liveStartedAt: T0, liveStartSource: 'seen' })
    tl.start()
    vi.advanceTimersByTime(30_000)
    correct(10.5) // 真实开播在 T0 - 10 分钟
    vi.advanceTimersByTime(1000)
    expect(logs).toEqual(['开播时间校正（运营手动校正）：已播时长 1 分钟 → 11 分钟（+10 分钟），跳过 3 条已经过去的脚本动作，不补触发 | 跳过：五分钟提醒、每 4 分钟求关注'])
    // 按新时间：第 15 分钟在 T0 + 5 分钟，“即将执行”里也按新时间排
    expect(engine.state.upcoming.map((u) => [u.ruleId, Math.round((u.dueAt - T0) / 1000)])).toEqual([
      ['every4', 120],
      ['m15', 300]
    ])
    vi.advanceTimersByTime(30 * MINUTE)
    expect(fired('m5')).toBe(0)
    expect(fired('m15')).toBe(1)
    // 每 4 分钟：第 4、8 分钟已经过去不补；第 12、16、20、24、28、32、36、40 分钟各一次
    expect(fired('every4')).toBe(8)
    tl.stop()
  })

  it('往回校正（之前填大了）：已经触发过的不再触发，还没到的按新时间往后排', () => {
    const { engine, tl, logs, fired, correct } = make({ liveStartedAt: T0, liveStartSource: 'seen' })
    tl.start()
    correct(20) // 先填大了：第 5、15 分钟都算过去了
    vi.advanceTimersByTime(1000)
    expect(fired('m5') + fired('m15')).toBe(0)
    vi.advanceTimersByTime(MINUTE)
    correct(3) // 改回来：实际才播了 3 分钟
    vi.advanceTimersByTime(1000)
    expect(logs[1]).toContain('已播时长 21 分钟 → 3 分钟（-18 分钟），没有需要跳过的脚本动作')
    vi.advanceTimersByTime(20 * MINUTE)
    // 第一次校正时已经算作跳过的，往回改也不补
    expect(fired('m5')).toBe(0)
    expect(fired('m15')).toBe(0)
    tl.stop()
    expect(engine.submitted.every((r) => r.reason.type === 'timeline' && r.reason.ruleId === 'every4')).toBe(true)
  })

  it('往回校正：校正前没被跳过、还没到的规则按新时间触发一次', () => {
    const { tl, fired, correct } = make({ liveStartedAt: T0, liveStartSource: 'seen' })
    tl.start()
    vi.advanceTimersByTime(6 * MINUTE) // 第 5 分钟的已经触发
    expect(fired('m5')).toBe(1)
    correct(2) // 实际才播了 2 分钟
    vi.advanceTimersByTime(20 * MINUTE)
    expect(fired('m5')).toBe(1) // 不会因为新时间里“第 5 分钟”又到了而再触发
    expect(fired('m15')).toBe(1) // 在新时间的第 15 分钟触发
    tl.stop()
  })

  it('连续校正两次：每次都只跳过当时已经过去的，任何规则都不重复', () => {
    const { tl, logs, fired, correct } = make({ liveStartedAt: T0, liveStartSource: 'seen' })
    tl.start()
    vi.advanceTimersByTime(MINUTE)
    correct(6) // 第 5 分钟、第 4 分钟的循环算过去了
    vi.advanceTimersByTime(MINUTE)
    correct(14) // 再往前调：第 8、12 分钟的循环算过去了；第 15 分钟还没到
    vi.advanceTimersByTime(1000)
    expect(logs).toHaveLength(2)
    expect(logs[0]).toContain('跳过 2 条')
    expect(logs[1]).toContain('（+7 分钟），跳过 2 条')
    vi.advanceTimersByTime(MINUTE)
    expect(fired('m15')).toBe(1)
    expect(fired('m5')).toBe(0)
    vi.advanceTimersByTime(10 * MINUTE)
    // 第 16、20、24 分钟各一次
    expect(fired('every4')).toBe(3)
    tl.stop()
  })

  it('来源是 seen 时照常跑：看到开播那一刻就是第 0 分钟', () => {
    const { tl, logs, fired } = make({ liveStartedAt: T0, liveStartSource: 'seen' })
    tl.start()
    vi.advanceTimersByTime(16 * MINUTE)
    expect([fired('m5'), fired('m15'), fired('every4')]).toEqual([1, 1, 4])
    expect(logs).toEqual([])
    tl.stop()
  })

  it('从 seen 变成 page（页面读到了时长）也算校正；page 自己小幅漂移照旧不算新的一场', () => {
    const { engine, tl, logs, fired } = make({ liveStartedAt: T0, liveStartSource: 'seen' })
    tl.start()
    vi.advanceTimersByTime(MINUTE)
    engine.state.liveStartedAt = T0 - 9 * MINUTE
    engine.state.liveStartSource = 'page'
    vi.advanceTimersByTime(1000)
    expect(logs[0]).toContain('页面读到了开播时长')
    engine.state.liveStartedAt = T0 - 9 * MINUTE + 40_000 // page 上漂 40 秒
    vi.advanceTimersByTime(MINUTE)
    expect(logs).toHaveLength(1)
    expect(fired('m5')).toBe(0)
    tl.stop()
  })

  it('校正后下播再开播：新的一场，规则从头来', () => {
    const { engine, tl, fired, correct } = make({ liveStartedAt: T0, liveStartSource: 'seen' })
    tl.start()
    correct(10)
    vi.advanceTimersByTime(6 * MINUTE) // 第 15 分钟触发
    expect([fired('m5'), fired('m15')]).toEqual([0, 1])
    engine.state.liveStartedAt = undefined
    engine.state.liveStartSource = undefined
    vi.advanceTimersByTime(MINUTE)
    engine.state.liveStartedAt = Date.now()
    engine.state.liveStartSource = 'seen'
    vi.advanceTimersByTime(16 * MINUTE)
    expect([fired('m5'), fired('m15')]).toEqual([1, 2])
    tl.stop()
  })

  it('没传 log 时也不出错（打到 console）', () => {
    const engine = fakeEngine({ liveStartedAt: T0, liveStartSource: 'seen' })
    const info = vi.spyOn(console, 'info').mockImplementation(() => {})
    const tl = createTimeline({ engine, getConfig: () => makeConfig(rules()), now: () => Date.now() })
    tl.start()
    engine.state.liveStartedAt = T0 - 10 * MINUTE
    engine.state.liveStartSource = 'manual'
    vi.advanceTimersByTime(1000)
    expect(info).toHaveBeenCalledTimes(1)
    info.mockRestore()
    tl.stop()
  })
})
