/**
 * 滚动找行，对着假页面的虚拟列表测（mock/zhongkong，?variant=real&live=1&count=30&listHeight=420）：
 * 预加载这一侧用真的读取代码（createPageReader），滚轮用测试工具模拟（只有落在列表里、没被挡住才起作用）。
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { PageRules } from '@shared/adapter'
import { BAIYING_RULES, MOCK_RULES } from '../../preload/page/defaultRules'
import { createPageReader, type PageReader } from '../../preload/page/reader'
import type { Geometry } from '../../preload/page/geometry'
import { loadMock, type MockPage } from '../../preload/page/testkit'
import { describeView, seekCartRow, type SeekBridge, type SeekResult } from './seek'

// 这一组用假页面按真实时间跑，慢机器（Windows 检查机）上单条会超过默认的 5 秒
vi.setConfig({ testTimeout: 30_000 })

const VIRTUAL = 'variant=real&live=1&count=30&listHeight=420'
const RULES: PageRules = { ...BAIYING_RULES, urlPatterns: MOCK_RULES.urlPatterns }

let page: MockPage | undefined
afterEach(() => {
  page?.close()
  page = undefined
})

function open(search = VIRTUAL, wrap: (geometry: Geometry, page: MockPage) => Geometry = (g) => g): { page: MockPage; reader: PageReader; bridge: SeekBridge & { wheels: number[] }; seek: (cartIndex: number, signal?: AbortSignal, jump?: boolean) => Promise<SeekResult>; drawn: () => number[] } {
  page = loadMock(search)
  const p = page
  const reader = createPageReader({ document: p.document, href: () => p.window.location.href, geometry: wrap(p.geometry, p), now: () => 1000 })
  reader.setRules(RULES)
  let clock = 0
  const bridge = {
    wheels: [] as number[],
    cartView: async (options?: { passive?: boolean }) => reader.cartView(options?.passive === true),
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
    // 默认关掉“按号码估位置直接滚过去”：下面大部分用例测的是一屏一屏滚；估位置的在最后单独测
    seek: (cartIndex, signal = new AbortController().signal, jump = false) => seekCartRow(bridge, cartIndex, signal, { now: () => (clock += 50), sleep: async () => undefined, jump }),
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
      { now: () => (clock += 50), sleep: async () => undefined, settleTimeoutMs: 200, scriptFallback: true, jump: false }
    )
    expect(result.status).toBe('found')
    expect(bridge.wheels).toHaveLength(2) // 滚轮没反应先补发一次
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

describe('虚拟列表：滚轮落点和诊断（2026-12-12 真实页面上“没法滚动”的那次）', () => {
  /** 列表中间竖着一条被别的东西压住（比如行中间的浮层）：x 在 500～800 之间的点，最上面一层都不是商品行 */
  const stripe = (g: Geometry, p: MockPage): Geometry => ({
    ...g,
    topElementAt: (x, y) => (x >= 500 && x < 800 && y >= 100 && y < 520 ? p.document.getElementById('mock-note') : g.topElementAt(x, y))
  })
  /** 列表里的行都“点不到”（滚动时有的页面会这样）：列表范围里任何一点，最上面一层都是列表的滚动容器 */
  const untouchable = (locked: () => boolean) => (g: Geometry, p: MockPage): Geometry => ({
    ...g,
    topElementAt: (x, y) => {
      const top = g.topElementAt(x, y)
      const scroller = p.document.querySelector('.rl-vscroll')
      return locked() && top && scroller && scroller.contains(top) ? scroller : top
    }
  })

  it('每一行的正中心都被压住：换个位置照样找得到落点，能滚到目标', async () => {
    const { reader, seek, drawn } = open(VIRTUAL, stripe)
    const view = reader.cartView(true)
    // 正中心（x = 650）点不到，所以按老办法每一行都“看不到”
    expect(view.rows.every((r) => r.visible === 'none')).toBe(true)
    expect(view.wheelPoint).toBeDefined()
    expect(view.wheelPoint!.x < 500 || view.wheelPoint!.x >= 800).toBe(true)
    expect(view.diag).toMatchObject({ wheelHit: 'row', covered: expect.any(Number), ownScroller: true })
    expect(view.diag!.covered).toBeGreaterThan(0)
    expect(view.diag!.blocker).toContain('不是商品列表里的东西')
    const result = await seek(20)
    expect(result.status).toBe('found')
    expect(drawn()).toContain(20)
  }, 30_000) // 机器忙的时候这条要跑 7 秒多，默认 5 秒不够

  it('行都点不到、点上是包着行的容器：滚轮照样发在列表里，露出多高按位置算', () => {
    const { reader } = open(VIRTUAL, untouchable(() => true))
    const view = reader.cartView(true)
    expect(view.rows.every((r) => r.visible === 'none')).toBe(true)
    expect(view.diag).toMatchObject({ full: 0, partial: 0, hidden: 6, wheelHit: 'container' })
    expect(view.wheelPoint!.y).toBeGreaterThanOrEqual(100)
    expect(view.wheelPoint!.y).toBeLessThan(520)
    // 中心在列表露出范围里的是前 4 行
    expect(view.visibleHeight).toBe(384)
  })

  it('滚动时行暂时点不到：等稳定时只看不动（不去挪页面），滚完照样找到目标', async () => {
    let locked = false
    let moved = 0
    const { bridge, seek, drawn, reader } = open(VIRTUAL, (g, p) => {
      const inner = untouchable(() => locked)(g, p)
      return { ...inner, scrollIntoView: (el) => (moved++, g.scrollIntoView(el)) }
    })
    // 每发一次滚轮，行就点不到；之后读两次才恢复
    let reads = 0
    const scrollAt = bridge.scrollAt
    bridge.scrollAt = async (point, delta, signal) => {
      locked = true
      reads = 0
      await scrollAt(point, delta, signal)
    }
    const cartView = bridge.cartView
    bridge.cartView = async (options) => {
      if (locked && ++reads > 2) locked = false
      return cartView(options)
    }
    const result = await seek(20)
    expect(result.status).toBe('found')
    expect(drawn()).toContain(20)
    expect(reader.cartView(true).rows.find((r) => r.cartIndex === 20)?.visible).toBe('full')
    // 整个过程没有挪过页面（老办法在这里会一遍一遍地挪，页面永远稳定不下来）
    expect(moved).toBe(0)
  })

  it('行一直点不到：照样滚到目标那里；之后点不点得到由“找元素”如实判断', async () => {
    const { seek, drawn, reader } = open(VIRTUAL, untouchable(() => true))
    const result = await seek(20)
    expect(result.status).toBe('found')
    expect(drawn()).toContain(20)
    expect(reader.locate({ type: 'explainButton', cartIndex: 20 })).toMatchObject({ found: true, visible: false })
  })

  it('被弹窗整个挡住：不挪页面，失败说明里带着诊断数字和挡住它的东西的形状（不带页面上的文字）', async () => {
    let moved = 0
    const { seek, reader } = open(`${VIRTUAL}&fault=covered`, (g) => ({ ...g, scrollIntoView: (el) => (moved++, g.scrollIntoView(el)) }))
    const view = reader.cartView()
    expect(view.wheelPoint).toBeUndefined()
    expect(view.diag).toMatchObject({ full: 0, partial: 0, hidden: 6, tried: 25, outside: 0, covered: 25, ownScroller: true, viewport: { width: 1000, height: 700 }, window: { y: 100, height: 420 } })
    expect(view.diag!.blocker).toMatch(/^div\.mask_J7 \d+×\d+，\d+ 个字，不是商品列表里的东西$/)
    const result = await seek(20)
    expect(result).toMatchObject({ status: 'blocked', steps: 0 })
    const detail = (result as { detail: string }).detail
    expect(detail).toContain('商品列表被遮住了或不在屏幕内，没法滚动（已滚 0 步；画出 6 行（1～6 号）；整行露出 0、露出一部分 0、看不到 6；滚轮落点试了 25 个：在屏幕外 0、被挡住 25，没有能用的；挡在上面的是 div.mask_J7')
    expect(detail).toContain('列表露在屏幕里的范围：从 100 起高 420；视口 1000×700；到顶 是、到底 否')
    // 商品名、弹窗里的字都不在说明里
    expect(detail).not.toContain('小白鞋')
    expect(detail).not.toContain('平台公告')
    expect(moved).toBe(0)
  })

  it('RD-0066：列表被百应“长时间未操作”保护弹窗挡住时优先输出人话提示并带 blockerKind=idleProtection', async () => {
    let moved = 0
    const { seek, reader, bridge } = open(`${VIRTUAL}&fault=idleModal`, (g) => ({ ...g, scrollIntoView: (el) => (moved++, g.scrollIntoView(el)) }))
    const view = reader.cartView(true)
    expect(view.wheelPoint).toBeUndefined()
    expect(view.diag?.blockerKind).toBe('idleProtection')
    expect(view.diag?.blocker).toMatch(/^div\[role=dialog\]\.auxo-modal-wrap \d+×\d+，\d+ 个字，不是商品列表里的东西$/)

    const result = await seek(20)
    expect(result).toMatchObject({ status: 'blocked', steps: 0, covered: true, blockerKind: 'idleProtection' })
    const detail = (result as { detail: string }).detail
    expect(detail.startsWith('百应弹出“检测到您长时间未操作”保护弹窗，挡住了商品列表，没法滚动。请先在百应原页点弹窗里的“恢复”，再点控制台“恢复”（已滚 0 步')).toBe(true)
    expect(detail).toContain('挡在上面的是 div[role=dialog].auxo-modal-wrap')
    expect(detail).not.toContain('小白鞋')
    expect(bridge.wheels).toEqual([])
    expect(moved).toBe(0)
  })

  it('describeView：没有诊断数字的桥也能说清楚滚了几步、画出了哪些行', () => {
    expect(describeView({ rows: [], visibleHeight: 0, rowHeight: 0 }, 0)).toBe('已滚 0 步；一行都没读到')
    const rect = { x: 0, y: 0, width: 1, height: 1 }
    expect(describeView({ rows: [{ cartIndex: 3, rect, visible: 'full' }, { cartIndex: 9, rect, visible: 'none' }], visibleHeight: 60, rowHeight: 60, atStart: false, atEnd: true }, 4)).toBe('已滚 4 步；画出 2 行（3～9 号）；到顶 否、到底 是')
  })
})

describe('虚拟列表：目标离得远时按号码估位置直接滚过去', () => {
  const go = new AbortController().signal

  it('20 号：一步就到（一屏一屏滚要好几步），整行露出来', async () => {
    const { seek, bridge, reader } = open()
    const result = await seek(20, go, true)
    expect(result.status).toBe('found')
    expect(bridge.wheels.length).toBeLessThanOrEqual(2)
    expect(reader.cartView(true).rows.find((r) => r.cartIndex === 20)?.visible).toBe('full')
  })

  it('往上也一样：从底下找 2 号', async () => {
    const { seek, bridge, reader, page } = open()
    page.mock.scrollListTo(99_999)
    const result = await seek(2, go, true)
    expect(result.status).toBe('found')
    expect(bridge.wheels.length).toBeLessThanOrEqual(2)
    expect(bridge.wheels[0]).toBeLessThan(0)
    expect(reader.cartView(true).rows.find((r) => r.cartIndex === 2)?.visible).toBe('full')
  })

  it('没有这个号（99 号）：跳到底，如实说到底了', async () => {
    const { seek, bridge } = open()
    const result = await seek(99, go, true)
    expect(result).toMatchObject({ status: 'absent', detail: '列表已经到底，最后是 30 号' })
    expect(bridge.wheels.length).toBeLessThanOrEqual(3)
  })

  it('一步最多滚 3000 像素：很长的列表分几步到', async () => {
    const { seek, bridge, drawn } = open('variant=real&live=1&count=120&listHeight=420')
    const result = await seek(110, go, true)
    expect(result.status).toBe('found')
    expect(drawn()).toContain(110)
    expect(Math.max(...bridge.wheels)).toBeLessThanOrEqual(3000)
    expect(bridge.wheels.length).toBeGreaterThanOrEqual(3)
    expect(bridge.wheels.length).toBeLessThanOrEqual(6)
  })

  it('估过头了（滚的比要求的多）：不说“没有这个号”，改成一屏一屏往回找到', async () => {
    const { seek, bridge, page, drawn } = open()
    // 第一下滚轮多滚了 6 行，之后正常
    const scrollAt = bridge.scrollAt
    let first = true
    bridge.scrollAt = async (point, delta, signal) => {
      await scrollAt(point, first ? delta + 6 * 96 : delta, signal)
      first = false
    }
    const result = await seek(12, go, true)
    expect(result.status).toBe('found')
    expect(drawn()).toContain(12)
    // 第一步往下，之后往上
    expect(bridge.wheels[0]).toBeGreaterThan(0)
    expect(bridge.wheels.slice(1).every((d) => d < 0)).toBe(true)
    expect(page.mock.listScrollTop()).toBeGreaterThan(0)
  })
})

describe('虚拟列表：滚轮没反应时补发一次', () => {
  it('第一下滚轮丢了（窗口刚露出来时偶尔会这样）：补发一次，照样找到', async () => {
    const { seek, bridge, drawn } = open()
    const scrollAt = bridge.scrollAt
    let dropped = false
    bridge.scrollAt = async (point, delta, signal) => {
      if (!dropped) {
        dropped = true
        bridge.wheels.push(delta)
        return
      }
      await scrollAt(point, delta, signal)
    }
    const result = await seek(20, new AbortController().signal, true)
    expect(result.status).toBe('found')
    expect(drawn()).toContain(20)
    // 丢的那一下和补发的那一下滚的一样多
    expect(bridge.wheels[1]).toBe(bridge.wheels[0])
  })

  it('一直没反应：只补发一次，如实说滚轮没反应', async () => {
    const { seek, bridge } = open()
    bridge.scrollAt = async (_point, delta) => void bridge.wheels.push(delta)
    const result = await seek(20, new AbortController().signal, true)
    expect(result.status).toBe('blocked')
    expect((result as { detail: string }).detail).toContain('滚轮没有反应，商品列表没有动')
    expect(bridge.wheels).toHaveLength(2)
  })
})
