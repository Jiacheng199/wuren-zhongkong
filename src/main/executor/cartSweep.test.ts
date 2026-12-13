/**
 * 空闲时滚一遍商品列表：对着假页面的虚拟列表测（真的读取代码 + 测试工具模拟滚轮），时间是假的。
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { PageRules } from '@shared/adapter'
import { BAIYING_RULES, MOCK_RULES } from '../../preload/page/defaultRules'
import { createPageReader } from '../../preload/page/reader'
import { loadMock, type MockPage } from '../../preload/page/testkit'
import { createCartCatalog } from './cartCatalog'
import { createCartSweeper, type CartSweepOptions } from './cartSweep'

vi.setConfig({ testTimeout: 30_000 })

const RULES: PageRules = { ...BAIYING_RULES, urlPatterns: MOCK_RULES.urlPatterns }
let page: MockPage | undefined
afterEach(() => {
  page?.close()
  page = undefined
  vi.useRealTimers()
})

function open(search = 'variant=real&live=1&count=30&listHeight=420', extra: Partial<CartSweepOptions> = {}) {
  page = loadMock(search)
  const p = page
  const reader = createPageReader({ document: p.document, href: () => p.window.location.href, geometry: p.geometry, now: () => clock })
  reader.setRules(RULES)
  let clock = 1_000_000
  const catalog = createCartCatalog()
  const wheels: number[] = []
  const state = { allowed: true, busy: false, operatorAgo: undefined as number | undefined }
  const bridge = {
    cartView: async (o?: { passive?: boolean }) => ({ ...reader.cartView(o?.passive === true), ...(state.operatorAgo !== undefined ? { operatorInputAgoMs: state.operatorAgo } : {}) }),
    scrollAt: async (point: { x: number; y: number }, deltaY: number, signal?: AbortSignal) => {
      if (signal?.aborted) throw new Error('已中止')
      wheels.push(deltaY)
      p.wheel(point, deltaY)
    },
    getSnapshot: async () => reader.snapshot()
  }
  const steps: string[] = []
  const sweeper = createCartSweeper({
    bridge,
    catalog,
    ingest: (s) => void catalog.ingest(s),
    isAllowed: () => state.allowed,
    isBusy: () => state.busy,
    now: () => clock,
    sleep: async (ms) => void (clock += ms),
    onStep: (s) => steps.push(s),
    ...extra
  })
  catalog.ingest(reader.snapshot())
  return { page: p, reader, catalog, sweeper, wheels, state, steps, bridge, tick: (ms: number) => void (clock += ms) }
}

describe('空闲时滚一遍商品列表', () => {
  it('30 个商品、一屏只画 6 行：滚一遍后 1～30 号都有了，滚回原来的位置', async () => {
    const { sweeper, catalog, page: p } = open()
    p.mock.scrollListTo(960)
    const before = p.mock.listScrollTop()
    expect(catalog.missing().length).toBeGreaterThan(0)
    const result = await sweeper.sweepNow()
    expect(result).toMatchObject({ status: 'done', missing: [] })
    expect(catalog.rows().map((r) => r.cartIndex)).toEqual(Array.from({ length: 30 }, (_, i) => i + 1))
    expect(p.mock.listScrollTop()).toBe(before)
  })

  it('每一步都和上一步画出的行接得上（不跳过）', async () => {
    const { sweeper, reader, bridge } = open()
    const seen: number[][] = []
    const scrollAt = bridge.scrollAt
    bridge.scrollAt = async (point, delta, signal) => {
      await scrollAt(point, delta, signal)
      seen.push(reader.snapshot().cart.map((c) => c.cartIndex))
    }
    await sweeper.sweepNow()
    for (let i = 1; i < seen.length; i++) {
      const prevMax = Math.max(...seen[i - 1]!)
      const min = Math.min(...seen[i]!)
      // 往下的那几步：新画出的最小号不超过上一步的最大号 + 1
      if (min > Math.min(...seen[i - 1]!)) expect(min).toBeLessThanOrEqual(prevMax + 1)
    }
  })

  it('商品更多（120 个）也能滚完', async () => {
    const { sweeper, catalog } = open('variant=real&live=1&count=120&listHeight=420')
    const result = await sweeper.sweepNow()
    expect(result.status).toBe('done')
    expect(catalog.missing()).toEqual([])
    expect(catalog.rows()).toHaveLength(120)
  })

  it('不是虚拟列表：不滚', async () => {
    const { sweeper, wheels } = open('variant=real&live=1&count=11')
    expect(await sweeper.sweepNow()).toMatchObject({ status: 'skipped', reason: '不是虚拟列表，整份列表都在页面上' })
    expect(wheels).toEqual([])
  })

  it('不能动页面（调出来了 / 已暂停 / 页面没在刷新）、执行器在干活、运营刚动过页面：都不滚', async () => {
    const a = open()
    a.state.allowed = false
    expect(await a.sweeper.sweepNow()).toMatchObject({ status: 'stopped', steps: 0 })
    expect(a.wheels).toEqual([])
    a.page.close()

    const b = open()
    b.state.busy = true
    expect(await b.sweeper.sweepNow()).toMatchObject({ status: 'stopped', reason: '执行器正在干活' })
    expect(b.wheels).toEqual([])
    b.page.close()

    const c = open()
    c.state.operatorAgo = 1000
    expect(await c.sweeper.sweepNow()).toMatchObject({ status: 'stopped', reason: '运营刚动过页面' })
    expect(c.wheels).toEqual([])
  })

  it('刚执行完动作 15 秒内不滚', async () => {
    const { sweeper, wheels, tick } = open()
    sweeper.noteAction()
    tick(10_000)
    expect(await sweeper.sweepNow()).toMatchObject({ status: 'stopped', reason: '刚执行完动作' })
    expect(wheels).toEqual([])
    tick(6000)
    expect((await sweeper.sweepNow()).status).toBe('done')
  })

  it('滚到一半不能动页面了（一键接管、调出页面）：立刻停，不滚回去', async () => {
    const { sweeper, wheels, state, page: p } = open()
    let n = 0
    const original = p.wheel.bind(p)
    p.wheel = (point, delta) => {
      const moved = original(point, delta)
      if (++n === 3) state.allowed = false
      return moved
    }
    const result = await sweeper.sweepNow()
    expect(result).toMatchObject({ status: 'stopped', steps: 2 })
    expect(wheels).toHaveLength(3)
  })

  it('滚到一半执行器要干活：pause() 叫停并等它停稳，之后不再发滚轮', async () => {
    let release: () => void = () => undefined
    const gate = new Promise<void>((r) => (release = r))
    const ctx = open(undefined, {
      // 第一步滚完、等页面稳定时卡住，模拟正在等的那一刻
      sleep: async (ms, signal) => {
        if (signal.aborted) return
        await Promise.race([gate, new Promise<void>((r) => signal.addEventListener('abort', () => r(), { once: true }))])
      }
    })
    const running = ctx.sweeper.sweepNow()
    await vi.waitFor(() => expect(ctx.wheels.length).toBeGreaterThan(0))
    expect(ctx.sweeper.isSweeping()).toBe(true)
    const count = ctx.wheels.length
    await ctx.sweeper.pause()
    expect(ctx.sweeper.isSweeping()).toBe(false)
    release()
    expect((await running).status).toBe('stopped')
    expect(ctx.wheels).toHaveLength(count)
  })

  it('列表被弹窗挡住：不滚', async () => {
    const { sweeper, wheels } = open('variant=real&live=1&count=30&listHeight=420&fault=covered')
    expect(await sweeper.sweepNow()).toMatchObject({ status: 'skipped' })
    expect(wheels).toEqual([])
  })

  it('滚轮没反应（页面不刷新）：滚两步就停，说明原因', async () => {
    const { sweeper, page: p } = open()
    p.mock.scrollListTo(0)
    p.wheel = () => 0
    const result = await sweeper.sweepNow()
    expect(result).toMatchObject({ status: 'stopped', reason: '滚轮没有反应，商品列表没有动', steps: 2 })
  })
})

describe('空闲滚动：什么时候滚一遍', () => {
  it('缺序号就滚；滚齐以后 5 分钟内不再滚；运营不在后台（不允许）时不滚', async () => {
    vi.useFakeTimers()
    let interval: (() => void) | undefined
    const ctx = open(undefined, { setInterval: (fn, ms) => (ms === 10_000 ? (interval = fn) : setInterval(fn, ms)), clearInterval: (h) => clearInterval(h as ReturnType<typeof setInterval>) })
    ctx.sweeper.start()
    ctx.state.allowed = false
    interval!()
    expect(ctx.sweeper.isSweeping()).toBe(false)
    ctx.state.allowed = true
    interval!()
    expect(ctx.sweeper.isSweeping()).toBe(true)
    await vi.waitFor(() => expect(ctx.sweeper.isSweeping()).toBe(false))
    expect(ctx.sweeper.lastResult()).toMatchObject({ status: 'done', missing: [] })
    const wheels = ctx.wheels.length
    ctx.tick(4 * 60_000)
    interval!()
    expect(ctx.sweeper.isSweeping()).toBe(false)
    ctx.tick(61_000)
    interval!()
    expect(ctx.sweeper.isSweeping()).toBe(true)
    await vi.waitFor(() => expect(ctx.sweeper.isSweeping()).toBe(false))
    expect(ctx.wheels.length).toBeGreaterThan(wheels)
    ctx.sweeper.stop()
  })
})
