import { EventEmitter } from 'node:events'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { PageRules, Rect } from '@shared/adapter'
import type { ActionRecord } from '@shared/types'
import { DEFAULT_LIMITS, DEFAULT_VOICE } from '@shared/types'
import { PAGE_EVENTS_EX, type PageSnapshotEx } from '../../preload/page/protocol'
import { BAIYING_RULES, MOCK_RULES } from '../../preload/page/defaultRules'

const hoisted = await vi.hoisted(async () => {
  /** 软件自己另开的后台页用哪个假的 webContents */
  const state: { next?: unknown } = {}
  class FakeWebContentsView {
    webContents: unknown
    private visible = false
    constructor(wc?: unknown) {
      this.webContents = wc && typeof wc === 'object' && 'webPreferences' in wc ? state.next : wc
      if (wc && typeof wc === 'object' && 'webPreferences' in wc) state.next = undefined
    }
    getVisible = () => this.visible
    setVisible = (v: boolean) => { this.visible = v }
    setBounds = vi.fn()
  }
  const windows: Array<{
    isDestroyed: () => boolean
    contentView: { children: FakeWebContentsView[]; addChildView: ReturnType<typeof vi.fn>; removeChildView: ReturnType<typeof vi.fn> }
    once: ReturnType<typeof vi.fn>
    removeListener: ReturnType<typeof vi.fn>
  }> = []
  class FakeBaseWindow {
    static getAllWindows = () => windows
  }
  return Object.assign(state, { FakeWebContentsView, FakeBaseWindow, windows })
})

vi.mock('electron', () => ({
  app: { isPackaged: false },
  BaseWindow: hoisted.FakeBaseWindow,
  WebContentsView: hoisted.FakeWebContentsView
}))

import { createEngine } from '../engine'
import { createMemoryLogStore } from '../store'
import type { PageBridgeEx } from './bridge'
import { installBackgroundExplain, isFatalBackgroundReason } from './backgroundExplain'
import { createExecutor } from './executor'
import { connectPageToEngine } from './wire'

const RULES = { ...BAIYING_RULES, urlPatterns: MOCK_RULES.urlPatterns }
const LIVE_URL = 'https://buyin.jinritemai.com/dashboard/live/control'
const BTN_RECT: Rect = { x: 200, y: 200, width: 68, height: 32 }

function makeFront() {
  const session = { id: 'sess-1' }
  const front = Object.assign(new EventEmitter(), {
    session,
    ipc: new EventEmitter(),
    getURL: () => LIVE_URL,
    isDestroyed: () => false,
    isFocused: () => false,
    isLoadingMainFrame: () => false,
    send: vi.fn(),
    sendInputEvent: vi.fn(),
    insertText: vi.fn(),
    getZoomFactor: () => 1
  })
  const view = new hoisted.FakeWebContentsView(front)
  view.setVisible(false)
  const host = {
    isDestroyed: () => false,
    contentView: {
      children: [view],
      addChildView: vi.fn(),
      removeChildView: vi.fn()
    },
    once: vi.fn(),
    removeListener: vi.fn()
  }
  hoisted.windows.length = 0
  hoisted.windows.push(host)
  return { front, view, host, session }
}

function makeItems(count = 10) {
  return Array.from({ length: count }, (_, idx) => {
    const n = idx + 1
    return {
      cartIndex: n,
      title: `${n}号热卖鞋`,
      pageRowId: `180000000000001000${n}`
    }
  })
}

function buildSnap(items: ReturnType<typeof makeItems>, windowIndexes: number[], explaining: number | undefined, at: number): PageSnapshotEx {
  const cart = windowIndexes.map((i) => {
    const item = items[i - 1]!
    return { ...item, explaining: explaining === i }
  })
  const exp = cart.find((r) => r.explaining)
  return {
    at,
    url: LIVE_URL,
    page: 'liveConsole',
    loggedIn: true,
    live: true,
    cartPartial: true,
    cartTotalEstimate: items.length,
    cart,
    ...(exp ? { currentExplainCartIndex: exp.cartIndex } : {}),
    grants: [],
    missing: []
  }
}

function makeExplainRecord(cartIndex: number, createdAt = 2000): ActionRecord {
  return {
    id: `act-explain-${cartIndex}-${createdAt}`,
    kind: 'explain',
    feature: 'F2',
    level: 'confirm',
    cartIndex,
    reason: { type: 'manual', by: 'operator' },
    summary: `讲解 ${cartIndex} 号`,
    createdAt,
    status: 'executing',
    statusAt: createdAt
  }
}

describe('RD-0076：后台原页虚拟列表切品与 reset 后恢复持续讲解回归测试', () => {
  it('真实百应（id=missing、无 productId、仅 pageRowId+title）：5 号滚出视口带 unverifiedSince 后，连续切品 3 号与 6 号滚回 5 号成功且不触发接管', async () => {
    const { front } = makeFront()
    const logStore = createMemoryLogStore()
    const engine = createEngine({ logStore, allowAuto: true })
    engine.setConfig({
      products: [],
      voice: DEFAULT_VOICE,
      timeline: [],
      levels: { F1: 'hint', F2: 'confirm', F3: 'hint' },
      limits: DEFAULT_LIMITS,
      keepExplain: { enabled: true, intervalSec: 10 }
    })
    engine.resume()

    const items = makeItems(10)
    let windowIndexes = [3, 4, 5, 6]
    let explaining: number | undefined = 5
    let tick = 1000
    let pendingClickTarget: number | undefined
    const snapListeners = new Set<(s: PageSnapshotEx) => void>()

    const makeCurrent = () => buildSnap(items, windowIndexes, explaining, ++tick)
    const emitSnap = () => {
      const s = makeCurrent()
      for (const fn of snapListeners) fn(s)
      return s
    }

    const source = {
      getSnapshot: async () => makeCurrent(),
      onSnapshot: (fn: (s: PageSnapshotEx) => void) => {
        snapListeners.add(fn)
        return () => { snapListeners.delete(fn) }
      },
      onManualAction: () => () => {},
      cartView: async () => ({
        rows: windowIndexes.map((cartIndex, idx) => ({
          cartIndex,
          rect: { x: 0, y: 100 + idx * 60, width: 600, height: 56 },
          visible: 'full' as const
        })),
        wheelPoint: { x: 300, y: 200 },
        visibleHeight: 240,
        rowHeight: 60,
        scrollTop: (windowIndexes[0]! - 1) * 60,
        atStart: windowIndexes[0] === 1,
        atEnd: windowIndexes[windowIndexes.length - 1] === items.length
      }),
      scrollCartBy: async (deltaY: number) => {
        const shift = deltaY < 0 ? -4 : 4
        const start = Math.max(1, Math.min(items.length - 3, windowIndexes[0]! + shift))
        windowIndexes = [start, start + 1, start + 2, start + 3]
        return deltaY
      },
      locate: async (target: { cartIndex?: number; type?: string }) => {
        if (!target.cartIndex || !windowIndexes.includes(target.cartIndex)) return { found: false }
        pendingClickTarget = target.cartIndex
        const text = explaining === target.cartIndex ? '取消讲解' : '讲解'
        return { found: true, visible: true, rect: BTN_RECT, text }
      },
      clickAt: async (_rect: Rect, _signal?: AbortSignal, recheck?: () => Promise<void>) => {
        await recheck?.()
        if (pendingClickTarget !== undefined) explaining = pendingClickTarget
      }
    } as unknown as PageBridgeEx

    const connection = connectPageToEngine(source, engine)
    const bg = installBackgroundExplain(front as never, source, RULES, engine, connection.catalog)!
    const exec = createExecutor({ bridge: source, backgroundAction: bg.execute, verifyPollMs: 10, verifyTimeoutMs: 300, seek: { settlePollMs: 10, settleTimeoutMs: 50 } })

    // 预填充目录 1..10 号，并让引擎记录 5 号在讲
    windowIndexes = [1, 2, 3, 4]
    emitSnap()
    windowIndexes = [3, 4, 5, 6]
    emitSnap()
    windowIndexes = [7, 8, 9, 10]
    emitSnap()

    // 此时 5 号已滚出视口，engine.currentExplain 带 unverifiedSince
    expect(engine.getState().currentExplain).toMatchObject({ cartIndex: 5, title: '5号热卖鞋', unverifiedSince: expect.any(Number) })

    // 切品 3 号：从 [7..10] 滚回 [3..6]，把 5 号滚回视口
    const res3 = await exec.execute(makeExplainRecord(3, 5000), new AbortController().signal)
    expect(res3).toMatchObject({ ok: true, verified: true })
    expect(explaining).toBe(3)
    expect(engine.getState().mode).toBe('running')
    expect(engine.getState().alerts).toEqual([])
    expect(bg.diagnostics().at(-1)?.readbackResult).toBe('verified')

    // 同步快照让引擎知道 3 号在讲，再滚离视口后切品 6 号
    emitSnap()
    windowIndexes = [7, 8, 9, 10]
    emitSnap()
    expect(engine.getState().currentExplain).toMatchObject({ cartIndex: 3, unverifiedSince: expect.any(Number) })

    const res6 = await exec.execute(makeExplainRecord(6, 6000), new AbortController().signal)
    expect(res6).toMatchObject({ ok: true, verified: true })
    expect(explaining).toBe(6)
    expect(engine.getState().mode).toBe('running')
    expect(engine.getState().alerts).toEqual([])
    expect(bg.diagnostics().at(-1)?.readbackResult).toBe('verified')

    bg.dispose()
    connection.dispose()
  })

  it('backgroundExplain.reset() 触发 takeover(pageSummoned) 后，运营点恢复（resume）不会误报“暂停期间运营点了停止持续讲解”，且自动接上持续讲解', async () => {
    const { front } = makeFront()
    const logStore = createMemoryLogStore()
    const engine = createEngine({ logStore, allowAuto: true })
    engine.setConfig({
      products: [],
      voice: DEFAULT_VOICE,
      timeline: [],
      levels: { F1: 'hint', F2: 'confirm', F3: 'hint' },
      limits: DEFAULT_LIMITS,
      keepExplain: { enabled: true, intervalSec: 10 }
    })
    engine.resume()

    const items = makeItems(6)
    const snap = buildSnap(items, [3, 4, 5, 6], 5, 1000)
    const snapListeners = new Set<(s: PageSnapshotEx) => void>()

    const source = {
      getSnapshot: async () => snap,
      onSnapshot: (fn: (s: PageSnapshotEx) => void) => {
        snapListeners.add(fn)
        return () => { snapListeners.delete(fn) }
      },
      onManualAction: () => () => {},
      cartView: async () => ({
        rows: snap.cart.map((r, idx) => ({ cartIndex: r.cartIndex, rect: { x: 0, y: 100 + idx * 60, width: 600, height: 56 }, visible: 'full' as const })),
        wheelPoint: { x: 300, y: 200 },
        visibleHeight: 240,
        rowHeight: 60,
        scrollTop: 0
      }),
      scrollCartBy: async () => 0,
      locate: async (target: { passive?: boolean }) => ({
        found: true,
        // 点击前重检坐标漂移，触发真实的 backgroundExplain.reset()
        rect: target.passive ? { x: 260, y: 200, width: 68, height: 32 } : BTN_RECT,
        text: '讲解',
        visible: true
      }),
      clickAt: async (_rect: Rect, _signal?: AbortSignal, recheck?: () => Promise<void>) => {
        await recheck?.()
      }
    } as unknown as PageBridgeEx

    const connection = connectPageToEngine(source, engine)
    const bg = installBackgroundExplain(front as never, source, RULES, engine, connection.catalog, false, undefined, () => false)!
    for (const fn of snapListeners) fn(snap)

    // 5 号在讲，持续讲解已启动
    expect(engine.getState().keepExplain?.cartIndex).toBe(5)

    // 执行切品 3 号，在 clickAt 重检时触发 reset() → takeover('pageSummoned')
    const exec = createExecutor({ bridge: source, backgroundAction: bg.execute, verifyPollMs: 10, verifyTimeoutMs: 100 })
    await exec.execute(makeExplainRecord(3, 2000), new AbortController().signal)

    expect(engine.getState().mode).toBe('paused')
    expect(engine.getState().pausedBy).toBe('pageSummoned')
    expect(engine.getState().keepExplain).toBeUndefined()

    // 运营未点过“停止持续讲解”，直接点“恢复” → 必须自动接上 5 号持续讲解
    engine.resume()
    expect(engine.getState().mode).toBe('running')
    expect(engine.getState().keepExplain?.cartIndex).toBe(5)
    const logs = logStore.recent(50)
    expect(logs.some((l) => l.summary.includes('暂停期间运营点了“停止持续讲解”'))).toBe(false)

    // 对比：若暂停期间运营真的点了 stopKeepExplain()，再恢复则不自动接上
    engine.takeover('pageSummoned')
    engine.stopKeepExplain()
    engine.resume()
    expect(engine.getState().keepExplain).toBeUndefined()
    expect(logStore.recent(50).some((l) => l.summary.includes('暂停期间运营点了“停止持续讲解”'))).toBe(true)

    bg.dispose()
    connection.dispose()
  })

  it('关闭覆盖模式（overrideManualWhileRunning=false）时 browseGuard 收到浏览页人工操作暂停后不重复记账，且恢复后正常接上持续讲解', () => {
    const { front, session } = makeFront()
    const logStore = createMemoryLogStore()
    const engine = createEngine({ logStore, allowAuto: true })
    engine.setConfig({
      products: [],
      voice: DEFAULT_VOICE,
      timeline: [],
      levels: { F1: 'hint', F2: 'confirm', F3: 'hint' },
      limits: DEFAULT_LIMITS,
      keepExplain: { enabled: true, intervalSec: 10 }
    })
    engine.resume()

    const items = makeItems(6)
    const snap = buildSnap(items, [3, 4, 5, 6], 5, 1000)
    const snapListeners = new Set<(s: PageSnapshotEx) => void>()
    const source = {
      getSnapshot: async () => snap,
      onSnapshot: (fn: (s: PageSnapshotEx) => void) => {
        snapListeners.add(fn)
        return () => { snapListeners.delete(fn) }
      },
      onManualAction: () => () => {}
    } as unknown as PageBridgeEx

    const connection = connectPageToEngine(source, engine)
    const bg = installBackgroundExplain(front as never, source, RULES, engine, connection.catalog, false, undefined, () => false)!
    for (const fn of snapListeners) fn(snap)
    expect(engine.getState().keepExplain?.cartIndex).toBe(5)

    const copy = Object.assign(new EventEmitter(), {
      session,
      ipc: new EventEmitter(),
      getURL: () => LIVE_URL,
      isDestroyed: () => false,
      isLoadingMainFrame: () => false,
      send: vi.fn(),
      sendInputEvent: vi.fn(),
      insertText: vi.fn(),
      getZoomFactor: () => 1
    })

    const noteSpy = vi.spyOn(engine, 'noteManualAction')
    front.emit('wzk-browse-page', copy)
    copy.ipc.emit('page:manualAction', {}, { kind: 'explain', text: '讲解', at: 2000 })
    // 已进入 denied/paused 后，重复到来的 manualAction/explainIntent 不应再重复记账
    copy.ipc.emit('page:manualAction', {}, { kind: 'explain', text: '讲解', at: 2010 })
    copy.ipc.emit(PAGE_EVENTS_EX.explainIntent, {})

    expect(noteSpy).toHaveBeenCalledTimes(1)
    expect(engine.getState().mode).toBe('paused')
    expect(engine.getState().alerts.find((a) => a.code === 'pageActionFailed')?.message).toContain('已优先让人工操作')

    // 运营点恢复：自动接上持续讲解，不误报“暂停期间运营点了停止持续讲解”
    engine.resume()
    expect(engine.getState().keepExplain?.cartIndex).toBe(5)
    expect(logStore.recent(50).some((l) => l.summary.includes('暂停期间运营点了“停止持续讲解”'))).toBe(false)

    bg.dispose()
    connection.dispose()
  })
})

describe('RD-0081：接管中覆盖运营手动操作、非致命失败不退出接管与致命安全护栏', () => {
  function makePopRecord(cartIndex: number, createdAt = 2000): ActionRecord {
    return {
      id: `act-pop-${cartIndex}-${createdAt}`,
      kind: 'explainPop',
      feature: 'F2',
      level: 'confirm',
      cartIndex,
      reason: { type: 'keepExplain', cartIndex, round: 1 },
      summary: `续弹 ${cartIndex} 号`,
      createdAt,
      status: 'executing',
      statusAt: createdAt
    }
  }

  it('接管中运营在原页或浏览页手动切换讲解商品：不中断、不退出接管、browseGuard 保持 ready，后续切品成功覆盖', async () => {
    const { front, session } = makeFront()
    const engine = createEngine({ logStore: createMemoryLogStore(), allowAuto: true })
    engine.setConfig({
      products: [],
      voice: DEFAULT_VOICE,
      timeline: [],
      levels: { F1: 'hint', F2: 'confirm', F3: 'hint' },
      limits: DEFAULT_LIMITS,
      keepExplain: { enabled: true, intervalSec: 10 }
    })
    engine.resume()

    const items = makeItems(6)
    let explaining: number | undefined = 5
    let tick = 1000
    let pendingTarget: number | undefined
    const snapListeners = new Set<(s: PageSnapshotEx) => void>()
    const manualListeners = new Set<(a: { kind: 'explain' | 'explainPop' | 'replyComment'; text: string; at: number }) => void>()
    const currentSnap = (): PageSnapshotEx => ({
      ...buildSnap(items, [1, 2, 3, 4, 5, 6], explaining, ++tick),
      cartPartial: false,
      liveIdentity: { account: '1001', shop: '2002', room: '3003' }
    })
    const emitSnap = () => {
      const s = currentSnap()
      for (const fn of snapListeners) fn(s)
      return s
    }

    const source = {
      getSnapshot: async () => currentSnap(),
      onSnapshot: (fn: (s: PageSnapshotEx) => void) => { snapListeners.add(fn); return () => { snapListeners.delete(fn) } },
      onManualAction: (fn: (a: { kind: 'explain' | 'explainPop' | 'replyComment'; text: string; at: number }) => void) => {
        manualListeners.add(fn)
        return () => { manualListeners.delete(fn) }
      },
      cartView: async () => ({
        rows: items.map((r, idx) => ({ cartIndex: r.cartIndex, rect: { x: 0, y: 100 + idx * 50, width: 600, height: 48 }, visible: 'full' as const })),
        wheelPoint: { x: 300, y: 200 },
        visibleHeight: 400,
        rowHeight: 50,
        scrollTop: 0,
        operatorInputAgoMs: 100
      }),
      scrollCartBy: async () => 0,
      locate: async (target: { cartIndex?: number; type?: string; button?: string }) => {
        if (!target.cartIndex) return { found: false }
        pendingTarget = target.cartIndex
        const isExp = explaining === target.cartIndex
        const text = target.type === 'cartButton' && target.button === 'explainPop'
          ? (isExp ? '弹出讲解卡' : '')
          : (isExp ? '取消讲解' : '讲解')
        return text ? { found: true, visible: true, rect: BTN_RECT, text } : { found: false }
      },
      clickAt: async (_rect: Rect, _signal?: AbortSignal, recheck?: () => Promise<void>) => {
        // 模拟执行期间运营在百应原页/浏览页点击手动切到了 2 号
        explaining = 2
        for (const fn of manualListeners) fn({ kind: 'explain', text: '讲解', at: Date.now() })
        front.ipc.emit(PAGE_EVENTS_EX.explainIntent, {})
        await recheck?.()
        if (pendingTarget !== undefined) explaining = pendingTarget
      }
    } as unknown as PageBridgeEx

    const connection = connectPageToEngine(source, engine)
    const bg = installBackgroundExplain(front as never, source, RULES, engine, connection.catalog)!
    const exec = createExecutor({ bridge: source, backgroundAction: bg.execute, verifyPollMs: 10, verifyTimeoutMs: 300 })
    const initialSnap = emitSnap()

    // 绑定浏览页并进入 ready
    const copy = Object.assign(new EventEmitter(), {
      session,
      ipc: new EventEmitter(),
      getURL: () => LIVE_URL,
      isDestroyed: () => false,
      isLoadingMainFrame: () => false,
      send: vi.fn((channel: string, msg: { id: number }) => {
        if (channel === 'page:snapshot') {
          queueMicrotask(() => copy.ipc.emit('page:reply', {}, { id: msg.id, ok: true, result: { ...initialSnap, cart: [], browsing: true, currentProduct: 'prod-2' } }))
        }
      }),
      sendInputEvent: vi.fn(),
      insertText: vi.fn(),
      getZoomFactor: () => 1
    })
    front.emit('wzk-browse-page', copy)
    copy.ipc.emit('page:snapshotChanged', {}, { ...initialSnap, cart: [], browsing: true, currentProduct: 'prod-2' })
    expect(bg.getState().browse.status).toBe('ready')

    // 运营在浏览页点手动讲解：browseGuard 保持 ready，引擎保持 running
    copy.ipc.emit('page:manualAction', {}, { kind: 'explain', text: '讲解', at: 2000 })
    copy.ipc.emit(PAGE_EVENTS_EX.explainIntent, {})
    expect(engine.getState().mode).toBe('running')
    expect(bg.getState().browse.status).toBe('ready')

    // 语音/自动切品到 6 号：即使执行中运营手动点到了 2 号，仍不中断、不退接管，最终成功覆盖为 6 号
    const res = await exec.execute(makeExplainRecord(6, Date.now() + 1000), new AbortController().signal)
    expect(res).toMatchObject({ ok: true, verified: true })
    expect(explaining).toBe(6)
    expect(engine.getState().mode).toBe('running')
    expect(bg.getState().browse.status).toBe('ready')

    bg.dispose()
    connection.dispose()
  })

  it('后台 explainPop 执行期间目标商品已不在讲解中（precheck 或 clickAt 前复检）：0 次点击、返回 skipped、不退出接管', async () => {
    const { front } = makeFront()
    const engine = createEngine({ logStore: createMemoryLogStore(), allowAuto: true })
    engine.setConfig({
      products: [],
      voice: DEFAULT_VOICE,
      timeline: [],
      levels: { F1: 'hint', F2: 'confirm', F3: 'hint' },
      limits: DEFAULT_LIMITS,
      keepExplain: { enabled: true, intervalSec: 10 }
    })
    engine.resume()

    const items = makeItems(6)
    let explaining: number | undefined = 5
    let switchBeforeClick = false
    let clicks = 0
    const snapListeners = new Set<(s: PageSnapshotEx) => void>()
    const makeSnap = () => ({ ...buildSnap(items, [1, 2, 3, 4, 5, 6], explaining, Date.now()), cartPartial: false })
    const source = {
      getSnapshot: async () => makeSnap(),
      onSnapshot: (fn: (s: PageSnapshotEx) => void) => { snapListeners.add(fn); return () => { snapListeners.delete(fn) } },
      onManualAction: () => () => {},
      cartView: async () => ({
        rows: items.map((r, idx) => ({ cartIndex: r.cartIndex, rect: { x: 0, y: 100 + idx * 50, width: 600, height: 48 }, visible: 'full' as const })),
        wheelPoint: { x: 300, y: 200 },
        visibleHeight: 400,
        rowHeight: 50,
        scrollTop: 0
      }),
      scrollCartBy: async () => 0,
      locate: async (target: { cartIndex?: number; type?: string; button?: string }) => {
        if (target.type === 'cartButton' && target.button === 'explainPop' && explaining === target.cartIndex) {
          return { found: true, visible: true, rect: BTN_RECT, text: '弹出讲解卡' }
        }
        return { found: false }
      },
      clickAt: async (_rect: Rect, _signal?: AbortSignal, recheck?: () => Promise<void>) => {
        if (switchBeforeClick) explaining = 2
        await recheck?.()
        clicks++
      }
    } as unknown as PageBridgeEx

    const connection = connectPageToEngine(source, engine)
    const bg = installBackgroundExplain(front as never, source, RULES, engine, connection.catalog)!
    for (const fn of snapListeners) fn(makeSnap())
    const exec = createExecutor({ bridge: source, backgroundAction: bg.execute, verifyPollMs: 10, verifyTimeoutMs: 200 })

    // 场景 1：precheck 阶段发现 5 号已被运营切到 2 号
    explaining = 2
    const res1 = await exec.execute(makePopRecord(5, Date.now() + 1000), new AbortController().signal)
    expect(res1).toMatchObject({ ok: false, verified: false, skipped: true })
    expect(res1.detail).toContain('5 号现在不在讲解中')
    expect(engine.getState().mode).toBe('running')
    expect(clicks).toBe(0)

    // 场景 2：locate 时 5 号仍在讲，clickAt 前复检瞬间被运营切到 2 号
    explaining = 5
    switchBeforeClick = true
    const res2 = await exec.execute(makePopRecord(5, Date.now() + 2000), new AbortController().signal)
    expect(res2).toMatchObject({ ok: false, verified: false, skipped: true })
    expect(res2.detail).toContain('5 号现在不在讲解中')
    expect(engine.getState().mode).toBe('running')
    expect(clicks).toBe(0)

    bg.dispose()
    connection.dispose()
  })

  it('非致命动作失败（按钮找不到/文字不符/超时未变）不退出接管；真实致命故障（登录失效/断网/跨店铺冲突/一键接管）立刻停止并暂停', async () => {
    const { front, session } = makeFront()
    const engine = createEngine({ logStore: createMemoryLogStore(), allowAuto: true })
    engine.setConfig({
      products: [],
      voice: DEFAULT_VOICE,
      timeline: [],
      levels: { F1: 'hint', F2: 'confirm', F3: 'hint' },
      limits: DEFAULT_LIMITS
    })
    engine.resume()

    const items = makeItems(6)
    let snap: PageSnapshotEx = {
      ...buildSnap(items, [1, 2, 3, 4, 5, 6], 5, 1000),
      cartPartial: false,
      liveIdentity: { account: '1001', shop: '2002', room: '3003' }
    }
    let locateMode: 'missing' | 'wrongText' | 'ok' = 'missing'
    const snapListeners = new Set<(s: PageSnapshotEx) => void>()

    const source = {
      getSnapshot: async () => snap,
      onSnapshot: (fn: (s: PageSnapshotEx) => void) => { snapListeners.add(fn); return () => { snapListeners.delete(fn) } },
      onManualAction: () => () => {},
      cartView: async () => ({
        rows: items.map((r, idx) => ({ cartIndex: r.cartIndex, rect: { x: 0, y: 100 + idx * 50, width: 600, height: 48 }, visible: 'full' as const })),
        wheelPoint: { x: 300, y: 200 },
        visibleHeight: 400,
        rowHeight: 50,
        scrollTop: 0
      }),
      scrollCartBy: async () => 0,
      locate: async () => {
        if (locateMode === 'missing') return { found: false }
        if (locateMode === 'wrongText') return { found: true, visible: true, rect: BTN_RECT, text: '未知按钮' }
        return { found: true, visible: true, rect: BTN_RECT, text: '讲解' }
      },
      clickAt: async (_rect: Rect, _signal?: AbortSignal, recheck?: () => Promise<void>) => {
        await recheck?.()
        // 不改变 explaining，触发点击后回读超时未变
      }
    } as unknown as PageBridgeEx

    const connection = connectPageToEngine(source, engine)
    const bg = installBackgroundExplain(front as never, source, RULES, engine, connection.catalog)!
    for (const fn of snapListeners) fn(snap)
    const exec = createExecutor({ bridge: source, backgroundAction: bg.execute, verifyPollMs: 10, verifyTimeoutMs: 40 })

    // 1. 按钮找不到 → 非致命，保持 running
    locateMode = 'missing'
    const rMissing = await exec.execute(makeExplainRecord(3, Date.now() + 1000), new AbortController().signal)
    expect(rMissing.ok).toBe(false)
    expect(engine.getState().mode).toBe('running')

    // 2. 按钮文字不符 → 非致命，保持 running
    locateMode = 'wrongText'
    const rWrong = await exec.execute(makeExplainRecord(3, Date.now() + 1100), new AbortController().signal)
    expect(rWrong.ok).toBe(false)
    expect(engine.getState().mode).toBe('running')

    // 3. 点击后超时未变 → 非致命，保持 running
    locateMode = 'ok'
    const rTimeout = await exec.execute(makeExplainRecord(3, Date.now() + 1200), new AbortController().signal)
    expect(rTimeout.ok).toBe(false)
    expect(engine.getState().mode).toBe('running')

    // 4. 真实致命故障：登录失效 → 立刻暂停
    snap = { ...snap, loggedIn: false, page: 'login' }
    for (const fn of snapListeners) fn(snap)
    expect(engine.getState().mode).toBe('paused')

    // 恢复后：断网 → 立刻暂停
    snap = { ...buildSnap(items, [1, 2, 3, 4, 5, 6], 5, 3000), cartPartial: false, liveIdentity: { account: '1001', shop: '2002', room: '3003' } }
    engine.resume()
    for (const fn of snapListeners) fn(snap)
    expect(engine.getState().mode).toBe('running')
    snap = { ...snap, offline: true }
    for (const fn of snapListeners) fn(snap)
    expect(engine.getState().mode).toBe('paused')

    // 恢复后：跨店铺/账号冲突 → 立刻暂停
    snap = { ...buildSnap(items, [1, 2, 3, 4, 5, 6], 5, 4000), cartPartial: false, liveIdentity: { account: '1001', shop: '2002', room: '3003' } }
    engine.resume()
    for (const fn of snapListeners) fn(snap)
    const conflictCopy = Object.assign(new EventEmitter(), {
      session,
      ipc: new EventEmitter(),
      getURL: () => LIVE_URL,
      isDestroyed: () => false,
      isLoadingMainFrame: () => false,
      send: vi.fn(),
      sendInputEvent: vi.fn(),
      insertText: vi.fn(),
      getZoomFactor: () => 1
    })
    front.emit('wzk-browse-page', conflictCopy)
    conflictCopy.ipc.emit('page:snapshotChanged', {}, { ...snap, cart: [], browsing: true, liveIdentity: { account: '1001', shop: '9999', room: '3003' } })
    expect(engine.getState().mode).toBe('paused')
    expect(bg.getState().browse.conflict).toBe(true)

    // 恢复并关闭冲突浏览页后：用户主动一键接管（engine.takeover('button')）立刻中止
    front.emit('wzk-browse-page', null)
    engine.resume()
    expect(engine.getState().mode).toBe('running')
    engine.takeover('button')
    expect(engine.getState().mode).toBe('paused')
    expect(engine.getState().pausedBy).toBe('button')

    bg.dispose()
    connection.dispose()
  })

  it('显式传入 overrideManualWhileRunning: () => false 时，原页人工操作仍立即中断正在执行的自动讲解', async () => {
    const { front } = makeFront()
    const engine = createEngine({ logStore: createMemoryLogStore(), allowAuto: true })
    engine.setConfig({ products: [], voice: DEFAULT_VOICE, timeline: [], levels: { F1: 'hint', F2: 'confirm', F3: 'hint' }, limits: DEFAULT_LIMITS })
    engine.resume()

    const items = makeItems(6)
    const snap = { ...buildSnap(items, [1, 2, 3, 4, 5, 6], 5, 1000), cartPartial: false }
    const snapListeners = new Set<(s: PageSnapshotEx) => void>()
    const manualListeners = new Set<(a: { kind: 'explain'; text: string; at: number }) => void>()
    let clicks = 0

    const source = {
      getSnapshot: async () => snap,
      onSnapshot: (fn: (s: PageSnapshotEx) => void) => { snapListeners.add(fn); return () => { snapListeners.delete(fn) } },
      onManualAction: (fn: (a: { kind: 'explain'; text: string; at: number }) => void) => {
        manualListeners.add(fn)
        return () => { manualListeners.delete(fn) }
      },
      cartView: async () => ({
        rows: items.map((r, idx) => ({ cartIndex: r.cartIndex, rect: { x: 0, y: 100 + idx * 50, width: 600, height: 48 }, visible: 'full' as const })),
        wheelPoint: { x: 300, y: 200 },
        visibleHeight: 400,
        rowHeight: 50,
        scrollTop: 0
      }),
      scrollCartBy: async () => 0,
      locate: async () => {
        // 定位期间收到运营手动操作 → 应立即中断
        for (const fn of manualListeners) fn({ kind: 'explain', text: '讲解', at: Date.now() })
        return { found: true, visible: true, rect: BTN_RECT, text: '讲解' }
      },
      clickAt: async () => { clicks++ }
    } as unknown as PageBridgeEx

    const connection = connectPageToEngine(source, engine)
    const bg = installBackgroundExplain(front as never, source, RULES, engine, connection.catalog, false, undefined, () => false)!
    for (const fn of snapListeners) fn(snap)
    const exec = createExecutor({ bridge: source, backgroundAction: bg.execute, verifyPollMs: 10, verifyTimeoutMs: 200 })

    const res = await exec.execute(makeExplainRecord(3, Date.now() + 1000), new AbortController().signal)
    expect(res).toMatchObject({ ok: false, skipped: true })
    expect(clicks).toBe(0)

    bg.dispose()
    connection.dispose()
  })
})

describe('RD-0083：读不到账号、店铺、场次时后台照常讲解，后来补上不算换场', () => {
  type Id = { account?: string; shop?: string; room?: string }
  const FULL = { account: '1001', shop: '2002', room: '3003' }
  const withId = (id?: Id): Partial<PageSnapshotEx> => ({
    observedIdentity: id,
    liveIdentity: id?.account && id.shop && id.room ? { account: id.account, shop: id.shop, room: id.room } : undefined
  })

  function setup() {
    const { front, session } = makeFront()
    const engine = createEngine({ logStore: createMemoryLogStore(), allowAuto: true })
    engine.setConfig({ products: [], voice: DEFAULT_VOICE, timeline: [], levels: { F1: 'hint', F2: 'confirm', F3: 'hint' }, limits: DEFAULT_LIMITS })
    engine.resume()

    const items = makeItems(6)
    let explaining = 5
    let tick = 1000
    let clicks = 0
    let target: number | undefined
    let id: Id | undefined
    const listeners = new Set<(s: PageSnapshotEx) => void>()
    const current = (): PageSnapshotEx => ({ ...buildSnap(items, [1, 2, 3, 4, 5, 6], explaining, ++tick), cartPartial: false, ...withId(id) })
    const source = {
      getSnapshot: async () => current(),
      onSnapshot: (fn: (s: PageSnapshotEx) => void) => { listeners.add(fn); return () => { listeners.delete(fn) } },
      onManualAction: () => () => {},
      cartView: async () => ({
        rows: items.map((r, idx) => ({ cartIndex: r.cartIndex, rect: { x: 0, y: 100 + idx * 50, width: 600, height: 48 }, visible: 'full' as const })),
        wheelPoint: { x: 300, y: 200 },
        visibleHeight: 400,
        rowHeight: 50,
        scrollTop: 0
      }),
      scrollCartBy: async () => 0,
      locate: async (t: { cartIndex?: number }) => {
        target = t.cartIndex
        return { found: true, visible: true, rect: BTN_RECT, text: explaining === t.cartIndex ? '取消讲解' : '讲解' }
      },
      clickAt: async (_rect: Rect, _signal?: AbortSignal, recheck?: () => Promise<void>) => {
        await recheck?.()
        clicks++
        explaining = target!
      }
    } as unknown as PageBridgeEx
    const connection = connectPageToEngine(source, engine)
    const bg = installBackgroundExplain(front as never, source, RULES, engine, connection.catalog)!
    const exec = createExecutor({ bridge: source, backgroundAction: bg.execute, verifyPollMs: 10, verifyTimeoutMs: 300 })

    const copySnap = (copyId?: Id): PageSnapshotEx => ({ ...current(), cart: [], browsing: true, ...withId(copyId) })
    const copy = Object.assign(new EventEmitter(), {
      session,
      ipc: new EventEmitter(),
      getURL: () => LIVE_URL,
      isDestroyed: () => false,
      isLoadingMainFrame: () => false,
      send: vi.fn((channel: string, msg: { id: number }) => {
        if (channel === 'page:snapshot') queueMicrotask(() => copy.ipc.emit('page:reply', {}, { id: msg.id, ok: true, result: copySnap() }))
      }),
      sendInputEvent: vi.fn(),
      insertText: vi.fn(),
      getZoomFactor: () => 1
    })
    return {
      engine,
      bg,
      copy,
      clicks: () => clicks,
      setId: (next?: Id) => { id = next },
      push: () => { const s = current(); for (const fn of listeners) fn(s) },
      openCopy: () => {
        front.emit('wzk-browse-page', copy)
        copy.ipc.emit('page:snapshotChanged', {}, copySnap())
      },
      explain: (n: number) => exec.execute(makeExplainRecord(n, Date.now() + 1000), new AbortController().signal),
      dispose: () => { bg.dispose(); connection.dispose() }
    }
  }

  it('打开浏览副本后不用人工确认，切品在原页点一次成功，副本没有输入', async () => {
    const t = setup()
    t.push()
    t.openCopy()
    expect(t.bg.getState().browse.status).toBe('ready')
    expect(await t.explain(3)).toMatchObject({ ok: true, verified: true })
    expect(t.clicks()).toBe(1)
    expect(t.copy.sendInputEvent).not.toHaveBeenCalled()
    expect(t.engine.getState().mode).toBe('running')
    expect(t.engine.getState().alerts).toEqual([])
    t.dispose()
  })

  it.each([false, true])('原页的账号、店铺、场次后来补上（开着浏览副本：%s）：不暂停，照常讲解；之后换了场次才停', async (withCopy) => {
    const t = setup()
    t.push()
    if (withCopy) t.openCopy()
    t.setId({ account: '1001' })
    t.push()
    // 执行前重新读原页时才发现补全了，也不算换场
    t.setId(FULL)
    expect(await t.explain(3)).toMatchObject({ ok: true, verified: true })
    t.push()
    expect(t.engine.getState().mode).toBe('running')
    expect(t.engine.getState().alerts).toEqual([])
    expect(await t.explain(6)).toMatchObject({ ok: true, verified: true })
    expect(t.clicks()).toBe(2)

    t.setId({ ...FULL, room: '9999' })
    t.push()
    expect(t.engine.getState().mode).toBe('paused')
    expect((await t.explain(2)).ok).toBe(false)
    expect(t.clicks()).toBe(2)
    t.dispose()
  })

  it.each<[string, Id | undefined]>([
    ['补全时账号换了一个', { ...FULL, account: '1009' }],
    ['补全以后又读不到', undefined]
  ])('%s：仍然停', (_name, next) => {
    const t = setup()
    t.setId(next ? { account: '1001' } : FULL)
    t.push()
    expect(t.engine.getState().mode).toBe('running')
    t.setId(next)
    t.push()
    expect(t.engine.getState().mode).toBe('paused')
    t.dispose()
  })
})

describe('RD-0085：找不到目标商品时，没有东西挡着就不接管；真的被挡住才暂停', () => {
  type Cover = { covered: number; outside: number }
  /** 目标 1 号没画出来，画着的 5～8 号都不在可视区。cover 说有没有东西挡着；滚动永远没反应 */
  function setup(cover: Cover) {
    const { front } = makeFront()
    const engine = createEngine({ logStore: createMemoryLogStore(), allowAuto: true })
    engine.setConfig({ products: [], voice: DEFAULT_VOICE, timeline: [], levels: { F1: 'hint', F2: 'confirm', F3: 'hint' }, limits: DEFAULT_LIMITS, keepExplain: { enabled: true, intervalSec: 10 } })
    engine.resume()
    const items = makeItems(10)
    const snapListeners = new Set<(s: PageSnapshotEx) => void>()
    const clicks = vi.fn()
    const hooks: { read?: () => void; scroll?: () => void } = {}
    const scrolls: number[] = []
    const source = {
      getSnapshot: async () => buildSnap(items, [5, 6, 7, 8], undefined, Date.now()),
      onSnapshot: (fn: (s: PageSnapshotEx) => void) => { snapListeners.add(fn); return () => { snapListeners.delete(fn) } },
      onManualAction: () => () => {},
      cartView: async () => {
        hooks.read?.()
        return {
          rows: [5, 6, 7, 8].map((cartIndex, i) => ({ cartIndex, rect: { x: 0, y: 900 + i * 60, width: 600, height: 60 }, visible: 'none' as const })),
          visibleHeight: 0, rowHeight: 60, scrollTop: 100, atStart: false, atEnd: false,
          diag: { full: 0, partial: 0, hidden: 4, tried: cover.covered + cover.outside, ...cover, window: { y: 403, height: 397 }, viewport: { width: 1500, height: 800 }, ownScroller: true }
        }
      },
      scrollCartBy: async (delta: number) => { scrolls.push(delta); hooks.scroll?.(); return 0 },
      locate: async () => ({ found: false }),
      clickAt: clicks
    } as unknown as PageBridgeEx
    const connection = connectPageToEngine(source, engine)
    const onSummonOriginal = vi.fn()
    const bg = installBackgroundExplain(front as never, source, RULES, engine, connection.catalog, false, onSummonOriginal)!
    for (const shown of [[1, 2, 3, 4], [5, 6, 7, 8]]) for (const fn of snapListeners) fn(buildSnap(items, shown, undefined, Date.now()))
    const exec = createExecutor({ bridge: source, backgroundAction: bg.execute, blockedWaitMs: 50, seek: { settlePollMs: 5, settleTimeoutMs: 20 } })
    let at = Date.now() + 1000
    const run = (kind: 'explain' | 'explainPop') => {
      const record = makeExplainRecord(1, ++at)
      return exec.execute(kind === 'explain' ? record : { ...record, id: `act-pop-${at}`, kind, reason: { type: 'keepExplain', cartIndex: 1, round: 1 } }, new AbortController().signal)
    }
    return { engine, run, clicks, scrolls, hooks, onSummonOriginal, dispose: () => { bg.dispose(); connection.dispose() } }
  }

  it('没有东西挡着、一直找不到：续弹前 6 次跳过，第 7 次算失败，都不接管、不调出原页', async () => {
    const t = setup({ covered: 0, outside: 0 })
    for (let n = 1; n <= 7; n++) {
      const result = await t.run('explainPop')
      expect(result.ok).toBe(false)
      expect(result.skipped === true).toBe(n <= 6)
      expect(result.detail).toContain('没找到 1 号商品')
      expect(result.detail).not.toContain('遮住')
    }
    expect(t.scrolls.length).toBeGreaterThan(0)
    expect(t.engine.getState().mode).toBe('running')
    expect(t.engine.getState().alerts).toEqual([])
    expect(t.onSummonOriginal).not.toHaveBeenCalled()
    expect(t.clicks).not.toHaveBeenCalled()
    t.dispose()
  })

  it('没有东西挡着、一直找不到：讲解这一次如实失败，不接管、不调出原页', async () => {
    const t = setup({ covered: 0, outside: 0 })
    const result = await t.run('explain')
    expect(result).toMatchObject({ ok: false, verified: false, pageBusy: true })
    expect(result).not.toHaveProperty('skipped')
    expect(t.engine.getState().mode).toBe('running')
    expect(t.onSummonOriginal).not.toHaveBeenCalled()
    expect(t.clicks).not.toHaveBeenCalled()
    t.dispose()
  })

  it.each([
    ['讲解，全被挡住', 'explain', { covered: 5, outside: 0 }],
    ['讲解，一部分在屏幕外、一部分被挡住', 'explain', { covered: 2, outside: 3 }],
    ['续弹，一部分在屏幕外、一部分被挡住', 'explainPop', { covered: 2, outside: 3 }]
  ] as const)('有东西挡着（%s）：不滚不点，仍然暂停并调出原页', async (_name, kind, cover) => {
    const t = setup(cover)
    expect((await t.run(kind)).ok).toBe(false)
    expect(t.engine.getState().mode).toBe('paused')
    expect(t.engine.getState().alerts.find((a) => a.code === 'pageActionFailed')?.message).toContain('商品列表被遮住了，没法滚动')
    expect(t.onSummonOriginal).toHaveBeenCalledTimes(1)
    expect(t.scrolls).toEqual([])
    expect(t.clicks).not.toHaveBeenCalled()
    t.dispose()
  })

  it.each(['等重画', '滚动'] as const)('%s的时候一键接管：立刻停，不点，之后也不再滚', async (when) => {
    const t = setup({ covered: 0, outside: 0 })
    let reads = 0
    if (when === '滚动') t.hooks.scroll = () => t.engine.takeover('button')
    // 前两次读是租约和续弹、找行开头的读
    else t.hooks.read = () => { if (++reads === 4) t.engine.takeover('button') }
    const result = await t.run('explain')
    expect(result).toMatchObject({ ok: false, skipped: true })
    expect(t.engine.getState().pausedBy).toBe('button')
    expect(t.scrolls).toHaveLength(when === '滚动' ? 1 : 0)
    await new Promise((resolve) => setTimeout(resolve, 60))
    expect(t.scrolls).toHaveLength(when === '滚动' ? 1 : 0)
    expect(t.clicks).not.toHaveBeenCalled()
    expect(t.onSummonOriginal).not.toHaveBeenCalled()
    t.dispose()
  })
})

describe('RD-0087：一下没读全、没就绪只算这一次没成，真故障才停掉全部', () => {
  type Patch = Partial<PageSnapshotEx>
  const FULL = { account: '1001', shop: '2002', room: '3003' }
  const UNREAD: [string, Patch][] = [
    ['商品列表正在重画', { cart: [], missing: ['cart'], currentExplainCartIndex: undefined }],
    ['标题还没出来', { missing: ['cart.title'] }],
    ['序号暂时断开', { cartRestricted: true }]
  ]

  /** 正在讲 5 号。patch 决定每次读到的页面：reads 从点“讲解”起算第几次读，clicks 是已经点了几次 */
  function setup(patch: (reads: number, clicks: number) => Patch | undefined = () => undefined, base: Patch = {}, isStalled?: () => boolean) {
    const { front } = makeFront()
    const engine = createEngine({ logStore: createMemoryLogStore(), allowAuto: true })
    engine.setConfig({ products: [], voice: DEFAULT_VOICE, timeline: [], levels: { F1: 'hint', F2: 'confirm', F3: 'hint' }, limits: DEFAULT_LIMITS, keepExplain: { enabled: true, intervalSec: 10 } })
    engine.resume()
    const items = makeItems(6)
    let explaining = 5
    let target = 0
    let clicks = 0
    let reads = 0
    const hooks: { view?: () => void; read?: () => void; box?: () => object } = {}
    const listeners = new Set<(s: PageSnapshotEx) => void>()
    const plain = (): PageSnapshotEx => ({ ...buildSnap(items, [1, 2, 3, 4, 5, 6], explaining, Date.now()), cartPartial: false, ...base })
    const source = {
      getSnapshot: async () => {
        reads++
        hooks.read?.()
        return { ...plain(), ...patch(reads, clicks) }
      },
      onSnapshot: (fn: (s: PageSnapshotEx) => void) => { listeners.add(fn); return () => { listeners.delete(fn) } },
      onManualAction: () => () => {},
      cartView: async () => {
        hooks.view?.()
        return {
          rows: items.map((r, i) => ({ cartIndex: r.cartIndex, rect: { x: 0, y: 100 + i * 50, width: 600, height: 48 }, visible: 'full' as const })),
          wheelPoint: { x: 300, y: 200 }, visibleHeight: 400, rowHeight: 50, scrollTop: 0
        }
      },
      scrollCartBy: async () => 0,
      readComments: async () => [],
      readInput: async (key: string) => (key === 'commentInput' ? { found: true, count: 1, value: '', editable: true, placeholder: '回复观众' } : { found: false, count: 0 }),
      locate: async (t: { cartIndex?: number; type?: string }) => {
        if (t.type === 'input') return hooks.box!()
        target = t.cartIndex!
        return { found: true, visible: true, rect: BTN_RECT, text: t.type === 'cartButton' ? '弹出讲解卡' : explaining === t.cartIndex ? '取消讲解' : '讲解' }
      },
      clickAt: async (_rect: Rect, signal?: AbortSignal, recheck?: () => Promise<void>) => {
        await recheck?.()
        if (signal?.aborted) throw Error('已中止')
        clicks++
        explaining = target
      },
      leaveMouse: vi.fn()
    } as unknown as PageBridgeEx
    const connection = connectPageToEngine(source, engine)
    const onSummonOriginal = vi.fn()
    const bg = installBackgroundExplain(front as never, source, RULES, engine, connection.catalog, false, onSummonOriginal, undefined, isStalled)!
    const push = (extra: Patch = {}) => { const s = { ...plain(), ...extra }; for (const fn of listeners) fn(s) }
    push()
    const exec = createExecutor({ bridge: source, backgroundAction: bg.execute, verifyPollMs: 10, verifyTimeoutMs: 300 })
    let at = Date.now() + 1000
    const run = (kind: 'explain' | 'explainPop', n: number) => {
      reads = 0
      const record = makeExplainRecord(n, ++at)
      return exec.execute(kind === 'explain' ? record : { ...record, id: `act-pop-${at}`, kind, reason: { type: 'keepExplain', cartIndex: n, round: 1 } }, new AbortController().signal)
    }
    return { bg, exec, front, engine, run, push, hooks, onSummonOriginal, leave: source.leaveMouse!, clicks: () => clicks, dispose: () => { bg.dispose(); connection.dispose() } }
  }
  const running = (t: ReturnType<typeof setup>) => {
    expect(t.engine.getState().mode).toBe('running')
    expect(t.engine.getState().alerts).toEqual([])
    expect(t.onSummonOriginal).not.toHaveBeenCalled()
  }

  it.each(UNREAD)('点之前短暂没读全（%s）：等它读全，照常点一次', async (_name, patch) => {
    const t = setup((reads, clicks) => (clicks === 0 && reads >= 2 && reads <= 4 ? patch : undefined))
    expect(await t.run('explain', 3)).toMatchObject({ ok: true, verified: true })
    expect(t.clicks()).toBe(1)
    running(t)
    t.dispose()
  })

  it('RD-0026：原页停止刷新时，讲解、续弹、补读一律不动页面，不暂停、不重复告警；恢复刷新后照常点', async () => {
    let stalled = true
    const t = setup(undefined, {}, () => stalled)
    const view = vi.fn()
    t.hooks.view = view
    t.hooks.read = view
    for (const [kind, n] of [['explain', 3], ['explainPop', 5]] as const) {
      const result = await t.run(kind, n)
      expect(result).toMatchObject({ ok: false, skipped: true, guardBlockKey: 'work:stalled' })
      expect(result.detail).toContain('没有在刷新')
    }
    expect(t.bg.ready()).toBe(false)
    expect(t.bg.whyNotAct()).toContain('没有在刷新')
    expect(t.bg.describeGuard()?.cartMessage).toContain('没有在刷新，恢复后自动补读')
    expect(view).not.toHaveBeenCalled()
    expect(t.clicks()).toBe(0)
    running(t)
    stalled = false
    expect(t.bg.ready()).toBe(true)
    expect(await t.run('explain', 3)).toMatchObject({ ok: true, verified: true })
    expect(t.clicks()).toBe(1)
    t.dispose()
  })

  it('RD-0026：找到回复框以后、点之前一刻才停止刷新：不点，不算连续失败，说清是页面没在刷新', async () => {
    const t = setup()
    let asks = 0
    t.hooks.box = () => ({ found: true, rect: BTN_RECT, text: '回复观众', ...(++asks === 1 ? { visible: true } : { visible: false, hidden: 'blocked', undrawn: true }) })
    const record: ActionRecord = { ...makeExplainRecord(3, Date.now() + 1000), kind: 'replyComment', feature: 'F4', reason: { type: 'comment', text: '能开票吗', answerId: 'a1' }, replyText: '可以备注抬头' }
    const result = await t.exec.execute(record, new AbortController().signal)
    expect(asks).toBe(2)
    expect(result).toMatchObject({ ok: false, verified: false, pageBusy: true, detail: expect.stringContaining('没有在刷新') })
    expect(t.clicks()).toBe(0)
    running(t)
    t.dispose()
  })

  it('RD-0104：找到回复框以后、点之前核对：挪了位置就重新找再点；被左边菜单盖住就不点，不算连续失败，不暂停', async () => {
    const reply = (): ActionRecord => ({ ...makeExplainRecord(3, Date.now() + 1000), kind: 'replyComment', feature: 'F4', reason: { type: 'comment', text: '能开票吗', answerId: 'a1' }, replyText: '可以备注抬头' })
    const box = { found: true, visible: true, rect: BTN_RECT, text: '回复观众' }
    const moved = setup()
    let asks = 0
    // 第 1 次找到的是露着的半截，点之前菜单正好收起来了
    moved.hooks.box = () => (++asks === 1 ? { ...box, rect: { ...BTN_RECT, x: BTN_RECT.x + 30, width: BTN_RECT.width - 30 } } : box)
    await moved.exec.execute(reply(), new AbortController().signal)
    expect(asks).toBe(4)
    expect(moved.clicks()).toBe(1)
    moved.dispose()

    const t = setup()
    asks = 0
    t.hooks.box = () => (++asks === 1 ? box : { ...box, visible: false, hidden: 'covered', blockerKind: 'sideMenu' })
    const result = await t.exec.execute(reply(), new AbortController().signal)
    expect(result).toEqual({ ok: false, verified: false, pageBusy: true, detail: '评论回复框被百应左边展开的菜单挡住了（请回到百应原页，把鼠标移开菜单，等它收起来再切走），没有发送' })
    expect(t.clicks()).toBe(0)
    running(t)
    t.dispose()
  })

  it('RD-0104：回复之前发现被左边菜单盖着：先告诉原页鼠标离开，菜单收起来再点一次', async () => {
    const t = setup()
    const box = { found: true, visible: true, rect: BTN_RECT, text: '回复观众' }
    t.hooks.box = () => (vi.mocked(t.leave).mock.calls.length > 0 ? box : { ...box, visible: false, hidden: 'covered', blockerKind: 'sideMenu' })
    const result = await t.exec.execute({ ...makeExplainRecord(3, Date.now() + 1000), kind: 'replyComment', feature: 'F4', reason: { type: 'comment', text: '能开票吗', answerId: 'a1' }, replyText: '可以备注抬头' }, new AbortController().signal)
    expect(t.leave).toHaveBeenCalledTimes(1)
    expect(t.clicks()).toBe(1)
    expect(result.detail).toContain('收起来了才点')
    running(t)
    t.dispose()
  })

  it('动作一开始就没读全：同样等它读全再点', async () => {
    const t = setup((reads) => (reads <= 3 ? UNREAD[2]![1] : undefined))
    expect(await t.run('explain', 3)).toMatchObject({ ok: true, verified: true })
    expect(t.clicks()).toBe(1)
    running(t)
    t.dispose()
  })

  it('动作一开始没读全、等的时候真的断网了：立即停掉全部，不点', async () => {
    const t = setup((reads) => (reads === 1 ? UNREAD[0]![1] : { offline: true }))
    expect((await t.run('explain', 3)).ok).toBe(false)
    expect(t.engine.getState().mode).toBe('paused')
    expect(t.clicks()).toBe(0)
    t.dispose()
  })

  it.each(UNREAD)('点之前一直没读全（%s）：不点，只算这一次没成，不停掉别的；读全以后下一次照常', async (_name, patch) => {
    let broken = true
    const t = setup((reads) => (broken && reads >= 2 ? patch : undefined))
    const from = Date.now()
    const result = await t.run('explain', 3)
    expect(result).toMatchObject({ ok: false, verified: false, pageBusy: true })
    expect(result.detail).toContain('没读全')
    expect(Date.now() - from).toBeLessThan(1900)
    expect(t.clicks()).toBe(0)
    running(t)
    broken = false
    expect(await t.run('explain', 3)).toMatchObject({ ok: true })
    expect(t.clicks()).toBe(1)
    t.dispose()
  })

  it('续弹时一直没就绪：前 6 次跳过，第 7 次算失败，都不接管', async () => {
    const t = setup()
    // 续弹开头要确认原页还藏着；这时原页正好在加载
    t.hooks.view = () => { Object.assign(t.front, { isLoadingMainFrame: () => true }) }
    for (let n = 1; n <= 7; n++) {
      t.front.isLoadingMainFrame = () => false
      const result = await t.run('explainPop', 5)
      expect(result.ok).toBe(false)
      expect(result.skipped === true).toBe(n <= 6)
    }
    expect(t.clicks()).toBe(0)
    running(t)
    t.dispose()
  })

  it.each(['拿到焦点', '正在加载'] as const)('开始讲解时原页正好%s：不点，只算这一次没成，不接管', async (why) => {
    const t = setup()
    t.hooks.view = () => { Object.assign(t.front, why === '拿到焦点' ? { isFocused: () => true } : { isLoadingMainFrame: () => true }) }
    expect(await t.run('explain', 3)).toMatchObject({ ok: false, pageBusy: true })
    expect(t.clicks()).toBe(0)
    running(t)
    t.dispose()
  })

  it('点完以后短暂没读全：接着等，读到 3 号在讲就算成功，只点一次', async () => {
    let after = 0
    const t = setup((_reads, clicks) => (clicks > 0 && ++after <= 5 ? UNREAD[0]![1] : undefined))
    expect(await t.run('explain', 3)).toMatchObject({ ok: true, verified: true })
    expect(t.clicks()).toBe(1)
    running(t)
    t.dispose()
  })

  it.each(['explain', 'explainPop'] as const)('点完以后一直没读全（%s）：如实说点过了但没能确认，不接管、不重点、不当成跳过', async (kind) => {
    const t = setup((_reads, clicks) => (clicks > 0 ? UNREAD[0]![1] : undefined))
    const result = await t.run(kind, kind === 'explain' ? 3 : 5)
    expect(result).toMatchObject({ ok: false, verified: false })
    expect(result.detail).toContain('已经点了')
    expect(result.skipped).toBeUndefined()
    expect(result.pageBusy).toBeUndefined()
    expect(t.clicks()).toBe(1)
    running(t)
    t.dispose()
  }, 10_000)

  it('等页面读全的时候一键接管：立刻停，不点', async () => {
    const t = setup((reads) => (reads >= 2 ? UNREAD[0]![1] : undefined))
    let reads = 0
    t.hooks.read = () => { if (++reads === 4) t.engine.takeover('button') }
    const from = Date.now()
    expect(await t.run('explain', 3)).toMatchObject({ ok: false, skipped: true })
    expect(Date.now() - from).toBeLessThan(900)
    expect(t.engine.getState().pausedBy).toBe('button')
    expect(t.clicks()).toBe(0)
    t.dispose()
  })

  it.each<[string, Patch, Patch]>([
    ['断网', { offline: true }, {}],
    ['登录失效', { page: 'login', loggedIn: false, live: false, cart: [] }, {}],
    ['下播', { live: false, cart: [], missing: ['cart'] }, {}],
    ['网址变了', { url: LIVE_URL + '?x=1' }, {}],
    ['换了场次', { liveIdentity: { ...FULL, room: '9999' }, observedIdentity: { ...FULL, room: '9999' } }, { liveIdentity: FULL, observedIdentity: FULL }],
    ['断网，同时列表没读全', { offline: true, cart: [], missing: ['cart'] }, {}]
  ])('动作进行中真的%s：仍然立即停掉全部，不点', async (_name, patch, base) => {
    const t = setup((reads) => (reads >= 2 ? patch : undefined), base)
    expect((await t.run('explain', 3)).ok).toBe(false)
    expect(t.engine.getState().mode).toBe('paused')
    expect(t.engine.getState().alerts.some((a) => a.code === 'pageActionFailed')).toBe(true)
    expect(t.clicks()).toBe(0)
    t.dispose()
  })

  it('读得到账号、店铺、场次时，商品序号暂时断开不算换场；场次真变了才停', () => {
    const id = { liveIdentity: FULL, observedIdentity: FULL }
    const t = setup(undefined, id)
    t.push({ cartRestricted: true })
    running(t)
    t.push()
    running(t)
    t.push({ liveIdentity: { ...FULL, room: '9999' }, observedIdentity: { ...FULL, room: '9999' } })
    expect(t.engine.getState().mode).toBe('paused')
    t.dispose()
  })

  it.each(['还在加载', '停止刷新'] as const)('原页在前台、另开的后台页%s：前者只算这一次没成，后者才停掉全部', async (why) => {
    const t = setup(undefined, { liveIdentity: FULL, observedIdentity: FULL })
    hoisted.windows[0]!.contentView.children[0]!.setVisible(true)
    const wc = Object.assign(new EventEmitter(), {
      ipc: new EventEmitter(), send: vi.fn(), setFrameRate: vi.fn(), setAudioMuted: vi.fn(), setWindowOpenHandler: vi.fn(),
      loadURL: async () => {}, isLoading: () => why === '还在加载', isDestroyed: () => false, close: vi.fn(), sendInputEvent: vi.fn()
    })
    hoisted.next = wc
    // 原页从隐藏变成可见
    t.front.emit('wzk-work-page-visibility', true)
    t.push()
    expect(hoisted.next).toBeUndefined()
    if (why === '停止刷新') {
      await vi.waitFor(() => expect(t.engine.getState().mode).toBe('paused'), { timeout: 9000, interval: 100 })
      expect(t.engine.getState().alerts.some((a) => a.message.includes('后台讲解页停止刷新'))).toBe(true)
    } else {
      expect(await t.run('explain', 3)).toMatchObject({ ok: false, pageBusy: true })
      running(t)
    }
    expect(wc.sendInputEvent).not.toHaveBeenCalled()
    expect(t.clicks()).toBe(0)
    t.dispose()
  }, 12_000)

  it.each([
    '原直播页当前在前台显示（未隐藏）；无法核实账号、店铺或直播场次',
    '讲解按钮或状态已变化，未点击',
    '讲解按钮的位置有变化（刚才在 (1, 2) 3×4，点之前到了 (5, 6) 3×4），没有点',
    '商品列表这会儿没读全，没有点',
    '后台工作页尚未就绪',
    '讲解按钮被百应左边展开的菜单挡住了（请回到百应原页，把鼠标移开菜单，等它收起来再切走），没有点',
    '3 号商品的“讲解”按钮被百应左边展开的菜单挡住了，等了 5 秒还没收起来，没有点。请回到百应原页，把鼠标移开菜单，等它收起来再切走'
  ])('“%s”不算要停掉全部的故障', (reason) => expect(isFatalBackgroundReason(reason)).toBe(false))

  it.each([
    '直播工作页网络已断开', '直播工作页登录失效', '直播工作页已变化', '直播工作页登录、网络或场次已变化',
    '后台讲解的登录状态或直播场次已变化', '两页账号、店铺或直播场次无法核对', '后台讲解页停止刷新',
    '后台讲解按钮被遮挡', '讲解按钮被页面弹窗挡住，未点击', '商品列表被遮住了，没法滚动', '直播场次变化，已停止回复'
  ])('“%s”仍然要停掉全部', (reason) => expect(isFatalBackgroundReason(reason)).toBe(true))
})

describe('RD-0026：手动回复发之前，先说得出现在能不能在页面上操作', () => {
  function setup(readOnly = false) {
    const { front, view } = makeFront()
    const engine = createEngine({ logStore: createMemoryLogStore(), allowAuto: true })
    engine.setConfig({ products: [], voice: DEFAULT_VOICE, timeline: [], levels: { F1: 'hint', F2: 'confirm', F3: 'hint' }, limits: DEFAULT_LIMITS })
    engine.resume()
    const listeners = new Set<(s: PageSnapshotEx) => void>()
    const source = {
      getSnapshot: async () => buildSnap(makeItems(3), [1, 2, 3], undefined, Date.now()),
      onSnapshot: (fn: (s: PageSnapshotEx) => void) => { listeners.add(fn); return () => { listeners.delete(fn) } },
      onManualAction: () => () => {},
      leaveMouse: vi.fn()
    } as unknown as PageBridgeEx
    const connection = connectPageToEngine(source, engine)
    const bg = installBackgroundExplain(front as never, source, RULES, engine, connection.catalog, readOnly)!
    for (const fn of listeners) fn(buildSnap(makeItems(3), [1, 2, 3], undefined, Date.now()))
    const show = (visible: boolean) => {
      view.setVisible(visible)
      front.emit('wzk-work-page-visibility', visible)
    }
    const page: { isLoadingMainFrame(): boolean; isFocused(): boolean; emit(name: string, ...args: unknown[]): boolean } = front
    return { front: page, bg, show, engine, leave: source.leaveMouse!, dispose: () => { bg.dispose(); connection.dispose() } }
  }

  it('收在后台能操作；在前面显示着、正在加载、拿着输入焦点时说原因；问一下不会多出告警', () => {
    const t = setup()
    expect(t.bg.whyNotAct()).toBeUndefined()
    t.show(true)
    expect(t.bg.whyNotAct()).toMatch(/百应页面正在前面显示着/)
    t.show(false)
    expect(t.bg.whyNotAct()).toBeUndefined()
    t.front.isLoadingMainFrame = () => true
    expect(t.bg.whyNotAct()).toContain('正在加载')
    t.front.isLoadingMainFrame = () => false
    t.front.isFocused = () => true
    expect(t.bg.whyNotAct()).toContain('输入焦点')
    expect(t.engine.getState().alerts).toEqual([])
    t.dispose()
  })

  it('RD-0104：原页藏到后面的那一刻告诉它鼠标离开，每次藏只说一次；露出来、暂停中、只读模式都不说', () => {
    const t = setup()
    expect(t.leave).not.toHaveBeenCalled()
    t.show(true)
    expect(t.leave).not.toHaveBeenCalled()
    t.show(false)
    t.show(false)
    expect(t.leave).toHaveBeenCalledTimes(1)
    t.show(true)
    expect(t.leave).toHaveBeenCalledTimes(1)
    t.engine.takeover('button')
    t.show(false)
    expect(t.leave).toHaveBeenCalledTimes(1)
    t.engine.resume()
    t.show(true)
    t.show(false)
    expect(t.leave).toHaveBeenCalledTimes(2)
    // 说是藏起来了，其实还露着：不发，免得动了运营正在看的页面
    t.show(true)
    t.front.emit('wzk-work-page-visibility', false)
    expect(t.leave).toHaveBeenCalledTimes(2)
    expect(t.engine.getState().alerts).toEqual([])
    t.dispose()
    const readOnly = setup(true)
    readOnly.show(true)
    readOnly.show(false)
    expect(readOnly.leave).not.toHaveBeenCalled()
    readOnly.dispose()
  })

  it('只读模式交给引擎说，这里不抢', () => {
    const t = setup(true)
    expect(t.bg.whyNotAct()).toBeUndefined()
    t.dispose()
  })
})

describe('RD-0026：运营手动发的回复和运营点的讲解排队，互不掐掉', () => {
  const HINT = '回复观众或直接发评，enter一键发送'
  const TEXT = '正常码，放心拍'

  /** 真的引擎和执行器，假的页面：正在讲 5 号 */
  function setup(overrideManual = true) {
    const { front, view } = makeFront()
    const engine = createEngine({ logStore: createMemoryLogStore(), allowAuto: true })
    engine.setConfig({ products: [], voice: DEFAULT_VOICE, timeline: [], levels: { F1: 'hint', F2: 'confirm', F3: 'hint' }, limits: DEFAULT_LIMITS })
    const items = makeItems(6)
    let stalled = false
    const page = { explaining: 5, box: '', focused: false, replies: [] as string[], clicks: [] as number[], hideReplies: false, tips: [] as string[] }
    let target = 0
    const hooks: { explainRead?: () => Promise<void> } = {}
    const listeners = new Set<(s: PageSnapshotEx) => void>()
    const manual = new Set<(a: { kind: string; text: string; at: number }) => void>()
    const snap = (): PageSnapshotEx => ({ ...buildSnap(items, [1, 2, 3, 4, 5, 6], page.explaining, Date.now()), cartPartial: false })
    const alive = async (signal?: AbortSignal, recheck?: () => Promise<void>): Promise<void> => {
      await recheck?.()
      if (signal?.aborted) throw Error('已中止')
    }
    const source = {
      getSnapshot: async () => snap(),
      onSnapshot: (fn: (s: PageSnapshotEx) => void) => { listeners.add(fn); return () => { listeners.delete(fn) } },
      onManualAction: (fn: (a: { kind: string; text: string; at: number }) => void) => { manual.add(fn); return () => { manual.delete(fn) } },
      cartView: async () => ({
        rows: items.map((r, i) => ({ cartIndex: r.cartIndex, rect: { x: 0, y: 100 + i * 50, width: 600, height: 48 }, visible: 'full' as const })),
        wheelPoint: { x: 300, y: 200 }, visibleHeight: 400, rowHeight: 50, scrollTop: 0
      }),
      scrollCartBy: async () => 0,
      locate: async (t: { cartIndex?: number; type?: string }) => {
        if (t.type === 'input') { target = 0; return { found: true, visible: true, rect: BTN_RECT, text: HINT } }
        await hooks.explainRead?.()
        target = t.cartIndex!
        return { found: true, visible: true, rect: BTN_RECT, text: page.explaining === target ? '取消讲解' : '讲解' }
      },
      clickAt: async (_r: Rect, signal?: AbortSignal, recheck?: () => Promise<void>) => {
        await alive(signal, recheck)
        if (target === 0) page.focused = true
        else { page.clicks.push(target); page.explaining = target }
      },
      readInput: async (key: string) => key === 'commentInput'
        ? { found: true, count: 1, placeholder: HINT, value: page.box, focused: page.focused, editable: true, operatorInputCount: 0 }
        : { found: false, count: 0 },
      readComments: async () => (page.hideReplies ? [] : page.replies).map((text) => ({ user: '小店', text })),
      watchTips: async () => async () => page.tips,
      insertText: async (text: string, signal?: AbortSignal) => { await alive(signal); page.box += text },
      pressEnter: async (signal?: AbortSignal, recheck?: () => Promise<void>) => { await alive(signal, recheck); page.replies.push(page.box); page.box = '' },
      pressKey: async (_k: string, _n: number, signal?: AbortSignal, recheck?: () => Promise<void>) => { await alive(signal, recheck); page.box = '' }
    } as unknown as PageBridgeEx
    const connection = connectPageToEngine(source, engine)
    const bg = installBackgroundExplain(front as never, source, RULES, engine, connection.catalog, false, undefined, () => overrideManual, () => stalled)!
    engine.setExecutor(createExecutor({ bridge: source, backgroundAction: bg.execute, verifyPollMs: 10, verifyTimeoutMs: 300 }))
    engine.resume()
    engine.reportPage({ liveStartedAt: Date.now() - 600_000, liveStartSource: 'page' })
    for (const fn of listeners) fn(snap())
    const send = (text = TEXT): string => {
      const r = engine.replyByOperator({ comment: '偏大吗', replyText: text, replyBody: text, summary: `运营手动回复“偏大吗”：${text}` })
      if (!r.ok) throw Error(r.message)
      return r.id
    }
    const find = (id: string) => engine.getState().recent.find((r) => r.id === id)!
    const explained = (n: number) => engine.getState().recent.find((r) => r.kind === 'explain' && r.cartIndex === n)
    const show = (visible: boolean) => { view.setVisible(visible); front.emit('wzk-work-page-visibility', visible) }
    return { engine, source, page, hooks, send, find, explained, show, stall: (on: boolean) => { stalled = on }, touch: () => { for (const fn of manual) fn({ kind: 'explain', text: '讲解', at: Date.now() }) }, dispose: () => { bg.dispose(); connection.dispose() } }
  }
  const tick = (ms: number) => vi.advanceTimersByTimeAsync(ms)
  const typed = async (t: ReturnType<typeof setup>) => {
    for (let i = 0; i < 200 && !t.page.box; i++) await tick(10)
    expect(t.page.box).toBe(TEXT)
  }
  beforeEach(() => { vi.useFakeTimers() })
  afterEach(() => { vi.useRealTimers() })

  it.each([
    ['首次输入', false, 0],
    ['首次输入后的回车', false, 1],
    ['补填', true, 1],
    ['补填后的回车', true, 2]
  ] as const)('后台在%s前核对直播场次时出现草稿：停手保留草稿', async (_, dropped, writes) => {
    const t = setup()
    const insert = vi.spyOn(t.source, 'insertText')
    if (dropped) {
      insert.mockResolvedValueOnce()
      const read = t.source.readInput
      t.source.readInput = async key => key === 'hostMessageInput'
        ? { found: true, count: 1, value: '', operatorInputCount: 0 } : read(key)
    }
    const snapshot = t.source.getSnapshot
    t.source.getSnapshot = async () => {
      if (t.page.focused && insert.mock.calls.length === writes) t.page.box = '运营草稿'
      return snapshot()
    }
    const id = t.send()
    await tick(5000)
    expect(insert).toHaveBeenCalledTimes(writes)
    expect(t.page).toMatchObject({ box: '运营草稿', replies: [] })
    expect(t.find(id)).toMatchObject({ status: 'failed' })
    t.dispose()
  })

  it.each([0, 100])('回复正在发（点“发送”后 %i 毫秒），运营又点了讲解：回复发完再讲，回复框是空的', async (ms) => {
    const t = setup()
    const id = t.send()
    if (ms === 0) await tick(0)
    else await typed(t)
    expect(t.engine.explainByOperator(3)).toMatchObject({ ok: true })
    await tick(10_000)
    expect(t.find(id)).toMatchObject({ status: 'succeeded' })
    expect(t.explained(3)).toMatchObject({ status: 'succeeded' })
    expect(t.page).toMatchObject({ replies: [TEXT], box: '', explaining: 3 })
    expect(t.engine.getState().alerts).toEqual([])
    t.dispose()
  })

  it('软件起草的回复已经打进回复框，运营点讲解：把这句发完再讲，回复框是空的，后面的回复照常能发', async () => {
    const t = setup()
    t.engine.setConfig({
      products: [], voice: DEFAULT_VOICE, timeline: [], levels: { F1: 'hint', F2: 'confirm', F3: 'hint' }, limits: DEFAULT_LIMITS,
      commentReply: { enabled: true, level: 'confirm', minIntervalSec: 5, maxPerSession: 50 }
    })
    const { id } = t.engine.submit({
      kind: 'replyComment', feature: 'F4', level: 'confirm', reason: { type: 'comment', text: '偏大吗', byModel: true }, replyText: TEXT, summary: `回复“偏大吗”：${TEXT}`
    })
    t.engine.confirm(id)
    await typed(t)
    expect(t.engine.explainByOperator(3)).toMatchObject({ ok: true })
    await tick(10_000)
    expect(t.find(id)).toMatchObject({ status: 'succeeded' })
    expect(t.explained(3)).toMatchObject({ status: 'succeeded' })
    expect(t.page).toMatchObject({ replies: [TEXT], box: '', explaining: 3 })
    t.dispose()
  })

  const withReplies = (t: ReturnType<typeof setup>): void =>
    t.engine.setConfig({
      products: [], voice: DEFAULT_VOICE, timeline: [], levels: { F1: 'hint', F2: 'confirm', F3: 'hint' }, limits: DEFAULT_LIMITS,
      commentReply: { enabled: true, level: 'confirm', minIntervalSec: 5, maxPerSession: 50 }
    })
  const drafted = (t: ReturnType<typeof setup>, text = TEXT, stillValid?: () => boolean): string =>
    t.engine.submit({ kind: 'replyComment', feature: 'F4', level: 'confirm', reason: { type: 'comment', text: '偏大吗', byModel: true }, replyText: text, summary: `回复“偏大吗”：${text}` }, stillValid).id

  it('确认后后台复核直播场次期间资料无法读取，拦下回复，不影响手动发送', async () => {
    const t = setup()
    withReplies(t)
    let unavailable = false
    const snapshot = t.source.getSnapshot
    t.source.getSnapshot = async () => {
      if (t.page.box) unavailable = true
      return snapshot()
    }
    const id = drafted(t, TEXT, () => {
      if (unavailable) throw Error('无法读取资料')
      return true
    })
    t.engine.confirm(id)
    await tick(5000)
    expect(t.find(id)).toMatchObject({ status: 'blocked', detail: expect.stringContaining('回复资料核对失败') })
    expect(t.page).toMatchObject({ replies: [], box: '' })
    expect(t.engine.getState().alerts).toEqual([])
    t.send()
    await tick(5000)
    expect(t.page.replies).toEqual([TEXT])
    t.dispose()
  })

  it('回复已经发走、评论列表里迟迟不出现：运营点讲解不用等回读超时；不算没发出去，不会把自动回复停掉', async () => {
    const t = setup()
    withReplies(t)
    t.page.hideReplies = true
    for (const [i, text] of ['第一句', '第二句', '第三句'].entries()) {
      const id = drafted(t, text)
      t.engine.confirm(id)
      for (let n = 0; n < 300 && t.page.replies.length <= i; n++) await tick(10)
      expect(t.engine.explainByOperator(i + 1)).toMatchObject({ ok: true })
      await tick(1300)
      expect(t.page.explaining).toBe(i + 1)
      expect(t.find(id)).toMatchObject({ status: 'failed', detail: expect.stringContaining('运营点了讲解') })
      await tick(20_000)
    }
    expect(t.page.replies).toEqual(['第一句', '第二句', '第三句'])
    expect(t.engine.getState().degraded).toBeUndefined()
    expect(t.engine.getState().alerts).toEqual([])
    t.dispose()
  })

  it('RD-0104：按了回车没读到，执行的位置先让出来：接着看的时候讲解照常点；后来出现了改成已发出、收掉告警', async () => {
    const t = setup()
    withReplies(t)
    t.page.hideReplies = true
    const id = drafted(t)
    t.engine.confirm(id)
    await tick(8000)
    expect(t.find(id)).toMatchObject({ status: 'failed', checking: true, detail: expect.stringContaining('再接着看 15 秒') })
    expect(t.engine.getState().alerts).toHaveLength(1)
    t.engine.explainByOperator(3)
    await tick(2000)
    expect(t.page.explaining).toBe(3)
    t.page.hideReplies = false
    await tick(2000)
    expect(t.find(id)).toMatchObject({ status: 'succeeded', detail: expect.stringMatching(/过了 \d+ 秒才在评论列表里看到/) })
    expect(t.engine.getState().alerts).toEqual([])
    expect(t.page.replies).toEqual([TEXT])
    t.dispose()
  })

  it.each([
    ['发送太频繁，请稍后再试', 500, /^没发出去：.*。平台提示：发送太频繁，请稍后再试$/],
    ['系统繁忙，请稍后再试', 500, /^没发出去：.*。平台提示：系统繁忙，请稍后再试$/],
    ['评论已提交，审核通过后展示', 500, /^不确定有没有发出去：.*。平台提示：评论已提交，审核通过后展示$/],
    ['讲解成功', 1800, /^没发出去：.*。没看到平台提示，原因不知道$/]
  ])('RD-0104：按完回车就给讲解让路，后来才弹提示“%s”（第 %i 毫秒）：接着看的时候照样读到', async (tip, ms, detail) => {
    const t = setup()
    withReplies(t)
    t.page.hideReplies = true
    t.page.replies.push('以前的一句')
    const id = drafted(t)
    t.engine.confirm(id)
    await typed(t)
    t.engine.explainByOperator(3)
    for (let i = 0; i < 300 && t.page.box; i++) await tick(10)
    setTimeout(() => (t.page.tips = [tip]), ms)
    t.page.hideReplies = false
    t.page.replies.splice(1)
    await tick(2500)
    expect(t.page.explaining).toBe(3)
    expect(t.find(id)).toMatchObject({ checking: true, detail: expect.stringContaining('运营点了讲解') })
    await tick(20_000)
    expect(t.find(id).detail).toMatch(detail)
    expect(t.find(id).checking).toBeUndefined()
    t.dispose()
  })

  it('RD-0104：接着看的时候百应页面停止刷新了：看到的是旧列表，不说没发出去，仍然说不确定', async () => {
    const t = setup()
    withReplies(t)
    t.page.hideReplies = true
    t.page.replies.push('以前的一句')
    const id = drafted(t)
    t.engine.confirm(id)
    await tick(8000)
    expect(t.find(id)).toMatchObject({ checking: true })
    t.page.hideReplies = false
    t.page.replies.splice(1)
    t.stall(true)
    await tick(20_000)
    expect(t.find(id)).toMatchObject({ status: 'failed', detail: '不确定有没有发出去：按了回车，但后来读不到新评论，请到百应评论区看一眼' })
    t.dispose()
  })

  it('RD-0104：没读到时把页面上弹过的平台提示写进结果', async () => {
    const t = setup()
    withReplies(t)
    t.page.hideReplies = true
    t.page.tips = ['发送太频繁，请稍后再试']
    const id = drafted(t)
    t.engine.confirm(id)
    await tick(8000)
    expect(t.find(id)).toMatchObject({ status: 'failed', detail: expect.stringMatching(/^没发出去：.*平台提示：发送太频繁，请稍后再试$/) })
    t.dispose()
  })

  it('卡片先出来，运营点了别的讲解以后才确认：照常发、照常讲，不悄悄作废', async () => {
    const t = setup()
    withReplies(t)
    const reply = drafted(t)
    const card = t.engine.submit({ kind: 'explain', feature: 'F2', level: 'confirm', cartIndex: 2, summary: '该切到 2 号了', reason: { type: 'voice', text: '讲解 2 号链接' } } as never)
    expect([t.find(reply), card.status]).toEqual([undefined, 'pendingConfirm'])
    await tick(500)
    t.engine.explainByOperator(3)
    await tick(2000)
    expect(t.page.explaining).toBe(3)
    t.engine.confirm(card.id)
    await tick(2500)
    expect(t.page.explaining).toBe(2)
    t.engine.confirm(reply)
    await tick(5000)
    expect(t.page.replies).toEqual([TEXT])
    t.dispose()
  })

  it('回复还排在后面，运营换了要讲的商品：前一个讲解让路，回复照发，再讲新的', async () => {
    const t = setup()
    let release!: () => void
    t.hooks.explainRead = () => new Promise((r) => { release = r })
    t.engine.explainByOperator(2)
    await tick(10)
    const id = t.send()
    await tick(10)
    t.engine.explainByOperator(4)
    t.hooks.explainRead = undefined
    release()
    await tick(10_000)
    expect(t.find(id)).toMatchObject({ status: 'succeeded' })
    expect(t.page).toMatchObject({ replies: [TEXT], box: '', explaining: 4, clicks: [4] })
    t.dispose()
  })

  it('一键接管照旧立刻停：正在发的不按回车，后面排着的讲解也不点', async () => {
    const t = setup()
    const id = t.send()
    await typed(t)
    t.engine.explainByOperator(3)
    t.engine.takeover('button')
    await tick(10_000)
    expect(t.find(id).status).toBe('cancelled')
    expect(t.page).toMatchObject({ replies: [], explaining: 5, clicks: [] })
    t.dispose()
  })

  it('发到一半百应页面切到前面：照旧停手；没点过接管，就不说是接管', async () => {
    const t = setup()
    const id = t.send()
    await typed(t)
    t.show(true)
    await tick(10_000)
    expect(t.page.replies).toEqual([])
    expect(t.find(id)).toMatchObject({ status: 'failed', detail: expect.stringContaining('百应页面切到了前面') })
    expect(t.find(id).detail).not.toContain('接管')
    t.dispose()
  })

  it('排着队的时候百应页面切到前面过，或者（没开覆盖）运营在百应页面上点了讲解：照旧作废，不补发', async () => {
    for (const how of ['show', 'touch'] as const) {
      const t = setup(how === 'show')
      let release!: () => void
      t.hooks.explainRead = () => new Promise((r) => { release = r })
      t.engine.explainByOperator(2)
      await tick(10)
      const id = t.send()
      if (how === 'show') { t.show(true); t.show(false) } else t.touch()
      t.hooks.explainRead = undefined
      release()
      await tick(10_000)
      expect(t.page).toMatchObject({ replies: [], box: '', clicks: [] })
      expect(t.find(id).status).toBe('failed')
      t.dispose()
    }
  })
})

describe('RD-0028：规则换了，浏览副本和另开的后台页跟着换', () => {
  const FULL = { account: '1001', shop: '2002', room: '3003' }
  const NEXT = { ...RULES, version: '换过的规则' }

  function setup() {
    const { front, session, view } = makeFront()
    const engine = createEngine({ logStore: createMemoryLogStore(), allowAuto: true })
    engine.resume()
    const snaps = new Set<(s: PageSnapshotEx) => void>()
    const ruleListeners = new Set<(r: PageRules) => void>()
    const snap = { ...buildSnap(makeItems(6), [1, 2, 3], 1, 1000), cartPartial: false, liveIdentity: FULL, observedIdentity: FULL }
    const source = {
      getSnapshot: async () => snap,
      onSnapshot: (fn: (s: PageSnapshotEx) => void) => { snaps.add(fn); return () => { snaps.delete(fn) } },
      onManualAction: () => () => {},
      onRules: (fn: (r: PageRules) => void) => { ruleListeners.add(fn); return () => { ruleListeners.delete(fn) } }
    } as unknown as PageBridgeEx
    const connection = connectPageToEngine(source, engine)
    const bg = installBackgroundExplain(front as never, source, RULES, engine, connection.catalog)!
    const page = () => Object.assign(new EventEmitter(), {
      session, ipc: new EventEmitter(), getURL: () => LIVE_URL, isDestroyed: () => false, isLoading: () => false, isLoadingMainFrame: () => false,
      send: vi.fn(), setFrameRate: vi.fn(), setAudioMuted: vi.fn(), setWindowOpenHandler: vi.fn(), loadURL: async () => {}, close: vi.fn(), sendInputEvent: vi.fn()
    })
    return {
      front, view, page, engine,
      push: () => { for (const fn of snaps) fn(snap) },
      change: () => { for (const fn of ruleListeners) fn(NEXT) },
      listening: () => ruleListeners.size,
      dispose: () => { bg.dispose(); connection.dispose() }
    }
  }
  /** 发给这个页面的规则版本，按顺序 */
  const sent = (wc: { send: ReturnType<typeof vi.fn> }): string[] =>
    wc.send.mock.calls.filter(([channel]) => channel === 'page:setRules').map(([, msg]) => (msg as { payload: PageRules }).payload.version)

  it('开着的浏览副本马上换；它重新加载、关掉再开，用的都是新规则', async () => {
    const t = setup()
    t.push()
    const copy = t.page()
    t.front.emit('wzk-browse-page', copy)
    copy.ipc.emit('page:ready', {}, { url: LIVE_URL, title: '' })
    expect(new Set(sent(copy))).toEqual(new Set([RULES.version]))
    t.change()
    expect(sent(copy).at(-1)).toBe(NEXT.version)
    copy.send.mockClear()
    copy.ipc.emit('page:ready', {}, { url: LIVE_URL, title: '' })
    expect(new Set(sent(copy))).toEqual(new Set([NEXT.version]))

    t.front.emit('wzk-browse-page', null)
    const again = t.page()
    t.front.emit('wzk-browse-page', again)
    again.ipc.emit('page:ready', {}, { url: LIVE_URL, title: '' })
    expect(new Set(sent(again))).toEqual(new Set([NEXT.version]))
    t.dispose()
    expect(t.listening()).toBe(0)
  })

  it('另开的后台页：开着的马上换，换过以后再开的也用新规则', () => {
    for (const changeFirst of [false, true]) {
      const t = setup()
      t.view.setVisible(true)
      const wc = t.page()
      hoisted.next = wc
      if (changeFirst) t.change()
      t.push()
      expect(hoisted.next).toBeUndefined()
      wc.ipc.emit('page:ready', {}, { url: LIVE_URL, title: '' })
      if (!changeFirst) {
        expect(sent(wc)).toEqual([RULES.version])
        t.change()
      }
      expect(sent(wc).at(-1)).toBe(NEXT.version)
      t.dispose()
    }
  })
})
