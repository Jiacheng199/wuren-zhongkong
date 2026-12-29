/**
 * 读全部商品：对着假页面的虚拟列表测（真的读取代码 + 测试工具模拟滚轮）。
 * 时间全是假的：now / sleep 注入，定时器不用真的（不依赖机器快慢）；要等异步的地方只让出事件循环（setImmediate），不按毫秒等。
 * 假页面每读一次都要扫一遍 DOM（jsdom 很慢），所以大部分用例用短列表（N 个）。
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { PageRules } from '@shared/adapter'
import { BAIYING_RULES, MOCK_RULES } from '../../preload/page/defaultRules'
import { createPageReader } from '../../preload/page/reader'
import { loadMock, type MockPage } from '../../preload/page/testkit'
import { createCartCatalog } from './cartCatalog'
import { createCartSweeper, type CartSweepOptions } from './cartSweep'
import { createFakeBridge } from './fakeBridge'

vi.setConfig({ testTimeout: 30_000 })

const RULES: PageRules = { ...BAIYING_RULES, urlPatterns: MOCK_RULES.urlPatterns }
let page: MockPage | undefined
afterEach(() => {
  page?.close()
  page = undefined
  vi.useRealTimers()
})

/** 大部分用例的列表长度：一屏画 6 行，滚三四步就到底 */
const N = 16
const SHORT = `variant=real&live=1&count=${N}&listHeight=420`

/** 让出事件循环直到 cond 成立（不按毫秒等，和机器快慢无关） */
async function until(cond: () => boolean, max = 20_000): Promise<void> {
  for (let i = 0; i < max && !cond(); i++) await new Promise((r) => setImmediate(r))
  expect(cond()).toBe(true)
}

function open(search = SHORT, extra: Partial<CartSweepOptions> = {}) {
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
    // 看门的定时器（每 200 毫秒查一次能不能读）不用真的；能不能读在每一步里照样会查
    setInterval: () => 0,
    clearInterval: () => undefined,
    ...extra
  })
  catalog.ingest(reader.snapshot())
  return { page: p, reader, catalog, sweeper, wheels, state, steps, bridge, tick: (ms: number) => void (clock += ms) }
}

describe('空闲时滚一遍商品列表', () => {
  it('估计总数恰好和已读行数一样也不能判定读全，读到底后才确认', async () => {
    const { catalog, sweeper, reader } = open()
    const snap = reader.snapshot()
    catalog.ingest({ ...snap, cartTotalEstimate: snap.cart.length })
    expect(sweeper.getStatus().complete).toBe(false)
    expect((await sweeper.readAll()).complete).toBe(true)
  })

  it('30 个商品、一屏只画 6 行：滚一遍后 1～30 号都有了，滚回原来的位置', async () => {
    const { sweeper, catalog, page: p } = open('variant=real&live=1&count=30&listHeight=420')
    p.mock.scrollListTo(960)
    const before = p.mock.listScrollTop()
    expect(catalog.missing().length).toBeGreaterThan(0)
    const result = await sweeper.sweepNow()
    expect(result).toMatchObject({ status: 'done', missing: [] })
    expect(catalog.rows().map((r) => r.cartIndex)).toEqual(Array.from({ length: 30 }, (_, i) => i + 1))
    expect(p.mock.listScrollTop()).toBe(before)
  })

  it('60 个商品、一行 208 像素（和真实中控台一样高）：要滚好几步，也滚回原来的位置，讲解中的 1 号还读得到', async () => {
    const { sweeper, reader, page: p } = open('variant=real&live=1&count=60&listHeight=420&rowHeight=208')
    p.mock.state.explaining = 1
    p.mock.scrollListTo(0)
    expect(await sweeper.sweepNow()).toMatchObject({ status: 'done', known: 60, missing: [] })
    expect(p.mock.listScrollTop()).toBe(0)
    expect(reader.snapshot().currentExplainCartIndex).toBe(1)
  })

  it('读到一半被动作打断、接着读完：滚回第一次读之前的位置，不是半路停下的位置', async () => {
    const origin = {}
    let stopAt = 8
    let stopped = false
    const t = open('variant=real&live=1&count=60&listHeight=420&rowHeight=208', { origin, isAllowed: () => !stopped, onStep: (s) => void (s.includes('往下滚') && --stopAt === 0 && (stopped = true)) })
    t.page.mock.state.explaining = 1
    t.page.mock.scrollListTo(0)
    expect(await t.sweeper.sweepNow()).toMatchObject({ status: 'stopped' })
    expect(t.page.mock.listScrollTop()).toBeGreaterThan(3000)
    expect(t.reader.snapshot().currentExplainCartIndex).toBeUndefined()

    const resume = (): ReturnType<typeof createCartSweeper> =>
      createCartSweeper({ bridge: t.bridge, catalog: t.catalog, ingest: (s) => void t.catalog.ingest(s), isBusy: () => false, origin, resumeIndex: t.catalog.rows().length, sleep: async () => undefined, setInterval: () => 0, clearInterval: () => undefined, settleTimeoutMs: 0, endWaitMs: 0 })
    expect(await resume().sweepNow()).toMatchObject({ status: 'done', known: 60, missing: [] })
    expect(t.page.mock.listScrollTop()).toBe(0)
    expect(t.reader.snapshot().currentExplainCartIndex).toBe(1)

    // 打断它的动作就是讲解 30 号、列表停在 30 号：留在这里，不滚回最初的位置
    t.page.mock.state.explaining = 30
    t.page.mock.scrollListTo(29 * 208)
    expect(await resume().sweepNow()).toMatchObject({ status: 'done' })
    expect(t.page.mock.listScrollTop()).toBe(29 * 208)
    expect(t.reader.snapshot().currentExplainCartIndex).toBe(30)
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

  it('商品更多（60 个）也能滚完', async () => {
    const { sweeper, catalog } = open('variant=real&live=1&count=60&listHeight=420')
    const result = await sweeper.sweepNow()
    expect(result.status).toBe('done')
    expect(catalog.missing()).toEqual([])
    expect(catalog.rows()).toHaveLength(60)
  })

  it('不是虚拟列表：不滚', async () => {
    const { sweeper, wheels } = open('variant=real&live=1&count=11')
    expect(await sweeper.sweepNow()).toMatchObject({ status: 'done', code: 'notVirtual', complete: true })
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
    expect(await b.sweeper.sweepNow()).toMatchObject({ status: 'stopped', code: 'busy' })
    expect(b.wheels).toEqual([])
    b.page.close()

    const c = open()
    c.state.operatorAgo = 1000
    expect(await c.sweeper.sweepNow()).toMatchObject({ status: 'stopped', code: 'operator' })
    expect(c.wheels).toEqual([])
  })

  it('刚执行完动作 15 秒内不滚', async () => {
    const { sweeper, wheels, tick } = open()
    sweeper.noteAction()
    tick(10_000)
    expect(await sweeper.sweepNow()).toMatchObject({ status: 'stopped', code: 'justActed' })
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
    await until(() => ctx.wheels.length > 0)
    expect(ctx.sweeper.isSweeping()).toBe(true)
    const count = ctx.wheels.length
    await ctx.sweeper.pause()
    expect(ctx.sweeper.isSweeping()).toBe(false)
    release()
    expect((await running).status).toBe('stopped')
    expect(ctx.wheels).toHaveLength(count)
  })

  it('列表被弹窗挡住：不滚', async () => {
    const { sweeper, wheels } = open(`${SHORT}&fault=covered`)
    expect(await sweeper.sweepNow()).toMatchObject({ status: 'skipped' })
    expect(wheels).toEqual([])
  })

  it('滚轮没反应（页面不刷新）：滚两步就停，说明原因', async () => {
    const { sweeper, page: p } = open()
    p.mock.scrollListTo(0)
    p.wheel = () => 0
    const result = await sweeper.sweepNow()
    expect(result).toMatchObject({ status: 'stopped', code: 'stuck', steps: 2 })
  })
})

describe('空闲滚动：什么时候滚一遍', () => {
  it('缺序号就滚；滚齐以后 5 分钟内不再滚；运营不在后台（不允许）时不滚', async () => {
    let interval: (() => void) | undefined
    const ctx = open(undefined, { setInterval: (fn, ms) => (ms === 10_000 ? (interval = fn) : 0), clearInterval: () => undefined })
    ctx.sweeper.start()
    ctx.state.allowed = false
    interval!()
    expect(ctx.sweeper.isSweeping()).toBe(false)
    ctx.state.allowed = true
    interval!()
    expect(ctx.sweeper.isSweeping()).toBe(true)
    await until(() => !ctx.sweeper.isSweeping())
    expect(ctx.sweeper.lastResult()).toMatchObject({ status: 'done', missing: [] })
    const wheels = ctx.wheels.length
    ctx.tick(4 * 60_000)
    interval!()
    expect(ctx.sweeper.isSweeping()).toBe(false)
    ctx.tick(61_000)
    interval!()
    expect(ctx.sweeper.isSweeping()).toBe(true)
    await until(() => !ctx.sweeper.isSweeping())
    expect(ctx.wheels.length).toBeGreaterThan(wheels)
    ctx.sweeper.stop()
  })
})

describe('运营手动要求“读全部商品”', () => {
  it('不看“页面在不在后台、有没有暂停”：页面显示着也读，读完滚回原位', async () => {
    const { sweeper, state, catalog, page: p } = open()
    state.allowed = false
    p.mock.scrollListTo(500)
    const before = p.mock.listScrollTop()
    const result = await sweeper.readAll()
    expect(result).toMatchObject({ status: 'done', manual: true, complete: true, known: N, total: N, missing: [] })
    expect(catalog.rows()).toHaveLength(N)
    expect(p.mock.listScrollTop()).toBe(before)
  })

  it('也不管刚执行完动作', async () => {
    const { sweeper } = open()
    sweeper.noteAction()
    expect((await sweeper.readAll()).status).toBe('done')
  })

  it('执行器在干活：排在后面，等它干完再读', async () => {
    const { sweeper, state, wheels, tick } = open(undefined, {
      // 等执行器时每 200 毫秒看一次；第 3 次看的时候执行器干完了
      sleep: async (ms) => {
        tick(ms)
        if (ms === 200 && ++waits === 3) state.busy = false
      }
    })
    let waits = 0
    state.busy = true
    const statuses: string[] = []
    const reading = sweeper.readAll()
    statuses.push(sweeper.getStatus().state)
    const result = await reading
    expect(statuses).toEqual(['waiting'])
    expect(result).toMatchObject({ status: 'done', complete: true })
    expect(wheels.length).toBeGreaterThan(0)
  })

  it('执行器一直在干活：等 30 秒还没完就算了，说清楚原因，一下都没滚', async () => {
    const { sweeper, state, wheels } = open()
    state.busy = true
    const result = await sweeper.readAll()
    expect(result).toMatchObject({ status: 'stopped', code: 'busy', reason: '软件一直在执行动作，等了 30 秒还没做完，这次没读' })
    expect(wheels).toEqual([])
  })

  it('读到一半执行器要干活：让给执行器（pause），它干完接着读，最后读全', async () => {
    let paused = false
    const ctx = open(undefined, {
      sleep: async (ms) => {
        ctx.tick(ms)
        // 读到第 3 步时执行器开始干活；之后等执行器的时候它就干完了
        if (!paused && ctx.wheels.length === 3) {
          paused = true
          ctx.state.busy = true
          // 执行器那边：叫停并等它停稳（不能在这里等，这里就是它自己）
          void ctx.sweeper.pause()
        } else if (ms === 200) ctx.state.busy = false
      }
    })
    const result = await ctx.sweeper.readAll()
    expect(paused).toBe(true)
    expect(result).toMatchObject({ status: 'done', complete: true, known: N })
  })

  it('读的过程中运营在页面上动了：停下让给运营', async () => {
    const ctx = open()
    let n = 0
    const original = ctx.page.wheel.bind(ctx.page)
    ctx.page.wheel = (point, delta) => {
      const moved = original(point, delta)
      // 第 2 下滚轮之后运营自己滚了一下（刚刚）
      if (++n === 2) ctx.state.operatorAgo = 0
      return moved
    }
    const result = await ctx.sweeper.readAll()
    expect(result).toMatchObject({ status: 'stopped', code: 'operator', manual: true })
  })

  it('运营点之前动过页面（比如刚滚过）：照样读', async () => {
    const ctx = open()
    ctx.state.operatorAgo = 1000
    // 读的过程中 operatorInputAgoMs 跟着时间变大，说明运营没再动
    const cartView = ctx.bridge.cartView
    let started = 0
    ctx.bridge.cartView = async (o) => {
      started++
      ctx.state.operatorAgo = 1000 + started * 2000
      return cartView(o)
    }
    expect((await ctx.sweeper.readAll()).status).toBe('done')
  })

  it('自动读正在进行时运营要求读：接着这一遍读，变成手动的（不再因为“不能动页面”停下）', async () => {
    const ctx = open(undefined, {
      sleep: async (ms) => {
        ctx.tick(ms)
        await new Promise((r) => setImmediate(r))
      }
    })
    const auto = ctx.sweeper.sweepNow()
    await until(() => ctx.wheels.length > 0)
    const manual = ctx.sweeper.readAll()
    ctx.state.allowed = false
    const [a, m] = await Promise.all([auto, manual])
    expect(a).toBe(m)
    expect(m).toMatchObject({ status: 'done', manual: true, complete: true })
  })

  it('页面不在中控台：不读，说清楚', async () => {
    const ctx = open()
    ctx.bridge.getSnapshot = async () => ({ ...ctx.reader.snapshot(), page: 'other' })
    expect(await ctx.sweeper.readAll()).toMatchObject({ status: 'skipped', code: 'notConsole' })
    expect(ctx.wheels).toEqual([])
  })

  it('重新读取时页面丢失了商品列表，不能把上次缓存报成本次读全', async () => {
    const ctx = open('variant=real&live=1&count=11')
    expect((await ctx.sweeper.readAll()).complete).toBe(true)
    ctx.bridge.getSnapshot = async () => ({ ...ctx.reader.snapshot(), cart: [], missing: ['cart'] })
    expect(await ctx.sweeper.readAll()).toMatchObject({ status: 'skipped', code: 'noList', complete: false })
  })
})

describe('“滚到底才加载下一页”的列表', () => {
  it('一开始只有 12 个：滚到底等它加载，接着往下，最后 30 个都读到，确数是 30', async () => {
    // 假页面滚到底以后要等 300 毫秒（假时钟）才加载下一页：由这边的 sleep 按假时钟放行，不用真的等
    let ctx: ReturnType<typeof open> | undefined
    let clock = 0
    let pendingSince: number | undefined
    ctx = open('variant=real&live=1&count=30&listHeight=420&pageSize=12&loadDelay=manual', {
      sleep: async (ms) => {
        ctx!.tick(ms)
        clock += ms
        if (!ctx!.page.mock.loadPending()) return
        pendingSince ??= clock
        if (clock - pendingSince >= 300) {
          pendingSince = undefined
          ctx!.page.mock.flushLoad()
        }
      }
    })
    expect(ctx.catalog.total()).toBe(12)
    const result = await ctx.sweeper.readAll()
    expect(result).toMatchObject({ status: 'done', complete: true, known: 30, total: 30, missing: [] })
    expect(ctx.catalog.totalConfirmed()).toBe(true)
    expect(ctx.steps.some((s) => s.includes('到底以后页面又加载了一些商品'))).toBe(true)
  })
})

describe('页面估的总数差一两个', () => {
  it('页面一直估成 54：下架到 51 再上架到 52，刷新按实际读到的行更新', async () => {
    let clock = 0
    const bridge = createFakeBridge(() => clock)
    const catalog = createCartCatalog()
    bridge.state.window = { top: 0, size: 6 }
    const sweeper = createCartSweeper({
      bridge, catalog, isBusy: () => false,
      ingest: (snap) => { catalog.ingest({ ...snap, cartTotalEstimate: 54 }) },
      now: () => clock,
      sleep: async (ms) => { clock += ms }
    })
    for (const count of [54, 51, 52]) {
      bridge.state.cart = Array.from({ length: count }, (_, i) => ({ cartIndex: i + 1, title: `商品 ${i + 1}`, explaining: false }))
      await sweeper.readAll()
      expect(sweeper.getStatus()).toMatchObject({ known: count, total: count, missing: 0, complete: true, totalConfirmed: true })
      expect(catalog.rows().at(-1)?.cartIndex).toBe(count)
    }
  })

  it('估成 N+1、实际 N：滚到底按确数算，不会一直以为缺最后那个号', async () => {
    const ctx = open()
    // 让页面多估一个
    const getSnapshot = ctx.bridge.getSnapshot
    ctx.bridge.getSnapshot = async () => ({ ...(await getSnapshot()), cartTotalEstimate: N + 1 })
    ctx.catalog.ingest(await ctx.bridge.getSnapshot())
    expect(ctx.catalog.missing()).toContain(N + 1)
    const result = await ctx.sweeper.readAll()
    expect(result).toMatchObject({ status: 'done', complete: true, total: N, missing: [] })
    // 之后页面还是估 31，也不再算缺
    ctx.catalog.ingest(await ctx.bridge.getSnapshot())
    expect(ctx.catalog.missing()).toEqual([])
  })
})

describe('读全部商品的状态（给操作台显示）', () => {
  it('读之前：缺序号、为什么没在读；读的时候 reading；读完：齐了、上次读全的时间', async () => {
    const statuses: { state: string; known: number; reason?: { code: string } }[] = []
    const ctx = open(undefined, { onStatus: (s) => statuses.push(s) })
    ctx.state.allowed = false
    const before = ctx.sweeper.getStatus()
    expect(before).toMatchObject({ state: 'idle', complete: false, totalConfirmed: false, manual: false, reason: { code: 'notAllowed', message: '现在不能动页面' } })
    expect(before.known).toBeGreaterThan(0)
    expect(before.total).toBe(N)
    await ctx.sweeper.readAll()
    const after = ctx.sweeper.getStatus()
    expect(after).toMatchObject({ state: 'idle', known: N, total: N, totalConfirmed: true, missing: 0, complete: true, reason: { code: 'complete' } })
    expect(after.lastCompleteAt).toBeDefined()
    expect(statuses.some((s) => s.state === 'reading')).toBe(true)
    // 读的过程中 known 一路变大
    const knowns = statuses.filter((s) => s.state === 'reading').map((s) => s.known)
    expect(knowns.at(-1)!).toBeGreaterThan(knowns[0]!)
  })

  it('whyNotAllowed 说的原因原样显示（页面显示着 / 页面不刷新）', () => {
    const ctx = open(undefined, { whyNotAllowed: () => '页面调出来了，运营在看' })
    expect(ctx.sweeper.getStatus().reason).toEqual({ code: 'notAllowed', message: '页面调出来了，运营在看' })
  })

  it('执行器在忙、滚不动：原因跟着变', async () => {
    const ctx = open()
    ctx.state.busy = true
    expect(ctx.sweeper.getStatus().reason?.code).toBe('busy')
    ctx.state.busy = false
    ctx.page.wheel = () => 0
    await ctx.sweeper.sweepNow()
    expect(ctx.sweeper.getStatus().reason).toMatchObject({ code: 'stuck' })
  })

  it('不是虚拟列表：齐了，原因是“整份列表都在页面上”', async () => {
    const ctx = open('variant=real&live=1&count=11')
    expect(ctx.sweeper.getStatus()).toMatchObject({ complete: true, reason: { code: 'notVirtual' } })
  })
})
