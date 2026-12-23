/**
 * 隐藏工作页（originalExplain / hiddenWorkPage）的横向视口越界复现与安全护栏测试（RD-0058，反馈 20261221-131300-7989）。
 * 复现 0.1.124 现场坐标：视口 1124×773，1 号“弹出讲解卡”在 (1169, 568) 104×32，
 * 6 号“讲解”在 (1305, 673) 68×32，Y 在视口内、X 超出右边界。
 */
import { EventEmitter } from 'node:events'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { PageRules, Rect } from '@shared/adapter'
import type { ActionRecord } from '@shared/types'
import { BAIYING_RULES, MOCK_RULES } from '../../preload/page/defaultRules'
import type { Geometry } from '../../preload/page/geometry'
import type { PageBridgeEx } from './bridge'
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
  shiftBeforeClick?: boolean
} = {}) {
  const viewport = options.viewport ?? { width: 1124, height: 773 }
  const scrollableX = options.scrollableX ?? true
  const buttonX = options.buttonX ?? 1305
  const popButtonX = options.popButtonX ?? 1169
  const maxScrollLeft = scrollableX ? 600 : 0
  let scrollLeft = options.initialScrollLeft ?? 0
  let extraShiftX = 0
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
      if (options.shiftBeforeClick) extraShiftX += 40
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
