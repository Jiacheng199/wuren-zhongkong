import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { PageSnapshotEx, ManualActionPayload } from '../../preload/page/protocol'
import { exportPageInventory } from './probe'
import { NOT_LIVE_GRACE_MS, connectPageToEngine, createLiveClock } from './wire'

function setup(options?: { alerts?: boolean }) {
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
    options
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

  it('必需元素找不到：告警里写明缺什么；缺的东西变了再报一次；都找到后清掉', () => {
    const { engine, emit } = setup()
    emit({ missing: ['cart', 'luckyBag'] })
    expect(engine.raiseAlert).toHaveBeenCalledWith(expect.objectContaining({ code: 'elementMissing', message: expect.stringContaining('购物车列表、福袋列表') }))
    emit({ missing: ['cart', 'luckyBag'] })
    expect(engine.raiseAlert).toHaveBeenCalledTimes(1)
    emit({ missing: ['cart'] })
    expect(engine.raiseAlert).toHaveBeenCalledTimes(2)
    emit()
    expect(engine.clearAlert).toHaveBeenCalledWith('elementMissing')
  })

  it('alerts 关掉时不发告警；取消接线会退订', () => {
    const { engine, emit, disconnect, off } = setup({ alerts: false })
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
      expect(JSON.parse(text).rulesCheck).toEqual({ page: 'liveConsole', loggedIn: true, live: true, cartCount: 1, cartFields: { title: 1, price: 0, stock: 0, productId: 0 }, cartIndexesInOrder: true, cartIndexes: [1], explainingIndexes: [], explainingCount: 0, grantCount: 0, hasOnlineCount: false, hasLiveElapsed: false, commentCount: 0, missing: ['coupon'] })
      expect(text).not.toContain('小白鞋')
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('正式安装包里不能用', async () => {
    await expect(exportPageInventory(bridge, { dir: tmpdir(), isPackaged: true })).rejects.toThrow('只在开发时可用')
  })
})
