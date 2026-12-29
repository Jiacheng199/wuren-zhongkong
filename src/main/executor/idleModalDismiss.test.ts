import { describe, expect, it, vi } from 'vitest'
import type { Engine } from '@shared/engine'
import type { EngineState, LogEntry } from '@shared/types'
import type { LocateResultEx, LocateTargetEx, PageSnapshotEx } from '../../preload/page/protocol'
import { ClickAbortedError, type PageBridgeEx } from './bridge'
import { createIdleModalDismisser } from './idleModalDismiss'
import { IDLE_MODAL_UNDRAWN_ALERT_MESSAGE } from './blockerMessage'
import type { SummonSignal } from './wire'

const BTN_RECT = { x: 420, y: 310, width: 88, height: 36 }

function makeSnap(overrides: Partial<PageSnapshotEx> = {}): PageSnapshotEx {
  return {
    at: 10_000,
    url: 'https://buyin.jinritemai.com/dashboard/live/control',
    page: 'liveConsole',
    loggedIn: true,
    live: true,
    cart: [],
    grants: [],
    missing: [],
    ...overrides
  }
}

function makeHarness(options?: {
  mode?: EngineState['mode']
  liveStartedAt?: number
  allowAutoClick?: boolean
  cooldownMs?: number
  verifyTimeoutMs?: number
  verifyPollMs?: number
  sticky?: boolean
  locateResult?: LocateResultEx
  /** 页面没有在刷新 */
  undrawn?: () => boolean
  clickThrows?: Error
  loginAfterClick?: boolean
  /** 点之前最后一次核对时插一脚（比如刚好被暂停） */
  beforeRecheck?: () => void
  /** 点完等弹窗关掉的那段时间里插一脚 */
  onWait?: () => void
}) {
  let currentNow = 100_000
  let modalOpen = false
  let loggedIn = true
  let pageKind: PageSnapshotEx['page'] = 'liveConsole'
  let live = true
  let mode: EngineState['mode'] = options?.mode ?? 'running'
  let liveStartedAt: number | undefined = options && 'liveStartedAt' in options ? options.liveStartedAt : 1000
  const sticky = options?.sticky ?? false
  const snapListeners = new Set<(s: PageSnapshotEx) => void>()
  const stateListeners = new Set<(s: EngineState) => void>()
  const alerts: Array<{ code: string; message: string }> = []
  const clearedAlerts: string[] = []
  const logs: Array<Omit<LogEntry, 'id' | 'at'>> = []
  const summons: SummonSignal[] = []
  let resolvedCount = 0
  let clicks = 0

  const currentSnap = (): PageSnapshotEx =>
    makeSnap({
      at: currentNow,
      page: pageKind,
      loggedIn,
      live,
      ...(modalOpen ? { idleProtectionModal: true } : {})
    })

  const engineState = (): EngineState =>
    ({
      mode,
      liveStartedAt,
      levels: { F1: 'hint', F2: 'confirm', F3: 'hint' },
      upcoming: [],
      pending: [],
      recent: [],
      alerts: [],
      mic: { ok: true, level: 0, speaking: false }
    }) as EngineState

  const engine: Pick<Engine, 'getState' | 'subscribe' | 'raiseAlert' | 'clearAlert'> = {
    getState: engineState,
    subscribe(fn) {
      stateListeners.add(fn)
      return () => stateListeners.delete(fn)
    },
    raiseAlert(a) {
      alerts.push({ code: a.code, message: a.message })
    },
    clearAlert(code) {
      clearedAlerts.push(code)
    }
  }

  const bridge: Pick<PageBridgeEx, 'getSnapshot' | 'locate' | 'clickAt' | 'onSnapshot'> = {
    async getSnapshot() {
      return currentSnap()
    },
    async locate(target: LocateTargetEx & { passive?: boolean }) {
      expect(target).toEqual({ type: 'idleProtectionResume', passive: true })
      if (options?.locateResult) return options.locateResult
      if (options?.undrawn?.()) return { found: true, visible: false, hidden: 'blocked', undrawn: true, rect: BTN_RECT, text: '恢复' }
      if (!modalOpen) return { found: false }
      return { found: true, visible: true, rect: BTN_RECT, text: '恢复' }
    },
    async clickAt(rect, signal, recheck) {
      if (signal?.aborted) throw new ClickAbortedError()
      options?.beforeRecheck?.()
      await recheck?.()
      if (signal?.aborted) throw new ClickAbortedError()
      if (options?.clickThrows) throw options.clickThrows
      expect(rect).toEqual(BTN_RECT)
      clicks++
      if (options?.loginAfterClick) {
        loggedIn = false
        pageKind = 'login'
      } else if (!sticky) {
        modalOpen = false
      }
    },
    onSnapshot(fn) {
      snapListeners.add(fn)
      return () => snapListeners.delete(fn)
    }
  }

  const dismisser = createIdleModalDismisser({
    bridge,
    engine,
    allowAutoClick: options?.allowAutoClick ?? true,
    cooldownMs: options?.cooldownMs ?? 60_000,
    verifyTimeoutMs: options?.verifyTimeoutMs ?? 300,
    verifyPollMs: options?.verifyPollMs ?? 30,
    onFallbackSummon: (s) => summons.push(s),
    onResolved: () => { resolvedCount++ },
    log: (e) => logs.push(e),
    now: () => currentNow,
    sleep: async (ms, signal) => {
      if (signal?.aborted) return
      currentNow += ms
      options?.onWait?.()
      await Promise.resolve()
    }
  })

  const emitSnap = (patch?: Partial<{ modalOpen: boolean; loggedIn: boolean; pageKind: PageSnapshotEx['page']; live: boolean }>) => {
    if (patch?.modalOpen !== undefined) modalOpen = patch.modalOpen
    if (patch?.loggedIn !== undefined) loggedIn = patch.loggedIn
    if (patch?.pageKind !== undefined) pageKind = patch.pageKind
    if (patch?.live !== undefined) live = patch.live
    const snap = currentSnap()
    for (const fn of snapListeners) fn(snap)
  }

  const setMode = (next: EngineState['mode']) => {
    mode = next
    const st = engineState()
    for (const fn of stateListeners) fn(st)
  }

  const advance = (ms: number) => {
    currentNow += ms
  }

  const flush = async () => {
    for (let i = 0; i < 40; i++) await Promise.resolve()
  }

  return {
    dismisser,
    emitSnap,
    setMode,
    advance,
    flush,
    get clicks() { return clicks },
    get modalOpen() { return modalOpen },
    alerts,
    clearedAlerts,
    logs,
    summons,
    get resolvedCount() { return resolvedCount }
  }
}

describe('RD-0072：百应“长时间未操作”闲置保护弹窗自动点击“恢复”控制器', () => {
  it('RD-0026：页面没有在刷新：先不点、也不暂停，恢复刷新后再点一次；等的时候被暂停就不点了', async () => {
    vi.useFakeTimers()
    try {
      for (const paused of [false, true]) {
        // 第二次问（点之前核对）才发现停了，也一样等
        let asks = 0
        let drawing = false
        const h = makeHarness({ mode: 'running', undrawn: () => !drawing && ++asks !== 3 })
        h.emitSnap({ modalOpen: true })
        await vi.advanceTimersByTimeAsync(5000)
        expect(asks).toBeGreaterThan(4)
        expect(h.clicks).toBe(0)
        expect(h.summons).toEqual([])
        if (paused) h.setMode('paused')
        drawing = true
        await vi.advanceTimersByTimeAsync(3000)
        expect(h.clicks).toBe(paused ? 0 : 1)
        expect(h.modalOpen).toBe(paused)
        expect(h.summons).toEqual([])
        h.dismisser.dispose()
      }
    } finally {
      vi.useRealTimers()
    }
  })

  it('RD-0026：页面一直不刷新：同一个弹窗等满 20 秒就告警、暂停、调到前面，不无限重试；运营点“恢复”后重新等', async () => {
    vi.useFakeTimers()
    try {
      let drawing = false
      let asks = 0
      const h = makeHarness({ mode: 'running', undrawn: () => !drawing && ++asks > 0 })
      const tick = async (sec: number) => {
        for (let i = 0; i < sec; i++) {
          h.advance(1000)
          await vi.advanceTimersByTimeAsync(1000)
        }
      }
      h.emitSnap({ modalOpen: true })
      await tick(19)
      expect(h.summons).toEqual([])
      expect(h.alerts).toEqual([])
      await tick(2)
      expect(h.clicks).toBe(0)
      expect(h.summons.map((s) => s.reason)).toEqual(['idleModal'])
      expect(h.alerts).toEqual([{ code: 'pageBlocked', message: IDLE_MODAL_UNDRAWN_ALERT_MESSAGE }])
      expect(h.logs).toHaveLength(1)
      expect(h.logs[0]!.detail).toContain('等了 20 秒，一次都没有点')
      // 上层收到信号会暂停。之后不再问页面，告警也不改口
      h.setMode('paused')
      const before = asks
      h.emitSnap()
      await tick(5)
      expect(asks).toBe(before)
      expect(h.alerts).toHaveLength(1)
      // 运营点“恢复”，弹窗还在、页面也还没好：重新等，不马上又暂停；画起来就点掉
      h.setMode('running')
      await tick(10)
      expect(h.summons).toHaveLength(1)
      drawing = true
      await tick(2)
      expect(h.clicks).toBe(1)
      expect(h.modalOpen).toBe(false)
      expect(h.summons).toHaveLength(1)
      h.dismisser.dispose()
    } finally {
      vi.useRealTimers()
    }
  })

  it('运行中且已开播时自动定位并点击“恢复”，回读关闭后记录审计日志、不暂停也不切回原页', async () => {
    const h = makeHarness({ mode: 'running' })
    h.emitSnap({ modalOpen: true })
    await h.flush()

    expect(h.clicks).toBe(1)
    expect(h.modalOpen).toBe(false)
    expect(h.summons).toEqual([])
    expect(h.alerts).toEqual([])
    expect(h.logs).toHaveLength(1)
    expect(h.logs[0]!.summary).toContain('已自动点击百应“长时间未操作”保护弹窗“恢复”并确认关闭')
    h.dismisser.dispose()
  })

  it('暂停态严格零点击并仅发告警提醒；运营点击控制台“恢复”切入运行态后立即自动点击并清告警', async () => {
    const h = makeHarness({ mode: 'paused' })
    h.emitSnap({ modalOpen: true })
    await h.flush()

    expect(h.clicks).toBe(0)
    expect(h.modalOpen).toBe(true)
    expect(h.summons).toEqual([])
    expect(h.alerts).toHaveLength(1)
    expect(h.alerts[0]!.code).toBe('pageBlocked')
    expect(h.alerts[0]!.message).toContain('当前已暂停，软件未点击')

    // 运营点击控制台“恢复”进入 running -> 立刻自动点击百应弹窗“恢复”
    h.setMode('running')
    await h.flush()

    expect(h.clicks).toBe(1)
    expect(h.modalOpen).toBe(false)
    expect(h.clearedAlerts).toContain('pageBlocked')
    expect(h.summons).toEqual([])
    expect(h.logs.some((l) => l.summary.includes('已自动点击'))).toBe(true)
    h.dismisser.dispose()
  })

  it('只读模式（allowAutoClick=false）严格零点击，保持 RD-0066 告警与调出原页行为', async () => {
    const h = makeHarness({ mode: 'running', allowAutoClick: false })
    h.emitSnap({ modalOpen: true })
    await h.flush()

    expect(h.clicks).toBe(0)
    expect(h.alerts).toHaveLength(1)
    expect(h.alerts[0]!.code).toBe('pageBlocked')
    expect(h.summons).toHaveLength(1)
    expect(h.summons[0]!.reason).toBe('idleModal')

    h.emitSnap({ modalOpen: false })
    expect(h.clearedAlerts).toContain('pageBlocked')
    expect(h.resolvedCount).toBe(1)
    h.dismisser.dispose()
  })

  it('未开播时严格零点击', async () => {
    const h = makeHarness({ mode: 'running', liveStartedAt: undefined as unknown as number })
    h.emitSnap({ modalOpen: true, live: false })
    await h.flush()

    expect(h.clicks).toBe(0)
    expect(h.alerts).toHaveLength(1)
    h.dismisser.dispose()
  })

  it('点击后弹窗未关闭（sticky）：最多点 1 次，回读超时后立即降级发 pageBlocked 告警、调出原页并记失败日志', async () => {
    const h = makeHarness({ mode: 'running', sticky: true, verifyTimeoutMs: 120, verifyPollMs: 30 })
    h.emitSnap({ modalOpen: true })
    await h.flush()

    expect(h.clicks).toBe(1)
    expect(h.modalOpen).toBe(true)
    expect(h.alerts).toHaveLength(1)
    expect(h.alerts[0]!.code).toBe('pageBlocked')
    expect(h.alerts[0]!.message).toContain('未成功')
    expect(h.summons).toHaveLength(1)
    expect(h.summons[0]!.reason).toBe('idleModal')
    expect(h.logs.some((l) => l.summary.includes('未能自动恢复'))).toBe(true)

    // 同一轮弹窗持续上报快照不会再次点击
    h.emitSnap({ modalOpen: true })
    await h.flush()
    expect(h.clicks).toBe(1)
    h.dismisser.dispose()
  })

  it('冷却期防循环：60 秒内再次弹出直接降级不重复点击；满冷却期后恢复自动点击', async () => {
    const h = makeHarness({ mode: 'running', cooldownMs: 60_000 })
    // 第一次成功自动关闭
    h.emitSnap({ modalOpen: true })
    await h.flush()
    expect(h.clicks).toBe(1)
    expect(h.modalOpen).toBe(false)

    // 10 秒后再次弹出 -> 命中冷却期，零点击，立刻降级调出
    h.advance(10_000)
    h.emitSnap({ modalOpen: true })
    await h.flush()
    expect(h.clicks).toBe(1)
    expect(h.summons).toHaveLength(1)
    expect(h.alerts[0]!.message).toContain('短时间内再次弹出')

    // 人工关闭后，再过 60 秒以上再次弹出 -> 冷却结束，可再次自动关闭
    h.emitSnap({ modalOpen: false })
    h.advance(61_000)
    h.emitSnap({ modalOpen: true })
    await h.flush()
    expect(h.clicks).toBe(2)
    expect(h.modalOpen).toBe(false)
    h.dismisser.dispose()
  })

  it('找不到唯一“恢复”按钮（如验证码弹窗）或按钮被禁用时：零点击并立即降级', async () => {
    const h = makeHarness({ mode: 'running', locateResult: { found: false } })
    h.emitSnap({ modalOpen: true })
    await h.flush()

    expect(h.clicks).toBe(0)
    expect(h.summons).toHaveLength(1)
    expect(h.alerts[0]!.code).toBe('pageBlocked')
    expect(h.logs[0]!.detail).toContain('未定位到唯一可点击的“恢复”按钮')
    h.dismisser.dispose()
  })

  it('点击后跳转到登录页：立即降级交由人工处理', async () => {
    const h = makeHarness({ mode: 'running', loginAfterClick: true })
    h.emitSnap({ modalOpen: true })
    await h.flush()

    expect(h.clicks).toBe(1)
    expect(h.summons).toHaveLength(1)
    expect(h.logs[0]!.detail).toContain('登录状态')
    h.dismisser.dispose()
  })

  it('点了没关掉、已经暂停：页面再报多少次，告警都还是“未成功”，不改口说没点过（RD-0098）', async () => {
    const h = makeHarness({ mode: 'running', sticky: true, verifyTimeoutMs: 120, verifyPollMs: 30 })
    h.emitSnap({ modalOpen: true })
    await h.flush()
    h.setMode('paused')
    for (let i = 0; i < 3; i++) h.emitSnap()
    await h.flush()

    expect(h.clicks).toBe(1)
    expect(h.alerts).toHaveLength(1)
    expect(h.alerts[0]!.message).toContain('未成功')

    // 人工关掉以后又弹出来一个新的：这一个确实没点过，照实说
    h.emitSnap({ modalOpen: false })
    expect(h.clearedAlerts).toEqual(['pageBlocked'])
    h.emitSnap({ modalOpen: true })
    expect(h.alerts.at(-1)!.message).toContain('当前已暂停，软件未点击')
    h.dismisser.dispose()
  })

  it('找不到“恢复”按钮、一次没点：暂停后告警也不变（RD-0098）', async () => {
    const h = makeHarness({ mode: 'running', locateResult: { found: false } })
    h.emitSnap({ modalOpen: true })
    await h.flush()
    h.setMode('paused')
    h.emitSnap()

    expect(h.clicks).toBe(0)
    expect(h.alerts).toHaveLength(1)
    h.dismisser.dispose()
  })

  it('点完还在等它关掉时被别的原因暂停：告警写明点过一次，不说没点过（RD-0098）', async () => {
    let pause = (): void => {}
    const h = makeHarness({ mode: 'running', sticky: true, verifyTimeoutMs: 300, verifyPollMs: 30, onWait: () => pause() })
    pause = () => h.setMode('paused')
    h.emitSnap({ modalOpen: true })
    await h.flush()
    h.emitSnap()

    expect(h.clicks).toBe(1)
    expect(h.summons).toEqual([])
    expect(h.alerts).toHaveLength(1)
    expect(h.alerts[0]!.message).toContain('已经点过一次')
    expect(h.alerts[0]!.message).not.toContain('软件未点击')
    h.dismisser.dispose()
  })

  it('点之前刚好被暂停、没点出去：不占 60 秒的名额，点“恢复”后照样会点（RD-0098）', async () => {
    let pause = (): void => {}
    const h = makeHarness({ mode: 'running', beforeRecheck: () => pause() })
    pause = () => {
      pause = () => {}
      h.setMode('paused')
    }
    h.emitSnap({ modalOpen: true })
    await h.flush()
    expect(h.clicks).toBe(0)
    h.emitSnap()
    expect(h.alerts.at(-1)!.message).toContain('当前已暂停，软件未点击')

    h.advance(5_000)
    h.setMode('running')
    await h.flush()
    expect(h.clicks).toBe(1)
    expect(h.modalOpen).toBe(false)
    expect(h.summons).toEqual([])
    h.dismisser.dispose()
  })

  it('暂停中弹出、恢复后点了没关掉又被暂停：页面不再变化也马上改成“已经点过一次”（RD-0098）', async () => {
    let pause = (): void => {}
    const h = makeHarness({ mode: 'paused', sticky: true, verifyTimeoutMs: 300, verifyPollMs: 30, onWait: () => pause() })
    h.emitSnap({ modalOpen: true })
    expect(h.alerts.at(-1)!.message).toContain('当前已暂停，软件未点击')
    pause = () => h.setMode('paused')
    h.setMode('running')
    await h.flush()

    expect(h.clicks).toBe(1)
    expect(h.alerts.at(-1)!.message).toContain('已经点过一次')
    h.dismisser.dispose()
  })

  it('同一个弹窗一直没关，马上点“恢复”：不说“再次弹出”；运营关掉过告警也重新提（RD-0098）', async () => {
    const h = makeHarness({ mode: 'running', sticky: true, verifyTimeoutMs: 120, verifyPollMs: 30 })
    h.emitSnap({ modalOpen: true })
    await h.flush()
    h.setMode('paused')
    h.advance(5_000)
    h.setMode('running')
    await h.flush()

    expect(h.clicks).toBe(1)
    expect(h.alerts).toHaveLength(2)
    expect(h.alerts[1]!.message).toContain('未成功')
    expect(h.summons).toHaveLength(2)
    h.dismisser.dispose()
  })

  it('没开播：告警说没开播不会点，不说“已暂停”（RD-0098）', async () => {
    const h = makeHarness({ mode: 'running', liveStartedAt: undefined as unknown as number })
    h.emitSnap({ modalOpen: true, live: false })
    await h.flush()

    expect(h.clicks).toBe(0)
    expect(h.alerts.at(-1)!.message).toContain('还没开播')
    expect(h.alerts.at(-1)!.message).not.toContain('已暂停')
    h.dismisser.dispose()
  })

  it('点了没关掉以后下播，再点“恢复”：原来那条“未成功”不被换掉（RD-0098）', async () => {
    const h = makeHarness({ mode: 'running', liveStartedAt: undefined as unknown as number, sticky: true, verifyTimeoutMs: 120, verifyPollMs: 30 })
    h.emitSnap({ modalOpen: true })
    await h.flush()
    h.setMode('paused')
    h.emitSnap({ live: false })
    h.setMode('running')
    h.emitSnap()
    await h.flush()

    expect(h.clicks).toBe(1)
    expect(h.alerts).toHaveLength(1)
    expect(h.alerts[0]!.message).toContain('未成功')
    h.dismisser.dispose()
  })

  it('等页面刷新的时候被暂停、页面不再变化：马上写上“已暂停，软件未点击”（RD-0098）', async () => {
    const h = makeHarness({ mode: 'running', undrawn: () => true })
    h.emitSnap({ modalOpen: true })
    await h.flush()
    expect(h.alerts).toEqual([])
    h.setMode('paused')

    expect(h.clicks).toBe(0)
    expect(h.alerts.at(-1)!.message).toContain('当前已暂停，软件未点击')
    h.dismisser.dispose()
  })
})
