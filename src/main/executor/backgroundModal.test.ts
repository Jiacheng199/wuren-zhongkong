import { EventEmitter } from 'node:events'
import { describe, expect, it, vi } from 'vitest'
import type { ActionRecord } from '@shared/types'
import { DEFAULT_LIMITS, DEFAULT_VOICE } from '@shared/types'
import type { PageSnapshotEx } from '../../preload/page/protocol'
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
  const windows: Array<{ isDestroyed: () => boolean; contentView: { children: FakeWebContentsView[]; addChildView: ReturnType<typeof vi.fn>; removeChildView: ReturnType<typeof vi.fn> }; once: ReturnType<typeof vi.fn>; removeListener: ReturnType<typeof vi.fn> }> = []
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
import { createCartCatalog } from './cartCatalog'
import { installBackgroundExplain } from './backgroundExplain'
import { createExecutor } from './executor'
import { installPageAdapter, type SummonSignal } from './wire'

const RULES = { ...BAIYING_RULES, urlPatterns: MOCK_RULES.urlPatterns }

function makeFront() {
  const front = Object.assign(new EventEmitter(), {
    ipc: new EventEmitter(),
    getURL: () => 'https://buyin.jinritemai.com/dashboard/live/control',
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
  return { front, view, host }
}

const SNAP: PageSnapshotEx = {
  at: 1000,
  url: 'https://buyin.jinritemai.com/dashboard/live/control',
  page: 'liveConsole',
  loggedIn: true,
  live: true,
  cart: [{ cartIndex: 2, title: '商品2', pageRowId: 'row-2', explaining: false }],
  grants: [],
  missing: []
}

const RECORD: ActionRecord = {
  id: 'act-bg-2',
  kind: 'explain',
  feature: 'F2',
  level: 'confirm',
  cartIndex: 2,
  reason: { type: 'manual', by: 'operator' },
  summary: '讲解 2 号',
  createdAt: 1000,
  status: 'executing',
  statusAt: 1000
}

describe('RD-0066：后台工作页弹窗遮挡自动切回原百应页并清晰报错', () => {
  it('clickAt 点击前复检遇到“长时间未操作”保护弹窗：暂停、报清晰人话告警并调用 onSummonOriginal（0 次点击）', async () => {
    const { front } = makeFront()
    const engine = createEngine({ logStore: createMemoryLogStore(), allowAuto: true })
    engine.setConfig({ products: [], voice: DEFAULT_VOICE, timeline: [], levels: { F1: 'hint', F2: 'confirm', F3: 'hint' }, limits: DEFAULT_LIMITS })
    engine.resume()

    let onSnap: ((s: PageSnapshotEx) => void) | undefined
    const catalog = createCartCatalog()
    catalog.ingest(SNAP)
    let clicked = 0

    const source = {
      getSnapshot: async () => SNAP,
      onSnapshot: (fn: (s: PageSnapshotEx) => void) => { onSnap = fn; return () => {} },
      onManualAction: () => () => {},
      cartView: async () => ({ rows: [{ cartIndex: 2, rect: { x: 0, y: 100, width: 600, height: 60 }, visible: 'full' as const }], wheelPoint: { x: 300, y: 130 }, visibleHeight: 400, rowHeight: 60, scrollTop: 0 }),
      scrollCartBy: async () => 0,
      locate: async (target: { passive?: boolean }) => {
        // 首次定位可见；clickAt 前 passive 重检时保护弹窗弹出挡住按钮
        if (target.passive) {
          return {
            found: true,
            rect: { x: 100, y: 100, width: 60, height: 30 },
            text: '讲解',
            visible: false,
            hidden: 'covered' as const,
            blocker: 'div[role=dialog].auxo-modal-wrap 1000×700，32 个字',
            blockerKind: 'idleProtection' as const
          }
        }
        return { found: true, rect: { x: 100, y: 100, width: 60, height: 30 }, text: '讲解', visible: true }
      },
      clickAt: async (_rect: unknown, _signal?: AbortSignal, recheck?: () => Promise<void>) => {
        await recheck?.()
        clicked++
      }
    } as unknown as PageBridgeEx

    const onSummonOriginal = vi.fn()
    const bg = installBackgroundExplain(front as never, source, RULES, engine, catalog, false, onSummonOriginal)!
    expect(bg).toBeDefined()
    onSnap?.(SNAP)

    const exec = createExecutor({ bridge: source, backgroundAction: bg.execute, verifyPollMs: 10, verifyTimeoutMs: 100 })
    const res = await exec.execute(RECORD, new AbortController().signal)
    expect(res.ok).toBe(false)
    expect(clicked).toBe(0)
    expect(engine.getState().mode).toBe('paused')
    expect(onSummonOriginal).toHaveBeenCalledTimes(1)
    const alert = engine.getState().alerts.find((a) => a.code === 'pageActionFailed')
    expect(alert?.message).toContain('百应弹出“检测到您长时间未操作”保护弹窗，挡住了讲解按钮，未点击')
    bg.dispose()
  })

  it('clickAt 点击前复检遇到普通坐标变化（非弹窗遮挡）：默认 overrideManual=true 不退出接管也不调用 onSummonOriginal；关闭覆盖模式时暂停但不误触发 onSummonOriginal', async () => {
    const { front } = makeFront()
    const engine = createEngine({ logStore: createMemoryLogStore(), allowAuto: true })
    engine.setConfig({ products: [], voice: DEFAULT_VOICE, timeline: [], levels: { F1: 'hint', F2: 'confirm', F3: 'hint' }, limits: DEFAULT_LIMITS })
    engine.resume()

    let onSnap: ((s: PageSnapshotEx) => void) | undefined
    const catalog = createCartCatalog()
    catalog.ingest(SNAP)

    const source = {
      getSnapshot: async () => SNAP,
      onSnapshot: (fn: (s: PageSnapshotEx) => void) => { onSnap = fn; return () => {} },
      onManualAction: () => () => {},
      cartView: async () => ({ rows: [{ cartIndex: 2, rect: { x: 0, y: 100, width: 600, height: 60 }, visible: 'full' as const }], wheelPoint: { x: 300, y: 130 }, visibleHeight: 400, rowHeight: 60, scrollTop: 0 }),
      scrollCartBy: async () => 0,
      locate: async (target: { passive?: boolean }) => ({
        found: true,
        rect: target.passive ? { x: 180, y: 100, width: 60, height: 30 } : { x: 100, y: 100, width: 60, height: 30 },
        text: '讲解',
        visible: true
      }),
      clickAt: async (_rect: unknown, _signal?: AbortSignal, recheck?: () => Promise<void>) => {
        await recheck?.()
      }
    } as unknown as PageBridgeEx

    // 1. 默认 overrideManualWhileRunning=true：坐标漂移不点击，也不退出接管、不触发 onSummonOriginal
    const onSummonDefault = vi.fn()
    const bgDefault = installBackgroundExplain(front as never, source, RULES, engine, catalog, false, onSummonDefault)!
    onSnap?.(SNAP)
    const execDefault = createExecutor({ bridge: source, backgroundAction: bgDefault.execute, verifyPollMs: 10, verifyTimeoutMs: 100 })
    const resDefault = await execDefault.execute(RECORD, new AbortController().signal)
    expect(resDefault.ok).toBe(false)
    expect(resDefault.detail).toContain('讲解按钮或状态已变化，未点击')
    expect(engine.getState().mode).toBe('running')
    expect(onSummonDefault).not.toHaveBeenCalled()
    bgDefault.dispose()

    // 2. 显式传入 overrideManualWhileRunning=false：保留旧版暂停行为，但仍不误触发 onSummonOriginal
    const onSummonOriginal = vi.fn()
    const bg = installBackgroundExplain(front as never, source, RULES, engine, catalog, false, onSummonOriginal, () => false)!
    onSnap?.(SNAP)

    const exec = createExecutor({ bridge: source, backgroundAction: bg.execute, verifyPollMs: 10, verifyTimeoutMs: 100 })
    await exec.execute(RECORD, new AbortController().signal)
    expect(engine.getState().mode).toBe('paused')
    expect(onSummonOriginal).not.toHaveBeenCalled()
    expect(engine.getState().alerts.find((a) => a.code === 'pageActionFailed')?.message).toContain('讲解按钮或状态已变化，未点击')
    bg.dispose()
  })

  it('installPageAdapter 在存在 background 时，隐藏原页被弹窗遮挡仍触发 onSummonNeeded（不再被 if (background) return 吞掉）', async () => {
    const { front } = makeFront()
    front.send = vi.fn((channel: string, payload: { id: number }) => {
      const result =
        channel === 'page:locate'
          ? { found: true, rect: { x: 10, y: 10, width: 50, height: 20 }, text: '讲解', visible: false, hidden: 'covered', blocker: 'div[role=dialog].auxo-modal-wrap 1000×700，32 个字', blockerKind: 'idleProtection' }
          : channel === 'page:snapshot'
            ? SNAP
            : channel === 'page:cartView'
              ? { rows: [{ cartIndex: 2, rect: { x: 0, y: 0, width: 600, height: 60 }, visible: 'full' }], wheelPoint: { x: 300, y: 30 }, visibleHeight: 60, rowHeight: 60, scrollTop: 0 }
              : { ok: true, errors: [] }
      queueMicrotask(() => front.ipc.emit('page:reply', {}, { id: payload.id, ok: true, result }))
    })

    const engine = createEngine({ logStore: createMemoryLogStore(), allowAuto: true })
    engine.setConfig({ products: [], voice: DEFAULT_VOICE, timeline: [], levels: { F1: 'hint', F2: 'confirm', F3: 'hint' }, limits: DEFAULT_LIMITS })
    engine.resume()
    let capturedExecutor: { execute: (r: ActionRecord, s: AbortSignal) => Promise<{ ok: boolean; detail?: string }> } | undefined
    const origSetExecutor = engine.setExecutor.bind(engine)
    engine.setExecutor = (e) => {
      capturedExecutor = e as never
      origSetExecutor(e)
    }

    const signals: SummonSignal[] = []
    const onSummonOriginal = vi.fn()
    const adapter = installPageAdapter({
      webContents: front as never,
      engine,
      rules: RULES,
      executor: { blockedWaitMs: 150 },
      onSummonNeeded: (s) => signals.push(s),
      onSummonOriginal
    })
    expect(adapter.background).toBeDefined()
    // 喂入初始快照让 catalog 与 background 进入 live 状态
    front.ipc.emit('page:snapshotChanged', {}, SNAP)

    const res = await capturedExecutor!.execute(RECORD, new AbortController().signal)
    expect(res.ok).toBe(false)
    expect(front.sendInputEvent).not.toHaveBeenCalled()
    expect(signals.some((s) => s.reason === 'idleModal' && s.message.includes('检测到您长时间未操作'))).toBe(true)
    expect(onSummonOriginal).toHaveBeenCalledTimes(1)
    adapter.dispose()
  })
})
