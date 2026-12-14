/**
 * 后台操作页：页面收在后台时执行器怎么对待“看不见的按钮”。
 * 对着假页面测：真的读取代码（createPageReader），滚轮和点击用测试工具按坐标模拟（点到的是那个坐标上最上面的元素）。
 *
 * 用户最早反馈过“2 号商品的讲解按钮被遮住了或不在屏幕内，没有点”。现在：
 * - 只是不在屏幕内（行滚出去了、卡在列表边上）：先滚动列表把它挪出来，再点；
 * - 被弹窗挡住：不点，回调 onCovered（后台操作页据此把页面调出来给运营看）。
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { PageRules, Rect } from '@shared/adapter'
import type { ActionRecord } from '@shared/types'
import { BAIYING_RULES, MOCK_RULES } from '../../preload/page/defaultRules'
import { createPageReader } from '../../preload/page/reader'
import { loadMock, type MockPage } from '../../preload/page/testkit'
import { createExecutor, type CoveredInfo } from './executor'

vi.setConfig({ testTimeout: 30_000 })

const RULES: PageRules = { ...BAIYING_RULES, urlPatterns: MOCK_RULES.urlPatterns }
const VIRTUAL = 'variant=real&live=1&count=30&listHeight=420'

let page: MockPage | undefined
afterEach(() => {
  page?.close()
  page = undefined
})

function record(cartIndex: number): ActionRecord {
  return { id: `act-${cartIndex}`, kind: 'explain', feature: 'F2', level: 'confirm', cartIndex, reason: { type: 'manual', by: 'operator' }, summary: '测试', createdAt: 0, status: 'executing', statusAt: 0 }
}

function setup(search = VIRTUAL) {
  page = loadMock(search)
  const p = page
  const reader = createPageReader({ document: p.document, href: () => p.window.location.href, geometry: p.geometry, now: () => Date.now() })
  reader.setRules(RULES)
  const wheels: number[] = []
  const clicks: { x: number; y: number; hit: string }[] = []
  const covered: CoveredInfo[] = []
  const bridge = {
    getSnapshot: async () => reader.snapshot(),
    locate: async (t: Parameters<typeof reader.locate>[0]) => reader.locate(t),
    cartView: async (o?: { passive?: boolean }) => reader.cartView(o?.passive === true),
    scrollAt: async (point: { x: number; y: number }, deltaY: number) => {
      wheels.push(deltaY)
      p.wheel(point, deltaY)
    },
    // 和主进程一样按坐标点：点到的是那个坐标上最上面的元素
    clickAt: async (rect: Rect) => {
      const x = rect.x + rect.width / 2
      const y = rect.y + rect.height / 2
      const el = p.geometry.topElementAt(x, y)
      clicks.push({ x, y, hit: (el?.textContent ?? '').replace(/\s+/g, '').slice(0, 8) })
      if (!el) return
      const Mouse = (p.window as unknown as { MouseEvent: typeof MouseEvent }).MouseEvent
      el.dispatchEvent(new Mouse('click', { bubbles: true, cancelable: true, clientX: x, clientY: y }))
    }
  }
  const executor = createExecutor({ bridge, verifyPollMs: 10, verifyTimeoutMs: 500, seek: { settlePollMs: 10, settleTimeoutMs: 100 }, onCovered: (i) => covered.push(i) })
  const drawnRow = (i: number) => reader.cartView(true).rows.find((r) => r.cartIndex === i)
  return { page: p, reader, executor, wheels, clicks, covered, drawnRow, run: (i: number) => executor.execute(record(i), new AbortController().signal) }
}

describe('后台操作页：看不见的按钮', () => {
  it('2 号在屏幕外的缓冲行里（画出来了、看不到）：先滚动把它挪出来，再点，回读讲解中', async () => {
    const { page: p, run, wheels, clicks, covered, drawnRow } = setup()
    // 列表往下滚 2 行多：1、2 号还画着（缓冲行），但不在列表露出来的范围里
    p.mock.scrollListTo(230)
    await new Promise((r) => setTimeout(r, 0))
    expect(drawnRow(2)?.visible).toBe('none')
    const result = await run(2)
    expect(result).toEqual({ ok: true, verified: true, detail: '已点击 2 号“讲解”，页面显示讲解中' })
    expect(wheels.length).toBeGreaterThan(0)
    expect(wheels[0]).toBeLessThan(0)
    expect(clicks).toHaveLength(1)
    expect(p.mock.state.explaining).toBe(2)
    expect(covered).toEqual([])
  })

  it('2 号滚出去、连元素都没有了：滚回去找到，再点', async () => {
    const { page: p, run, wheels, clicks } = setup()
    p.mock.scrollListTo(1500)
    await new Promise((r) => setTimeout(r, 0))
    const result = await run(2)
    expect(result).toMatchObject({ ok: true, verified: true })
    expect(wheels.length).toBeGreaterThan(0)
    expect(clicks).toHaveLength(1)
    expect(p.mock.state.explaining).toBe(2)
  })

  it('整个列表被弹窗挡住：不滚、不点，回调 onCovered（整个商品列表）', async () => {
    const { run, wheels, clicks, covered, page: p } = setup(`${VIRTUAL}&fault=covered`)
    p.mock.scrollListTo(1500)
    const result = await run(2)
    expect(result).toMatchObject({ ok: false, verified: false })
    expect(result.detail).toContain('没找到 2 号商品：商品列表被遮住了或不在屏幕内，没法滚动')
    expect(wheels).toEqual([])
    expect(clicks).toEqual([])
    expect(covered).toEqual([{ recordId: 'act-2', label: '商品列表', cartIndex: 2 }])
  })

  it('目标那一行画着、按钮被弹窗压着：不点，说“被弹窗或浮层挡住了”，回调 onCovered（带挡住它的东西的形状）', async () => {
    const { run, clicks, covered } = setup('variant=real&live=1&fault=covered')
    const result = await run(2)
    expect(result).toEqual({ ok: false, verified: false, detail: '2 号商品的“讲解”按钮被页面上的弹窗或浮层挡住了，没有点' })
    expect(clicks).toEqual([])
    expect(covered).toHaveLength(1)
    expect(covered[0]).toMatchObject({ recordId: 'act-2', label: '2 号商品的“讲解”按钮', cartIndex: 2 })
    expect(covered[0]!.blocker).toMatch(/^div\.mask_J7 \d+×\d+，\d+ 个字$/)
    // 形状里没有页面上的文字
    expect(covered[0]!.blocker).not.toMatch(/公告|知道/)
  })
})

describe('installPageAdapter：执行器干活前叫停空闲滚动、被挡住时发调出信号', () => {
  it('执行前 pause 空闲滚动，干完记下“刚执行过”；被挡住时 onSummonNeeded 收到 covered', async () => {
    const { installPageAdapter } = await import('./wire')
    const listeners = new Map<string, (e: unknown, ...a: unknown[]) => void>()
    const sent: { channel: string; payload: { id: number; payload: unknown } }[] = []
    const wc = {
      send: (channel: string, payload: { id: number; payload: unknown }) => {
        sent.push({ channel, payload })
        // 页面马上回答：找按钮时说“被挡住了”，读快照时给一份中控台快照
        const reply = listeners.get('page:reply')!
        const result =
          channel === 'page:locate'
            ? { found: true, rect: { x: 10, y: 10, width: 50, height: 20 }, text: '讲解', visible: false, hidden: 'covered', blocker: 'div.mask 800×600，12 个字' }
            : channel === 'page:snapshot'
              ? { at: 1, url: 'x', page: 'liveConsole', loggedIn: true, live: true, cart: [{ cartIndex: 2, title: '商品2', explaining: false }], grants: [], missing: [] }
              : channel === 'page:cartView'
                ? { rows: [{ cartIndex: 2, rect: { x: 0, y: 0, width: 600, height: 60 }, visible: 'full' }], wheelPoint: { x: 300, y: 30 }, visibleHeight: 60, rowHeight: 60 }
                : { ok: true, errors: [] }
        queueMicrotask(() => reply({}, { id: payload.id, ok: true, result }))
      },
      ipc: { on: (c: string, l: (e: unknown, ...a: unknown[]) => void) => void listeners.set(c, l), removeListener: (c: string) => void listeners.delete(c) },
      sendInputEvent: vi.fn(),
      insertText: vi.fn(),
      getZoomFactor: () => 1,
      isDestroyed: () => false
    }
    let executor: { execute: (r: ActionRecord, s: AbortSignal) => Promise<{ ok: boolean; detail?: string }> } | undefined
    const engine = { reportPage: vi.fn(), noteManualAction: vi.fn(), raiseAlert: vi.fn(), clearAlert: vi.fn(), setExecutor: (e: typeof executor) => void (executor = e) }
    const signals: { reason: string; message: string; detail?: string }[] = []
    const adapter = installPageAdapter({ webContents: wc as never, engine: engine as never, rules: RULES, onSummonNeeded: (s) => signals.push(s), sweep: { isAllowed: () => false } })
    const pause = vi.spyOn(adapter.sweeper, 'pause')
    const noteAction = vi.spyOn(adapter.sweeper, 'noteAction')
    const result = await executor!.execute(record(2), new AbortController().signal)
    expect(result).toMatchObject({ ok: false, detail: '2 号商品的“讲解”按钮被页面上的弹窗或浮层挡住了，没有点' })
    expect(wc.sendInputEvent).not.toHaveBeenCalled()
    expect(pause).toHaveBeenCalledTimes(1)
    expect(noteAction).toHaveBeenCalledTimes(1)
    expect(adapter.isBusy()).toBe(false)
    expect(signals).toEqual([
      { reason: 'covered', message: '2 号商品的“讲解”按钮被页面上的弹窗或浮层挡住了，软件没有点。请调出页面看一下，关掉弹窗后收回，再手动恢复', at: expect.any(Number), detail: '挡在上面的是 div.mask 800×600，12 个字' }
    ])
    adapter.dispose()
  })
})

describe('只读模式也能“读全部商品”（attachCartSweeper + connectPageToEngine）', () => {
  it('读完拼好的列表报给引擎；只发滚轮，不点', async () => {
    const { attachCartSweeper, connectPageToEngine } = await import('./wire')
    page = loadMock(VIRTUAL)
    const p = page
    const reader = createPageReader({ document: p.document, href: () => p.window.location.href, geometry: p.geometry, now: () => Date.now() })
    reader.setRules(RULES)
    const engine = { reportPage: vi.fn(), noteManualAction: vi.fn(), raiseAlert: vi.fn(), clearAlert: vi.fn() }
    const connection = connectPageToEngine({ onSnapshot: () => () => undefined, onManualAction: () => () => undefined }, engine)
    const clicks = vi.fn()
    const sweeper = attachCartSweeper({
      bridge: { getSnapshot: async () => reader.snapshot(), cartView: async (o) => reader.cartView(o?.passive === true), scrollAt: async (point, delta) => void p.wheel(point, delta) },
      connection,
      sleep: async () => undefined
    })
    const result = await sweeper.readAll()
    expect(result).toMatchObject({ status: 'done', complete: true, known: 30 })
    const last = [...engine.reportPage.mock.calls].reverse().find((c) => (c[0] as { cart?: unknown[] }).cart)![0] as { cart: { cartIndex: number }[] }
    expect(last.cart.map((r) => r.cartIndex)).toEqual(Array.from({ length: 30 }, (_, i) => i + 1))
    expect(clicks).not.toHaveBeenCalled()
    connection.dispose()
  })
})
