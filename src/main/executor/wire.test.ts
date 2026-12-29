import { mkdtemp, readFile, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { PageSnapshotEx, ManualActionPayload } from '../../preload/page/protocol'
import { exportPageInventory, exportPageInventoryDetailed, sanitizeProbeUrl } from './probe'
import { MISSING_GRACE_MS, NOT_LIVE_GRACE_MS, connectPageToEngine, createExplainTracker, createLiveClock, type ConnectOptions } from './wire'

function setup(options?: ConnectOptions) {
  let onSnap: (s: PageSnapshotEx) => void = () => undefined
  let onManual: (a: ManualActionPayload) => void = () => undefined
  const off = { snap: vi.fn(), manual: vi.fn() }
  const engine = { reportPage: vi.fn(), noteManualAction: vi.fn(), raiseAlert: vi.fn(), clearAlert: vi.fn() }
  const disconnect = connectPageToEngine(
    {
      onSnapshot: (l) => ((onSnap = l), off.snap),
      onManualAction: (l) => ((onManual = l), off.manual)
    },
    engine,
    // 商品列表的上报在下面单独测；其余用例不看它，免得每个断言都要带上 cart
    { cart: false, ...options }
  )
  const snap = (patch: Partial<PageSnapshotEx> = {}): PageSnapshotEx => ({
    at: 10_000_000,
    url: 'file:///mock',
    page: 'liveConsole',
    loggedIn: true,
    live: true,
    onlineCount: 1234,
    cart: [
      { cartIndex: 1, title: '小白鞋', explaining: false },
      { cartIndex: 3, title: '防晒衣', productId: 'p3', explaining: false }
    ],
    grants: [],
    missing: [],
    ...patch
  })
  return { engine, disconnect, connection: disconnect, off, emit: (patch?: Partial<PageSnapshotEx>) => onSnap(snap(patch)), manual: (a: ManualActionPayload) => onManual(a) }
}

describe('页面上报 → 引擎', () => {
  it('在线人数和当前讲解的商品转给 reportPage；没变化不重复报', () => {
    const { engine, emit } = setup()
    emit({ live: false })
    expect(engine.reportPage).toHaveBeenLastCalledWith({ onlineCount: 1234, currentExplain: undefined, liveStartedAt: undefined, liveStartSource: undefined })
    emit({ live: false })
    expect(engine.reportPage).toHaveBeenCalledTimes(1)
    emit({ live: false, currentExplainCartIndex: 3 })
    expect(engine.reportPage).toHaveBeenLastCalledWith({ onlineCount: 1234, currentExplain: { cartIndex: 3, title: '防晒衣', productId: 'p3' }, liveStartedAt: undefined, liveStartSource: undefined })
    emit({ live: false, onlineCount: 2000 })
    expect(engine.reportPage).toHaveBeenLastCalledWith({ onlineCount: 2000, currentExplain: undefined, liveStartedAt: undefined, liveStartSource: undefined })
  })

  it('开播时间 = 读到的时刻 − 已开播时长；时长按秒跳不会反复上报；下播后清掉', () => {
    const { engine, emit } = setup()
    emit({ liveElapsedSec: 600 })
    expect(engine.reportPage).toHaveBeenLastCalledWith(expect.objectContaining({ liveStartedAt: 10_000_000 - 600_000, liveStartSource: 'page' }))
    emit({ at: 10_003_400, liveElapsedSec: 603 })
    expect(engine.reportPage).toHaveBeenCalledTimes(1)
    emit({ live: false })
    expect(engine.reportPage).toHaveBeenLastCalledWith(expect.objectContaining({ liveStartedAt: undefined }))
  })

  describe('页面上的时长显示滞后', () => {
    const T0 = 10_000_000
    const START = T0 - 600_000
    /** 上报给引擎的所有开播时间（去掉连续重复的） */
    const reported = (engine: { reportPage: { mock: { calls: unknown[][] } } }): (number | undefined)[] =>
      engine.reportPage.mock.calls.map((c) => (c[0] as { liveStartedAt?: number }).liveStartedAt)

    it.each([5, 30, 60, 300])('时长显示停住 %s 秒再恢复：上报给引擎的开播时间一直不变', (stallSec) => {
      const { engine, emit } = setup()
      emit({ at: T0, liveElapsedSec: 600 })
      // 停住：时间在走，页面上的时长不动（期间在线人数在变，所以每次都会上报）
      for (let s = 1; s <= stallSec; s++) emit({ at: T0 + s * 1000, liveElapsedSec: 600, onlineCount: 1000 + s })
      // 恢复：时长一下子追上来，之后正常走
      for (let s = stallSec + 1; s <= stallSec + 10; s++) emit({ at: T0 + s * 1000 + 300, liveElapsedSec: 600 + s, onlineCount: 2000 + s })
      expect(engine.reportPage.mock.calls.length).toBeGreaterThan(stallSec)
      expect(new Set(reported(engine))).toEqual(new Set([START]))
    })

    it('时长按秒跳带来的不到 1 秒的抖动：开播时间不变', () => {
      const { engine, emit } = setup()
      emit({ at: T0 + 900, liveElapsedSec: 600 })
      for (let i = 1; i <= 20; i++) emit({ at: T0 + i * 1000 + ((i * 370) % 1000), liveElapsedSec: 600 + i, onlineCount: 1000 + i })
      expect(new Set(reported(engine))).toEqual(new Set([START + 900]))
    })

    it('第一次读数就是滞后的：之后读到更早的估计，改用更早的那个（只改这一次）', () => {
      const { engine, emit } = setup()
      emit({ at: T0 + 30_000, liveElapsedSec: 600 })
      emit({ at: T0 + 31_000, liveElapsedSec: 631, onlineCount: 1 })
      emit({ at: T0 + 32_000, liveElapsedSec: 632, onlineCount: 2 })
      expect(reported(engine)).toEqual([START + 30_000, START, START])
    })

    it('下播再开播：开播时间更新成新的一场', () => {
      const { engine, emit } = setup()
      emit({ at: T0, liveElapsedSec: 600 })
      emit({ at: T0 + 60_000, live: false, liveElapsedSec: undefined })
      emit({ at: T0 + 120_000, liveElapsedSec: 3 })
      emit({ at: T0 + 130_000, liveElapsedSec: 13, onlineCount: 5 })
      expect(reported(engine)).toEqual([START, undefined, T0 + 117_000, T0 + 117_000])
    })

    it('没读到“没开播”，但时长从头开始了、而且差了 3 分钟以上：算新的一场', () => {
      const { engine, emit } = setup()
      emit({ at: T0, liveElapsedSec: 600 })
      emit({ at: T0 + 240_000, liveElapsedSec: 2 })
      expect(reported(engine)).toEqual([START, T0 + 238_000])
    })

    it('时长倒退了一点（差不到 3 分钟）：不算新的一场', () => {
      const { engine, emit } = setup()
      emit({ at: T0, liveElapsedSec: 600 })
      emit({ at: T0 + 10_000, liveElapsedSec: 560, onlineCount: 1 })
      expect(reported(engine)).toEqual([START, START])
    })

    it('读不到时长的那几次：沿用原来的开播时间', () => {
      const { engine, emit } = setup()
      emit({ at: T0, liveElapsedSec: 600 })
      emit({ at: T0 + 5000, liveElapsedSec: undefined, onlineCount: 1 })
      expect(reported(engine)).toEqual([START, START])
    })
  })

  it('运营手动点击转给 noteManualAction', () => {
    const { engine, manual } = setup()
    manual({ kind: 'grantLuckyBag', name: '开场福袋', text: '发放', at: 1 })
    expect(engine.noteManualAction).toHaveBeenCalledWith('grantLuckyBag')
  })

  it('登录失效：告警一次，不上报页面内容；恢复后清掉告警', () => {
    const { engine, emit } = setup()
    emit({ page: 'login', loggedIn: false })
    emit({ page: 'login', loggedIn: false })
    expect(engine.raiseAlert).toHaveBeenCalledTimes(1)
    expect(engine.raiseAlert).toHaveBeenCalledWith(expect.objectContaining({ code: 'loginExpired' }))
    expect(engine.reportPage).not.toHaveBeenCalled()
    emit()
    expect(engine.clearAlert).toHaveBeenCalledWith('loginExpired')
  })

  it('必需元素找不到（宽限期设成 0）：告警里写明缺什么；缺的东西变了再报一次；都找到后清掉', () => {
    const { engine, emit } = setup({ missingGraceMs: 0 })
    emit({ missing: ['cart', 'luckyBag'] })
    expect(engine.raiseAlert).toHaveBeenCalledWith(expect.objectContaining({ code: 'elementMissing', message: expect.stringContaining('购物车列表、福袋列表') }))
    emit({ missing: ['cart', 'luckyBag'] })
    expect(engine.raiseAlert).toHaveBeenCalledTimes(1)
    emit({ missing: ['cart'] })
    expect(engine.raiseAlert).toHaveBeenCalledTimes(2)
    emit()
    expect(engine.clearAlert).toHaveBeenCalledWith('elementMissing')
  })

  describe('找不到购物车：页面刚加载时不报，连续读不到才报', () => {
    afterEach(() => vi.useRealTimers())
    const start = (): ReturnType<typeof setup> => {
      vi.useFakeTimers()
      vi.setSystemTime(1_800_000_000_000)
      return setup()
    }

    it('软件刚打开：页面框架先出来、几秒后商品列表才画出来 —— 不告警', async () => {
      const { engine, emit } = start()
      emit({ cart: [], missing: ['cart'] })
      await vi.advanceTimersByTimeAsync(3000)
      emit({ cart: [], missing: ['cart'] })
      await vi.advanceTimersByTimeAsync(4000)
      emit()
      await vi.advanceTimersByTimeAsync(60_000)
      expect(engine.raiseAlert).not.toHaveBeenCalled()
      expect(engine.clearAlert).not.toHaveBeenCalled()
    })

    it('一直读不到：过了宽限期才告警，只报一次；页面不再变化（没有新快照）也照样报', async () => {
      const { engine, emit } = start()
      emit({ cart: [], missing: ['cart'] })
      await vi.advanceTimersByTimeAsync(MISSING_GRACE_MS - 100)
      expect(engine.raiseAlert).not.toHaveBeenCalled()
      await vi.advanceTimersByTimeAsync(200)
      expect(engine.raiseAlert).toHaveBeenCalledTimes(1)
      expect(engine.raiseAlert).toHaveBeenCalledWith(expect.objectContaining({ code: 'elementMissing', message: expect.stringContaining('购物车列表') }))
      emit({ cart: [], missing: ['cart'] })
      await vi.advanceTimersByTimeAsync(60_000)
      expect(engine.raiseAlert).toHaveBeenCalledTimes(1)
      // 读到了：立刻撤掉
      emit()
      expect(engine.clearAlert).toHaveBeenCalledWith('elementMissing')
    })

    it('中间读到过一次：重新开始算', async () => {
      const { engine, emit } = start()
      emit({ cart: [], missing: ['cart'] })
      await vi.advanceTimersByTimeAsync(MISSING_GRACE_MS - 1000)
      emit()
      await vi.advanceTimersByTimeAsync(500)
      emit({ cart: [], missing: ['cart'] })
      await vi.advanceTimersByTimeAsync(MISSING_GRACE_MS - 1000)
      expect(engine.raiseAlert).not.toHaveBeenCalled()
      await vi.advanceTimersByTimeAsync(1100)
      expect(engine.raiseAlert).toHaveBeenCalledTimes(1)
    })

    it('宽限期里缺的东西变了：从第一次缺开始算，报的是到点时缺的那些', async () => {
      const { engine, emit } = start()
      emit({ cart: [], missing: ['cart', 'comments'] })
      await vi.advanceTimersByTimeAsync(5000)
      emit({ missing: ['comments'] })
      await vi.advanceTimersByTimeAsync(MISSING_GRACE_MS - 5000 + 100)
      expect(engine.raiseAlert).toHaveBeenCalledTimes(1)
      expect(engine.raiseAlert.mock.calls[0]![0].message).toContain('找不到：评论列表。')
    })

    it('跳到别的页面（不是中控台）：不算缺；取消接线后不再告警', async () => {
      const { engine, emit, disconnect } = start()
      emit({ cart: [], missing: ['cart'] })
      await vi.advanceTimersByTimeAsync(5000)
      emit({ page: 'other', cart: [], missing: ['cart'] })
      await vi.advanceTimersByTimeAsync(60_000)
      expect(engine.raiseAlert).not.toHaveBeenCalled()
      emit({ cart: [], missing: ['cart'] })
      disconnect()
      await vi.advanceTimersByTimeAsync(60_000)
      expect(engine.raiseAlert).not.toHaveBeenCalled()
    })
  })

  describe('正在讲解的那一行滚出屏幕（虚拟列表里读不到了）', () => {
    const explaining3 = { cart: [{ cartIndex: 1, title: '小白鞋', explaining: false }, { cartIndex: 3, title: '防晒衣', productId: 'p3', explaining: true }], currentExplainCartIndex: 3 }
    /** 往下滚过以后：页面上只有 17、18 号，没有“讲解中” */
    const scrolledAway = { cart: [{ cartIndex: 17, title: '袜子', explaining: false }, { cartIndex: 18, title: '帽子', explaining: false }], cartPartial: true }
    const lastExplain = (engine: ReturnType<typeof setup>['engine']): unknown => engine.reportPage.mock.calls.at(-1)![0].currentExplain

    it('不报成“没有在讲解”：沿用上一次的，标上从什么时候起没法核实', () => {
      const { engine, emit } = setup()
      emit(explaining3)
      expect(lastExplain(engine)).toEqual({ cartIndex: 3, title: '防晒衣', productId: 'p3' })
      emit({ ...scrolledAway, at: 10_000_500 })
      expect(lastExplain(engine)).toEqual({ cartIndex: 3, title: '防晒衣', productId: 'p3', unverifiedSince: 10_000_500 })
      // 继续滚：还是它，时间不变，也不重复上报
      const calls = engine.reportPage.mock.calls.length
      emit({ ...scrolledAway, at: 10_009_000 })
      expect(engine.reportPage).toHaveBeenCalledTimes(calls)
    })

    it('滚回来看到它还在讲解：去掉“没法核实”', () => {
      const { engine, emit } = setup()
      emit(explaining3)
      emit(scrolledAway)
      emit(explaining3)
      expect(lastExplain(engine)).toEqual({ cartIndex: 3, title: '防晒衣', productId: 'p3' })
    })

    it('滚回来看到它不在讲解了：清掉', () => {
      const { engine, emit } = setup()
      emit(explaining3)
      emit(scrolledAway)
      emit()
      expect(lastExplain(engine)).toBeUndefined()
    })

    it('别的商品开始讲解：换成新的', () => {
      const { engine, emit } = setup()
      emit(explaining3)
      emit({ cart: [{ cartIndex: 17, title: '袜子', explaining: true }, { cartIndex: 18, title: '帽子', explaining: false }], currentExplainCartIndex: 17, cartPartial: true })
      expect(lastExplain(engine)).toEqual({ cartIndex: 17, title: '袜子' })
    })

    it('页面正在重新加载（一行都读不到）：也先沿用', () => {
      const { engine, emit } = setup()
      emit(explaining3)
      emit({ cart: [], missing: ['cart'] })
      expect(lastExplain(engine)).toMatchObject({ cartIndex: 3, unverifiedSince: expect.any(Number) })
    })

    it('下播了：清掉', () => {
      const tracker = createExplainTracker()
      expect(tracker.update({ at: 1, ...explaining3 }, true)).toMatchObject({ cartIndex: 3 })
      expect(tracker.update({ at: 2, cart: scrolledAway.cart }, true)).toMatchObject({ cartIndex: 3, unverifiedSince: 2 })
      expect(tracker.update({ at: 3, cart: scrolledAway.cart }, false)).toBeUndefined()
      // 之后再开播、还是看不到那一行：不会凭空冒出来
      expect(tracker.update({ at: 4, cart: scrolledAway.cart }, true)).toBeUndefined()
    })

    it('行标识一起记下，滚出屏幕后还在', () => {
      const tracker = createExplainTracker()
      const cart = [{ cartIndex: 3, title: '防晒衣', pageRowId: '3800000000000000001', explaining: true }]
      expect(tracker.update({ at: 1, cart, currentExplainCartIndex: 3 }, true)).toEqual({ cartIndex: 3, title: '防晒衣', pageRowId: '3800000000000000001' })
      expect(tracker.update({ at: 2, cart: scrolledAway.cart }, true)).toMatchObject({ pageRowId: '3800000000000000001', unverifiedSince: 2 })
    })
  })

  it('手动点击的详情（几号、按钮文字、离软件点击多久多远）交给 onManualAction', () => {
    const seen: ManualActionPayload[] = []
    const { engine, manual } = setup({ onManualAction: (a) => seen.push(a) })
    const action: ManualActionPayload = { kind: 'explain', cartIndex: 3, text: '取消讲解', at: 5, sinceSoftwareClickMs: 1460, softwareClickDistancePx: 0 }
    manual(action)
    expect(seen).toEqual([action])
    expect(engine.noteManualAction).toHaveBeenCalledWith('explain')
  })

  it('alerts 关掉时不发告警；取消接线会退订', () => {
    const { engine, emit, disconnect, off } = setup({ alerts: false, missingGraceMs: 0 })
    emit({ page: 'login', loggedIn: false })
    emit({ missing: ['cart'] })
    expect(engine.raiseAlert).not.toHaveBeenCalled()
    disconnect()
    expect(off.snap).toHaveBeenCalled()
    expect(off.manual).toHaveBeenCalled()
  })
})

describe('页面上没有已开播时长：从第一次看到直播中起算，运营可以手动校正', () => {
  const T0 = 1_800_000_000_000
  const MIN = 60_000
  afterEach(() => vi.useRealTimers())
  /** 用假时钟；快照的时间默认取当前的假时间 */
  function live() {
    vi.useFakeTimers()
    vi.setSystemTime(T0)
    const ctx = setup()
    const emit = (patch: Partial<PageSnapshotEx> = {}): void => ctx.emit({ at: Date.now(), ...patch })
    const last = (): { liveStartedAt?: number; liveStartSource?: string } => ctx.engine.reportPage.mock.calls.at(-1)![0]
    return { ...ctx, emit, last }
  }

  it('晚开软件：开播时间 = 第一次看到直播中的时刻，来源 seen；之后不再变', () => {
    const { engine, emit, last } = live()
    emit()
    expect(last()).toMatchObject({ liveStartedAt: T0, liveStartSource: 'seen' })
    vi.advanceTimersByTime(10 * MIN)
    emit({ onlineCount: 1 })
    expect(last()).toMatchObject({ liveStartedAt: T0, liveStartSource: 'seen', onlineCount: 1 })
    expect(engine.reportPage).toHaveBeenCalledTimes(2)
  })

  it('手动校正“已经播了 25 分钟”：开播时间往前推 25 分钟，来源 manual，立刻上报；之后的快照不会把它盖回去', () => {
    const { connection, engine, emit, last } = live()
    emit()
    vi.advanceTimersByTime(3 * MIN)
    expect(connection.setLiveElapsedMinutes(25)).toBe(true)
    expect(engine.reportPage).toHaveBeenCalledTimes(2)
    expect(last()).toEqual({ onlineCount: 1234, currentExplain: undefined, liveStartedAt: T0 + 3 * MIN - 25 * MIN, liveStartSource: 'manual' })
    vi.advanceTimersByTime(5 * MIN)
    emit({ onlineCount: 2 })
    expect(last()).toMatchObject({ liveStartedAt: T0 - 22 * MIN, liveStartSource: 'manual' })
    // 再校正一次：按新的算
    expect(connection.setLiveElapsedMinutes(40)).toBe(true)
    expect(last()).toMatchObject({ liveStartedAt: T0 + 8 * MIN - 40 * MIN, liveStartSource: 'manual' })
  })

  it('没在直播时校正不起作用；数字不合理也不起作用', () => {
    const { connection, engine, emit, last } = live()
    expect(connection.setLiveElapsedMinutes(10)).toBe(false)
    emit({ live: false })
    expect(connection.setLiveElapsedMinutes(10)).toBe(false)
    expect(engine.reportPage).toHaveBeenCalledTimes(1)
    emit()
    for (const bad of [-1, Number.NaN, Number.POSITIVE_INFINITY, 24 * 60 + 1]) expect(connection.setLiveElapsedMinutes(bad)).toBe(false)
    expect(last()).toMatchObject({ liveStartedAt: T0, liveStartSource: 'seen' })
  })

  it('校正后下播（超过宽限时间）再开播：校正作废，新的一场从再次看到直播中起算', () => {
    const { connection, emit, last } = live()
    emit()
    connection.setLiveElapsedMinutes(30)
    vi.advanceTimersByTime(60 * MIN)
    emit({ live: false })
    // 宽限期里还按原来的算
    expect(last()).toMatchObject({ liveStartedAt: T0 - 30 * MIN, liveStartSource: 'manual' })
    // 页面下播后不再有新快照：到点自己清掉
    vi.advanceTimersByTime(NOT_LIVE_GRACE_MS + 1000)
    expect(last()).toMatchObject({ liveStartedAt: undefined, liveStartSource: undefined })
    vi.advanceTimersByTime(20 * MIN)
    emit()
    expect(last()).toMatchObject({ liveStartedAt: Date.now(), liveStartSource: 'seen' })
  })

  it('页面短暂读不到直播中（运营刷新页面）：宽限时间内又读到了，开播时间和校正都不丢，也不多报', () => {
    const { connection, engine, emit, last } = live()
    emit()
    connection.setLiveElapsedMinutes(12)
    const before = engine.reportPage.mock.calls.length
    vi.advanceTimersByTime(5 * MIN)
    emit({ live: false })
    vi.advanceTimersByTime(8000)
    emit({ live: false })
    vi.advanceTimersByTime(8000)
    emit()
    expect(engine.reportPage.mock.calls.length).toBe(before)
    expect(last()).toMatchObject({ liveStartedAt: T0 - 12 * MIN, liveStartSource: 'manual' })
    // 宽限的定时器已经取消：过了宽限时间也不会被清掉
    vi.advanceTimersByTime(NOT_LIVE_GRACE_MS * 2)
    expect(last()).toMatchObject({ liveStartedAt: T0 - 12 * MIN, liveStartSource: 'manual' })
  })

  it('页面跳到别处、登录页再回来：这几份快照不动开播时间', () => {
    const { emit, last } = live()
    emit()
    vi.advanceTimersByTime(2 * MIN)
    emit({ page: 'other', live: false })
    vi.advanceTimersByTime(2 * MIN)
    emit({ onlineCount: 5 })
    expect(last()).toMatchObject({ liveStartedAt: T0, liveStartSource: 'seen' })
  })

  it('取消接线后宽限的定时器不再触发', () => {
    const { connection, engine, emit } = live()
    emit()
    emit({ live: false })
    connection.dispose()
    const before = engine.reportPage.mock.calls.length
    vi.advanceTimersByTime(NOT_LIVE_GRACE_MS * 2)
    expect(engine.reportPage.mock.calls.length).toBe(before)
  })
})

describe('开播时钟', () => {
  const T0 = 1_800_000_000_000
  it('先是 seen，后来读到了时长：估出来的不比 seen 晚就换成 page；更晚（读数滞后）先不换', () => {
    const clock = createLiveClock()
    expect(clock.update({ at: T0, live: true })).toBe(T0)
    expect(clock.source()).toBe('seen')
    // 这次读数滞后：估出来比第一次看到还晚 20 秒，不可能，先不换
    expect(clock.update({ at: T0 + 60_000, live: true, liveElapsedSec: 40 })).toBe(T0)
    expect(clock.source()).toBe('seen')
    expect(clock.update({ at: T0 + 120_000, live: true, liveElapsedSec: 1320 })).toBe(T0 - 1_200_000)
    expect(clock.source()).toBe('page')
  })

  it('手动校正之后读到页面时长：不覆盖', () => {
    const clock = createLiveClock()
    clock.update({ at: T0, live: true })
    expect(clock.setManualElapsed(10, T0 + 1000)).toBe(true)
    expect(clock.update({ at: T0 + 2000, live: true, liveElapsedSec: 3600 })).toBe(T0 + 1000 - 600_000)
    expect(clock.source()).toBe('manual')
  })

  it('来源是 page 时下播立刻清掉；seen / manual 要满宽限时间', () => {
    const page = createLiveClock()
    page.update({ at: T0, live: true, liveElapsedSec: 60 })
    expect(page.update({ at: T0 + 1000, live: false })).toBeUndefined()
    const seen = createLiveClock()
    seen.update({ at: T0, live: true })
    expect(seen.update({ at: T0 + 1000, live: false })).toBe(T0)
    expect(seen.graceUntil()).toBe(T0 + 1000 + NOT_LIVE_GRACE_MS)
    expect(seen.update({ at: T0 + 1000 + NOT_LIVE_GRACE_MS, live: false })).toBeUndefined()
    expect(seen.source()).toBeUndefined()
  })
})

describe('页面探查：导出到本地文件', () => {
  const bridge = {
    probe: async () => ({ format: 1, buttons: [{ text: '讲解', count: 12 }] }) as never,
    getSnapshot: async () => ({ at: 1, url: '', page: 'liveConsole', loggedIn: true, live: true, cart: [{ cartIndex: 1, title: '小白鞋', explaining: false }], grants: [], missing: ['coupon'] }) as PageSnapshotEx
  }

  it('写出 JSON 文件：清单 + 规则检查（只有数量和缺失项，没有商品内容）', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'wzk-probe-'))
    try {
      const file = await exportPageInventory(bridge, { dir, isPackaged: false, now: () => new Date(2026, 11, 11, 9, 5, 7) })
      expect(file).toBe(join(dir, 'page-probe', '页面清单-20261211-090507.json'))
      const text = await readFile(file, 'utf8')
      expect(JSON.parse(text).rulesCheck).toEqual({ page: 'liveConsole', loggedIn: true, live: true, cartCount: 1, cartFields: { title: 1, price: 0, stock: 0, productId: 0 }, cartIndexesInOrder: true, cartIndexes: [1], explainingIndexes: [], cartPartial: false, explainingCount: 0, grantCount: 0, hasOnlineCount: false, hasLiveElapsed: false, commentCount: 0, missing: ['coupon'] })
      expect(text).not.toContain('小白鞋')
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('虚拟列表：导出里写明只读到一部分、列表的视野（只有数字），而且探查只看不动', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'wzk-probe-'))
    const asked: unknown[] = []
    try {
      const file = await exportPageInventory(
        {
          probe: bridge.probe,
          getSnapshot: async () => ({ ...(await bridge.getSnapshot()), cart: [{ cartIndex: 17, title: '小白鞋', explaining: false }], cartPartial: true, cartTotalEstimate: 30 }),
          cartView: async (options) => {
            asked.push(options)
            return { rows: [{ cartIndex: 17, rect: { x: 0, y: 0, width: 10, height: 96 }, visible: 'full' }, { cartIndex: 18, rect: { x: 0, y: 96, width: 10, height: 96 }, visible: 'none' }], wheelPoint: { x: 5, y: 48 }, visibleHeight: 96.4, rowHeight: 96, atStart: false, atEnd: false }
          }
        },
        { dir, isPackaged: false, now: () => new Date(2026, 11, 12, 9, 5, 7) }
      )
      const check = JSON.parse(await readFile(file, 'utf8')).rulesCheck
      expect(check).toMatchObject({ cartIndexes: [17], cartPartial: true, cartTotalEstimate: 30, cartView: { rows: 2, full: 1, partial: 0, hidden: 1, hasWheelPoint: true, atStart: false, atEnd: false, rowHeight: 96, visibleHeight: 96 } })
      expect(asked).toEqual([{ passive: true }])
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('正式安装包里不能用', async () => {
    await expect(exportPageInventory(bridge, { dir: tmpdir(), isPackaged: true })).rejects.toThrow('只在开发时可用')
    await expect(exportPageInventoryDetailed(bridge, { dir: tmpdir(), isPackaged: true })).rejects.toThrow('只在开发时可用')
  })

  it('正式安装包传 allowPackaged: true 可只读导出，exportPageInventoryDetailed 返回摘要且文件权限为 0600', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'wzk-probe-pkg-'))
    const asked: unknown[] = []
    try {
      const detailed = await exportPageInventoryDetailed(
        {
          probe: async () =>
            ({
              format: 2,
              at: '2026-12-21T10:00:00.000Z',
              url: 'https://buyin.jinritemai.com/dashboard/live/control',
              title: '百应中控台',
              viewport: { width: 1280, height: 800 },
              headings: ['商品列表'],
              buttons: [
                { text: '讲解', count: 5, disabledCount: 0, tag: 'button', path: 'div > button', rowSamples: [] },
                { text: '置顶', count: 5, disabledCount: 0, tag: 'button', path: 'div > button', rowSamples: [] }
              ],
              repeats: [{ path: 'div', child: 'div', count: 5, samples: [] }],
              inputs: [],
              iframes: 0,
              notes: []
            }) as never,
          getSnapshot: bridge.getSnapshot,
          cartView: async (options) => {
            asked.push(options)
            return { rows: [], wheelPoint: undefined, visibleHeight: 400, rowHeight: 80 }
          }
        },
        { dir, isPackaged: true, allowPackaged: true, now: () => new Date(2026, 11, 21, 16, 30, 5) }
      )
      expect(detailed.filename).toBe('页面清单-20261221-163005.json')
      expect(detailed.file).toBe(join(dir, 'page-probe', '页面清单-20261221-163005.json'))
      expect(detailed.summary).toEqual({
        page: 'liveConsole',
        live: true,
        cartCount: 1,
        buttonGroups: 2,
        repeats: 1,
        missingCount: 1
      })
      expect(asked).toEqual([{ passive: true }])
      if (process.platform !== 'win32') {
        expect((await stat(detailed.file)).mode & 0o777).toBe(0o600)
      }
      const compatFile = await exportPageInventory(bridge, { dir, isPackaged: true, allowPackaged: true, now: () => new Date(2026, 11, 21, 16, 30, 6) })
      expect(compatFile).toBe(join(dir, 'page-probe', '页面清单-20261221-163006.json'))
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('导出前防御性剥离 URL query/hash 与本地用户名路径，并将 title 限制在 60 字以内', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'wzk-probe-sanitize-'))
    try {
      const longTitle = '百应中控台'.repeat(20)
      const detailed = await exportPageInventoryDetailed(
        {
          probe: async () =>
            ({
              format: 2,
              at: '2026-12-21T10:00:00.000Z',
              url: 'https://user:pass@buyin.jinritemai.com/dashboard/live/control?room_id=998877&token=secret_tok#panel',
              title: longTitle,
              viewport: { width: 1280, height: 800 },
              headings: [],
              buttons: [],
              repeats: [],
              inputs: [],
              iframes: 0,
              notes: []
            }) as never,
          getSnapshot: bridge.getSnapshot
        },
        { dir, isPackaged: false, now: () => new Date(2026, 11, 21, 17, 0, 0) }
      )
      expect(detailed.content.inventory.url).toBe('https://buyin.jinritemai.com/dashboard/live/control')
      expect(Array.from(detailed.content.inventory.title)).toHaveLength(60)
      const saved = await readFile(detailed.file, 'utf8')
      expect(saved).not.toContain('room_id')
      expect(saved).not.toContain('secret_tok')
      expect(saved).not.toContain('#panel')
      expect(saved).not.toContain('user:pass')

      expect(sanitizeProbeUrl('file:///Users/alice/Desktop/console.html?uid=123#top')).toBe('file:///console.html')
      expect(sanitizeProbeUrl('file:///C:/Users/Administrator/AppData/mock-live.html?token=abc')).toBe('file:///mock-live.html')
      expect(sanitizeProbeUrl('file://…Users/alice/live.html')).toBe('file:///live.html')
      expect(sanitizeProbeUrl('file:///Users/alice/')).toBe('file:///mock')
      expect(sanitizeProbeUrl('file:///mock?a=1#b')).toBe('file:///mock')
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})

describe('商品列表上报（EngineState.cart）', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    vi.setSystemTime(10_000_000)
  })
  afterEach(() => vi.useRealTimers())

  const rows = (from: number, to: number, explaining?: number): PageSnapshotEx['cart'] =>
    Array.from({ length: to - from + 1 }, (_, i) => ({ cartIndex: from + i, productId: `p${from + i}`, title: `商品${from + i}`, price: 10 + from + i, explaining: from + i === explaining }))
  const cartOf = (engine: ReturnType<typeof setup>['engine']): { cartIndex: number; explaining: boolean }[] | undefined =>
    [...engine.reportPage.mock.calls].reverse().map((c) => (c[0] as { cart?: { cartIndex: number; explaining: boolean }[] }).cart).find((c) => c !== undefined)

  it('整份列表：和在线人数一起报一次；没变不重复报', () => {
    const { engine, emit } = setup({ cart: true })
    emit({ cart: rows(1, 3, 2), currentExplainCartIndex: 2 })
    expect(engine.reportPage).toHaveBeenCalledTimes(1)
    expect(engine.reportPage).toHaveBeenLastCalledWith(
      expect.objectContaining({
        cart: [
          { cartIndex: 1, productId: 'p1', title: '商品1', price: 11, explaining: false },
          { cartIndex: 2, productId: 'p2', title: '商品2', price: 12, explaining: true },
          { cartIndex: 3, productId: 'p3', title: '商品3', price: 13, explaining: false }
        ],
        cartUpdatedAt: 10_000_000
      })
    )
    emit({ cart: rows(1, 3, 2), currentExplainCartIndex: 2, at: 10_001_000 })
    expect(engine.reportPage).toHaveBeenCalledTimes(1)
  })

  it('没变的列表：读到的时刻往后挪了 30 秒以上才重报 cartUpdatedAt（只报 cart 两项）', () => {
    const { engine, emit } = setup({ cart: true })
    emit({ cart: rows(1, 3) })
    emit({ cart: rows(1, 3), at: 10_029_000 })
    expect(engine.reportPage).toHaveBeenCalledTimes(1)
    emit({ cart: rows(1, 3), at: 10_031_000 })
    expect(engine.reportPage).toHaveBeenCalledTimes(2)
    expect(engine.reportPage.mock.calls[1]![0]).toEqual({ cart: expect.any(Array), cartUpdatedAt: 10_031_000 })
  })

  it('虚拟列表：滚到哪拼到哪；cartUpdatedAt 是最旧的那一行读到的时刻', () => {
    const { engine, emit, connection } = setup({ cart: true })
    emit({ cart: rows(1, 6), cartPartial: true, cartTotalEstimate: 12 })
    expect(cartOf(engine)?.map((r) => r.cartIndex)).toEqual([1, 2, 3, 4, 5, 6])
    expect(connection.catalog.missing()).toEqual([7, 8, 9, 10, 11, 12])
    emit({ cart: rows(5, 10), cartPartial: true, cartTotalEstimate: 12, at: 10_005_000 })
    expect(cartOf(engine)?.map((r) => r.cartIndex)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10])
    expect(engine.reportPage).toHaveBeenLastCalledWith(expect.objectContaining({ cartUpdatedAt: 10_000_000 }))
    expect(connection.catalog.missing()).toEqual([11, 12])
  })

  it('报上去的列表写明是不是只读到一部分：读全了、滚到底数过了才算全', () => {
    const { engine, emit, connection } = setup({ cart: true })
    const partial = (): unknown => engine.reportPage.mock.calls.at(-1)![0].cartPartial
    emit({ cart: rows(1, 6), cartPartial: true, cartTotalEstimate: 12 })
    expect(partial()).toBe(true)
    emit({ cart: rows(7, 12), cartPartial: true, cartTotalEstimate: 12 })
    // 序号齐了，但总数是估的
    expect(partial()).toBe(true)
    connection.catalog.confirmEnd(12)
    connection.reportCart()
    expect(partial()).toBeUndefined()
    emit({ cart: rows(1, 3) })
    expect(partial()).toBeUndefined()
  })

  it('讲解中的那一行滚出屏幕了：拼好的列表里照样标着它在讲解', () => {
    const { engine, emit } = setup({ cart: true })
    emit({ cart: rows(1, 6, 2), cartPartial: true, cartTotalEstimate: 20, currentExplainCartIndex: 2 })
    emit({ cart: rows(10, 15), cartPartial: true, cartTotalEstimate: 20, currentExplainCartIndex: undefined, at: 10_002_000 })
    const cart = cartOf(engine)!
    expect(cart.find((r) => r.cartIndex === 2)?.explaining).toBe(true)
    expect(cart.filter((r) => r.explaining)).toHaveLength(1)
  })

  it('排品变了（同一个序号换了商品）：只留这次读到的几行，别处记下的作废', () => {
    const { engine, emit } = setup({ cart: true })
    emit({ cart: rows(1, 6), cartPartial: true, cartTotalEstimate: 12 })
    emit({ cart: rows(5, 10), cartPartial: true, cartTotalEstimate: 12, at: 10_001_000 })
    const changed = rows(5, 10).map((r) => (r.cartIndex === 6 ? { ...r, productId: 'pX', title: '新商品' } : r))
    emit({ cart: changed, cartPartial: true, cartTotalEstimate: 12, at: 10_002_000 })
    expect(cartOf(engine)?.map((r) => r.cartIndex)).toEqual([5, 6, 7, 8, 9, 10])
  })

  it('读到空列表（页面正在加载）：不动；离开中控台也不清', () => {
    const { engine, emit } = setup({ cart: true })
    emit({ cart: rows(1, 3) })
    emit({ cart: [], at: 10_001_000 })
    emit({ page: 'other', cart: [], at: 10_002_000 })
    expect(cartOf(engine)?.map((r) => r.cartIndex)).toEqual([1, 2, 3])
  })

  it('cart: false 时不报', () => {
    const { engine, emit } = setup({ cart: false })
    emit({ cart: rows(1, 3) })
    expect(cartOf(engine)).toBeUndefined()
  })

  it('ingest：空闲滚动那边读到的快照和页面报上来的一样处理', () => {
    const { engine, emit, connection } = setup({ cart: true })
    emit({ cart: rows(1, 6), cartPartial: true, cartTotalEstimate: 8 })
    connection.ingest({ at: 10_003_000, url: 'file:///mock', page: 'liveConsole', loggedIn: true, live: true, cart: rows(3, 8), cartPartial: true, cartTotalEstimate: 8, grants: [], missing: [] })
    expect(cartOf(engine)?.map((r) => r.cartIndex)).toEqual([1, 2, 3, 4, 5, 6, 7, 8])
    expect(connection.catalog.missing()).toEqual([])
  })
})

describe('该把页面调出来的信号', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    vi.setSystemTime(10_000_000)
  })
  afterEach(() => vi.useRealTimers())

  const watch = () => {
    const signals: { reason: string; message: string; detail?: string }[] = []
    const resolved: string[] = []
    const ctx = setup({ onSummonNeeded: (s) => signals.push(s), onSummonResolved: (r) => resolved.push(r) })
    return { ...ctx, signals, resolved }
  }

  it('登录失效：立刻报一次；一直失效不重复；重新登录报“过去了”', () => {
    const { emit, signals, resolved } = watch()
    emit()
    emit({ page: 'login', loggedIn: false })
    emit({ page: 'login', loggedIn: false })
    expect(signals).toEqual([{ reason: 'loginExpired', message: '百应登录已失效，请调出页面重新登录（登录好以后收回，再手动恢复）', at: 10_000_000 }])
    emit()
    expect(resolved).toEqual(['loginExpired'])
    // 在中控台页面上但读成没登录，也算
    emit({ loggedIn: false })
    expect(signals).toHaveLength(2)
  })

  it('跳到别处：连续 5 秒才报（刷新、跳转回来的那几秒不算）', async () => {
    const { emit, signals, resolved } = watch()
    emit()
    emit({ page: 'other', url: 'https://example.invalid/x' })
    await vi.advanceTimersByTimeAsync(3000)
    emit()
    await vi.advanceTimersByTimeAsync(10_000)
    expect(signals).toEqual([])
    expect(resolved).toEqual([])
    emit({ page: 'shopAdmin' })
    await vi.advanceTimersByTimeAsync(4999)
    expect(signals).toEqual([])
    await vi.advanceTimersByTimeAsync(1)
    expect(signals).toEqual([{ reason: 'notConsole', message: '百应页面不在直播中控台上了，请点标签栏的“直播中控台”回去', at: 10_018_000, detail: '页面在抖店后台' }])
    // 一直在别处：不重复报
    emit({ page: 'shopAdmin' })
    await vi.advanceTimersByTimeAsync(20_000)
    expect(signals).toHaveLength(1)
    emit()
    expect(resolved).toEqual(['notConsole'])
  })

  it('登录页不算“跳到别处”（已经按登录失效报了）', async () => {
    const { emit, signals } = watch()
    emit({ page: 'login', loggedIn: false })
    await vi.advanceTimersByTimeAsync(10_000)
    expect(signals.map((s) => s.reason)).toEqual(['loginExpired'])
  })

  it('回调出错不影响别的', () => {
    const ctx = setup({ onSummonNeeded: () => { throw new Error('坏了') } })
    const spy = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    expect(() => ctx.emit({ page: 'login', loggedIn: false })).not.toThrow()
    spy.mockRestore()
  })

  it('RD-0066：百应“长时间未操作”保护弹窗出现时立即报 pageBlocked 告警与 idleModal 调出信号，不重复；消失/登出/离页后自动清告警与 resolved（绝不自动恢复）', () => {
    const { engine, emit, signals, resolved } = watch()
    emit()
    expect(engine.raiseAlert).not.toHaveBeenCalled()
    expect(signals).toEqual([])

    // 首次检测到保护弹窗：立即发 pageBlocked（F5）与 idleModal 调出信号
    emit({ idleProtectionModal: true })
    expect(engine.raiseAlert).toHaveBeenCalledTimes(1)
    expect(engine.raiseAlert).toHaveBeenLastCalledWith({
      code: 'pageBlocked',
      feature: 'F5',
      message: '百应弹出“检测到您长时间未操作”保护弹窗，挡住了商品列表和讲解按钮。请先在百应原页点弹窗里的“恢复”，再点控制台“恢复”'
    })
    expect(signals).toEqual([
      {
        reason: 'idleModal',
        message: '百应弹出“检测到您长时间未操作”保护弹窗，已切回百应原页并暂停。请先点弹窗里的“恢复”，再点控制台“恢复”',
        at: 10_000_000
      }
    ])

    // 弹窗持续存在：不重复告警、不重复调出
    emit({ idleProtectionModal: true, onlineCount: 1300 })
    expect(engine.raiseAlert).toHaveBeenCalledTimes(1)
    expect(signals).toHaveLength(1)

    // 人工点弹窗里的“恢复”后弹窗消失：自动清除 pageBlocked 并通知 idleModal 已解除（引擎对象上没有任何 resume 调用）
    emit({ idleProtectionModal: undefined })
    expect(engine.clearAlert).toHaveBeenCalledWith('pageBlocked')
    expect(resolved).toEqual(['idleModal'])

    // 再次弹出后若发生登出或离开中控台，同样立即清除 pageBlocked 与 resolved('idleModal')
    emit({ idleProtectionModal: true })
    expect(engine.raiseAlert).toHaveBeenCalledTimes(2)
    expect(signals).toHaveLength(2)
    emit({ page: 'login', loggedIn: false, idleProtectionModal: true })
    expect(engine.clearAlert).toHaveBeenCalledWith('pageBlocked')
    expect(resolved).toEqual(['idleModal', 'idleModal'])
  })

  it('RD-0066：alerts=false 时不发 pageBlocked 告警，但仍正常发送 idleModal 调出与解除信号', () => {
    const signals: { reason: string }[] = []
    const resolved: string[] = []
    const { engine, emit } = setup({ alerts: false, onSummonNeeded: (s) => signals.push(s), onSummonResolved: (r) => resolved.push(r) })
    emit({ idleProtectionModal: true })
    expect(engine.raiseAlert).not.toHaveBeenCalled()
    expect(signals.map((s) => s.reason)).toEqual(['idleModal'])
    emit({ idleProtectionModal: false })
    expect(engine.clearAlert).not.toHaveBeenCalled()
    expect(resolved).toEqual(['idleModal'])
  })
})

describe('RD-0081：installPageAdapter 透传 overrideManualWhileRunning', () => {
  it('默认 overrideManualWhileRunning=true 时，续弹遇到运营刚动过页面不跳过滚动；显式传 () => false 恢复跳过', async () => {
    const { installPageAdapter } = await import('./wire')
    const { MOCK_RULES } = await import('../../preload/page/defaultRules')
    const runCase = async (overrideManualWhileRunning?: () => boolean) => {
      const listeners = new Map<string, (e: unknown, ...a: unknown[]) => void>()
      let scrollTop = 0
      const wc = {
        send: (channel: string, payload: { id: number; payload?: unknown }) => {
          const reply = listeners.get('page:reply')!
          let result: unknown = { ok: true, errors: [] }
          if (channel === 'page:snapshot') {
            result = {
              at: Date.now(),
              url: 'file:///mock',
              page: 'liveConsole',
              loggedIn: true,
              live: true,
              cart: scrollTop > 0
                ? [{ cartIndex: 20, title: '20号商品', explaining: true }]
                : [{ cartIndex: 1, title: '1号商品', explaining: false }],
              currentExplainCartIndex: scrollTop > 0 ? 20 : undefined,
              grants: [],
              missing: []
            }
          } else if (channel === 'page:cartView') {
            result = {
              rows: scrollTop > 0
                ? [{ cartIndex: 20, rect: { x: 0, y: 100, width: 600, height: 60 }, visible: 'full' }]
                : [{ cartIndex: 1, rect: { x: 0, y: 100, width: 600, height: 60 }, visible: 'full' }],
              wheelPoint: { x: 300, y: 200 },
              visibleHeight: 240,
              rowHeight: 60,
              scrollTop,
              operatorInputAgoMs: 100
            }
          } else if (channel === 'page:locate') {
            result = { found: true, visible: true, rect: { x: 200, y: 120, width: 80, height: 30 }, text: '弹出讲解卡' }
          }
          queueMicrotask(() => reply({}, { id: payload.id, ok: true, result }))
        },
        ipc: { on: (c: string, l: (e: unknown, ...a: unknown[]) => void) => void listeners.set(c, l), removeListener: (c: string) => void listeners.delete(c) },
        sendInputEvent: (ev: { type?: string }) => {
          if (ev.type === 'mouseWheel') scrollTop = 1000
        },
        insertText: vi.fn(),
        getZoomFactor: () => 1,
        isDestroyed: () => false
      }
      let exec: { execute: (r: unknown, s: AbortSignal) => Promise<{ ok: boolean; skipped?: boolean; detail?: string }> } | undefined
      const engine = { reportPage: vi.fn(), noteManualAction: vi.fn(), raiseAlert: vi.fn(), clearAlert: vi.fn(), setExecutor: (e: typeof exec) => void (exec = e) }
      const adapter = installPageAdapter({
        webContents: wc as never,
        engine: engine as never,
        rules: MOCK_RULES,
        executor: { verifyPollMs: 10, verifyTimeoutMs: 100, pop: { quietMs: 5000, quietMaxWaitMs: 60 }, seek: { settlePollMs: 10, settleTimeoutMs: 30 } },
        ...(overrideManualWhileRunning ? { overrideManualWhileRunning } : {})
      })
      const res = await exec!.execute({
        id: 'pop-20',
        kind: 'explainPop',
        feature: 'F2',
        level: 'confirm',
        cartIndex: 20,
        reason: { type: 'keepExplain', cartIndex: 20, round: 1 },
        summary: '续弹 20 号',
        createdAt: 1,
        status: 'executing',
        statusAt: 1
      }, new AbortController().signal)
      adapter.dispose()
      return res
    }

    expect(await runCase(undefined)).toMatchObject({ ok: true })
    expect(await runCase(() => false)).toMatchObject({ ok: false, skipped: true })
  })
})
