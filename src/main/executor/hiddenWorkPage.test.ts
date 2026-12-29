/**
 * 隐藏工作页（originalExplain / hiddenWorkPage）的横向视口越界复现与安全护栏测试（RD-0058，反馈 20261221-131300-7989）。
 * 复现 0.1.124 现场坐标：视口 1124×773，1 号“弹出讲解卡”在 (1169, 568) 104×32，
 * 6 号“讲解”在 (1305, 673) 68×32，Y 在视口内、X 超出右边界。
 */
import { EventEmitter } from 'node:events'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { PageRules, Rect } from '@shared/adapter'
import type { ExecResult } from '@shared/engine'
import { DEFAULT_LIMITS, DEFAULT_VOICE, type ActionRecord } from '@shared/types'
import { BAIYING_RULES, MOCK_RULES } from '../../preload/page/defaultRules'
import type { Geometry } from '../../preload/page/geometry'
import { createEngine } from '../engine'
import { createMemoryLogStore } from '../store'
import type { PageBridgeEx } from './bridge'
import { createCartCatalog } from './cartCatalog'
import { createExecutor } from './executor'
import { hiddenHint, hiddenWorkPage, originalExplain } from './hiddenWorkPage'
import { createPageReader } from '../../preload/page/reader'
import { loadMock, type MockPage } from '../../preload/page/testkit'

const RULES: PageRules = { ...BAIYING_RULES, urlPatterns: MOCK_RULES.urlPatterns }
let page: MockPage | undefined

afterEach(() => {
  page?.close()
  page = undefined
})

function setupHorizontalPage(options: {
  viewport?: { width: number; height: number }
  scrollableX?: boolean
  initialScrollLeft?: number
  buttonX?: number
  popButtonX?: number
  covered?: boolean
  coverBeforeClick?: 'normal' | 'idleProtection'
  /** 点之前按钮挪 40 像素：true = 每次都挪，数字 = 只挪前几次 */
  shiftBeforeClick?: boolean | number
  /** 点之前页面重画列表，把横向滚动清零、按钮又回到屏幕外：前几次 */
  resetScrollBeforeClick?: number
} = {}) {
  const viewport = options.viewport ?? { width: 1124, height: 773 }
  const scrollableX = options.scrollableX ?? true
  const buttonX = options.buttonX ?? 1305
  const popButtonX = options.popButtonX ?? 1169
  const maxScrollLeft = scrollableX ? 600 : 0
  let scrollLeft = options.initialScrollLeft ?? 0
  let extraShiftX = 0
  let shiftsLeft = options.shiftBeforeClick === true ? Infinity : Number(options.shiftBeforeClick ?? 0)
  let resetsLeft = options.resetScrollBeforeClick ?? 0
  let activeCover: 'normal' | 'idleProtection' | undefined = options.covered ? 'normal' : undefined

  page = loadMock('variant=real&live=1&rowKeys=1&count=10&listHeight=420')
  const p = page
  const base = p.geometry

  const buttonRectOf = (el: Element): Rect | undefined => {
    const text = (el.textContent ?? '').replace(/\s+/g, '')
    if (text === '弹出讲解卡') {
      return { x: popButtonX - scrollLeft + extraShiftX, y: 568, width: 104, height: 32 }
    }
    if (text === '讲解' || text === '取消讲解') {
      const row = el.closest('[role="button"][style]')
      const idx = Number((row?.querySelector('input') as HTMLInputElement | null)?.value ?? '0')
      const y = idx === 6 ? 673 : 120 + idx * 45
      return { x: buttonX - scrollLeft + extraShiftX, y, width: 68, height: 32 }
    }
    return undefined
  }

  const geometry: Geometry = {
    ...base,
    viewport: () => viewport,
    rect(el) {
      const custom = buttonRectOf(el)
      if (custom) return custom
      const r = base.rect(el)
      return { ...r, x: r.x - scrollLeft }
    },
    topElementAt(x, y) {
      if (x < 0 || y < 0 || x >= viewport.width || y >= viewport.height) return null
      if (activeCover === 'idleProtection') {
        const modal = p.document.querySelector('.auxo-modal-wrap')
        if (modal) return modal
      }
      if (activeCover === 'normal') {
        const mask = p.document.createElement('div')
        mask.className = 'mask_J7'
        return mask
      }
      for (const btn of Array.from(p.document.querySelectorAll('button'))) {
        const r = buttonRectOf(btn)
        if (r && x >= r.x && x < r.x + r.width && y >= r.y && y < r.y + r.height) return btn
      }
      return base.topElementAt(x + scrollLeft, y)
    },
    scrollIntoView(el) {
      const r = buttonRectOf(el)
      if (!r || !scrollableX) return
      const targetLeft = Math.min(maxScrollLeft, Math.max(0, scrollLeft + r.x + r.width / 2 - viewport.width / 2))
      scrollLeft = Math.round(targetLeft)
    }
  }

  const reader = createPageReader({
    document: p.document,
    href: () => p.window.location.href,
    geometry,
    now: () => Date.now()
  })
  reader.setRules(RULES)

  const locateCalls: Array<{ passive?: boolean; trackScroll?: boolean }> = []
  const clicks: Array<{ x: number; y: number; text: string }> = []
  let restored = 0

  const source = {
    getSnapshot: async () => reader.snapshot(),
    locate: async (target: Parameters<PageBridgeEx['locate']>[0]) => {
      locateCalls.push({ passive: target.passive, trackScroll: (target as { trackScroll?: boolean }).trackScroll })
      return reader.locate(target, target.passive === true)
    },
    cartView: async (o?: { passive?: boolean }) => reader.cartView(o?.passive === true),
    scrollCartBy: async (deltaY: number) => reader.scrollCart(deltaY),
    restoreScroll: async () => {
      if (scrollLeft !== (options.initialScrollLeft ?? 0)) {
        scrollLeft = options.initialScrollLeft ?? 0
        restored++
        return 1
      }
      return 0
    },
    clickAt: async (rect: Rect, _signal?: AbortSignal, recheck?: () => Promise<void>) => {
      if (shiftsLeft-- > 0) extraShiftX += 40
      if (resetsLeft-- > 0) scrollLeft = 0
      if (options.coverBeforeClick === 'idleProtection') {
        p.mock.setIdleModal(true)
        activeCover = 'idleProtection'
      } else if (options.coverBeforeClick === 'normal') {
        activeCover = 'normal'
      }
      await recheck?.()
      const x = rect.x + rect.width / 2
      const y = rect.y + rect.height / 2
      const hit = geometry.topElementAt(x, y)
      clicks.push({ x, y, text: (hit?.textContent ?? '').replace(/\s+/g, '') })
      if (hit) {
        const Mouse = (p.window as unknown as { MouseEvent: typeof MouseEvent }).MouseEvent
        hit.dispatchEvent(new Mouse('click', { bubbles: true, cancelable: true, clientX: x, clientY: y }))
      }
    }
  } as unknown as PageBridgeEx

  return {
    page: p,
    reader,
    source,
    locateCalls,
    clicks,
    getScrollLeft: () => scrollLeft,
    getRestored: () => restored
  }
}

function makeRecord(kind: 'explain' | 'explainPop', cartIndex: number): ActionRecord {
  return {
    id: `act-${kind}-${cartIndex}`,
    kind,
    feature: 'F2',
    level: 'confirm',
    cartIndex,
    reason: kind === 'explainPop' ? { type: 'keepExplain', cartIndex, round: 1 } : { type: 'manual', by: 'operator' },
    summary: '测试',
    createdAt: 1,
    status: 'executing',
    statusAt: 1
  }
}

describe('RD-0058 隐藏工作页横向越界按钮定位、护栏与滚动还原', () => {
  it('1124×773 视口下 6 号讲解 (1305, 673) 与 1 号续弹 (1169, 568) 可安全滚入命中，且 clickAt 重检保持 passive:true', async () => {
    const ctx = setupHorizontalPage({ viewport: { width: 1124, height: 773 }, scrollableX: true, initialScrollLeft: 0 })
    // 先把 1 号设为讲解中，模拟现场 1 号续弹 + 6 号操作台代点
    const snap0 = ctx.reader.snapshot()
    const row6 = { ...snap0.cart.find((r) => r.cartIndex === 6)!, seenAt: 1 }
    const explain6 = makeRecord('explain', 6)
    const bridge6 = originalExplain(ctx.source, snap0, explain6, row6, () => {}, async () => {})
    const exec6 = createExecutor({ bridge: bridge6, verifyPollMs: 10, verifyTimeoutMs: 400 })
    const res6 = await exec6.execute(explain6, new AbortController().signal)

    expect(res6).toMatchObject({ ok: true, verified: true })
    expect(ctx.page.mock.state.explaining).toBe(6)
    expect(ctx.clicks).toHaveLength(1)
    expect(ctx.clicks[0]!.x).toBeGreaterThanOrEqual(0)
    expect(ctx.clicks[0]!.x).toBeLessThan(1124)
    // 定位阶段允许滚入，但 clickAt 内部重检必须保持 passive: true
    expect(ctx.locateCalls.some((c) => c.passive !== true)).toBe(true)
    expect(ctx.locateCalls.at(-1)?.passive).toBe(true)

    // 再切到 1 号讲解中，验证 1 号续弹“弹出讲解卡”位于 (1169, 568) 104×32 同样可滚入并成功
    ctx.page.mock.scrollListTo(0)
    const snapBefore1 = ctx.reader.snapshot()
    const row1Init = { ...snapBefore1.cart.find((r) => r.cartIndex === 1)!, seenAt: 1 }
    const explain1 = makeRecord('explain', 1)
    const bridge1Explain = originalExplain(ctx.source, snapBefore1, explain1, row1Init, () => {}, async () => {})
    const exec1Explain = createExecutor({ bridge: bridge1Explain, verifyPollMs: 10, verifyTimeoutMs: 400 })
    expect(await exec1Explain.execute(explain1, new AbortController().signal)).toMatchObject({ ok: true, verified: true })

    // 复位横向滚动到 0，使 1 号“弹出讲解卡”重新处于 (1169, 568) 视口右边界之外
    await ctx.source.restoreScroll?.()
    expect(ctx.getScrollLeft()).toBe(0)
    const snap1 = ctx.reader.snapshot()
    const row1 = { ...snap1.cart.find((r) => r.cartIndex === 1)!, seenAt: 1 }
    const pop1 = makeRecord('explainPop', 1)
    const bridge1 = originalExplain(ctx.source, snap1, pop1, row1, () => {}, async () => {})
    const exec1 = createExecutor({ bridge: bridge1, verifyPollMs: 10, verifyTimeoutMs: 400 })
    const res1 = await exec1.execute(pop1, new AbortController().signal)

    expect(res1).toMatchObject({ ok: true, verified: true })
    expect(ctx.page.mock.state.pops).toContain(1)
    expect(ctx.locateCalls.at(-1)?.passive).toBe(true)
  })

  it('横向无法滚动时严格拒绝盲点视口外按钮，0 次点击并报告精确坐标与视口', async () => {
    const ctx = setupHorizontalPage({ viewport: { width: 1124, height: 773 }, scrollableX: false })
    const snap = ctx.reader.snapshot()
    const row6 = { ...snap.cart.find((r) => r.cartIndex === 6)!, seenAt: 1 }
    const explain6 = makeRecord('explain', 6)
    const bridge = originalExplain(ctx.source, snap, explain6, row6, () => {}, async () => {})
    const exec = createExecutor({ bridge, verifyPollMs: 10, verifyTimeoutMs: 200 })

    const res = await exec.execute(explain6, new AbortController().signal)
    expect(res.ok).toBe(false)
    expect(res.detail).toContain('不在屏幕内')
    expect(res.detail).toContain('1305')
    expect(res.detail).toContain('1124×773')
    expect(res.pageBusy).toBe(true)
    expect(ctx.clicks).toEqual([])
  })

  it('定位后若按钮位置发生变化，clickAt 的 passive 重检必须拦截并拒绝盲点', async () => {
    const ctx = setupHorizontalPage({ viewport: { width: 1124, height: 773 }, scrollableX: true, shiftBeforeClick: true })
    const snap = ctx.reader.snapshot()
    const row6 = { ...snap.cart.find((r) => r.cartIndex === 6)!, seenAt: 1 }
    const explain6 = makeRecord('explain', 6)
    const bridge = originalExplain(ctx.source, snap, explain6, row6, () => {}, async () => {})
    const exec = createExecutor({ bridge, verifyPollMs: 10, verifyTimeoutMs: 200 })

    const res = await exec.execute(explain6, new AbortController().signal)
    expect(res.ok).toBe(false)
    expect(res.detail).toContain('变化')
    // 一下都没点，只算这一次没成：不停掉这个商品，不计入连续失败（RD-0086）
    expect(res.pageBusy).toBe(true)
    expect(ctx.clicks).toEqual([])
  })

  it.each([1, 2])('RD-0086：点之前核对时按钮挪了 %i 次位置：重新找到新位置再点，只点一次', async (times) => {
    const ctx = setupHorizontalPage({ viewport: { width: 1124, height: 773 }, scrollableX: true, shiftBeforeClick: times })
    const snap = ctx.reader.snapshot()
    const row6 = { ...snap.cart.find((r) => r.cartIndex === 6)!, seenAt: 1 }
    const explain6 = makeRecord('explain', 6)
    const bridge = originalExplain(ctx.source, snap, explain6, row6, () => {}, async () => {})
    const exec = createExecutor({ bridge, verifyPollMs: 10, verifyTimeoutMs: 400 })

    expect(await exec.execute(explain6, new AbortController().signal)).toMatchObject({ ok: true, verified: true })
    expect(ctx.clicks.map((c) => c.text)).toEqual(['讲解'])
  })

  it.each([[1, 1], [2, 1], [Infinity, 0]])('RD-0086：点之前列表重画、按钮又回到屏幕外（%d 次）：重新滚进来再找，点了 %d 次；一直这样就只算这一次没成', async (times, clicks) => {
    const ctx = setupHorizontalPage({ viewport: { width: 1124, height: 773 }, scrollableX: true, resetScrollBeforeClick: times })
    const snap = ctx.reader.snapshot()
    const row6 = { ...snap.cart.find((r) => r.cartIndex === 6)!, seenAt: 1 }
    const explain6 = makeRecord('explain', 6)
    const bridge = originalExplain(ctx.source, snap, explain6, row6, () => {}, async () => {})
    const exec = createExecutor({ bridge, verifyPollMs: 10, verifyTimeoutMs: 400 })

    expect(await exec.execute(explain6, new AbortController().signal)).toMatchObject(clicks ? { ok: true, verified: true } : { ok: false, pageBusy: true, detail: expect.stringContaining('位置有变化') })
    expect(ctx.clicks.map((c) => c.text)).toEqual(Array(clicks).fill('讲解'))
  })

  it('RD-0026：点之前最后一次核对时页面停止刷新了：不点，只算这一次没成，不停掉这个商品', async () => {
    const ctx = setupHorizontalPage({ viewport: { width: 1124, height: 773 }, scrollableX: true })
    const snap = ctx.reader.snapshot()
    const row6 = { ...snap.cart.find((r) => r.cartIndex === 6)!, seenAt: 1 }
    const explain6 = makeRecord('explain', 6)
    const locate = ctx.source.locate.bind(ctx.source)
    ctx.source.locate = async (t) => {
      const found = await locate(t)
      return t.passive ? { ...found, visible: false, hidden: 'blocked', undrawn: true } : found
    }
    const bridge = originalExplain(ctx.source, snap, explain6, row6, () => {}, async () => {})
    const exec = createExecutor({ bridge, verifyPollMs: 10, verifyTimeoutMs: 200 })

    const res = await exec.execute(explain6, new AbortController().signal)
    expect(res).toMatchObject({ ok: false, pageBusy: true })
    expect(res.detail).toContain('没有在刷新')
    expect(ctx.clicks).toEqual([])
  })

  describe('RD-0086：1 号在讲，“弹出讲解卡”滚不进屏幕，一下都没点', () => {
    /** 真的引擎 + 执行器 + 隐藏的原页 */
    async function offscreenPop() {
      const ctx = setupHorizontalPage({ viewport: { width: 1124, height: 773 }, scrollableX: false })
      ctx.page.mock.scrollListTo(0)
      const Mouse = (ctx.page.window as unknown as { MouseEvent: typeof MouseEvent }).MouseEvent
      ctx.page.buttons('讲解')[0]!.dispatchEvent(new Mouse('click', { bubbles: true }))
      const snap = ctx.reader.snapshot()
      expect(snap.currentExplainCartIndex).toBe(1)
      const row1 = { ...snap.cart.find((r) => r.cartIndex === 1)!, seenAt: 1 }
      const engine = createEngine({ logStore: createMemoryLogStore() })
      engine.setConfig({ products: [], voice: DEFAULT_VOICE, timeline: [], levels: { F1: 'confirm', F2: 'confirm', F3: 'confirm' }, limits: { ...DEFAULT_LIMITS }, keepExplain: { enabled: true, intervalSec: 60 } })
      const results: ExecResult[] = []
      engine.setExecutor({
        execute: async (record, signal) => {
          const bridge = originalExplain(ctx.source, snap, record, row1, () => {}, async () => {})
          const result = await createExecutor({ bridge, verifyPollMs: 10, verifyTimeoutMs: 200 }).execute(record, signal)
          results.push(result)
          return result
        }
      })
      engine.resume()
      engine.reportPage({ liveStartedAt: Date.now() - 600_000, liveStartSource: 'page', currentExplain: { cartIndex: 1 } })
      return { ctx, engine, results }
    }
    beforeEach(() => void vi.useFakeTimers())
    afterEach(() => void vi.useRealTimers())

    it('运营在操作台再点讲解：告警', async () => {
      const { ctx, engine } = await offscreenPop()
      expect(engine.explainByOperator(1)).toMatchObject({ ok: true })
      await vi.advanceTimersByTimeAsync(5000)
      expect(engine.getState().alerts).toMatchObject([{ code: 'pageActionFailed', message: expect.stringMatching(/再弹一次讲解卡.*不在屏幕内/) }])
      expect(ctx.clicks).toEqual([])
    })

    it('自动续弹：和以前一样连续 2 次就停下并告警', async () => {
      const { ctx, engine, results } = await offscreenPop()
      expect(engine.getState().keepExplain).toMatchObject({ cartIndex: 1 })
      await vi.advanceTimersByTimeAsync(130_000)
      expect(results).toHaveLength(2)
      expect(engine.getState().keepExplain).toBeUndefined()
      expect(engine.getState().alerts).toMatchObject([{ message: expect.stringContaining('持续讲解已停') }])
      expect(ctx.clicks).toEqual([])
    })
  })

  it('RD-0086：按钮挪位置、正要重新找的时候一键接管：不再点', async () => {
    const ctx = setupHorizontalPage({ viewport: { width: 1124, height: 773 }, scrollableX: true, shiftBeforeClick: 1 })
    const snap = ctx.reader.snapshot()
    const row6 = { ...snap.cart.find((r) => r.cartIndex === 6)!, seenAt: 1 }
    const explain6 = makeRecord('explain', 6)
    const stop = new AbortController()
    const inner = originalExplain(ctx.source, snap, explain6, row6, () => {}, async () => {})
    const bridge = { ...inner, clickAt: async (r: Rect, s?: AbortSignal) => { try { await inner.clickAt(r, s) } finally { stop.abort() } } }
    const exec = createExecutor({ bridge, verifyPollMs: 10, verifyTimeoutMs: 200 })

    expect(await exec.execute(explain6, stop.signal)).toMatchObject({ ok: false })
    expect(ctx.clicks).toEqual([])
  })

  it('按钮被弹窗遮挡时严格拒绝点击', async () => {
    const ctx = setupHorizontalPage({ viewport: { width: 1124, height: 773 }, scrollableX: true, covered: true })
    const snap = ctx.reader.snapshot()
    const row6 = { ...snap.cart.find((r) => r.cartIndex === 6)!, seenAt: 1 }
    const explain6 = makeRecord('explain', 6)
    const bridge = originalExplain(ctx.source, snap, explain6, row6, () => {}, async () => {})
    const exec = createExecutor({ bridge, verifyPollMs: 10, verifyTimeoutMs: 200, blockedWaitMs: 200 })

    const res = await exec.execute(explain6, new AbortController().signal)
    expect(res.ok).toBe(false)
    expect(ctx.clicks).toEqual([])
  })

  it('RD-0066：clickAt 点击前复检发现百应“长时间未操作”保护弹窗遮挡时，拒绝点击并抛出清晰人话报错（非泛化“已变化”）', async () => {
    const ctx = setupHorizontalPage({ viewport: { width: 1124, height: 773 }, scrollableX: true, coverBeforeClick: 'idleProtection' })
    const snap = ctx.reader.snapshot()
    const row6 = { ...snap.cart.find((r) => r.cartIndex === 6)!, seenAt: 1 }
    const explain6 = makeRecord('explain', 6)
    const bridge = originalExplain(ctx.source, snap, explain6, row6, () => {}, async () => {})
    const exec = createExecutor({ bridge, verifyPollMs: 10, verifyTimeoutMs: 200 })

    const res = await exec.execute(explain6, new AbortController().signal)
    expect(res.ok).toBe(false)
    expect(res.detail).toContain('百应弹出“检测到您长时间未操作”保护弹窗，挡住了讲解按钮，未点击')
    expect(res.detail).not.toContain('讲解按钮或状态已变化')
    expect(ctx.clicks).toEqual([])
  })

  it('RD-0066：clickAt 点击前复检发现普通弹窗遮挡时，拒绝点击并抛出“讲解按钮被页面弹窗挡住，未点击”', async () => {
    const ctx = setupHorizontalPage({ viewport: { width: 1124, height: 773 }, scrollableX: true, coverBeforeClick: 'normal' })
    const snap = ctx.reader.snapshot()
    const row6 = { ...snap.cart.find((r) => r.cartIndex === 6)!, seenAt: 1 }
    const explain6 = makeRecord('explain', 6)
    const bridge = originalExplain(ctx.source, snap, explain6, row6, () => {}, async () => {})
    const exec = createExecutor({ bridge, verifyPollMs: 10, verifyTimeoutMs: 200 })

    const res = await exec.execute(explain6, new AbortController().signal)
    expect(res.ok).toBe(false)
    expect(res.detail).toContain('讲解按钮被页面弹窗挡住，未点击')
    expect(res.detail).not.toContain('讲解按钮或状态已变化')
    expect(ctx.clicks).toEqual([])
  })

  it('原页可见时 hiddenWorkPage 拒绝签发租约；隐藏期间滚动后返回可见前还原滚动位置', async () => {
    const ctx = setupHorizontalPage({ viewport: { width: 1124, height: 773 }, scrollableX: true, initialScrollLeft: 40 })
    const front = Object.assign(new EventEmitter(), {
      isDestroyed: () => false,
      isFocused: () => false,
      isLoadingMainFrame: () => false
    })
    let visible = true
    const view = { webContents: front, getVisible: () => visible }
    const host = { isDestroyed: () => false, contentView: { children: [view] } }
    const interrupted: boolean[] = []
    const work = hiddenWorkPage(host as never, front as never, ctx.source, (v) => interrupted.push(v))

    // 前台可见时绝不允许租约/滚入
    expect(work.allowed()).toBe(false)
    await expect(work.lease()).rejects.toThrow(hiddenHint)

    // 隐藏原页后允许租约与定位滚入
    visible = false
    front.emit('wzk-work-page-visibility', false)
    expect(work.allowed()).toBe(true)
    const active = await work.lease()
    expect(active()).toBe(true)

    const snap = ctx.reader.snapshot()
    const row6 = { ...snap.cart.find((r) => r.cartIndex === 6)!, seenAt: 1 }
    const explain6 = makeRecord('explain', 6)
    const bridge = originalExplain(ctx.source, snap, explain6, row6, () => { if (!active()) throw Error('失效') }, async () => {})
    const exec = createExecutor({ bridge, verifyPollMs: 10, verifyTimeoutMs: 400 })
    expect(await exec.execute(explain6, new AbortController().signal)).toMatchObject({ ok: true })
    expect(ctx.getScrollLeft()).not.toBe(40)

    // 返回可见时，即使曾调用 invalidate，也必须在 wait 屏障内还原横向滚动位置
    work.invalidate()
    const waits: Promise<void>[] = []
    front.emit('wzk-work-page-visibility', true, (p: Promise<void>) => waits.push(p))
    await Promise.all(waits)
    expect(ctx.getScrollLeft()).toBe(40)
    expect(ctx.getRestored()).toBeGreaterThanOrEqual(1)
    work.dispose()
  })
})

describe('RD-0076 隐藏工作页虚拟列表滚回旧在讲商品与并发讲解状态变更护栏', () => {
  const URL = 'https://buyin.jinritemai.com/dashboard/live/control'
  const ROW_RECT: Rect = { x: 200, y: 200, width: 68, height: 32 }

  function makeCatalog(count = 10, withProductId = false) {
    return Array.from({ length: count }, (_, idx) => {
      const n = idx + 1
      return {
        cartIndex: n,
        title: `${n}号商品`,
        pageRowId: `180000000000001000${n}`,
        ...(withProductId ? { productId: `prod-${n}` } : {}),
        seenAt: 1000
      }
    })
  }

  function makeSnap(
    indexes: number[],
    explaining: number | number[] | undefined,
    catalog: ReturnType<typeof makeCatalog>,
    options: { cartPartial?: boolean; overrides?: Record<number, Partial<{ pageRowId?: string; productId?: string; title?: string }>> } = {}
  ) {
    const expSet = new Set(Array.isArray(explaining) ? explaining : explaining !== undefined ? [explaining] : [])
    const cart = indexes.map((i) => {
      const base = catalog.find((r) => r.cartIndex === i)!
      const ov = options.overrides?.[i]
      return {
        cartIndex: i,
        title: ov?.title ?? base.title,
        ...('pageRowId' in (ov ?? {}) ? (ov?.pageRowId !== undefined ? { pageRowId: ov.pageRowId } : {}) : base.pageRowId ? { pageRowId: base.pageRowId } : {}),
        ...('productId' in (ov ?? {}) ? (ov?.productId !== undefined ? { productId: ov.productId } : {}) : base.productId ? { productId: base.productId } : {}),
        explaining: expSet.has(i)
      }
    })
    const firstExp = cart.find((r) => r.explaining)
    return {
      at: Date.now(),
      url: URL,
      page: 'liveConsole' as const,
      loggedIn: true,
      live: true,
      ...(options.cartPartial !== undefined ? { cartPartial: options.cartPartial } : {}),
      cart,
      ...(firstExp ? { currentExplainCartIndex: firstExp.cartIndex } : {}),
      grants: [],
      missing: []
    }
  }

  function makeVirtualSource(
    catalog: ReturnType<typeof makeCatalog>,
    initialWindow: number[],
    initialExplaining: number | undefined,
    options: {
      cartPartial?: boolean
      onBeforeClickSnap?: () => ReturnType<typeof makeSnap> | undefined
    } = {}
  ) {
    let windowIndexes = [...initialWindow]
    let explaining: number | undefined = initialExplaining
    const clicks: number[] = []
    let scrollSteps = 0

    const currentSnap = () => makeSnap(windowIndexes, explaining, catalog, { cartPartial: options.cartPartial })

    const source = {
      getSnapshot: async () => options.onBeforeClickSnap?.() ?? currentSnap(),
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
        atEnd: windowIndexes[windowIndexes.length - 1] === catalog.length
      }),
      scrollCartBy: async (deltaY: number) => {
        scrollSteps++
        const shift = deltaY < 0 ? -4 : 4
        const start = Math.max(1, Math.min(catalog.length - 3, windowIndexes[0]! + shift))
        windowIndexes = [start, start + 1, start + 2, start + 3]
        return deltaY
      },
      locate: async (target: { cartIndex?: number; type?: string; button?: string }) => {
        if (!target.cartIndex || !windowIndexes.includes(target.cartIndex)) return { found: false }
        const isExp = explaining === target.cartIndex
        const text = target.type === 'cartButton' && target.button === 'explainPop'
          ? (isExp ? '弹出讲解卡' : '')
          : (isExp ? '取消讲解' : '讲解')
        return text ? { found: true, visible: true, rect: ROW_RECT, text } : { found: false }
      },
      clickAt: async (_rect: Rect, _signal?: AbortSignal, recheck?: () => Promise<void>) => {
        await recheck?.()
        // 点击目标按钮：找到当前被定位的目标（通过外层传入的测试记录校验）
        clicks.push(1)
      }
    }

    return {
      source: source as unknown as PageBridgeEx,
      currentSnap,
      setExplaining: (n: number | undefined) => { explaining = n },
      setWindow: (w: number[]) => { windowIndexes = w },
      clicks,
      getScrollSteps: () => scrollSteps
    }
  }

  describe('RD-0107 有导入表的语音换品，前台拦下后再确认', () => {
    beforeEach(() => void vi.useFakeTimers())
    afterEach(() => void vi.useRealTimers())

    it.each([
      ['原行未变', false, {}, true],
      ['同号换品', false, { pageRowId: 'rowB', title: '另一款' }, false],
      ['同名换行', false, { pageRowId: 'rowB' }, false],
      ['行标识没变但标题换了', false, { title: '另一款' }, false],
      ['商品编号未变', true, {}, true],
      ['商品编号消失且换行', true, { productId: undefined, pageRowId: 'rowB' }, false],
      ['发起时未读到行，确认时也没有商品编号', undefined, {}, false]
    ] as const)('%s', async (_, withId, change, allowed) => {
      const rows = makeCatalog(3, withId)
      const ctx = makeVirtualSource(rows, [3], undefined)
      const click = ctx.source.clickAt
      ctx.source.clickAt = async (...args) => {
        await click(...args)
        ctx.setExplaining(3)
      }
      const catalog = createCartCatalog()
      let ready = false
      const engine = createEngine({ logStore: createMemoryLogStore(), backgroundReady: () => ready })
      engine.setConfig({
        products: [{ id: 'prod-3', cartIndex: 3, title: '3号商品', aliases: [] }],
        voice: DEFAULT_VOICE, timeline: [], levels: { F1: 'confirm', F2: 'confirm', F3: 'confirm' },
        limits: DEFAULT_LIMITS, voiceDirectExplain: { enabled: true }, keepExplain: { enabled: true, intervalSec: 60 }
      })
      engine.setExecutor(createExecutor({
        bridge: ctx.source,
        backgroundAction: async (record, signal, run) => {
          if (!ready) return { ok: false, verified: false, skipped: true, guardBlockKey: 'work:visible:missing' }
          const bridge = originalExplain(ctx.source, ctx.currentSnap(), record, catalog.rows()[0], () => {}, async () => {})
          return run(bridge, signal)
        }
      }))
      engine.resume()
      if (withId !== undefined) catalog.ingest(ctx.currentSnap())
      engine.reportPage({ cart: withId === undefined ? [] : ctx.currentSnap().cart, liveStartedAt: Date.now() })
      const { id } = engine.submit({
        kind: 'explain', feature: 'F2', level: 'confirm', cartIndex: 3, summary: '讲解 3 号',
        reason: { type: 'voice', text: '讲解 3 号', verb: '讲解', cartIndex: 3 }
      })
      await vi.advanceTimersByTimeAsync(0)
      expect(engine.getState().pending).toMatchObject([{ id, productId: 'prod-3', confirmInBackground: true }])
      expect(ctx.clicks).toHaveLength(0)

      Object.assign(rows[2]!, change)
      catalog.ingest(ctx.currentSnap())
      engine.reportPage({ cart: ctx.currentSnap().cart })
      ready = true
      engine.confirm(id)
      await vi.advanceTimersByTimeAsync(5000)
      expect(ctx.clicks).toHaveLength(allowed ? 1 : 0)
      expect(engine.getState().recent.find(r => r.id === id)?.status).toBe(allowed ? 'succeeded' : 'failed')
      expect(engine.getState().keepExplain?.productId).toBe(allowed ? 'prod-3' : undefined)
      if (allowed) {
        await vi.advanceTimersByTimeAsync(60_000)
        expect(ctx.clicks).toHaveLength(2)
        Object.assign(rows[2]!, { productId: undefined, pageRowId: 'rowB' })
        catalog.ingest(ctx.currentSnap())
        await vi.advanceTimersByTimeAsync(60_000)
        expect(ctx.clicks).toHaveLength(2)
      }
    })
  })

  it('5 号在讲但滚出虚拟列表视口（snap.currentExplainCartIndex=undefined），切品 explain#3 与 explain#6 滚回 5 号必须成功且不抛“讲解状态变化”', async () => {
    const catalog = makeCatalog(10)
    // 复现生产：5 号在讲，但当前视口停在 7–10 号，snap 里完全看不到 5 号
    const ctx = makeVirtualSource(catalog, [7, 8, 9, 10], 5, { cartPartial: true })
    const origClick = ctx.source.clickAt
    ctx.source.clickAt = async (rect, signal, recheck) => {
      await origClick(rect, signal, recheck)
      ctx.setExplaining(3)
    }

    const snap0 = ctx.currentSnap()
    expect(snap0.currentExplainCartIndex).toBeUndefined()
    const explain3 = makeRecord('explain', 3)
    const bridge3 = originalExplain(ctx.source, snap0, explain3, catalog[2], () => {}, async () => {}, undefined, {
      previousExplain: catalog[4],
      catalogRows: catalog
    })
    const exec3 = createExecutor({ bridge: bridge3, verifyPollMs: 10, verifyTimeoutMs: 300, seek: { settlePollMs: 10, settleTimeoutMs: 50 } })
    const res3 = await exec3.execute(explain3, new AbortController().signal)

    expect(res3).toMatchObject({ ok: true, verified: true })
    expect(ctx.clicks).toHaveLength(1)
    expect(ctx.getScrollSteps()).toBeGreaterThan(0)

    // 再复现一次：当前 3 号在讲，但视口滚到 7–10 号，切品 explain#6 滚回 3–6 号看到 3 号在讲，也必须成功
    ctx.setWindow([7, 8, 9, 10])
    ctx.source.clickAt = async (rect, signal, recheck) => {
      await origClick(rect, signal, recheck)
      ctx.setExplaining(6)
    }
    const snap1 = ctx.currentSnap()
    expect(snap1.currentExplainCartIndex).toBeUndefined()
    const explain6 = makeRecord('explain', 6)
    const bridge6 = originalExplain(ctx.source, snap1, explain6, catalog[5], () => {}, async () => {}, undefined, {
      previousExplain: catalog[2],
      catalogRows: catalog
    })
    const exec6 = createExecutor({ bridge: bridge6, verifyPollMs: 10, verifyTimeoutMs: 300, seek: { settlePollMs: 10, settleTimeoutMs: 50 } })
    const res6 = await exec6.execute(explain6, new AbortController().signal)

    expect(res6).toMatchObject({ ok: true, verified: true })
    expect(ctx.clicks).toHaveLength(2)
  })

  it('真实百应未标 cartPartial=true（cartPartial=undefined）但 5 号确实不在 snap.cart 时，滚回 5 号同样放行；显式 cartPartial=false 则严格拦截', async () => {
    const catalog = makeCatalog(8)
    const snapUndef = makeSnap([1, 2, 3, 4], undefined, catalog)
    expect(snapUndef.cartPartial).toBeUndefined()
    const scrolledBack = makeSnap([3, 4, 5, 6], 5, catalog)

    const source = {
      getSnapshot: async () => scrolledBack
    } as unknown as PageBridgeEx
    const explain3 = makeRecord('explain', 3)

    const allowed = originalExplain(source, snapUndef, explain3, catalog[2], () => {}, async () => {}, undefined, {
      previousExplain: catalog[4],
      catalogRows: catalog
    })
    await expect(allowed.getSnapshot()).resolves.toEqual(scrolledBack)

    // 显式完整列表（cartPartial: false）且关闭覆盖模式时，5 号原本不在列表里却突然冒出在讲 -> 严格拦截
    const snapFull = makeSnap([1, 2, 3, 4], undefined, catalog, { cartPartial: false })
    const rejected = originalExplain(source, snapFull, explain3, catalog[2], () => {}, async () => {}, undefined, {
      previousExplain: catalog[4],
      catalogRows: catalog,
      overrideManualWhileRunning: () => false
    })
    await expect(rejected.getSnapshot()).rejects.toThrow('讲解状态变化，未继续操作')
  })

  it('已知 previousExplain（含 productId 与仅 pageRowId）滚回 5 号锁定基线后，关闭覆盖模式时再次切到 2 号仍严格拦截', async () => {
    const catalog = makeCatalog(10, true)
    const snap0 = makeSnap([7, 8, 9, 10], undefined, catalog, { cartPartial: true })
    const back5 = makeSnap([3, 4, 5, 6], 5, catalog, { cartPartial: true })
    const switched2 = makeSnap([2, 3, 4, 5], 2, catalog, { cartPartial: true })

    let current = back5
    const source = { getSnapshot: async () => current } as unknown as PageBridgeEx
    const explain3 = makeRecord('explain', 3)
    const bridge = originalExplain(source, snap0, explain3, catalog[2], () => {}, async () => {}, undefined, {
      previousExplain: catalog[4],
      catalogRows: catalog,
      overrideManualWhileRunning: () => false
    })
    // 带 productId 的 5 号滚回视口 → 放行并锁定基线
    await expect(bridge.getSnapshot()).resolves.toEqual(back5)
    // 锁定基线后若点击前突然变成 2 号在讲 → 严格拦截
    current = switched2
    await expect(bridge.getSnapshot()).rejects.toThrow('讲解状态变化，未继续操作')
  })

  it('无 previousExplain（刚启动/刚恢复）且关闭覆盖模式时：切品 explain 首次滚回离屏在讲行可锁定基线，但随后再换品、与目录冲突或续弹 explainPop 仍严格拦截', async () => {
    const catalog = makeCatalog(10)
    const snap0 = makeSnap([7, 8, 9, 10], undefined, catalog, { cartPartial: true })
    const back5 = makeSnap([3, 4, 5, 6], 5, catalog, { cartPartial: true })
    const switched2 = makeSnap([2, 3, 4, 5], 2, catalog, { cartPartial: true })

    // 1. 切品 explain#3：首次滚回 5 号锁定基线，再次读到 5 号仍通过，若突然变成 2 号则严格拦截
    let nextSnap = back5
    const source = { getSnapshot: async () => nextSnap } as unknown as PageBridgeEx
    const explain3 = makeRecord('explain', 3)
    const bridge = originalExplain(source, snap0, explain3, catalog[2], () => {}, async () => {}, undefined, {
      catalogRows: catalog,
      overrideManualWhileRunning: () => false
    })
    await expect(bridge.getSnapshot()).resolves.toEqual(back5)
    await expect(bridge.getSnapshot()).resolves.toEqual(back5)
    nextSnap = switched2
    await expect(bridge.getSnapshot()).rejects.toThrow('讲解状态变化，未继续操作')

    // 2. 与目录中 5 号行标识冲突：拒绝锁定
    const swapped5 = makeSnap([3, 4, 5, 6], 5, catalog, {
      cartPartial: true,
      overrides: { 5: { pageRowId: '1800000000000099999' } }
    })
    const conflictBridge = originalExplain(
      { getSnapshot: async () => swapped5 } as unknown as PageBridgeEx,
      snap0,
      explain3,
      catalog[2],
      () => {},
      async () => {},
      undefined,
      { catalogRows: catalog, overrideManualWhileRunning: () => false }
    )
    await expect(conflictBridge.getSnapshot()).rejects.toThrow('讲解状态变化，未继续操作')

    // 3. 续弹 explainPop#3：滚出 5 号在讲必须严格拦截（续弹只接受目标 3 号自己在讲）
    const pop3 = makeRecord('explainPop', 3)
    const popBridge = originalExplain(
      { getSnapshot: async () => back5 } as unknown as PageBridgeEx,
      snap0,
      pop3,
      catalog[2],
      () => {},
      async () => {},
      undefined,
      { catalogRows: catalog, overrideManualWhileRunning: () => false }
    )
    await expect(popBridge.getSnapshot()).rejects.toThrow('讲解状态变化，未继续操作')
  })

  it.each([
    '起手可见5号突变为2号',
    '起手可见2号未讲突变为在讲',
    '已知旧在讲5号但滚出2号在讲',
    '已知旧在讲5号但行标识变化',
    '已知旧在讲5号但标题变化',
    '两行同时在讲',
    '已知旧在讲带productId但编号不符'
  ])('关闭覆盖模式（overrideManualWhileRunning=false）时真实并发讲解状态变化严格拦截：%s', async (scenario) => {
    const withPid = scenario === '已知旧在讲带productId但编号不符'
    const catalog = makeCatalog(10, withPid)
    const explain3 = makeRecord('explain', 3)

    let snap0 = makeSnap([7, 8, 9, 10], undefined, catalog, { cartPartial: true })
    let snapNext = makeSnap([3, 4, 5, 6], 5, catalog, { cartPartial: true })
    let previousExplain: (typeof catalog)[number] | undefined = catalog[4]

    if (scenario === '起手可见5号突变为2号') {
      snap0 = makeSnap([3, 4, 5, 6], 5, catalog, { cartPartial: true })
      snapNext = makeSnap([2, 3, 4, 5], 2, catalog, { cartPartial: true })
    } else if (scenario === '起手可见2号未讲突变为在讲') {
      snap0 = makeSnap([1, 2, 3, 4], undefined, catalog, { cartPartial: true })
      snapNext = makeSnap([1, 2, 3, 4], 2, catalog, { cartPartial: true })
      previousExplain = undefined
    } else if (scenario === '已知旧在讲5号但滚出2号在讲') {
      snapNext = makeSnap([2, 3, 4, 5], 2, catalog, { cartPartial: true })
    } else if (scenario === '已知旧在讲5号但行标识变化') {
      snapNext = makeSnap([3, 4, 5, 6], 5, catalog, {
        cartPartial: true,
        overrides: { 5: { pageRowId: '1800000000000088888' } }
      })
    } else if (scenario === '已知旧在讲5号但标题变化') {
      snapNext = makeSnap([3, 4, 5, 6], 5, catalog, {
        cartPartial: true,
        overrides: { 5: { title: '被替换的5号商品' } }
      })
    } else if (scenario === '两行同时在讲') {
      snapNext = makeSnap([3, 4, 5, 6], [4, 5], catalog, { cartPartial: true })
    } else if (scenario === '已知旧在讲带productId但编号不符') {
      snapNext = makeSnap([3, 4, 5, 6], 5, catalog, {
        cartPartial: true,
        overrides: { 5: { productId: 'prod-other' } }
      })
    }

    const bridge = originalExplain(
      { getSnapshot: async () => snapNext } as unknown as PageBridgeEx,
      snap0,
      explain3,
      catalog[2],
      () => {},
      async () => {},
      undefined,
      { previousExplain, catalogRows: catalog, overrideManualWhileRunning: () => false }
    )
    await expect(bridge.getSnapshot()).rejects.toThrow('讲解状态变化，未继续操作')
  })

  it('RD-0081：默认 overrideManual=true 时，切品 explain#3 期间讲解商品从 5 号变成 2 号照常覆盖点击；多行同时讲解与目标身份变化仍严格拦截', async () => {
    const catalog = makeCatalog(10, true)
    const ctx = makeVirtualSource(catalog, [2, 3, 4, 5], 5, { cartPartial: false })
    const origClick = ctx.source.clickAt
    ctx.source.clickAt = async (rect, signal, recheck) => {
      await origClick(rect, signal, recheck)
      ctx.setExplaining(3)
    }

    const snap0 = ctx.currentSnap()
    // 模拟运营在百应手动切到了 2 号
    ctx.setExplaining(2)
    const explain3 = makeRecord('explain', 3)
    const bridge3 = originalExplain(ctx.source, snap0, explain3, catalog[2], () => {}, async () => {}, undefined, {
      previousExplain: catalog[4],
      catalogRows: catalog
    })
    const exec = createExecutor({ bridge: bridge3, verifyPollMs: 10, verifyTimeoutMs: 300 })
    const res = await exec.execute(explain3, new AbortController().signal)
    expect(res).toMatchObject({ ok: true, verified: true })
    expect(ctx.clicks).toHaveLength(1)

    // 目标 3 号自己已经变成讲解中：precheck 安全跳过，绝不点灭讲解
    const snapAlready3 = makeSnap([2, 3, 4, 5], 3, catalog, { cartPartial: false })
    const alreadyBridge = originalExplain(
      {
        ...ctx.source,
        getSnapshot: async () => snapAlready3
      } as unknown as PageBridgeEx,
      snap0,
      explain3,
      catalog[2],
      () => {},
      async () => {}
    )
    const alreadyExec = createExecutor({ bridge: alreadyBridge, verifyPollMs: 10, verifyTimeoutMs: 200 })
    const alreadyRes = await alreadyExec.execute(explain3, new AbortController().signal)
    expect(alreadyRes).toMatchObject({ ok: true, verified: true, detail: '3 号已经在讲解中，没有重复点击' })
    expect(ctx.clicks).toHaveLength(1)

    // 多行同时讲解仍必须严格拦截
    const multiSnap = makeSnap([2, 3, 4, 5], [2, 5], catalog, { cartPartial: false })
    const multiBridge = originalExplain(
      { getSnapshot: async () => multiSnap } as unknown as PageBridgeEx,
      snap0,
      explain3,
      catalog[2],
      () => {},
      async () => {}
    )
    await expect(multiBridge.getSnapshot()).rejects.toThrow('讲解状态变化，未继续操作')

    // 目标商品 3 号自身标题/productId 变化仍必须严格拦截
    const mutated3 = makeSnap([2, 3, 4, 5], 2, catalog, { cartPartial: false, overrides: { 3: { title: '被替换的3号商品' } } })
    const mutatedBridge = originalExplain(
      { getSnapshot: async () => mutated3 } as unknown as PageBridgeEx,
      snap0,
      explain3,
      catalog[2],
      () => {},
      async () => {}
    )
    await expect(mutatedBridge.getSnapshot()).rejects.toThrow('商品身份或排序变化，未继续操作')
  })

  it('RD-0081：默认 overrideManual=true 时，续弹 explainPop#3 目标已不在讲解中时 precheck 安全返回失败不抛异常；clickAt 前突变为不在讲解则抛出可识别非致命错误', async () => {
    const catalog = makeCatalog(10, true)
    const snap0 = makeSnap([2, 3, 4, 5], 3, catalog, { cartPartial: false })
    const snapSwitched5 = makeSnap([2, 3, 4, 5], 5, catalog, { cartPartial: false })

    // 1. precheck 阶段目标已切到 5 号：getSnapshot 不抛异常，由 precheck 返回清晰失败，0 次点击
    const ctx1 = makeVirtualSource(catalog, [2, 3, 4, 5], 5, { cartPartial: false })
    const pop3 = makeRecord('explainPop', 3)
    const bridge1 = originalExplain(ctx1.source, snap0, pop3, catalog[2], () => {}, async () => {})
    const exec1 = createExecutor({ bridge: bridge1, verifyPollMs: 10, verifyTimeoutMs: 200 })
    const res1 = await exec1.execute(pop3, new AbortController().signal)
    expect(res1).toMatchObject({ ok: false, verified: false, detail: '3 号现在不在讲解中，没有点“弹出讲解卡”' })
    expect(ctx1.clicks).toHaveLength(0)

    // 2. locate 时 3 号仍在讲，但 clickAt 前复检发现 3 号已切到 5 号：0 次点击且抛出明确错误
    let readCount = 0
    const ctx2 = makeVirtualSource(catalog, [2, 3, 4, 5], 3, {
      cartPartial: false,
      onBeforeClickSnap: () => {
        readCount++
        return readCount >= 2 ? snapSwitched5 : snap0
      }
    })
    const bridge2 = originalExplain(ctx2.source, snap0, pop3, catalog[2], () => {}, async () => {})
    await bridge2.getSnapshot()
    await bridge2.locate({ type: 'cartButton', cartIndex: 3, button: 'explainPop' } as never)
    await expect(bridge2.clickAt(ROW_RECT)).rejects.toThrow('3 号现在不在讲解中，没有点“弹出讲解卡”')
    expect(ctx2.clicks).toHaveLength(0)
  })

  describe('RD-0084 切换商品时页面短暂同时显示新旧两行在讲', () => {
    beforeEach(() => {
      vi.useFakeTimers()
      vi.setSystemTime(1_000_000)
    })
    afterEach(() => vi.useRealTimers())

    /** 正在讲 5 号，要切到 1 号。before / after：离开始、离点击多少毫秒时，页面上哪几行亮着“讲解中” */
    function switching(lit: { before?: (ms: number) => number[]; after?: (ms: number) => number[] }, kind: 'explain' | 'explainPop' = 'explain') {
      const catalog = makeCatalog(6, true)
      const from = Date.now()
      const clicks: number[] = []
      const on = (): number[] =>
        clicks.length === 0 ? (lit.before?.(Date.now() - from) ?? [5]) : (lit.after?.(Date.now() - clicks[0]!) ?? [1])
      const snap = () => makeSnap([1, 2, 3, 4, 5, 6], on(), catalog, { cartPartial: false })
      const source = {
        getSnapshot: async () => snap(),
        cartView: async () => ({
          rows: [1, 2, 3, 4, 5, 6].map((cartIndex) => ({ cartIndex, rect: { x: 0, y: cartIndex * 60, width: 600, height: 56 }, visible: 'full' as const })),
          visibleHeight: 360,
          rowHeight: 60
        }),
        locate: async () => ({ found: true, visible: true, rect: ROW_RECT, text: kind === 'explainPop' ? '弹出讲解卡' : on().includes(1) ? '取消讲解' : '讲解' }),
        clickAt: async (_rect: Rect, signal?: AbortSignal, recheck?: () => Promise<void>) => {
          await recheck?.()
          if (signal?.aborted) throw Error('已中止')
          clicks.push(Date.now())
        }
      } as unknown as PageBridgeEx
      const record = makeRecord(kind, 1)
      const bridge = originalExplain(source, snap(), record, catalog[0], () => {}, async () => {}, undefined, { catalogRows: catalog })
      const executor = createExecutor({ bridge })
      return {
        bridge,
        clicks,
        async run(signal = new AbortController().signal) {
          const p = executor.execute(record, signal)
          await vi.advanceTimersByTimeAsync(10_000)
          return p
        },
        start: (signal: AbortSignal) => executor.execute(record, signal)
      }
    }

    it('点完先两行都亮、再只剩 1 号：算成功，只点一次', async () => {
      const { run, clicks } = switching({ after: (ms) => (ms < 700 ? [1, 5] : [1]) })
      expect(await run()).toEqual({ ok: true, verified: true, detail: '已点击 1 号“讲解”，页面显示讲解中' })
      expect(clicks).toHaveLength(1)
    })

    it('点完一直两行都亮：等到超时才报失败，写明是哪两号，只点一次', async () => {
      const { run, clicks } = switching({ after: () => [1, 5] })
      expect(await run()).toEqual({ ok: false, verified: false, detail: '点了 1 号的“讲解”，但等了 3 秒页面还是同时显示 1、5 号在讲解' })
      expect(clicks).toHaveLength(1)
    })

    it('点完变成别的商品在讲：报失败并写明是几号，只点一次', async () => {
      const { run, clicks } = switching({ after: (ms) => (ms < 700 ? [1, 3] : [3]) })
      expect(await run()).toEqual({ ok: false, verified: false, detail: '点了 1 号的“讲解”，但等了 3 秒页面显示在讲解的是 3 号' })
      expect(clicks).toHaveLength(1)
    })

    it('点之前短暂两行都亮：等它稳定后照常点一次', async () => {
      const { run, clicks } = switching({ before: (ms) => (ms < 400 ? [3, 5] : [5]) })
      expect(await run()).toMatchObject({ ok: true, verified: true })
      expect(clicks).toHaveLength(1)
      expect(clicks[0]! - 1_000_000).toBeGreaterThanOrEqual(400)
    })

    it('点之前一直两行都亮：最多等 1 秒左右，不点，报失败', async () => {
      const { start, clicks } = switching({ before: () => [3, 5] })
      let done: unknown
      void start(new AbortController().signal).then((r) => (done = r))
      await vi.advanceTimersByTimeAsync(900)
      expect(done).toBeUndefined()
      await vi.advanceTimersByTimeAsync(300)
      expect(done).toMatchObject({ ok: false, verified: false, detail: expect.stringContaining('讲解状态变化，未继续操作（页面同时显示 3、5 号在讲解）') })
      await vi.advanceTimersByTimeAsync(10_000)
      expect(clicks).toHaveLength(0)
    })

    it('等的时候 1 号自己变成在讲：不点（再点会变成取消讲解）', async () => {
      const { run, clicks } = switching({ before: (ms) => (ms < 400 ? [1, 5] : [1]) })
      expect(await run()).toMatchObject({ ok: true, detail: '1 号已经在讲解中，没有重复点击' })
      expect(clicks).toHaveLength(0)
    })

    it('发点击前最后一次核对时才两行都亮：稳定后再点；一直不稳定或者变成 1 号在讲就不点', async () => {
      const last = async (before: (ms: number) => number[]) => {
        const ctx = switching({ before })
        const click = ctx.bridge.clickAt(ROW_RECT).then(() => '点了', (e: Error) => e.message)
        await vi.advanceTimersByTimeAsync(3000)
        return [await click, ctx.clicks.length]
      }
      expect(await last((ms) => (ms < 300 ? [3, 5] : [5]))).toEqual(['点了', 1])
      expect(await last(() => [3, 5])).toEqual([expect.stringContaining('讲解状态变化，未继续操作'), 0])
      expect(await last((ms) => (ms < 300 ? [1, 5] : [1]))).toEqual(['讲解按钮或状态已变化，未点击', 0])
    })

    it('一次动作里点之前总共只等 1 秒左右，不会每读一次都重新等', async () => {
      const { bridge, clicks } = switching({ before: (ms) => (ms < 700 || ms >= 800 ? [3, 5] : [5]) })
      const first = bridge.getSnapshot()
      await vi.advanceTimersByTimeAsync(700)
      expect((await first).currentExplainCartIndex).toBe(5)
      await vi.advanceTimersByTimeAsync(100)
      let failed = false
      void bridge.clickAt(ROW_RECT).catch(() => (failed = true))
      await vi.advanceTimersByTimeAsync(500)
      expect(failed).toBe(true)
      expect(clicks).toHaveLength(0)
    })

    it('等稳定的时候一键接管：立刻停，不点', async () => {
      for (const before of [() => [3, 5], (ms: number) => (ms < 260 ? [3, 5] : [5])]) {
        const { start, clicks } = switching({ before })
        const c = new AbortController()
        let done: { ok: boolean } | undefined
        void start(c.signal).then((r) => (done = r))
        await vi.advanceTimersByTimeAsync(250)
        expect(done).toBeUndefined()
        c.abort()
        await vi.advanceTimersByTimeAsync(0)
        expect(done).toMatchObject({ ok: false, verified: false, detail: '已中止（一键接管），没有点击' })
        await vi.advanceTimersByTimeAsync(10_000)
        expect(clicks).toHaveLength(0)
      }
    })

    it('发点击前最后一次核对时等稳定，这时一键接管：立刻停，不点', async () => {
      const { bridge, clicks } = switching({ before: () => [3, 5] })
      const c = new AbortController()
      let failed = false
      void bridge.clickAt(ROW_RECT, c.signal).catch(() => (failed = true))
      await vi.advanceTimersByTimeAsync(250)
      expect(failed).toBe(false)
      c.abort()
      await vi.advanceTimersByTimeAsync(0)
      expect(failed).toBe(true)
      expect(clicks).toHaveLength(0)
    })

    it('续弹：点完短暂两行都亮，稳定回 1 号后连读两次才算成功；一直两行都亮就报失败', async () => {
      const settled = switching({ before: () => [1], after: (ms) => (ms < 700 ? [1, 5] : [1]) }, 'explainPop')
      expect(await settled.run()).toMatchObject({ ok: true, verified: true })
      expect(settled.clicks).toHaveLength(1)
      const stuck = switching({ before: () => [1], after: () => [1, 5] }, 'explainPop')
      expect(await stuck.run()).toEqual({ ok: false, verified: false, detail: '点了 1 号的“弹出讲解卡”，但等了 3 秒页面还是同时显示 1、5 号在讲解' })
      expect(stuck.clicks).toHaveLength(1)
    })
  })
})

describe('RD-0085 隐藏原页：画出来的行都不在可视区，用页面内滚动找到再点', () => {
  /** 真的读取代码 + 假页面的虚拟列表。运营最后停在别处，列表位置变了、行还没重画 */
  function setup(kind: 'explain' | 'explainPop', cartIndex: number, options: { drawnAt?: number; now?: number; fault?: string } = {}) {
    page = loadMock(`variant=real&live=1&rowKeys=1&count=30&listHeight=420${options.fault ? `&fault=${options.fault}` : ''}`)
    const p = page
    const reader = createPageReader({ document: p.document, href: () => p.window.location.href, geometry: p.geometry, now: () => Date.now() })
    reader.setRules(RULES)
    if (kind === 'explainPop') p.mock.state.explaining = cartIndex
    p.mock.scrollListTo((cartIndex - 1) * 96)
    const row = { ...reader.snapshot().cart.find((r) => r.cartIndex === cartIndex)!, seenAt: 1 }
    p.mock.scrollListTo(options.drawnAt ?? 600)
    p.document.querySelector('.rl-vscroll')!.scrollTop = options.now ?? 2000

    const scrolls: number[] = []
    const wheels = vi.fn()
    const clicks: string[] = []
    const hooks: { read?: (n: number) => void; scroll?: () => void } = {}
    let reads = 0
    const source = {
      getSnapshot: async () => reader.snapshot(),
      locate: async (target: Parameters<PageBridgeEx['locate']>[0]) => reader.locate(target, target.passive === true),
      cartView: async (o?: { passive?: boolean }) => {
        hooks.read?.(++reads)
        return reader.cartView(o?.passive === true)
      },
      scrollAt: wheels,
      scrollCartBy: async (deltaY: number) => {
        scrolls.push(deltaY)
        hooks.scroll?.()
        return reader.scrollCart(deltaY)
      },
      clickAt: async (rect: Rect, _signal?: AbortSignal, recheck?: () => Promise<void>) => {
        await recheck?.()
        const x = rect.x + rect.width / 2
        const y = rect.y + rect.height / 2
        const hit = p.geometry.topElementAt(x, y)
        clicks.push((hit?.closest('button, [role="button"]')?.textContent ?? '').replace(/\s+/g, ''))
        const Mouse = (p.window as unknown as { MouseEvent: typeof MouseEvent }).MouseEvent
        hit?.dispatchEvent(new Mouse('click', { bubbles: true, cancelable: true, clientX: x, clientY: y }))
      }
    } as unknown as PageBridgeEx
    const record = makeRecord(kind, cartIndex)
    const controller = new AbortController()
    const check = () => { if (controller.signal.aborted) throw Error('后台工作页尚未就绪') }
    const covered = vi.fn()
    const exec = createExecutor({
      bridge: originalExplain(source, reader.snapshot(), record, row, check, async () => {}),
      verifyPollMs: 10, verifyTimeoutMs: 300, blockedWaitMs: 200, seek: { settlePollMs: 10, settleTimeoutMs: 60 }, onCovered: covered
    })
    return { page: p, reader, scrolls, wheels, clicks, hooks, covered, controller, run: () => exec.execute(record, controller.signal) }
  }

  it('复现现场：续弹 1 号，画着的是后面的行、都不在可视区、没有东西挡着 → 往上滚到 1 号，只点它的“弹出讲解卡”', async () => {
    const t = setup('explainPop', 1)
    const view = t.reader.cartView(true)
    expect(view.wheelPoint).toBeUndefined()
    expect(view.diag).toMatchObject({ full: 0, partial: 0, tried: 0, covered: 0 })
    expect(view).toMatchObject({ atStart: false, atEnd: false })
    expect(await t.run()).toMatchObject({ ok: true, verified: true })
    expect(t.scrolls[0]).toBeLessThan(0)
    expect(t.wheels).not.toHaveBeenCalled()
    expect(t.clicks).toEqual(['弹出讲解卡'])
    expect(t.page.mock.state.pops).toEqual([1])
    expect(t.covered).not.toHaveBeenCalled()
  })

  it('讲解：目标在下面也找得到，只点一次', async () => {
    const t = setup('explain', 25, { drawnAt: 900, now: 0 })
    expect(await t.run()).toMatchObject({ ok: true, verified: true })
    expect(t.page.mock.state.explaining).toBe(25)
    expect(t.clicks).toEqual(['讲解'])
  })

  it('滚过去发现这个号已经换成别的商品：不点', async () => {
    const t = setup('explain', 1)
    t.hooks.scroll = () => { t.page.mock.state.cart[0]!.title = '换成了另一件商品' }
    const result = await t.run()
    expect(result.ok).toBe(false)
    expect(result.detail).toContain('商品身份或排序变化')
    expect(t.scrolls.length).toBeGreaterThan(0)
    expect(t.clicks).toEqual([])
  })

  it.each(['explain', 'explainPop'] as const)('被弹窗挡住（%s）：不滚、不点，报被遮住，并发出“被挡住”的信号（外面据此暂停、调出原页）', async (kind) => {
    const t = setup(kind, 1, { fault: 'covered', drawnAt: 1200, now: 1200 })
    const result = await t.run()
    expect(result.ok).toBe(false)
    expect(result.detail).toContain('商品列表被遮住了，没法滚动')
    expect(t.covered).toHaveBeenCalledWith(expect.objectContaining({ label: '商品列表', cartIndex: 1 }))
    expect(t.covered).toHaveBeenCalledTimes(1)
    expect(t.scrolls).toEqual([])
    expect(t.clicks).toEqual([])
  })

  it('等重画时、滚动后一键接管：立刻停，不再滚也不点', async () => {
    const waiting = setup('explain', 1)
    waiting.hooks.read = (n) => { if (n === 3) waiting.controller.abort() }
    expect((await waiting.run()).detail).toContain('已中止（一键接管）')
    expect(waiting.scrolls).toEqual([])
    expect(waiting.clicks).toEqual([])
    waiting.page.close()

    const scrolling = setup('explain', 1)
    scrolling.hooks.scroll = () => scrolling.controller.abort()
    expect((await scrolling.run()).detail).toContain('已中止（一键接管）')
    expect(scrolling.scrolls).toHaveLength(1)
    expect(scrolling.clicks).toEqual([])
  })
})
