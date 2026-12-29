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
import { DEFAULT_LIMITS, DEFAULT_VOICE, type ActionRecord } from '@shared/types'
import { createEngine } from '../engine'
import { createMemoryLogStore } from '../store'
import { connectPageToEngine } from './wire'
import { BAIYING_RULES, MOCK_RULES } from '../../preload/page/defaultRules'
import { createPageReader } from '../../preload/page/reader'
import { loadMock, type MockPage } from '../../preload/page/testkit'
import type { ExecResult } from '@shared/engine'
import type { LocateResultEx } from '../../preload/page/protocol'
import { isModalBlockedReason } from './blockerMessage'
import { createExecutor, type CoveredInfo, type ExecutorBridge } from './executor'

// 弹窗那几条在 Windows 上平时就要二十多秒，电脑忙时会超过 30 秒
vi.setConfig({ testTimeout: 90_000 })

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

function setup(search = VIRTUAL, extra: Partial<Parameters<typeof createExecutor>[0]> = {}) {
  page = loadMock(search)
  const p = page
  const reader = createPageReader({ document: p.document, href: () => p.window.location.href, geometry: p.geometry, now: () => Date.now() })
  reader.setRules(RULES)
  const wheels: number[] = []
  const clicks: { x: number; y: number; hit: string }[] = []
  const covered: CoveredInfo[] = []
  const bridge: ExecutorBridge = {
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
  const executor = createExecutor({ bridge, verifyPollMs: 10, verifyTimeoutMs: 500, seek: { settlePollMs: 10, settleTimeoutMs: 100 }, ...extra, onCovered: (i) => covered.push(i) })
  const drawnRow = (i: number) => reader.cartView(true).rows.find((r) => r.cartIndex === i)
  return { page: p, reader, bridge, executor, wheels, clicks, covered, drawnRow, run: (i: number) => executor.execute(record(i), new AbortController().signal) }
}

describe('百应无商品表时的语音讲解（真实规则 → 页面目录 → 引擎 → 执行器 → 回读）', () => {
  afterEach(() => vi.useRealTimers())

  function voiceSession(mode: 'auto' | 'confirm' | 'direct' = 'auto') {
    vi.useFakeTimers()
    const t = setup(VIRTUAL + '&rowKeys=1')
    const engine = createEngine({ logStore: createMemoryLogStore(), allowAuto: true })
    engine.setConfig({
      products: [], voice: DEFAULT_VOICE, timeline: [],
      levels: { F1: 'hint', F2: mode === 'auto' ? 'auto' : 'confirm', F3: 'hint' },
      limits: { ...DEFAULT_LIMITS, autoCountdownSec: 1 },
      keepExplain: { enabled: true, intervalSec: 10 },
      voiceDirectExplain: { enabled: mode === 'direct' }
    })
    engine.setExecutor(t.executor)
    engine.resume()
    const connection = connectPageToEngine({ onSnapshot: () => () => {}, onManualAction: () => () => {} }, engine)
    const scan = () => connection.ingest(t.reader.snapshot())
    const submit = () => engine.submit({
      feature: 'F2', kind: 'explain', level: mode === 'auto' ? 'auto' : 'confirm', cartIndex: 2,
      reason: { type: 'voice', text: '讲解二号链接', cartIndex: 2, verb: '讲解' }, summary: '语音讲解 2 号'
    })
    scan()
    const row = () => t.page.document.querySelectorAll('.rl-list [role="button"]')[1]!
    return { ...t, engine, scan, submit, row }
  }

  it('没有可见 ID 数字，行标识以字符串保留，倒数 1 秒自动点一次，续弹也核对同一行', async () => {
    const t = voiceSession()
    const r = t.submit()
    expect(r.status).toBe('countdown')
    expect(r.productId).toBeUndefined()
    expect(r.pageTarget).toEqual({ rowId: '1800000000000010002', title: t.page.mock.state.cart[1]!.title })
    await vi.advanceTimersByTimeAsync(999)
    expect(t.clicks).toHaveLength(0)
    await vi.advanceTimersByTimeAsync(501)
    expect(t.clicks).toHaveLength(1)
    expect(t.page.mock.state.explaining).toBe(2)
    expect(t.engine.getState().recent.find(a => a.id === r.id)?.status).toBe('succeeded')
    expect(t.engine.getState().keepExplain?.pageTarget).toEqual(r.pageTarget)
    t.row().setAttribute('data-rbd-draggable-id', '1800000000000010999')
    await vi.advanceTimersByTimeAsync(11_000)
    expect(t.clicks).toHaveLength(1)
  })

  it('确认档不升级；独立打开直接讲解才跳过倒数', async () => {
    const t = voiceSession('confirm')
    expect(t.submit().status).toBe('pendingConfirm')
    await vi.advanceTimersByTimeAsync(1500)
    expect(t.clicks).toHaveLength(0)
    t.page.close()
    const immediate = voiceSession('direct')
    expect(immediate.submit().status).toBe('executing')
    await vi.advanceTimersByTimeAsync(500)
    expect(immediate.clicks).toHaveLength(1)
  })

  it.each(['标识消失', '换成同名商品', '标题变化'])('倒数期间%s，不用旧位置点击', async (change) => {
    const t = voiceSession()
    expect(t.submit().status).toBe('countdown')
    if (change === '标识消失') t.row().removeAttribute('data-rbd-draggable-id')
    else if (change === '换成同名商品') t.row().setAttribute('data-rbd-draggable-id', '1800000000000010999')
    else {
      const title = Array.from(t.row().querySelectorAll('div')).find(el => el.textContent === t.page.mock.state.cart[1]!.title)!
      title.textContent = '换成另一款完全不同的商品'
    }
    await vi.advanceTimersByTimeAsync(6000)
    expect(t.clicks).toHaveLength(0)
  })

  it.each(['重复标识', '缺失', '短序号', '行内有两个标识', '同一序号两行'])('%s，保留确认', async (problem) => {
    const t = voiceSession()
    const el = t.row()
    if (problem === '缺失') el.removeAttribute('data-rbd-draggable-id')
    if (problem === '短序号') el.setAttribute('data-rbd-draggable-id', '2')
    if (problem === '重复标识') el.setAttribute('data-rbd-draggable-id', '1800000000000010001')
    if (problem === '行内有两个标识') el.querySelector('span')!.setAttribute('data-rbd-draggable-id', '1800000000000010999')
    if (problem === '同一序号两行') t.page.document.querySelector<HTMLInputElement>('.rl-list [role="button"] input[type="text"]')!.value = '2'
    t.scan()
    expect(t.submit().status).toBe('pendingConfirm')
    await vi.advanceTimersByTimeAsync(2000)
    expect(t.clicks).toHaveLength(0)
  })

  it('快照之后重新定位仍核对行标识，标题不变也不能错点', () => {
    const t = voiceSession()
    const pageTarget = t.submit().pageTarget!
    t.row().setAttribute('data-rbd-draggable-id', '1800000000000010999')
    expect(t.reader.locate({ type: 'explainButton', cartIndex: 2, pageTarget })).toEqual({ found: false })
    t.scan()
    expect(t.engine.getState().cart?.find(c => c.cartIndex === 2)?.pageRowId).toBe('1800000000000010999')
  })
})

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
    const { run, wheels, clicks, covered, page: p } = setup(`${VIRTUAL}&fault=covered`, { blockedWaitMs: 300 })
    p.mock.scrollListTo(1500)
    const result = await run(2)
    expect(result).toMatchObject({ ok: false, verified: false, pageBusy: true })
    expect(result.detail).toContain('没找到 2 号商品：商品列表被遮住了，没法滚动')
    expect(wheels).toEqual([])
    expect(clicks).toEqual([])
    expect(covered).toEqual([{ recordId: 'act-2', label: '商品列表', cartIndex: 2 }])
  })

  it('目标那一行画着、按钮被弹窗压着：不点，说“被弹窗或浮层挡住了”，回调 onCovered（带挡住它的东西的形状）', async () => {
    const { run, clicks, covered } = setup('variant=real&live=1&fault=covered', { blockedWaitMs: 300 })
    const result = await run(2)
    expect(result).toMatchObject({ ok: false, verified: false, pageBusy: true })
    expect(result.detail).toMatch(/^2 号商品的“讲解”按钮被页面上的弹窗或浮层挡住了，等了 [\d.]+ 秒还在，没有点（按钮在 \(\d+, \d+\) 宽 \d+ 高 \d+，视口 \d+×\d+，中心点上是 div\.mask_J7 .*不相干）。请先在百应页面上把它关掉$/)
    expect(clicks).toEqual([])
    expect(covered).toHaveLength(1)
    expect(covered[0]).toMatchObject({ recordId: 'act-2', label: '2 号商品的“讲解”按钮', cartIndex: 2 })
    expect(covered[0]!.blocker).toMatch(/^div\.mask_J7 \d+×\d+，\d+ 个字$/)
    // 形状里没有页面上的文字
    expect(covered[0]!.blocker).not.toMatch(/公告|知道/)
  })

  it('RD-0066：百应“长时间未操作”保护弹窗挡住按钮或整个列表时，透传 blockerKind=idleProtection、输出人话提示且绝不自动点弹窗', async () => {
    // 1. 目标行画着、按钮被保护弹窗压住
    const direct = setup('variant=real&live=1&fault=idleModal', { blockedWaitMs: 200 })
    const res1 = await direct.run(2)
    expect(res1).toMatchObject({ ok: false, verified: false, pageBusy: true })
    expect(res1.detail).toMatch(/^百应弹出“检测到您长时间未操作”保护弹窗，挡住了2 号商品的“讲解”按钮，等了 [\d.]+ 秒还在，没有点。请先在百应原页点弹窗里的“恢复”，再点控制台“恢复”$/)
    expect(direct.clicks).toEqual([])
    expect(direct.page.mock.state.idleModal).toBe(true)
    expect(direct.covered).toHaveLength(1)
    expect(direct.covered[0]).toMatchObject({ recordId: 'act-2', label: '2 号商品的“讲解”按钮', cartIndex: 2, blockerKind: 'idleProtection' })
    expect(direct.covered[0]!.blocker).toMatch(/^div\[role=dialog\]\.auxo-modal-wrap \d+×\d+，\d+ 个字$/)
    expect(direct.covered[0]!.blocker).not.toMatch(/长时间未操作|保护机制|恢复/)
    direct.page.close()

    // 2. 整个商品列表被保护弹窗压住（目标 17 号需滚动查找）
    const list = setup(`${VIRTUAL}&fault=idleModal`, { blockedWaitMs: 200 })
    const res2 = await list.run(17)
    expect(res2).toMatchObject({ ok: false, verified: false, pageBusy: true })
    expect(res2.detail).toMatch(/^百应弹出“检测到您长时间未操作”保护弹窗，挡住了商品列表，等了 [\d.]+ 秒还在，没有点。请先在百应原页点弹窗里的“恢复”，再点控制台“恢复”$/)
    expect(list.wheels).toEqual([])
    expect(list.clicks).toEqual([])
    expect(list.page.mock.state.idleModal).toBe(true)
    expect(list.covered).toEqual([{ recordId: 'act-17', label: '商品列表', cartIndex: 17, blockerKind: 'idleProtection' }])
  })
})

describe('RD-0104：“讲解”按钮被百应左边展开的菜单挡住', () => {
  /** 菜单挡着时执行器读到的样子；说过“鼠标离开” collapseMs 毫秒以后菜单收起来 */
  function menu(collapseMs: number) {
    const t = setup('variant=real&live=1', { blockedWaitMs: 600 })
    let toldAt: number | undefined
    const leave = vi.fn(() => { toldAt ??= Date.now() })
    const real = t.bridge.locate.bind(t.bridge)
    t.bridge.leaveMouse = leave
    t.bridge.locate = async (target) => {
      const found = await real(target)
      return toldAt !== undefined && Date.now() - toldAt >= collapseMs ? found : ({ ...found, visible: false, hidden: 'covered', blockerKind: 'sideMenu', blocker: 'li 192×38，5 个字' } as LocateResultEx)
    }
    return { ...t, leave }
  }

  it('告诉页面鼠标离开，等它收起来再找一次，照常点一下', async () => {
    const t = menu(200)
    expect(await t.run(2)).toMatchObject({ ok: true, verified: true })
    expect(t.leave).toHaveBeenCalledTimes(1)
    expect(t.clicks).toHaveLength(1)
    expect(t.covered).toEqual([])
  })

  it('收不起来：不点，说清是左边的菜单和怎么办；不当成弹窗把页面调到前面', async () => {
    const t = menu(Infinity)
    const result = await t.run(2)
    expect(result).toMatchObject({ ok: false, verified: false, pageBusy: true })
    expect(result.detail).toMatch(/^2 号商品的“讲解”按钮被百应左边展开的菜单挡住了，等了 [\d.]+ 秒还没收起来，没有点。请回到百应原页，把鼠标移开菜单，等它收起来再切走$/)
    expect(isModalBlockedReason(result.detail!)).toBe(false)
    expect(t.leave).toHaveBeenCalledTimes(1)
    expect(t.clicks).toEqual([])
    expect(t.covered).toEqual([])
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
    const adapter = installPageAdapter({ webContents: wc as never, engine: engine as never, rules: RULES, executor: { blockedWaitMs: 300 }, onSummonNeeded: (s) => signals.push(s), sweep: { isAllowed: () => false } })
    const pause = vi.spyOn(adapter.sweeper, 'pause')
    const noteAction = vi.spyOn(adapter.sweeper, 'noteAction')
    const result = await executor!.execute(record(2), new AbortController().signal)
    expect(result).toMatchObject({ ok: false, pageBusy: true, detail: expect.stringMatching(/^2 号商品的“讲解”按钮被页面上的弹窗或浮层挡住了，等了 [\d.]+ 秒还在，没有点。请先在百应页面上把它关掉$/) })
    expect(wc.sendInputEvent).not.toHaveBeenCalled()
    expect(pause).toHaveBeenCalledTimes(1)
    expect(noteAction).toHaveBeenCalledTimes(1)
    expect(adapter.isBusy()).toBe(false)
    expect(signals).toEqual([
      { reason: 'covered', message: '2 号商品的“讲解”按钮被页面上的弹窗或浮层挡住了，软件没有点。请在百应页面上把它关掉', at: expect.any(Number), detail: '挡在上面的是 div.mask 800×600，12 个字' }
    ])
    adapter.dispose()
  })

  it('RD-0066：installPageAdapter 遇到 blockerKind=idleProtection 时 onSummonNeeded 收到 idleModal 与人话提示', async () => {
    const { installPageAdapter } = await import('./wire')
    const listeners = new Map<string, (e: unknown, ...a: unknown[]) => void>()
    const wc = {
      send: (channel: string, payload: { id: number; payload: unknown }) => {
        const reply = listeners.get('page:reply')!
        const result =
          channel === 'page:locate'
            ? { found: true, rect: { x: 10, y: 10, width: 50, height: 20 }, text: '讲解', visible: false, hidden: 'covered', blocker: 'div[role=dialog].auxo-modal-wrap 1000×700，32 个字', blockerKind: 'idleProtection' }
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
    const adapter = installPageAdapter({ webContents: wc as never, engine: engine as never, rules: RULES, executor: { blockedWaitMs: 200 }, onSummonNeeded: (s) => signals.push(s), sweep: { isAllowed: () => false } })
    const result = await executor!.execute(record(2), new AbortController().signal)
    expect(result).toMatchObject({ ok: false, pageBusy: true })
    expect(result.detail).toContain('检测到您长时间未操作')
    expect(wc.sendInputEvent).not.toHaveBeenCalled()
    expect(signals).toEqual([
      {
        reason: 'idleModal',
        message: '百应弹出“检测到您长时间未操作”保护弹窗，挡住了2 号商品的“讲解”按钮，软件没有点。请先在百应原页点弹窗里的“恢复”，再点控制台“恢复”',
        at: expect.any(Number),
        detail: '挡在上面的是 div[role=dialog].auxo-modal-wrap 1000×700，32 个字'
      }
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

describe('持续讲解：“弹出讲解卡”变灰（2026-12-16 用户反馈：讲了十分钟突然停了，说按钮“不在屏幕内”）', () => {
  // 这一组按假时钟跑：点击间隔 1 秒、等页面变化都不用真的等
  const popRecord = (cartIndex: number, round: number): ActionRecord => ({
    id: `pop-${round}`,
    kind: 'explainPop',
    feature: 'F2',
    level: 'confirm',
    cartIndex,
    reason: { type: 'keepExplain', cartIndex, round },
    summary: '测试',
    createdAt: 0,
    status: 'executing',
    statusAt: 0
  })

  async function withPage(search: string, body: (ctx: ReturnType<typeof setup> & { exec: (r: ActionRecord) => Promise<ExecResult> }) => Promise<void>): Promise<void> {
    vi.useFakeTimers()
    try {
      const ctx = setup(search)
      const exec = async (r: ActionRecord): Promise<ExecResult> => {
        const running = ctx.executor.execute(r, new AbortController().signal)
        await vi.advanceTimersByTimeAsync(20_000)
        return running
      }
      await body({ ...ctx, exec })
    } finally {
      vi.useRealTimers()
    }
  }

  it('找按钮：变灰的“弹出讲解卡”认成“灰的 / 点不到”，不是“不在屏幕内”；诊断里写着点到的是外面那层', async () => {
    await withPage('variant=real&live=1&fault=popdisabled', async ({ reader, exec }) => {
      await exec(record(3))
      await exec(popRecord(3, 1))
      await exec(popRecord(3, 2))
      const located = reader.locate({ type: 'cartButton', cartIndex: 3, button: 'explainPop' } as never) as LocateResultEx
      expect(located).toMatchObject({ found: true, visible: false, hidden: 'blocked', disabled: true })
      expect(located.diag).toContain('是按钮外面那层')
      expect(located.diag).toContain('pointer-events: none')
      expect(located.diag).toContain('按钮是灰的')
    })
  })

  it('弹了 2 次以后按钮变灰：这次不点，记成“跳过”（不算失败）；恢复以后接着弹', async () => {
    await withPage('variant=real&live=1&fault=popdisabled', async ({ page: p, exec, clicks }) => {
      expect(await exec(record(3))).toMatchObject({ ok: true, verified: true })
      expect(await exec(popRecord(3, 1))).toMatchObject({ ok: true, verified: true })
      expect(await exec(popRecord(3, 2))).toMatchObject({ ok: true, verified: true })
      expect(p.mock.state.pops).toEqual([3, 3])
      const clicksBefore = clicks.length
      const third = await exec(popRecord(3, 3))
      expect(third).toMatchObject({ ok: false, skipped: true, detail: '3 号商品的“弹出讲解卡”按钮现在是灰的（页面暂时不让弹），这次没点，下一轮再试（连着第 1 次）' })
      expect(clicks.length).toBe(clicksBefore)
      // 页面又让弹了
      p.mock.enablePop()
      expect(await exec(popRecord(3, 4))).toMatchObject({ ok: true, verified: true })
      expect(p.mock.state.pops).toEqual([3, 3, 3])
    })
  })

  it('一直是灰的：前 6 次跳过，第 7 次起算失败（引擎连着 2 次失败就停掉持续讲解并告警）', async () => {
    await withPage('variant=real&live=1&fault=popdisabled', async ({ exec, clicks }) => {
      await exec(record(3))
      await exec(popRecord(3, 1))
      await exec(popRecord(3, 2))
      const results: ExecResult[] = []
      for (let i = 0; i < 7; i++) results.push(await exec(popRecord(3, 3 + i)))
      expect(results.slice(0, 6).every((r) => r.skipped === true && r.ok === false)).toBe(true)
      expect(results[6]).toEqual({ ok: false, verified: false, detail: '3 号商品的“弹出讲解卡”按钮连着 7 次都是灰的（页面一直不让弹），没有点' })
      // 灰的时候一下都没点
      expect(clicks).toHaveLength(3)
    })
  })

  it('讲解按钮是灰的：不点，说“是灰的”', async () => {
    await withPage('variant=real&live=1', async ({ page: p, exec, clicks }) => {
      // 把 2 号的“讲解”按钮弄成灰的
      const button = [...p.document.querySelectorAll('button')].find((b) => b.textContent === '讲解' && b.closest('[role="button"]')?.querySelector('input')?.getAttribute('value') === '2')
      button?.setAttribute('disabled', '')
      const result = await exec(record(2))
      expect(result).toEqual({ ok: false, verified: false, detail: '2 号商品的“讲解”按钮是灰的（页面现在不让点），没有点' })
      expect(clicks).toEqual([])
    })
  })
})

describe('列表滚动后整层暂时不收点击（2026-12-17 直播反馈：4 号、7 号“点到的是按钮外面那一层”）', () => {
  const LOCK = `${VIRTUAL}&fault=scrolllock`

  async function locked(search: string, body: (t: ReturnType<typeof setup> & { exec: (r: ActionRecord, ms?: number) => Promise<ExecResult>; moves: () => number }) => Promise<void>): Promise<void> {
    vi.useFakeTimers()
    try {
      const t = setup(search)
      let moved = 0
      const real = t.page.geometry.scrollIntoView.bind(t.page.geometry)
      t.page.geometry.scrollIntoView = (el) => {
        moved++
        real(el)
      }
      const exec = async (r: ActionRecord, ms = 20_000): Promise<ExecResult> => {
        const running = t.executor.execute(r, new AbortController().signal)
        await vi.advanceTimersByTimeAsync(ms)
        return running
      }
      await body({ ...t, exec, moves: () => moved })
    } finally {
      vi.useRealTimers()
    }
  }

  it('停下 3 秒才恢复：等到能点了再点一次，等的时候不去挪页面', async () => {
    await locked(`${LOCK}&lockMs=3000`, async ({ page: p, exec, clicks, moves }) => {
      const result = await exec(record(17))
      expect(result).toMatchObject({ ok: true, verified: true })
      expect(p.mock.state.explaining).toBe(17)
      expect(clicks).toHaveLength(1)
      expect(moves()).toBe(0)
      expect(result.detail).toMatch(/等了 [\d.]+ 秒/)
    })
  })

  it('一直不恢复：轻轻滚一小下之后恢复，再点', async () => {
    await locked(`${LOCK},lockstuck`, async ({ page: p, exec, clicks, wheels }) => {
      const result = await exec(record(17))
      expect(result).toMatchObject({ ok: true, verified: true })
      expect(p.mock.state.explaining).toBe(17)
      expect(clicks).toHaveLength(1)
      expect(Math.abs(wheels[wheels.length - 1]!)).toBeLessThan(100)
    })
  })

  it('怎么都不恢复：10 秒内给出结果，一下都不点，标明是页面暂时不收点击', async () => {
    await locked(`${LOCK}&lockMs=60000`, async ({ page: p, exec, clicks, moves }) => {
      const result = await exec(record(17), 12_000)
      expect(result).toMatchObject({ ok: false, verified: false, pageBusy: true })
      expect(result.detail).toContain('没有点')
      expect(clicks).toEqual([])
      expect(moves()).toBe(0)
      expect(p.mock.state.explaining).not.toBe(17)
    })
  })

  it('按钮在屏幕里但整层锁着：找按钮时不挪页面，诊断里写明是哪一层锁的', async () => {
    await locked(`${LOCK}&lockMs=60000`, async ({ page: p, reader, moves }) => {
      p.wheel({ x: 400, y: 500 }, 40)
      const found = reader.locate({ type: 'explainButton', cartIndex: 2 }) as LocateResultEx
      expect(found).toMatchObject({ found: true, visible: false, hidden: 'blocked' })
      expect(found.diag).toMatch(/pointer-events: none（从 div.*这一层开始）/)
      expect(moves()).toBe(0)
    })
  })

  it('续弹赶上页面不收点击：这次跳过、不算失败；连着 7 次才算失败', async () => {
    await locked('variant=real&live=1&count=30&listHeight=420', async ({ page: p, exec, clicks }) => {
      expect(await exec(record(2))).toMatchObject({ ok: true })
      const rows = p.document.querySelector('.rl-vscroll')!.firstElementChild as HTMLElement
      rows.style.pointerEvents = 'none'
      const pop: ActionRecord = { ...record(2), kind: 'explainPop', reason: { type: 'keepExplain', cartIndex: 2, round: 1 } }
      for (let i = 0; i < 6; i++) expect(await exec(pop)).toMatchObject({ ok: false, skipped: true })
      const seventh = await exec(pop)
      expect(seventh.ok).toBe(false)
      expect(seventh.skipped).toBeUndefined()
      expect(clicks).toHaveLength(1)
      rows.style.pointerEvents = ''
      expect(await exec(pop)).toMatchObject({ ok: true, verified: true })
    })
  })

  it('等的时候一键接管：马上停，不点也不再滚', async () => {
    await locked(`${LOCK}&lockMs=60000`, async ({ executor, clicks, wheels }) => {
      const controller = new AbortController()
      const running = executor.execute(record(17), controller.signal)
      await vi.advanceTimersByTimeAsync(2000)
      const before = wheels.length
      controller.abort()
      await vi.advanceTimersByTimeAsync(50)
      expect(await running).toMatchObject({ ok: false })
      await vi.advanceTimersByTimeAsync(10_000)
      expect(clicks).toEqual([])
      expect(wheels).toHaveLength(before)
    })
  })
})

describe('按钮或列表被弹窗挡住（2026-12-17 直播反馈：4 号被弹窗挡住，两次之后整场不再直接讲解）', () => {
  const SHORT = 'variant=real&live=1&count=30&listHeight=420'
  type Ctx = ReturnType<typeof setup> & { exec: (r: ActionRecord, ms?: number) => Promise<ExecResult> }

  async function timed(search: string, body: (t: Ctx) => Promise<void>): Promise<void> {
    vi.useFakeTimers()
    try {
      const t = setup(search)
      const exec = async (r: ActionRecord, ms = 20_000): Promise<ExecResult> => {
        const running = t.executor.execute(r, new AbortController().signal)
        await vi.advanceTimersByTimeAsync(ms)
        return running
      }
      await body({ ...t, exec })
    } finally {
      vi.useRealTimers()
    }
  }

  it('弹窗 2 秒后没了：接着点一次，讲到要的那个；弹窗还在的时候一下都不点', async () => {
    await timed(`${SHORT}&fault=covered`, async ({ page: p, exec, clicks, covered }) => {
      setTimeout(() => {
        expect(clicks).toEqual([])
        p.mock.closeOverlay()
      }, 2000)
      const result = await exec(record(2))
      expect(result).toMatchObject({ ok: true, verified: true, detail: expect.stringMatching(/等了 2[\d.]* 秒/) })
      expect(clicks).toHaveLength(1)
      expect(p.mock.state.explaining).toBe(2)
      expect(covered).toEqual([])
    })
  })

  it('整个列表被挡住、目标还要滚动才看得到：弹窗没了再滚过去点', async () => {
    await timed(`${VIRTUAL}&fault=covered`, async ({ page: p, exec, clicks, wheels, covered }) => {
      setTimeout(() => {
        expect(wheels).toEqual([])
        p.mock.closeOverlay()
      }, 2000)
      const result = await exec(record(17))
      expect(result).toMatchObject({ ok: true, verified: true })
      expect(clicks).toHaveLength(1)
      expect(p.mock.state.explaining).toBe(17)
      expect(covered).toEqual([])
    })
  })

  it('弹窗一直不关：不点，也不去关弹窗；标明是页面点不了，10 秒内给出结果', async () => {
    for (const index of [2, 17]) {
      await timed(`${VIRTUAL}&fault=covered`, async ({ page: p, exec, clicks, wheels, covered }) => {
        const result = await exec(record(index), 10_000)
        expect(result).toMatchObject({ ok: false, verified: false, pageBusy: true, detail: expect.stringContaining('没有点') })
        expect(clicks).toEqual([])
        expect(wheels).toEqual([])
        expect(p.mock.state.overlay).toBe(true)
        expect(covered).toHaveLength(1)
      })
    }
  })

  it('续弹赶上弹窗：前 6 次跳过、第 7 次才算失败；弹窗关了接着弹', async () => {
    await timed(SHORT, async ({ page: p, exec, clicks }) => {
      expect(await exec(record(2))).toMatchObject({ ok: true })
      p.mock.openOverlay()
      const pop: ActionRecord = { ...record(2), kind: 'explainPop', reason: { type: 'keepExplain', cartIndex: 2, round: 1 } }
      for (let i = 0; i < 6; i++) expect(await exec(pop)).toMatchObject({ ok: false, skipped: true })
      const seventh = await exec(pop)
      expect(seventh.ok).toBe(false)
      expect(seventh.skipped).toBeUndefined()
      expect(clicks).toHaveLength(1)
      p.mock.closeOverlay()
      expect(await exec(pop)).toMatchObject({ ok: true, verified: true })
    })
  })

  it('等弹窗的时候一键接管：马上停，弹窗关了也不点', async () => {
    for (const index of [2, 17]) {
      await timed(`${VIRTUAL}&fault=covered`, async ({ page: p, executor, clicks, wheels }) => {
        const controller = new AbortController()
        const running = executor.execute(record(index), controller.signal)
        await vi.advanceTimersByTimeAsync(1500)
        controller.abort()
        await vi.advanceTimersByTimeAsync(50)
        expect(await running).toMatchObject({ ok: false })
        p.mock.closeOverlay()
        await vi.advanceTimersByTimeAsync(10_000)
        expect(clicks).toEqual([])
        expect(wheels).toEqual([])
      })
    }
  })
})
