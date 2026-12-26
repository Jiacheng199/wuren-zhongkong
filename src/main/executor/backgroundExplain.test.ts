import { EventEmitter } from 'node:events'
import { describe, expect, it, vi } from 'vitest'
import type { Rect } from '@shared/adapter'
import type { ActionRecord } from '@shared/types'
import { DEFAULT_LIMITS, DEFAULT_VOICE } from '@shared/types'
import { PAGE_EVENTS_EX, type PageSnapshotEx } from '../../preload/page/protocol'
import { BAIYING_RULES, MOCK_RULES } from '../../preload/page/defaultRules'

const hoisted = await vi.hoisted(async () => {
  class FakeWebContentsView {
    webContents: unknown
    private visible = false
    constructor(wc?: unknown) {
      this.webContents = wc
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
  return { FakeWebContentsView, FakeBaseWindow, windows }
})

vi.mock('electron', () => ({
  app: { isPackaged: false },
  BaseWindow: hoisted.FakeBaseWindow,
  WebContentsView: hoisted.FakeWebContentsView
}))

import { createEngine } from '../engine'
import { createMemoryLogStore } from '../store'
import type { PageBridgeEx } from './bridge'
import { installBackgroundExplain } from './backgroundExplain'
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
    const bg = installBackgroundExplain(front as never, source, RULES, engine, connection.catalog)!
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

  it('browseGuard 收到浏览页人工操作暂停后不重复记账，且恢复后正常接上持续讲解', () => {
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
    const bg = installBackgroundExplain(front as never, source, RULES, engine, connection.catalog)!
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
