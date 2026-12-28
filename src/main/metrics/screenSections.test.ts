import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { ScreenOverviewMetrics, ScreenProductSample, ScreenSection, ScreenTabInfo } from '@shared/productMetrics'
import { createScreenSections, SECTION_PLAN, type ScreenNeeds, type ScreenSections } from './screenSections'

const COLUMNS = { hasClicks5m: true, hasClickRate: false, hasClickConvertRate: false, hasExposureConvertRate: false }
const NO_COLUMNS = { ...COLUMNS, hasClicks5m: false }
const ROWS = [{ cartIndex: 1, title: '商品1', clicks5m: 9 }]
const EMPTY: Partial<ScreenProductSample> = { tab: 'unknown', columns: NO_COLUMNS, rows: [], explicitlyEmpty: true }

let clock: number
let needs: ScreenNeeds
let info: ScreenTabInfo
let live: boolean
let sections: ScreenSections
/** 切屏记录：[第几秒, 切到哪] */
let moves: Array<[number, ScreenSection]>
/** 假页面肯不肯切 */
let goto: (section: ScreenSection) => boolean

const sample = (over: Partial<ScreenProductSample> = {}): ScreenProductSample => ({ at: clock, tab: 'cart', columns: COLUMNS, rows: ROWS, ...over })
const see = (over?: Partial<ScreenProductSample>) => sections.observe(sample(over), info.section!)
/** 过 n 秒，每秒看一次 */
const run = (seconds: number) => {
  for (let i = 0; i < seconds; i++) {
    clock += 1_000
    sections.tick(info, live)
  }
}
const land = (section: ScreenSection = 'data') => (info = { open: true, stage: 'landed', section, background: true, failed: false, loadedAt: clock })

beforeEach(() => {
  clock = 0
  needs = { products: true, orders: true, overview: true }
  live = true
  moves = []
  goto = (section) => {
    moves.push([clock / 1_000, section])
    info = { ...info, section }
    return true
  }
  sections = createScreenSections({ now: () => clock, needs: () => needs, goto: (s) => goto(s) })
  land()
})

describe('轮换', () => {
  it('先去“商品”；读到商品就开始轮换：商品 5 秒、数据 25 秒', () => {
    run(3)
    expect(moves).toEqual([[1, 'product']])
    see()
    run(60)
    expect(moves).toEqual([[1, 'product'], [6, 'data'], [31, 'product'], [36, 'data'], [61, 'product']])
  })

  it('一直读不到商品，等满 15 秒也开始轮换', () => {
    run(5)
    see({ rows: [] })
    run(40)
    expect(moves).toEqual([[1, 'product'], [17, 'data'], [42, 'product']])
  })

  it('那 15 秒从真的停在“商品”、载入完算起；等载入的时间不算', () => {
    const cut = goto
    goto = () => false
    run(16)
    goto = cut
    run(18)
    expect(moves).toEqual([[17, 'product'], [33, 'data']])

    // 直接落在“商品”，但还没载入完
    sections.reset()
    moves = []
    land('product')
    info.loadedAt = undefined
    goto = () => false
    run(20)
    goto = cut
    info.loadedAt = clock
    run(16)
    expect(moves).toEqual([[70, 'data']])
  })

  it('只要商品：停在“商品”；只要下单提示或大盘：停在“数据”；都不要：不动', () => {
    needs = { products: true, orders: false, overview: false }
    run(1)
    see()
    run(200)
    expect(moves).toEqual([[1, 'product']])

    needs = { products: false, orders: true, overview: false }
    run(200)
    expect(moves.slice(1)).toEqual([[202, 'data']])
    needs = { products: false, orders: false, overview: true }
    run(200)
    needs = { products: false, orders: false, overview: false }
    run(200)
    expect(moves).toHaveLength(2)
  })

  it('只要商品和大盘：先看一眼大盘，之后停在“商品”，每 60 秒去“数据”看 6 秒', () => {
    needs = { products: true, orders: false, overview: true }
    run(1)
    see()
    run(150)
    expect(moves).toEqual([[1, 'product'], [6, 'data'], [12, 'product'], [72, 'data'], [78, 'product'], [138, 'data'], [144, 'product']])
  })

  it('大屏在前台、没在播、还在跳转、载入失败时都不切；收到后台接着切', () => {
    run(1)
    see()
    info = { ...info, background: false }
    run(100)
    info = { ...info, background: true }
    live = false
    run(100)
    expect(moves).toEqual([[1, 'product']])
    live = true
    run(1)
    expect(moves).toEqual([[1, 'product'], [202, 'data']])

    for (const bad of [{ open: false }, { stage: 'transit' }, { stage: 'elsewhere' }, { failed: true }, { section: undefined }] as Array<Partial<ScreenTabInfo>>) {
      land()
      info = { ...info, ...bad }
      run(100)
    }
    expect(moves).toHaveLength(2)
  })

  it('运营自己切的也算：从切过去那一刻重新计时；停在别的屏收到后台，先回“数据”', () => {
    run(1)
    see()
    run(8)
    info = { ...info, section: 'product' }
    run(5)
    expect(moves.at(-1)).toEqual([6, 'data'])
    run(1)
    expect(moves.at(-1)).toEqual([15, 'data'])
    info = { ...info, section: 'other' }
    run(1)
    expect(moves.at(-1)).toEqual([16, 'data'])
  })

  it('电脑时间被往回拨，轮换照旧', () => {
    const elapsed = vi.spyOn(performance, 'now').mockImplementation(() => 1_000 + clock)
    const wall = vi.spyOn(Date, 'now').mockImplementation(() => clock - (clock > 10_000 ? 600_000 : 0))
    sections = createScreenSections({ needs: () => needs, goto: (s) => goto(s) })
    run(1)
    see()
    run(40)
    expect(moves).toEqual([[1, 'product'], [6, 'data'], [31, 'product'], [36, 'data']])
    elapsed.mockRestore()
    wall.mockRestore()
  })

  it('锚点没切动：隔 5 秒再切；标签还切不了（返回 false）时每秒试一次', () => {
    needs = { products: true, orders: false, overview: false }
    let calls = 0
    goto = () => ++calls > 0
    run(11)
    expect(calls).toBe(3)
    goto = () => (calls++, false)
    run(10)
    expect(calls).toBe(3 + 6)
  })
})

describe('给商品榜的样本', () => {
  /** 切到“商品”，读到一份全的 */
  const full = (): void => {
    run(1)
    see({ overview: { onlineCount: 50, orderCount: 100, gmvYuan: 900 } })
    run(6)
    expect(info.section).toBe('data')
  }

  it('切屏瞬间空了，用上一份顶上；超过 45 秒如实变空', () => {
    full()
    const kept = { tab: 'cart', columns: COLUMNS, rows: ROWS, overview: { onlineCount: 50, orderCount: 100, gmvYuan: 900 } }
    expect(see(EMPTY).metrics).toEqual({ at: clock, ...kept })
    clock = 1_000 + SECTION_PLAN.holdMs
    expect(see(EMPTY).metrics).toEqual({ at: clock, ...kept })
    clock += 1
    expect(see(EMPTY).metrics).toEqual(sample(EMPTY))
  })

  it('离开那一屏以后，留在页面上的旧数过了 45 秒就不算；切回去读到新的又有了', () => {
    const old = { onlineCount: 50, orderCount: 100, gmvYuan: 900 }
    full()
    info = { ...info, background: false }
    for (let i = 0; i < 39; i++) {
      run(1)
      expect(see({ overview: { ...old, orderCount: 100 + i } }).metrics).toMatchObject({ rows: ROWS, overview: { orderCount: 100 + i } })
    }
    run(1)
    expect(see({ overview: old }).metrics).toEqual(sample({ rows: [], overview: old }))

    info = { ...info, section: 'product' }
    for (let i = 0; i < 45; i++) {
      expect(see({ overview: old }).metrics).toEqual(sample({ overview: old }))
      run(1)
    }
    run(1)
    expect(see({ overview: old }).metrics).toEqual(sample())
    info = { ...info, section: 'other' }
    expect(see({ overview: old }).metrics).toEqual(sample())
    run(60)
    expect(see({ overview: old }).metrics).toEqual(sample({ rows: [] }))
  })

  it('没切过屏的（商家版、两屏一起更新的旧页面）一直照原样给', () => {
    goto = () => false
    for (let i = 0; i < 300; i++) {
      run(1)
      const raw = { overview: { onlineCount: 50, orderCount: 300 - i } }
      expect(see(raw).metrics).toEqual(sample(raw))
    }
  })

  it('不盯下单时大盘一分钟才看一次，这期间一直有数', () => {
    needs = { products: true, orders: false, overview: true }
    run(1)
    let entered = 0
    for (let i = 0; i < 300; i++) {
      const before = info.section
      run(1)
      if (info.section !== before) entered = clock
      // 切到“数据”后 3 秒才读到数
      const overview = info.section === 'data' && clock - entered < 3_000 ? undefined : { orderCount: 100 }
      const { metrics } = see({ overview })
      if (i > 10) expect(metrics).toEqual(sample({ overview: { orderCount: 100 } }))
    }
    expect(moves.length).toBeGreaterThan(8)
  })

  it('没切过屏时，空就是真的空', () => {
    see({ overview: { orderCount: 100 } })
    clock += 2_500
    expect(see(EMPTY).metrics).toEqual(sample(EMPTY))
  })

  it('大盘少了哪一项就补哪一项；刚切过来时累计数往回跳的不当真，在线人数照实', () => {
    full()
    const overview = (o: ScreenOverviewMetrics) => see({ overview: o }).metrics.overview
    expect(overview({ onlineCount: 48 })).toEqual({ onlineCount: 48, orderCount: 100, gmvYuan: 900 })
    expect(overview({ onlineCount: 47, orderCount: 25, gmvYuan: 225 })).toEqual({ onlineCount: 47, orderCount: 100, gmvYuan: 900 })
    expect(overview({ onlineCount: 47, orderCount: 103, gmvYuan: 950 })).toEqual({ onlineCount: 47, orderCount: 103, gmvYuan: 950 })
    clock += 5_000
    expect(overview({ onlineCount: 47, orderCount: 90, gmvYuan: 800 })).toEqual({ onlineCount: 47, orderCount: 90, gmvYuan: 800 })
  })

  it('被弹窗挡住、商品区要验证时不顶：原样给', () => {
    full()
    const blocked = { rows: [], blocked: true, blockedReason: 'modal' as const }
    expect(see(blocked).metrics).toEqual(sample(blocked))
    expect(see({ rows: [], productsLocked: true }).metrics).toMatchObject({ rows: [], productsLocked: true })
    expect(see({ rows: [] }).metrics.rows).toEqual([])
  })

  it('重载、换场以后不拿以前的顶', () => {
    full()
    sections.reset()
    expect(see(EMPTY).metrics).toEqual(sample(EMPTY))
  })
})

describe('给下单提示的样本', () => {
  const at = (section: ScreenSection | 'other') => (info = { ...info, section })
  const orders = (orderCount?: number) => see(orderCount === undefined ? {} : { overview: { orderCount, gmvYuan: orderCount * 10 } }).orders

  it('只在“数据”屏喂；切回来先跳过没读到的、没清掉的旧数和滚动途中的小数，第一份真的数带 resumed，只带一次', () => {
    expect(orders()).toEqual({ resumed: false })
    expect(orders(100)).toEqual({ resumed: false })
    for (const s of ['product', 'other'] as const) {
      at(s)
      clock += 3_000
      expect(orders(100)).toBeUndefined()
    }
    at('data')
    for (const n of [100, undefined, 25, 75]) {
      expect(orders(n)).toBeUndefined()
      clock += 500
    }
    expect(orders(103)).toEqual({ resumed: true })
    expect(orders(103)).toEqual({ resumed: false })
    expect(orders()).toEqual({ resumed: false })
  })

  it('滚动途中成交额先超过了、单数还没到：不喂；读不到单数时才看成交额', () => {
    const feed = (overview: ScreenOverviewMetrics) => see({ overview }).orders
    orders(100)
    at('product')
    orders(100)
    at('data')
    expect(feed({ orderCount: 90, gmvYuan: 1_200 })).toBeUndefined()
    expect(feed({ gmvYuan: 900 })).toBeUndefined()
    expect(feed({ gmvYuan: 1_200 })).toEqual({ resumed: true })
  })

  it('这段时间没有新单：5 秒后数还是那个数，照样接上', () => {
    orders(100)
    at('product')
    orders(100)
    at('data')
    expect(orders(100)).toBeUndefined()
    clock += 5_000
    expect(orders(100)).toEqual({ resumed: true })
  })

  it('大屏被弹窗挡住的不算读到', () => {
    orders(100)
    at('product')
    orders(100)
    at('data')
    expect(see({ blocked: true, blockedReason: 'modal', overview: { orderCount: 105 } }).orders).toBeUndefined()
    expect(orders(105)).toEqual({ resumed: true })
  })

  it('整页重载、断开以后不带 resumed，没读到的也照常喂', () => {
    for (const stop of [() => sections.reset(), () => sections.tick({ open: false, background: false, failed: false }, true)]) {
      at('data')
      orders(100)
      at('product')
      orders(100)
      stop()
      at('product')
      expect(orders()).toBeUndefined()
      at('data')
      expect(orders()).toEqual({ resumed: false })
      expect(orders(100)).toEqual({ resumed: false })
    }
  })
})
