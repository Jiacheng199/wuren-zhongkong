/**
 * 滚动找行，对着假页面的虚拟列表测（mock/zhongkong，?variant=real&live=1&count=30&listHeight=420）：
 * 预加载这一侧用真的读取代码（createPageReader），滚轮用测试工具模拟（只有落在列表里、没被挡住才起作用）。
 */
import { afterEach, describe, expect, it } from 'vitest'
import type { PageRules } from '@shared/adapter'
import { BAIYING_RULES, MOCK_RULES } from '../../preload/page/defaultRules'
import { createPageReader, type PageReader } from '../../preload/page/reader'
import { loadMock, type MockPage } from '../../preload/page/testkit'
import { seekCartRow, type SeekBridge, type SeekResult } from './seek'

const VIRTUAL = 'variant=real&live=1&count=30&listHeight=420'
const RULES: PageRules = { ...BAIYING_RULES, urlPatterns: MOCK_RULES.urlPatterns }

let page: MockPage | undefined
afterEach(() => {
  page?.close()
  page = undefined
})

function open(search = VIRTUAL): { page: MockPage; reader: PageReader; bridge: SeekBridge & { wheels: number[] }; seek: (cartIndex: number, signal?: AbortSignal) => Promise<SeekResult>; drawn: () => number[] } {
  page = loadMock(search)
  const p = page
  const reader = createPageReader({ document: p.document, href: () => p.window.location.href, geometry: p.geometry, now: () => 1000 })
  reader.setRules(RULES)
  let clock = 0
  const bridge = {
    wheels: [] as number[],
    cartView: async () => reader.cartView(),
    scrollAt: async (point: { x: number; y: number }, deltaY: number, signal?: AbortSignal) => {
      if (signal?.aborted) throw new Error('已中止')
      bridge.wheels.push(deltaY)
      p.wheel(point, deltaY)
    }
  }
  return {
    page: p,
    reader,
    bridge,
    seek: (cartIndex, signal = new AbortController().signal) => seekCartRow(bridge, cartIndex, signal, { now: () => (clock += 50), sleep: async () => undefined }),
    drawn: () => reader.snapshot().cart.map((c) => c.cartIndex)
  }
}

describe('虚拟列表：读页面', () => {
  it('只读得到画出来的行，并且标明“只读到一部分”', () => {
    const { reader } = open()
    const snap = reader.snapshot()
    expect(snap.cart.map((c) => c.cartIndex)).toEqual([1, 2, 3, 4, 5, 6])
    expect(snap.cartPartial).toBe(true)
    expect(snap.cartTotalEstimate).toBe(30)
    expect(snap.missing).toEqual([])
    // 没画出来的行找不到
    expect(reader.locate({ type: 'explainButton', cartIndex: 20 })).toEqual({ found: false })
  })

  it('不是虚拟列表（全部画出来）时不标', () => {
    const { reader } = open('variant=real&live=1')
    expect(reader.snapshot().cartPartial).toBeUndefined()
  })

  it('视野：哪些行露着、滚轮发在哪、到头了没有', () => {
    const { reader, page } = open()
    const view = reader.cartView()
    expect(view.rows.map((r) => r.cartIndex)).toEqual([1, 2, 3, 4, 5, 6])
    // 列表高 420、一行 96：前 4 行整行露着，第 5 行只露出上面一点（中心不在列表里），第 6 行是屏幕外的缓冲行
    expect(view.rows.map((r) => r.visible)).toEqual(['full', 'full', 'full', 'full', 'none', 'none'])
    expect(view).toMatchObject({ rowHeight: 96, visibleHeight: 384, atStart: true, atEnd: false })
    // 滚轮的落点在第 3 行里
    const third = view.rows[2]!.rect
    expect(view.wheelPoint!.y).toBeGreaterThan(third.y)
    expect(view.wheelPoint!.y).toBeLessThan(third.y + third.height)
    // 滚到底
    page.mock.scrollListTo(99_999)
    const end = reader.cartView()
    expect(end.rows.map((r) => r.cartIndex)).toEqual([25, 26, 27, 28, 29, 30])
    expect(end).toMatchObject({ atStart: false, atEnd: true })
  })

  it('只露出一半的行算 partial', () => {
    const { reader, page } = open()
    page.mock.scrollListTo(48)
    expect(reader.cartView().rows[0]).toMatchObject({ cartIndex: 1, visible: 'partial' })
  })

  it('列表整个不在屏幕里：平时会把它滚进来再看；passive（页面探查）只看不动', () => {
    const { reader, page } = open('variant=real&live=1&fault=offscreen')
    const before = page.scrollY()
    const passive = reader.cartView(true)
    expect(page.scrollY()).toBe(before)
    if (!passive.wheelPoint) {
      expect(reader.cartView().wheelPoint).toBeDefined()
      expect(page.scrollY()).not.toBe(before)
    }
  })

  it('列表被弹窗挡住：没有可以发滚轮的位置', () => {
    const { reader } = open(`${VIRTUAL}&fault=covered`)
    const view = reader.cartView()
    expect(view.rows.length).toBeGreaterThan(0)
    expect(view.wheelPoint).toBeUndefined()
    expect(view.rows.every((r) => r.visible === 'none')).toBe(true)
  })
})

describe('虚拟列表：滚动找行', () => {
  it('目标在下面：往下一步一步滚到它整行露出来，按钮能定位、没被挡', async () => {
    const { seek, reader, bridge, drawn } = open()
    const result = await seek(20)
    expect(result.status).toBe('found')
    expect(result.steps).toBe(bridge.wheels.length)
    expect(bridge.wheels.every((d) => d > 0 && d <= 384)).toBe(true)
    expect(drawn()).toContain(20)
    expect(reader.cartView().rows.find((r) => r.cartIndex === 20)!.visible).toBe('full')
    const found = reader.locate({ type: 'explainButton', cartIndex: 20 })
    expect(found).toMatchObject({ found: true, text: '讲解', visible: true })
  })

  it('每一步都和上一屏有重叠，不会跳过没看过的行', async () => {
    const { seek, bridge, reader } = open()
    const seen = new Set<number>()
    const cartView = bridge.cartView
    bridge.cartView = async () => {
      const view = await cartView()
      view.rows.forEach((r) => seen.add(r.cartIndex))
      return view
    }
    await seek(30)
    expect([...seen].sort((a, b) => a - b)).toEqual(Array.from({ length: 30 }, (_, i) => i + 1))
    expect(reader.cartView().atEnd).toBe(true)
  })

  it('目标在上面：往上滚', async () => {
    const { seek, page, bridge, reader } = open()
    page.mock.scrollListTo(99_999)
    const result = await seek(2)
    expect(result.status).toBe('found')
    expect(bridge.wheels.every((d) => d < 0)).toBe(true)
    expect(reader.locate({ type: 'explainButton', cartIndex: 2 })).toMatchObject({ found: true, visible: true })
  })

  it('没有这个号：滚到底才下结论', async () => {
    const { seek, reader } = open()
    const result = await seek(31)
    expect(result).toMatchObject({ status: 'absent', detail: '列表已经到底，最后是 30 号' })
    expect(reader.cartView().atEnd).toBe(true)
  })

  it('已经露在屏幕上：一步都不滚', async () => {
    const { seek, bridge } = open()
    expect(await seek(3)).toEqual({ status: 'found', steps: 0 })
    expect(bridge.wheels).toEqual([])
  })

  it('画出来了但没完全露出来（卡在列表边上、屏幕外的缓冲行）：用滚轮挪到中间', async () => {
    const { seek, reader, page, bridge } = open()
    // 第 6 行是缓冲行，第 5 行只露一点
    for (const index of [6, 5]) {
      page.mock.scrollListTo(0)
      bridge.wheels.length = 0
      const result = await seek(index)
      expect(result.status).toBe('found')
      expect(bridge.wheels.length).toBeGreaterThan(0)
      expect(reader.cartView().rows.find((r) => r.cartIndex === index)!.visible).toBe('full')
    }
  })

  it('列表被弹窗挡住：不滚', async () => {
    const { seek, bridge } = open(`${VIRTUAL}&fault=covered`)
    const result = await seek(20)
    expect(result).toMatchObject({ status: 'blocked', steps: 0 })
    expect(bridge.wheels).toEqual([])
  })

  it('滚动中途被接管：不再发滚轮', async () => {
    const { seek, bridge, drawn } = open()
    const controller = new AbortController()
    const scrollAt = bridge.scrollAt
    bridge.scrollAt = async (point, delta, signal) => {
      await scrollAt(point, delta, signal)
      if (bridge.wheels.length === 2) controller.abort()
    }
    const result = await seek(30, controller.signal)
    expect(result).toEqual({ status: 'aborted', steps: 2 })
    expect(bridge.wheels).toHaveLength(2)
    expect(drawn()).not.toContain(30)
  })

  it('打开了页面内滚动的后备：滚轮不起作用就改用它，照样一步一步找到', async () => {
    const { page: p, reader, bridge } = open()
    const scripted: number[] = []
    let clock = 0
    const result = await seekCartRow(
      { cartView: bridge.cartView, scrollAt: async (_point, delta) => void bridge.wheels.push(delta), scrollCartBy: async (delta) => (scripted.push(delta), reader.scrollCart(delta)) },
      20,
      new AbortController().signal,
      { now: () => (clock += 50), sleep: async () => undefined, settleTimeoutMs: 200, scriptFallback: true }
    )
    expect(result.status).toBe('found')
    expect(bridge.wheels).toHaveLength(1)
    expect(scripted.length).toBeGreaterThan(2)
    expect(reader.cartView().rows.find((r) => r.cartIndex === 20)!.visible).toBe('full')
    expect(p.mock.listScrollTop()).toBeGreaterThan(1000)
  })

  it('页面内滚动：滚的是商品列表所在的那一层，返回实际滚了多少；到头就不动', () => {
    const { reader, page: p } = open()
    expect(reader.scrollCart(200)).toBe(200)
    expect(p.mock.listScrollTop()).toBe(200)
    expect(reader.scrollCart(-500)).toBe(-200)
    expect(reader.scrollCart(-100)).toBe(0)
    expect(reader.scrollCart(Number.NaN)).toBe(0)
  })

  it('不是虚拟列表、号码不存在：不会一直滚，到上限就停', async () => {
    const { bridge } = open('variant=real&live=1')
    let clock = 0
    const result = await seekCartRow(bridge, 50, new AbortController().signal, { maxSteps: 4, settleTimeoutMs: 200, now: () => (clock += 50), sleep: async () => undefined })
    // 测试工具的排版里行和行隔得很远（一屏只露一两行），滚不到底就先到步数上限；两种结局都不会去点
    expect(['absent', 'blocked']).toContain(result.status)
    expect(bridge.wheels.length).toBeLessThanOrEqual(4)
  })
})
