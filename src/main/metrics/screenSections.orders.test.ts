/**
 * 把轮换、下单提示、商品榜接在一起，对着一个照真实行为做的假大屏跑一小时：
 * 载入完才切得动；只有当前这一屏会更新，离开以后旧的行和数还留着；切回“数据”先清成“-”，再从小往上滚到真实的数。
 * 随机数种子固定。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ScreenProductRow, ScreenProductSample, ScreenSection, ScreenTabInfo } from '@shared/productMetrics'
import { createOrderAlertTracker } from '../prompter/orderAlert'
import { createProductMetricsTracker } from './productMetrics'
import { createScreenSections } from './screenSections'

const MINUTE = 60_000
const PRODUCTS = 8

const random = (seed: number) => () => (seed = (seed * 16807) % 2147483647) / 2147483647

interface World {
  /** 每分钟几单 */
  perMin: number
  /** 连上时已经有几单 */
  start?: number
  /** 切回“数据”后，数字滚多久才到真实的数 */
  rollMs?: number
  /** 一次请求最慢多久回来 */
  loadMs?: number
  /** 切到“商品”时商品表先清空再出来 */
  tableBlanks?: boolean
}

function createWorld(seed: number, world: World) {
  const rand = random(seed)
  const between = (min: number, max: number) => min + rand() * (max - min)

  // 平台那边的真实数
  const { start = 137, rollMs = 600, loadMs = 1_200 } = world
  let total = start
  let yuan = start * 100 + 0.5
  const rowYuan = Array.from({ length: PRODUCTS }, (_, i) => 1_000 + i)
  /** 第几单是什么时候下的；连上以前就有的不在里面 */
  let born = new Map<number, number>()
  const order = () => {
    const price = 50 + Math.floor(rand() * 200)
    total++
    yuan += price
    rowYuan[Math.floor(rand() * PRODUCTS)]! += price
    born.set(total, Date.now())
  }
  const nextOrder = () => {
    if (world.perMin > 0) setTimeout(() => (order(), nextOrder()), (-Math.log(rand()) * MINUTE) / world.perMin)
  }

  // 提示
  /** 第几单是什么时候提示的 */
  let alerted = new Map<number, number>()
  const wrong: string[] = []
  let lastId: string | undefined
  let blankBoards = 0
  let shrunk = 0
  let boardReady = false
  let lastShownOrders = 0
  const orders = createOrderAlertTracker({
    onChange: (s) => {
      const a = s.recent[0]
      if (!a || a.id === lastId) return
      lastId = a.id
      for (let n = s.totalOrders! - a.orders! + 1; n <= s.totalOrders!; n++) {
        if (!born.has(n) || alerted.has(n)) wrong.push(`第 ${n} 单：${born.has(n) ? '重复提示' : '不是新来的'}`)
        alerted.set(n, a.at)
      }
    }
  })
  const board = createProductMetricsTracker({
    onChange: (s) => {
      if (s.ranking.length > 0) boardReady = true
      else if (boardReady) blankBoards++
      const shown = s.overview?.orderCount ?? 0
      if (shown < lastShownOrders) shrunk++
      lastShownOrders = shown
    }
  })

  // 大屏页面
  let info: ScreenTabInfo = { open: false, background: true, failed: false }
  let shown: { orderCount: number; gmvYuan: number } | undefined
  let rows: ScreenProductRow[] = []
  /** 换屏、重载以后，前一屏还没回来的请求作废，滚到一半的数停在那里 */
  let generation = 0
  let loads = 0
  let lastSentAt = 0
  let lastOrders: number | undefined
  let lastYuan: number | undefined
  let debounce: ReturnType<typeof setTimeout> | undefined
  const send = () => {
    if (!info.open) return
    lastSentAt = Date.now()
    const sample: ScreenProductSample = {
      at: Date.now(),
      tab: 'cart',
      columns: { hasClicks5m: true, hasClickRate: false, hasClickConvertRate: false, hasExposureConvertRate: false },
      rows: rows.map((r) => ({ ...r })),
      ...(shown ? { overview: { onlineCount: 50, ...shown } } : {})
    }
    const out = sections.observe(sample, info.section!)
    board.ingestSample(out.metrics)
    if (out.orders) orders.ingest(sample, 1, { ...out.orders, rowsStale: true })
    if ((shown?.orderCount ?? 0) > (lastOrders ?? Infinity) || (shown?.gmvYuan ?? 0) > (lastYuan ?? Infinity)) mutated()
    lastOrders = shown?.orderCount ?? lastOrders
    lastYuan = shown?.gmvYuan ?? lastYuan
  }
  const mutated = () => {
    debounce ??= setTimeout(() => {
      debounce = undefined
      send()
    }, Math.max(400, 500 - (Date.now() - lastSentAt)))
  }
  const show = (section: ScreenSection) => {
    info = { ...info, section }
    const mine = ++generation
    const later = (ms: number, fn: () => void) => setTimeout(() => mine === generation && fn(), ms)
    mutated()
    let first = true
    const poll = () => {
      later(between(300, loadMs), () => {
        if (section === 'product') rows = rowYuan.map((gmvYuan, i) => ({ cartIndex: i + 1, title: `商品${i + 1}`, clicks5m: 20 + i, gmvYuan }))
        else {
          const now = { orderCount: total, gmvYuan: Math.round(yuan * 100) / 100 }
          for (let ms = 150; first && ms < rollMs; ms += 150) later(ms, () => ((shown = { orderCount: Math.floor((now.orderCount * ms) / rollMs), gmvYuan: Math.floor((now.gmvYuan * ms) / rollMs) }), mutated()))
          later(first ? rollMs : 0, () => ((shown = now), mutated()))
          first = false
        }
        mutated()
      })
      later(3_000, poll)
    }
    // 锚点变了以后，页面过一小会儿才把旧数清掉
    later(between(0, 60), () => {
      if (section === 'data') shown = undefined
      else if (world.tableBlanks) rows = []
      mutated()
      poll()
    })
  }
  const sections = createScreenSections({
    needs: () => ({ products: true, orders: true, overview: true }),
    goto: (section) => {
      if (info.loadedAt === undefined) return false
      setTimeout(() => info.open && show(section), between(20, 150))
      return true
    }
  })

  // 真实的定时器会慢慢漂，不会总和切屏对齐在同一刻
  const every = (ms: number, fn: () => void) => setTimeout(() => (fn(), every(ms, fn)), ms + rand() * 20)
  every(2_500, send)
  every(1_000, () => sections.tick(info, true))
  orders.setLive(Date.now())
  nextOrder()

  /** 整页载入：什么都没有，从头来，下单提示也重新取基准。锚点会留着 */
  const load = (section: ScreenSection) => {
    clearTimeout(debounce)
    debounce = undefined
    lastOrders = lastYuan = undefined
    sections.reset()
    orders.setConnected(false)
    orders.setConnected(true)
    shown = undefined
    rows = []
    boardReady = false
    lastShownOrders = 0
    info = { open: true, stage: 'landed', background: true, failed: false }
    const mine = ++loads
    setTimeout(() => mine === loads && (info = { ...info, loadedAt: Date.now() }), between(200, 6_000))
    show(section)
  }
  const connect = () => {
    board.setConnected(true)
    load('data')
  }
  const disconnect = () => {
    generation++
    info = { ...info, open: false }
    sections.reset()
    orders.setConnected(false)
    board.setConnected(false)
  }
  connect()

  return {
    wrong,
    connect,
    disconnect,
    reload: () => load(info.section === 'product' ? 'product' : 'data'),
    /** 换一场：单数从头算 */
    nextRoom: () => {
      disconnect()
      total = start
      yuan = start * 100 + 0.5
      born = new Map()
      alerted = new Map()
      connect()
    },
    result: () => {
      const end = Date.now()
      const due = [...born].filter(([, at]) => at > T0 + MINUTE && at < end - 20_000)
      const waits = due.flatMap(([n, at]) => (alerted.has(n) ? [alerted.get(n)! - at] : []))
      return { due: due.length, missed: due.length - waits.length, waits, alerted: alerted.size, blankBoards, shrunk }
    }
  }
}

const T0 = 1_800_000_000_000
beforeEach(() => void vi.useFakeTimers({ now: T0 }))
afterEach(() => void vi.useRealTimers())

it.each([
  [2, [36]],
  [10, undefined]
] as const)('百应先涨后停在商品屏 %i 帧，同值快照不延长核对期限', (frames, expected) => {
  const orders = createOrderAlertTracker({ onChange: () => {} })
  orders.setLive(T0)
  orders.setConnected(true)
  const sections = createScreenSections({ needs: () => ({ products: true, orders: true, overview: true }), goto: () => true })
  const read = (section: ScreenSection, orderCount: number, gmvYuan: number) => {
    vi.advanceTimersByTime(500)
    const sample: ScreenProductSample = {
      at: Date.now(),
      tab: 'cart',
      rows: [],
      overview: { orderCount, gmvYuan },
      columns: { hasClicks5m: true, hasClickRate: false, hasClickConvertRate: false, hasExposureConvertRate: false }
    }
    const out = sections.observe(sample, section)
    if (out.orders) orders.ingest(sample, 1, { ...out.orders, rowsStale: true })
  }
  const cart = (sold: number) => [
    { cartIndex: 35, title: '甲', explaining: true, sold: 5, gmvYuan: 500 },
    { cartIndex: 36, title: '乙', explaining: false, sold, gmvYuan: sold * 99 }
  ]
  orders.noteCart(cart(3))
  for (let i = 0; i < 40; i++) read('data', 10, 1000)
  orders.noteCart(cart(4))
  for (let i = 0; i < frames; i++) {
    read('product', 10, 1000)
    orders.noteCart(cart(4))
  }
  read('data', 11, 1099)
  read('data', 11, 1099)
  expect(orders.getState().recent).toMatchObject([{ orders: 1, amountYuan: 99 }])
  expect(orders.getState().recent[0]!.cartIndexes).toEqual(expected)
})

describe('轮换一小时', () => {
  describe('下单提示', () => {
    it.each([1, 20, 60])('每分钟 %i 单：不漏、不误报，九成 8 秒内提示', (perMin) => {
      const waits: number[] = []
      for (const seed of [7, 77, 777]) {
        vi.setSystemTime(T0)
        vi.clearAllTimers()
        const world = createWorld(seed, { perMin })
        vi.advanceTimersByTime(60 * MINUTE)
        const result = world.result()
        expect(world.wrong).toEqual([])
        expect(result.due).toBeGreaterThan(perMin * 30)
        expect(result.missed).toBe(0)
        waits.push(...result.waits)
      }
      waits.sort((a, b) => a - b)
      const p90 = waits[Math.floor(waits.length * 0.9)]
      expect(p90).toBeLessThanOrEqual(8_000)
    })
  })

  it.each([false, true])('商品榜一直有，大盘的累计数不往回跳（切屏时商品表先清空：%s）', (tableBlanks) => {
    const world = createWorld(7, { perMin: 20, tableBlanks })
    vi.advanceTimersByTime(60 * MINUTE)
    expect(world.result()).toMatchObject({ blankBoards: 0, shrunk: 0 })
  })
})

describe('开场和断过以后不误报', () => {
  /** 开场单数少的时候最容易错：读到一点就去看“商品”，回来时老单还在往上滚 */
  it.each([
    [3, 600],
    [6, 2_400],
    [12, 2_400],
    [30, 2_400]
  ])('开场有 %i 单、数字滚 %i 毫秒：老单不当成新单', (start, rollMs) => {
    for (const perMin of [0, 5, 20]) {
      for (let seed = 1; seed <= 100; seed++) {
        vi.setSystemTime(T0)
        vi.clearAllTimers()
        const world = createWorld(seed * 37, { perMin, start, rollMs, loadMs: 3_000 })
        vi.advanceTimersByTime(70_000)
        expect(world.wrong, `种子 ${seed}，每分钟 ${perMin} 单`).toEqual([])
      }
    }
  })

  it.each([0, 1, 20, 60])('每分钟 %i 单：整页重载、换场、断开重连都不误报', (perMin) => {
    for (const [seed, start, rollMs] of [
      [7, 137, 600],
      [77, 12, 2_400],
      [777, 3, 2_400]
    ] as const) {
      vi.setSystemTime(T0)
      vi.clearAllTimers()
      const world = createWorld(seed, { perMin, start, rollMs })
      const rand = random(seed + 1)
      for (let i = 0; i < 40; i++) {
        vi.advanceTimersByTime(rand() * 80_000)
        if (i % 4 === 3) world.nextRoom()
        else if (i % 4 === 1) {
          world.disconnect()
          vi.advanceTimersByTime(rand() * 20_000)
          world.connect()
        } else world.reload()
      }
      vi.advanceTimersByTime(MINUTE)
      expect(world.wrong).toEqual([])
      if (perMin === 0) expect(world.result().alerted).toBe(0)
    }
  })
})
