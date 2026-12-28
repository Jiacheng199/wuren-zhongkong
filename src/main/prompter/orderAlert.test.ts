import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ORDER_ALERT_KEEP, type OrderAlert, type OrderAlertState } from '@shared/prompterScreen'
import type { ScreenProductRow, ScreenProductSample } from '@shared/productMetrics'
import { createOrderAlertTracker, type OrderAlertTracker } from './orderAlert'

const T0 = 1_800_000_000_000
const POLL = 2_500

type RowInput = [index: number, gmv: number | undefined, title?: string]
/** 大屏上的在线人数：有它就说明页面加载好了 */
let online: number | undefined
const sample = (orders?: number, yuan?: number, rows: RowInput[] = []): ScreenProductSample => ({
  at: Date.now(),
  tab: 'cart',
  columns: { hasClicks5m: true, hasClickRate: false, hasClickConvertRate: false, hasExposureConvertRate: false },
  rows: rows.map(([cartIndex, gmvYuan, title]): ScreenProductRow => ({ cartIndex, title: title ?? `商品${cartIndex}`, ...(gmvYuan !== undefined ? { gmvYuan } : {}) })),
  ...(orders !== undefined || yuan !== undefined || online !== undefined
    ? { overview: { ...(orders !== undefined ? { orderCount: orders } : {}), ...(yuan !== undefined ? { gmvYuan: yuan } : {}), ...(online !== undefined ? { onlineCount: online } : {}) } }
    : {})
})

let states: OrderAlertState[]
let tracker: OrderAlertTracker
/** 按时间先后的全部提示 */
let alerts: OrderAlert[]
let lastId: string | undefined

const wait = (ms: number): void => void vi.advanceTimersByTime(ms)
/** 过 gap 毫秒再来一份快照 */
const see = (gap: number, orders?: number, yuan?: number, rows?: RowInput[], source = 1): void => {
  wait(gap)
  tracker.ingest(sample(orders, yuan, rows), source)
}
const total = (): number => alerts.reduce((n, a) => n + (a.orders ?? 0), 0)
/** 接好、在直播、基准早就定下来了 */
const ready = (orders?: number, yuan?: number, rows?: RowInput[]): void => {
  for (let i = 0; i < 6; i++) see(POLL, orders, yuan, rows)
  states.length = 0
}

beforeEach(() => {
  vi.useFakeTimers({ now: T0 })
  states = []
  alerts = []
  lastId = undefined
  online = undefined
  tracker = createOrderAlertTracker({
    onChange: (s) => {
      states.push(s)
      const newest = s.recent[0]
      if (newest && newest.id !== lastId) alerts.push(newest)
      lastId = newest?.id
    }
  })
  tracker.setConnected(true)
  tracker.setLive(T0 - 600_000)
})
afterEach(() => {
  vi.useRealTimers()
})

describe('下单提示：基本', () => {
  it('第一份有数的快照只当基准；涨了以后等下一份快照还是这个数再提示，带上成交额', () => {
    see(0, 1284, 5000)
    see(POLL, 1284, 5000)
    expect(alerts).toEqual([])
    see(POLL, 1285, 5099.5)
    expect(alerts).toEqual([])
    see(POLL, 1285, 5099.5)
    expect(alerts).toEqual([{ id: expect.any(String), at: Date.now(), orders: 1, amountYuan: 99.5 }])
    wait(POLL)
    see(POLL, 1285, 5099.5)
    expect(alerts).toHaveLength(1)
    expect(tracker.getState()).toMatchObject({ status: 'ready', totalOrders: 1285, totalYuan: 5099.5 })
  })

  it('页面早就开着：第一份快照就有数，隔半秒再读到一样就开始盯', () => {
    see(0, 206)
    see(5, 206)
    see(500, 206, 18_050)
    see(500, 208, 18_249)
    see(POLL, 208, 18_249)
    expect(alerts).toMatchObject([{ orders: 2, amountYuan: 199 }])
  })

  it('刚接上就一直在来单、数字停不下来，8 秒后也开始盯', () => {
    for (let n = 0; n <= 12; n++) see(POLL, 100 + n)
    see(POLL, 112)
    // 前 10 秒的 100～104 都只当基准
    expect(total()).toBe(8)
    expect(alerts[0]!.at - T0).toBeLessThanOrEqual(20_000)
  })

  it('读到变化以后快照停了，也在 5 秒内提示', () => {
    ready(100)
    see(POLL, 102)
    wait(4_999)
    expect(alerts).toMatchObject([{ orders: 2 }])
  })

  it('每份快照都在涨时，最多 5 秒出一条，单数不丢', () => {
    ready(100)
    let firstSeen = Date.now() + POLL
    for (let n = 1; n <= 40; n++) {
      const before = alerts.length
      see(POLL, 100 + n)
      if (alerts.length > before) {
        expect(alerts.at(-1)!.at - firstSeen).toBeLessThanOrEqual(5_000)
        firstSeen = Date.now()
      }
    }
    see(POLL, 140)
    wait(5_000)
    expect(total()).toBe(40)
    for (let i = 1; i < alerts.length; i++) expect(alerts[i]!.at - alerts[i - 1]!.at).toBeGreaterThanOrEqual(3_000)
  })

  it('没有成交单数时按成交额提示，不填单数', () => {
    ready(undefined, 3000)
    see(POLL, undefined, 3199)
    see(POLL, undefined, 3199)
    expect(alerts).toEqual([{ id: expect.any(String), at: expect.any(Number), amountYuan: 199 }])
  })

  it('只有成交额涨、单数没涨，不提示', () => {
    ready(10, 1000)
    for (let i = 1; i < 10; i++) see(POLL, 10, 1000 + i)
    expect(alerts).toEqual([])
  })

  it('单数那一项不见了、只剩成交额：过一会儿改按成交额；单数回来再改回去，来回都不误报', () => {
    ready(50, 3000)
    for (let i = 0; i < 8; i++) see(POLL, undefined, 3000)
    see(POLL, undefined, 3100)
    see(POLL, undefined, 3100)
    expect(alerts).toMatchObject([{ amountYuan: 100 }])
    expect(alerts[0]!.orders).toBeUndefined()
    for (let i = 0; i < 4; i++) see(POLL, 58, 3100)
    expect(alerts).toHaveLength(1)
    see(POLL, 59, 3200)
    see(POLL, 59, 3200)
    expect(alerts[1]).toMatchObject({ orders: 1, amountYuan: 100 })
  })

  it('最近的提示新的在前，最多留 20 条', () => {
    ready(0)
    for (let n = 1; n <= ORDER_ALERT_KEEP + 5; n++) {
      see(POLL, n)
      see(POLL, n)
    }
    const { recent } = tracker.getState()
    expect(recent).toHaveLength(ORDER_ALERT_KEEP)
    expect(recent[0]!.at).toBeGreaterThan(recent[1]!.at)
    expect(new Set(recent.map((a) => a.id)).size).toBe(ORDER_ALERT_KEEP)
  })
})

describe('下单提示：不误报', () => {
  it('数字滚动途中读到 1286、1288，只合成一条', () => {
    ready(1284)
    see(500, 1286)
    see(500, 1288)
    see(500, 1290)
    see(500, 1290)
    wait(10_000)
    expect(alerts).toMatchObject([{ orders: 6 }])
  })

  it('页面一直在变、只有 2.5 秒一份的快照时，滚动途中的数也只合成一条', () => {
    ready(1284)
    see(POLL, 1286)
    see(POLL, 1290)
    see(POLL, 1290)
    wait(10_000)
    expect(alerts).toMatchObject([{ orders: 6 }])
  })

  it('连续来单合并：两条至少隔 3 秒', () => {
    ready(10)
    see(500, 11)
    see(500, 11)
    expect(alerts).toHaveLength(1)
    see(500, 12)
    see(500, 12)
    see(500, 13)
    see(500, 13)
    expect(alerts).toHaveLength(1)
    wait(3_000)
    expect(alerts).toHaveLength(2)
    expect(alerts[1]).toMatchObject({ orders: 2 })
    expect(alerts[1]!.at - alerts[0]!.at).toBe(3_000)
  })

  it.each([0, 700, undefined])('短暂读成 %s 又恢复：不提示；期间真来的单照样提示', (bad) => {
    ready(1284, 50_123)
    see(POLL, bad, bad)
    see(POLL, bad, bad)
    see(POLL, 1284, 50_123)
    see(POLL, 1284, 50_123)
    wait(5_000)
    expect(alerts).toEqual([])
    see(POLL, bad, bad)
    see(POLL, 1286, 50_323)
    see(POLL, 1286, 50_323)
    expect(alerts).toMatchObject([{ orders: 2, amountYuan: 200 }])
  })

  it('等着提示的时候读数掉了一下，照样提示真的那几单', () => {
    ready(1284)
    see(POLL, 1286)
    see(1_000, 0)
    see(1_000, 1286)
    expect(alerts).toMatchObject([{ orders: 2 }])
    wait(10_000)
    expect(alerts).toHaveLength(1)
  })

  it('只冒了一份的大数不算', () => {
    ready(1284)
    see(POLL, 1350)
    see(POLL, 1284)
    see(POLL, 1284)
    wait(10_000)
    expect(alerts).toEqual([])
    see(POLL, 98_123)
    see(POLL, 98_123)
    see(POLL, 1285)
    see(POLL, 1285)
    expect(alerts).toMatchObject([{ orders: 1 }])
  })

  it('变小持续一段时间才算重置：重新取基准，不提示，之后照常', () => {
    ready(1284)
    for (let i = 0; i < 4; i++) see(POLL, 3)
    expect(tracker.getState().totalOrders).toBe(1284)
    for (let i = 0; i < 6; i++) see(POLL, 3)
    expect(alerts).toEqual([])
    expect(tracker.getState().totalOrders).toBe(3)
    see(POLL, 4)
    see(POLL, 4)
    expect(alerts).toMatchObject([{ orders: 1 }])
  })

  it('页面刚打开先显示 0、再滚到真实的数，不提示', () => {
    for (let i = 0; i < 8; i++) see(POLL, 0, 0)
    see(POLL, 700, 30_111)
    for (let i = 0; i < 5; i++) see(POLL, 1284, 60_222)
    expect(alerts).toEqual([])
    see(POLL, 1285, 60_321)
    see(POLL, 1285, 60_321)
    expect(alerts).toMatchObject([{ orders: 1, amountYuan: 99 }])
  })

  it('刚接上时读到的是滚动途中的数，不提示', () => {
    see(0, 1270)
    see(900, 1284)
    see(POLL, 1284)
    wait(10_000)
    expect(alerts).toEqual([])
  })

  describe('接上以后页面自己把数字滚上来，不提示；之后真来的单照样提示', () => {
    const cases: Array<[name: string, before: number[], after: number[]]> = [
      ['从中间滚到头', [], [1270, 1284, 1284]],
      ['重连后差几单', [100, 100, 100], [96, 100, 100]],
      ['先是 0', [], [0, 0, 0, 0, 0, 0, 0, 18, 18]],
      ['先是 0，再读到滚动途中的数', [], [0, 0, 0, 3, 18, 18]],
      ['本来就只有两单', [], [0, 0, 0, 0, 2, 2]]
    ]
    it.each(cases)('%s', (_name, before, after) => {
      for (const n of before) see(POLL, n)
      tracker.setConnected(false)
      tracker.setConnected(true)
      for (const n of after) see(POLL, n)
      const real = after.at(-1)!
      for (let i = 0; i < 3; i++) see(POLL, real)
      expect(alerts).toEqual([])
      see(POLL, real + 1)
      see(POLL, real + 1)
      expect(alerts).toMatchObject([{ orders: 1 }])
    })

    it.each([2, 12, 60, 1284])('从 0 滚到 %s，不管从哪一刻开始读', (real) => {
      for (const roll of [1_000, 2_000]) {
        for (let offset = 0; offset < POLL; offset += 50) {
          for (const zeros of [0, 3, 8]) {
            tracker.setConnected(false)
            tracker.setConnected(true)
            const start = Date.now() + zeros * POLL
            // 越滚越慢
            const at = (t: number): number => (t <= start ? 0 : t >= start + roll ? real : Math.floor(real * (1 - (1 - (t - start) / roll) ** 3)))
            wait(offset)
            for (let i = 0; i < zeros + 5; i++) {
              tracker.ingest(sample(at(Date.now())), 1)
              wait(POLL)
            }
          }
        }
      }
      expect(alerts).toEqual([])
    })
  })

  it('直播中大屏刷新，停在 0 好一会儿再回来，不提示', () => {
    ready(15)
    for (let i = 0; i < 8; i++) see(POLL, 0)
    for (let i = 0; i < 4; i++) see(POLL, 15)
    expect(alerts).toEqual([])
    see(POLL, 16)
    see(POLL, 16)
    expect(alerts).toMatchObject([{ orders: 1 }])
  })

  it('刷新以后别的数先出来，单数停在 0 好一会儿再回来，也不提示', () => {
    online = 300
    ready(2)
    for (let i = 0; i < 12; i++) see(POLL, 0)
    for (let i = 0; i < 6; i++) see(POLL, 2)
    expect(alerts).toEqual([])
    see(POLL, 3)
    see(POLL, 3)
    expect(alerts).toMatchObject([{ orders: 1 }])
  })

  it('变小一阵再回到原来的数，是恢复，不提示', () => {
    ready(97)
    for (let i = 0; i < 12; i++) see(POLL, 94)
    for (let i = 0; i < 6; i++) see(POLL, 97)
    expect(alerts).toEqual([])
    see(POLL, 98)
    see(POLL, 98)
    expect(alerts).toMatchObject([{ orders: 1 }])
  })

  it('同一个标签里从直播列表页跳进大屏，两边的单数不一样，不提示', () => {
    ready(88)
    see(POLL)
    for (let i = 0; i < 6; i++) see(POLL, 97)
    expect(alerts).toEqual([])
    see(POLL, 98)
    see(POLL, 98)
    expect(alerts).toMatchObject([{ orders: 1 }])
  })

  it('0 单开始的一场，第一单要提示：别的数已经出来了，或者 0 停了半分钟', () => {
    online = 300
    ready(0, 0)
    see(POLL, 1, 199)
    see(POLL, 1, 199)
    expect(alerts).toMatchObject([{ orders: 1, amountYuan: 199 }])

    tracker.setConnected(false)
    tracker.setConnected(true)
    online = undefined
    for (let i = 0; i < 14; i++) see(POLL, 0, 0)
    see(POLL, 1, 199)
    see(POLL, 1, 199)
    expect(alerts).toHaveLength(2)
  })

  it('单数出来了、成交额还是 0：不把后来出来的成交额当成新增', () => {
    ready(206, 0)
    see(POLL, 207, 18_199)
    see(POLL, 207, 18_199)
    wait(3_000)
    expect(alerts).toMatchObject([{ orders: 1 }])
    expect(alerts[0]!.amountYuan).toBeUndefined()
  })

  it('断开重连，重新取基准', () => {
    ready(100)
    tracker.setConnected(false)
    tracker.setConnected(true)
    see(POLL, 110)
    see(POLL, 110)
    wait(5_000)
    expect(alerts).toEqual([])
    see(POLL, 111)
    see(POLL, 111)
    expect(alerts).toMatchObject([{ orders: 1 }])
  })

  it('等着提示的时候断开、关开关、下播，都不再提示', () => {
    for (const cut of [() => tracker.setConnected(false), () => tracker.setEnabled(false), () => tracker.setLive(undefined)]) {
      tracker.setConnected(true)
      tracker.setEnabled(true)
      tracker.setLive(T0)
      ready(100)
      see(POLL, 101)
      cut()
      wait(10_000)
      expect(alerts).toEqual([])
    }
  })

  it('换了大屏标签，重新取基准', () => {
    ready(100)
    see(POLL, 115, undefined, [], 2)
    see(POLL, 115, undefined, [], 2)
    wait(3_000)
    expect(alerts).toEqual([])
    see(POLL, 116, undefined, [], 2)
    see(POLL, 116, undefined, [], 2)
    expect(alerts).toMatchObject([{ orders: 1 }])
  })

  it('两个大屏标签同时在报：只盯新开的那个，关掉以后再换回旧的', () => {
    ready(100)
    for (let i = 0; i < 6; i++) {
      see(1_000, 100, undefined, [], 1)
      see(1_500, 115, undefined, [], 2)
    }
    see(1_000, 101, undefined, [], 1)
    see(1_500, 116, undefined, [], 2)
    see(1_000, 101, undefined, [], 1)
    see(1_500, 116, undefined, [], 2)
    expect(alerts).toMatchObject([{ orders: 1 }])
    for (let i = 0; i < 6; i++) see(POLL, 101)
    expect(tracker.getState().totalOrders).toBe(101)
    expect(alerts).toHaveLength(1)
    see(POLL, 102)
    see(POLL, 102)
    expect(alerts).toHaveLength(2)
  })

  it('新开的大屏标签第一次读到的是滚动途中的数，不提示', () => {
    ready(12)
    see(1_000, undefined, undefined, [], 2)
    see(1_500, 11, undefined, [], 2)
    see(500, 11, undefined, [], 2)
    for (let i = 0; i < 4; i++) see(POLL, 12, undefined, [], 2)
    expect(alerts).toEqual([])
  })

  it('旁边开着的空白大屏标签不影响正在盯的', () => {
    ready(100)
    see(1_000, undefined, undefined, [], 2)
    see(1_500, 101)
    see(1_000, undefined, undefined, [], 2)
    see(1_500, 101)
    expect(alerts).toMatchObject([{ orders: 1 }])
  })

  it('60 秒以上没有快照，重新取基准；不到 60 秒的接着算', () => {
    ready(100)
    see(50_000, 103)
    see(POLL, 103)
    expect(alerts).toMatchObject([{ orders: 3 }])
    see(60_000, 110)
    see(POLL, 110)
    wait(10_000)
    expect(alerts).toHaveLength(1)
  })

  it('快照一直有、但 60 秒以上读不到数，也重新取基准', () => {
    ready(100)
    for (let i = 0; i < 26; i++) see(POLL)
    see(POLL, 110)
    see(POLL, 110)
    wait(10_000)
    expect(alerts).toEqual([])
  })

  it('开关关了又开，重新取基准', () => {
    ready(100)
    tracker.setEnabled(false)
    see(POLL, 105)
    tracker.setEnabled(true)
    see(POLL, 110)
    see(POLL, 110)
    wait(10_000)
    expect(alerts).toEqual([])
  })

  it('不在直播不提示；开播后从那时的数开始算', () => {
    tracker.setLive(undefined)
    ready(100)
    see(POLL, 105)
    see(POLL, 105)
    wait(5_000)
    expect(tracker.getState()).toMatchObject({ status: 'ready', totalOrders: 105, recent: [] })
    tracker.setLive(Date.now())
    see(POLL, 108)
    see(POLL, 108)
    wait(5_000)
    expect(alerts).toEqual([])
    see(POLL, 109)
    see(POLL, 109)
    expect(alerts).toMatchObject([{ orders: 1 }])
  })

  it('同一场里开播时间抖动几秒不算换场；从没有到有、相差超过 3 分钟才清掉最近的提示', () => {
    ready(100)
    see(POLL, 101)
    tracker.setLive(T0 - 600_000 + 4_000)
    see(POLL, 101)
    expect(tracker.getState().recent).toHaveLength(1)
    tracker.setLive(T0 - 600_000 + 3 * 60_000)
    tracker.setLive(undefined)
    expect(tracker.getState().recent).toHaveLength(1)
    tracker.setLive(T0)
    expect(tracker.getState().recent).toEqual([])

    ready(101)
    see(POLL, 102)
    see(POLL, 102)
    expect(tracker.getState().recent).toHaveLength(1)
    tracker.setLive(T0 + 3 * 60_000 + 1)
    expect(tracker.getState().recent).toEqual([])
  })
})

describe('下单提示：带“万”的数', () => {
  it('成交额四舍五入过：不填金额，单数照报', () => {
    ready(300, 12_000)
    see(POLL, 301, 12_000)
    see(POLL, 301, 12_000)
    see(POLL, 302, 13_000)
    see(POLL, 302, 13_000)
    wait(5_000)
    expect(total()).toBe(2)
    for (const a of alerts) expect(a.amountYuan).toBeUndefined()
    expect(tracker.getState().totalYuan).toBe(13_000)
  })

  it('从完整的数变成“1.01万”，也不填金额', () => {
    ready(300, 9_980)
    see(POLL, 301, 10_100)
    see(POLL, 301, 10_100)
    wait(5_000)
    expect(alerts).toMatchObject([{ orders: 1 }])
    expect(alerts[0]!.amountYuan).toBeUndefined()
  })

  it('页面写的是完整的数时，刚好整百也照算', () => {
    ready(12_299, 45_678.9)
    see(POLL, 12_300, 45_700)
    see(POLL, 12_300, 45_700)
    expect(alerts).toMatchObject([{ orders: 1, amountYuan: 21.1 }])
  })

  it('基准刚好是整百，后来读到同样位数的零头：基准也是准的', () => {
    ready(206, 18_000)
    see(POLL, 208, 18_199)
    see(POLL, 208, 18_199)
    expect(alerts).toMatchObject([{ orders: 2, amountYuan: 199 }])
  })

  it.each([
    ['只有成交额', (n: number): [number | undefined, number] => [undefined, 12_300 + n * 100]],
    ['单数和成交额都带“万”', (n: number): [number | undefined, number] => [12_000 + n * 100, 1_230_000 + n * 10_000]]
  ])('%s，没有准确的数可盯：不提示，状态如实说读不到，累计数照常给', (_name, at) => {
    ready(...at(0))
    for (let n = 1; n <= 20; n++) see(POLL, ...at(n))
    wait(5_000)
    expect(alerts).toEqual([])
    const [totalOrders, totalYuan] = at(20)
    expect(tracker.getState()).toMatchObject({ status: 'noData', totalYuan, ...(totalOrders ? { totalOrders } : {}) })
  })

  it('过了一万才开始带“万”：状态从正在盯着变成读不到', () => {
    ready(undefined, 9_950)
    expect(tracker.getState().status).toBe('ready')
    for (let i = 0; i < 4; i++) see(POLL, undefined, 10_100)
    expect(tracker.getState()).toMatchObject({ status: 'noData', totalYuan: 10_100 })
    expect(alerts).toEqual([])
  })

  it('单数带“万”：不报“来了 1000 单”，改按完整的成交额提示', () => {
    ready(12_000, 45_678.9)
    see(POLL, 13_000, 45_777.9)
    see(POLL, 13_000, 45_777.9)
    expect(alerts).toHaveLength(1)
    expect(alerts[0]!.orders).toBeUndefined()
    expect(alerts[0]!.amountYuan).toBe(99)
  })
})

describe('下单提示：对上商品', () => {
  const rows = (a: number, b: number, c: number): RowInput[] => [
    [1, a],
    [2, b],
    [3, c]
  ]

  it('同一次变化里成交额也涨了的行，填上序号', () => {
    ready(10, 1000, rows(500, 300, 200))
    see(POLL, 12, 1300, rows(500, 400, 400))
    see(POLL, 12, 1300, rows(500, 400, 400))
    expect(alerts).toMatchObject([{ orders: 2, amountYuan: 300, cartIndexes: [2, 3] }])
  })

  it('行和成交额早到一份快照，也对得上', () => {
    ready(10, 1000, rows(500, 300, 200))
    see(POLL, 10, 1100, rows(500, 400, 200))
    see(POLL, 11, 1100, rows(500, 400, 200))
    see(POLL, 11, 1100, rows(500, 400, 200))
    expect(alerts).toMatchObject([{ orders: 1, amountYuan: 100, cartIndexes: [2] }])
  })

  it('行和成交额晚到一点，等一下再提示，不超过 5 秒', () => {
    ready(10, 1000, rows(500, 300, 200))
    see(POLL, 11, 1000, rows(500, 300, 200))
    const since = Date.now()
    see(POLL, 11, 1000, rows(500, 300, 200))
    expect(alerts).toEqual([])
    see(500, 11, 1100, rows(500, 300, 300))
    see(500, 11, 1100, rows(500, 300, 300))
    expect(alerts).toMatchObject([{ orders: 1, amountYuan: 100, cartIndexes: [3] }])
    expect(alerts[0]!.at - since).toBeLessThanOrEqual(5_000)
  })

  it('一直没等到就先提示；补来的金额和行不算到下一单头上', () => {
    ready(10, 1000, rows(500, 300, 200))
    see(POLL, 11, 1000, rows(500, 300, 200))
    const since = Date.now()
    see(POLL, 11, 1000, rows(500, 300, 200))
    wait(POLL)
    expect(alerts).toHaveLength(1)
    expect(alerts[0]!.amountYuan).toBeUndefined()
    expect(alerts[0]!.cartIndexes).toBeUndefined()
    expect(alerts[0]!.at - since).toBeLessThanOrEqual(5_000)
    see(500, 11, 1100, rows(500, 300, 300))
    see(POLL, 12, 1150, rows(550, 300, 300))
    see(POLL, 12, 1150, rows(550, 300, 300))
    expect(alerts[1]).toMatchObject({ orders: 1, amountYuan: 50, cartIndexes: [1] })
  })

  it('上一单的金额和这一单混在一起分不开，就不填金额', () => {
    ready(10, 1000)
    see(POLL, 11, 1000)
    see(POLL, 11, 1000)
    wait(1_500)
    expect(alerts).toHaveLength(1)
    see(500, 12, 1300)
    see(POLL, 12, 1300)
    expect(alerts).toHaveLength(2)
    expect(alerts[1]!.amountYuan).toBeUndefined()
    see(POLL, 13, 1400)
    see(POLL, 13, 1400)
    expect(alerts[2]).toMatchObject({ orders: 1, amountYuan: 100 })
  })

  it('商品行晚了很久才补上：不算到下一单头上，之后照常对', () => {
    ready(10, undefined, rows(500, 300, 200))
    see(POLL, 11, undefined, rows(500, 300, 200))
    for (let i = 0; i < 5; i++) see(POLL, 11, undefined, rows(500, 300, 200))
    see(POLL, 12, undefined, rows(599, 300, 200))
    see(POLL, 12, undefined, rows(599, 300, 200))
    wait(3_000)
    expect(alerts).toHaveLength(2)
    for (const a of alerts) expect(a.cartIndexes).toBeUndefined()
    see(POLL, 12, undefined, rows(599, 300, 299))
    see(POLL, 13, undefined, rows(599, 399, 299))
    see(POLL, 13, undefined, rows(599, 399, 299))
    expect(alerts[2]).toMatchObject({ orders: 1, cartIndexes: [2] })
  })

  it('同时来两单，有一行晚到：不并进下一单', () => {
    ready(10, 1000, rows(500, 300, 200))
    see(POLL, 12, 1198, rows(599, 300, 200))
    see(POLL, 12, 1198, rows(599, 300, 200))
    wait(2_000)
    expect(alerts).toMatchObject([{ orders: 2, cartIndexes: [1] }])
    see(500, 13, 1297, rows(599, 399, 299))
    see(POLL, 13, 1297, rows(599, 399, 299))
    wait(2_000)
    expect(alerts[1]).toMatchObject({ orders: 1, amountYuan: 99 })
    expect(alerts[1]!.cartIndexes).toBeUndefined()
    see(POLL, 14, 1396, rows(698, 399, 299))
    see(POLL, 14, 1396, rows(698, 399, 299))
    expect(alerts[2]).toMatchObject({ orders: 1, cartIndexes: [1] })
  })

  it('同一个商品卖两单只涨一行：金额对得上就不算欠着', () => {
    ready(10, 1000, rows(500, 300, 200))
    see(POLL, 12, 1198, rows(698, 300, 200))
    see(POLL, 12, 1198, rows(698, 300, 200))
    see(POLL, 13, 1297, rows(698, 300, 299))
    see(POLL, 13, 1297, rows(698, 300, 299))
    expect(alerts).toMatchObject([
      { orders: 2, cartIndexes: [1] },
      { orders: 1, cartIndexes: [3] }
    ])
  })

  it('商品表收起过一阵：打开以后两分钟内不填，之后恢复，中间一直在来单也一样', () => {
    ready(10, 1000, rows(500, 300, 200))
    see(POLL, 11, 1099)
    see(POLL, 11, 1099)
    for (let i = 0; i < 4; i++) see(POLL, 11, 1099)
    // 每 10 秒 1 号卖两单，表格都跟得上
    for (let n = 1; n <= 15; n++) for (let i = 0; i < 4; i++) see(POLL, 11 + n * 2, 1099 + n * 198, rows(599 + n * 198, 300, 200))
    expect(alerts).toHaveLength(16)
    expect(alerts[3]!.cartIndexes).toBeUndefined()
    expect(alerts[15]).toMatchObject({ orders: 2, amountYuan: 198, cartIndexes: [1] })
  })

  it('没有成交额时，行数对不齐只管两分钟，不会从此不填', () => {
    ready(10, undefined, rows(500, 300, 200))
    see(POLL, 12, undefined, rows(698, 300, 200))
    see(POLL, 12, undefined, rows(698, 300, 200))
    for (let i = 0; i < 50; i++) see(POLL, 12, undefined, rows(698, 300, 200))
    see(POLL, 13, undefined, rows(698, 300, 299))
    see(POLL, 13, undefined, rows(698, 300, 299))
    expect(alerts[1]).toMatchObject({ orders: 1, cartIndexes: [3] })
  })

  it('一单两个商品：金额正好对得上才两个都填', () => {
    ready(10, 1000, rows(500, 300, 200))
    see(POLL, 11, 1150, rows(600, 350, 200))
    see(POLL, 11, 1150, rows(600, 350, 200))
    expect(alerts[0]).toMatchObject({ orders: 1, cartIndexes: [1, 2] })
    see(POLL, 12, 1250, rows(700, 450, 200))
    see(POLL, 12, 1250, rows(700, 450, 200))
    expect(alerts[1]!.cartIndexes).toBeUndefined()
  })

  it('列没开、行不在、序号换了商品、涨的行太多，都不填', () => {
    const none: Array<[RowInput[], RowInput[]]> = [
      [[[1, undefined]], [[1, undefined]]],
      [[[1, 100]], [[2, 300]]],
      [[[1, 100, '甲']], [[1, 300, '乙']]],
      [rows(1, 1, 1), rows(2, 2, 2)]
    ]
    for (const [before, after] of none) {
      tracker.setConnected(false)
      tracker.setConnected(true)
      alerts = []
      ready(10, 1000, before)
      see(POLL, 11, 1100, after)
      see(POLL, 11, 1100, after)
      wait(2_000)
      expect(alerts).toMatchObject([{ orders: 1, amountYuan: 100 }])
      expect(alerts[0]!.cartIndexes).toBeUndefined()
    }
  })
})

describe('下单提示：状态', () => {
  it('off / noScreen / noData / ready', () => {
    const t = createOrderAlertTracker({ onChange: (s) => states.push(s) })
    expect(t.getState()).toEqual({ status: 'noScreen', recent: [] })
    states.length = 0
    t.setConnected(true)
    t.setLive(T0)
    t.ingest(sample(), 1)
    t.ingest(sample(5, 100), 1)
    t.setEnabled(false)
    t.setEnabled(true)
    t.setConnected(false)
    expect(states).toEqual([
      { status: 'noData', recent: [] },
      { status: 'ready', totalOrders: 5, totalYuan: 100, recent: [] },
      { status: 'off', recent: [] },
      { status: 'noData', recent: [] },
      { status: 'noScreen', recent: [] }
    ])
  })

  it('没有变化不推送；重复设置同样的值也不推送', () => {
    ready(100, 1000)
    for (let i = 0; i < 5; i++) see(POLL, 100, 1000)
    tracker.setConnected(true)
    tracker.setEnabled(true)
    tracker.setLive(T0 - 600_000 + 1_000)
    expect(states).toEqual([])
  })

  it('一份没读到不改状态；5 秒还读不到、或者快照停了 60 秒，如实说读不到', () => {
    ready(100)
    see(POLL)
    see(POLL, 100)
    expect(states).toEqual([])
    see(POLL)
    see(POLL)
    expect(tracker.getState()).toEqual({ status: 'noData', recent: [] })
    see(POLL, 100)
    expect(tracker.getState().status).toBe('ready')
    wait(60_000)
    expect(tracker.getState()).toEqual({ status: 'noData', recent: [] })
    expect(states).toHaveLength(3)
  })

  it('大屏被弹窗挡住时，后面的旧数不算读到', () => {
    ready(100)
    for (let i = 0; i < 3; i++) {
      wait(POLL)
      tracker.ingest({ ...sample(100), blocked: true, blockedReason: 'modal' }, 1)
    }
    expect(tracker.getState().status).toBe('noData')
  })

  it('不可信的快照不报错、不影响结果', () => {
    ready(100, 1000)
    const bad: unknown[] = [
      null,
      undefined,
      'x',
      42,
      [],
      {},
      { overview: 'x', rows: 'x' },
      { overview: { orderCount: NaN, gmvYuan: Infinity }, rows: [null, 1, { cartIndex: -1, gmvYuan: 5 }] },
      { overview: { orderCount: -5, gmvYuan: -1 } },
      { overview: { orderCount: 1e15, gmvYuan: 1e15 } },
      { overview: { orderCount: '200' } }
    ]
    for (const b of bad) {
      wait(300)
      expect(() => tracker.ingest(b, 1)).not.toThrow()
    }
    see(300, 101, 1050)
    see(POLL, 101, 1050)
    expect(alerts).toMatchObject([{ orders: 1, amountYuan: 50 }])
  })

  it('推送出错就地接住，定时器里也不往外抛', () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const t = createOrderAlertTracker({
      onChange: () => {
        throw new Error('窗口没了')
      }
    })
    t.setConnected(true)
    t.setLive(T0)
    for (let i = 0; i < 6; i++) {
      t.ingest(sample(100), 1)
      wait(POLL)
    }
    t.ingest(sample(101), 1)
    expect(() => wait(5_000)).not.toThrow()
    expect(t.getState().recent).toHaveLength(1)
    log.mockRestore()
  })

  it('时钟和定时器可以注入', () => {
    let at = 0
    const jobs: Array<() => void> = []
    const seenStates: OrderAlertState[] = []
    const t = createOrderAlertTracker({
      onChange: (s) => seenStates.push(s),
      timers: { now: () => at, setTimeout: (fn) => jobs.push(fn), clearTimeout: () => undefined }
    })
    t.setConnected(true)
    t.setLive(1)
    t.ingest(sample(5), 1)
    at = 2_500
    t.ingest(sample(5), 1)
    at = 5_000
    t.ingest(sample(6), 1)
    at = 8_000
    jobs.at(-2)!()
    expect(seenStates.at(-1)!.recent).toMatchObject([{ at: 8_000, orders: 1 }])
  })
})
