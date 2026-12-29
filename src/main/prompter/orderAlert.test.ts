import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ORDER_ALERT_KEEP, type OrderAlert } from '@shared/prompterScreen'
import type { ScreenProductRow, ScreenProductSample } from '@shared/productMetrics'
import { createOrderAlertTracker, type OrderAlertTracker } from './orderAlert'
import type { OrderAlertState } from '@shared/prompterScreen'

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
/** 接好、在直播、基准早就定下来了，三样停了 15 秒以上 */
const ready = (orders?: number, yuan?: number, rows?: RowInput[]): void => {
  for (let i = 0; i < 8; i++) see(POLL, orders, yuan, rows)
  states.length = 0
}
/** 同 ready，之前还来过几单，已经看准单数和成交额是一起刷新的 */
const proven = (orders: number, yuan: number, rows?: RowInput[]): void => {
  for (let n = 6; n >= 0; n--) ready(orders - n, yuan - n * 10, rows)
  alerts = []
}
/** 换了一场，基准重新来 */
const newLive = (): void => {
  tracker.setLive(undefined)
  tracker.setLive(T0)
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
    ready(1284, 5000)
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
    expect(alerts).toMatchObject([{ orders: 2 }])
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
    for (let i = 0; i < 8; i++) see(POLL, 58, 3100)
    expect(alerts).toHaveLength(1)
    // 中间按成交额报过一次，算一单
    expect(tracker.getState()).toMatchObject({ missed: { orders: 7 } })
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
    for (let i = 0; i < 8; i++) see(POLL, 1284, 60_222)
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

    newLive()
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

  it('商品行早到一份快照，也对得上', () => {
    ready(10, 1000, rows(500, 300, 200))
    see(POLL, 10, 1000, rows(500, 400, 200))
    see(POLL, 11, 1100, rows(500, 400, 200))
    see(POLL, 11, 1100, rows(500, 400, 200))
    expect(alerts).toMatchObject([{ orders: 1, amountYuan: 100, cartIndexes: [2] }])
  })

  it('单数确认后先提示，商品行晚到就补在原来那条上', () => {
    ready(10, 1000, rows(500, 300, 200))
    const since = Date.now()
    see(500, 11, 1100, rows(500, 300, 200))
    see(POLL, 11, 1100, rows(500, 300, 200))
    expect(alerts).toMatchObject([{ orders: 1, amountYuan: 100 }])
    const first = alerts[0]!
    expect(first.cartIndexes).toBeUndefined()
    see(1_000, 11, 1100, rows(500, 300, 300))
    expect(tracker.getState().recent).toEqual([{ ...first, cartIndexes: [3] }])
    expect(first.at - since).toBeLessThanOrEqual(3_000)
  })

  it('商品行一直没等到就先提示；补来的行不算到下一单头上', () => {
    proven(10, 1000, rows(500, 300, 200))
    see(POLL, 11, 1100, rows(500, 300, 200))
    const since = Date.now()
    see(POLL, 11, 1100, rows(500, 300, 200))
    wait(POLL)
    expect(alerts).toMatchObject([{ orders: 1, amountYuan: 100 }])
    expect(alerts[0]!.cartIndexes).toBeUndefined()
    expect(alerts[0]!.at - since).toBeLessThanOrEqual(5_000)
    see(500, 11, 1100, rows(500, 300, 300))
    see(POLL, 12, 1150, rows(550, 300, 300))
    see(POLL, 12, 1150, rows(550, 300, 300))
    expect(alerts[1]).toMatchObject({ orders: 1, amountYuan: 50, cartIndexes: [1] })
  })

  it('成交额晚到：不等它，也不写，补来的不算到下一单头上', () => {
    ready(10, 1000, rows(500, 300, 200))
    see(POLL, 11, 1000, rows(500, 300, 200))
    see(POLL, 11, 1000, rows(500, 300, 200))
    see(500, 11, 1100, rows(500, 300, 300))
    see(POLL, 12, 1150, rows(550, 300, 300))
    see(POLL, 12, 1150, rows(550, 300, 300))
    wait(5_000)
    expect(total()).toBe(2)
    for (const a of alerts) expect(Object.keys(a)).toEqual(['id', 'at', 'orders'])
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
    for (let i = 0; i < 8; i++) see(POLL, 12, undefined, rows(599, 300, 299))
    see(POLL, 13, undefined, rows(599, 399, 299))
    see(POLL, 13, undefined, rows(599, 399, 299))
    expect(alerts[2]).toMatchObject({ orders: 1, cartIndexes: [2] })
  })

  it('同时来两单，有一行晚到：不并进下一单', () => {
    proven(10, 1000, rows(500, 300, 200))
    see(POLL, 12, 1198, rows(599, 300, 200))
    see(POLL, 12, 1198, rows(599, 300, 200))
    wait(2_000)
    // 只对上了一半，也不写
    expect(alerts).toMatchObject([{ orders: 2, amountYuan: 198 }])
    expect(alerts[0]!.cartIndexes).toBeUndefined()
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
    proven(10, 1000, rows(500, 300, 200))
    see(POLL, 12, 1198, rows(698, 300, 200))
    see(POLL, 12, 1198, rows(698, 300, 200))
    see(POLL, 13, 1297, rows(698, 300, 299))
    see(POLL, 13, 1297, rows(698, 300, 299))
    expect(alerts).toMatchObject([
      { orders: 2, cartIndexes: [1] },
      { orders: 1, cartIndexes: [3] }
    ])
  })

  it('商品表收起过一阵：打开以后先对一次账，对上了才接着填，中间一直在来单也一样', () => {
    proven(10, 1000, rows(500, 300, 200))
    see(POLL, 11, 1099)
    see(POLL, 11, 1099)
    wait(POLL)
    for (let i = 0; i < 4; i++) see(POLL, 11, 1099)
    // 每 10 秒 1 号卖两单，表格都跟得上
    for (let n = 1; n <= 5; n++) for (let i = 0; i < 4; i++) see(POLL, 11 + n * 2, 1099 + n * 198, rows(599 + n * 198, 300, 200))
    expect(alerts).toHaveLength(6)
    expect(alerts[1]!.cartIndexes).toBeUndefined()
    expect(alerts[2]).toMatchObject({ orders: 2, amountYuan: 198, cartIndexes: [1] })
  })

  it('没有成交额时，行数对不齐只管一阵，不会从此不填', () => {
    ready(10, undefined, rows(500, 300, 200))
    see(POLL, 12, undefined, rows(698, 300, 200))
    see(POLL, 12, undefined, rows(698, 300, 200))
    for (let i = 0; i < 8; i++) see(POLL, 12, undefined, rows(698, 300, 200))
    see(POLL, 13, undefined, rows(698, 300, 299))
    see(POLL, 13, undefined, rows(698, 300, 299))
    expect(alerts[1]).toMatchObject({ orders: 1, cartIndexes: [3] })
  })

  it('来了一单却涨了两行：可能是后面的单先算进来了，金额和序号都不写', () => {
    ready(10, 1000, rows(500, 300, 200))
    see(POLL, 11, 1150, rows(600, 350, 200))
    see(POLL, 11, 1150, rows(600, 350, 200))
    wait(POLL)
    expect(alerts).toEqual([{ id: expect.any(String), at: expect.any(Number), orders: 1 }])
  })

  it('列没开、行不在、序号换了商品、涨的行太多，都不填', () => {
    const none: Array<[RowInput[], RowInput[]]> = [
      [[[1, undefined]], [[1, undefined]]],
      [[[1, 100]], [[2, 300]]],
      [[[1, 100, '甲']], [[1, 300, '乙']]],
      [rows(1, 1, 1), rows(2, 2, 2)]
    ]
    for (const [before, after] of none) {
      newLive()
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

describe('下单提示：大屏上的数不是一起刷新的', () => {
  const rows = (a: number, b: number, c: number): RowInput[] => [
    [1, a],
    [2, b],
    [3, c]
  ]

  it('商品表先刷出了下一单的商品：行涨的钱和这一单对不上，不写序号', () => {
    proven(10, 1000, rows(500, 300, 200))
    see(POLL, 11, 1059, rows(500, 300, 259))
    see(POLL, 11, 1059, rows(500, 300, 259))
    see(POLL, 12, 1108, rows(799, 300, 259))
    see(POLL, 12, 1108, rows(799, 300, 259))
    wait(POLL)
    expect(alerts).toMatchObject([
      { orders: 1, amountYuan: 59, cartIndexes: [3] },
      { orders: 1, amountYuan: 49 }
    ])
    expect(alerts[1]!.cartIndexes).toBeUndefined()
  })

  it('成交额总是晚一拍：不把上一单的钱写到这一单头上', () => {
    ready(10, 1000)
    const paid = [99, 199, 69, 39, 59]
    let yuan = 1000
    for (let n = 0; n <= paid.length; n++) {
      // 这一刻的单数是新的，成交额还停在上一单
      const orders = 10 + Math.min(n + 1, paid.length)
      yuan += n > 0 ? paid[n - 1]! : 0
      see(POLL, orders, yuan)
      see(POLL, orders, yuan)
    }
    wait(5_000)
    expect(total()).toBe(5)
    for (const a of alerts) expect(a.amountYuan).toBeUndefined()
  })

  it('接上的时候就在连着来单，成交额和商品行都晚一单：看不出来的时候也不写', () => {
    const sales: Array<[index: number, yuan: number]> = [[1, 99], [2, 199], [3, 69], [4, 39], [1, 59], [2, 129], [3, 99], [4, 49]]
    const gmv = [500, 500, 500, 500]
    let yuan = 5000
    // 单数已经是 100，成交额和商品行还停在第 99 单；每 5 秒来一单
    sales.forEach(([index, price], n) => {
      for (let i = 0; i < 2; i++) see(POLL, 100 + n, yuan, gmv.map((g, k) => [k + 1, g]))
      yuan += price
      gmv[index - 1]! += price
    })
    wait(5_000)
    expect(alerts.length).toBeGreaterThanOrEqual(6)
    for (const a of alerts) expect(Object.keys(a)).toEqual(['id', 'at', 'orders'])
  })

  it('成交额比单数晚出来：第一次读到的可能是滚到一半的数，不当基准', () => {
    ready(206)
    see(POLL, 206, 17_200.5)
    see(POLL, 207, 18_149)
    see(POLL, 207, 18_149)
    expect(alerts).toEqual([{ id: expect.any(String), at: expect.any(Number), orders: 1 }])
  })

  it('成交额刚出来时自己滚，不算和单数各变各的：停住以后来的单照常写金额', () => {
    ready(206)
    see(POLL, 206, 17_200.5)
    ready(206, 18_050)
    for (let n = 1; n <= 4; n++) ready(206 + n, 18_050 + n * 99)
    expect(alerts).toHaveLength(4)
    for (const a of alerts) expect(a).toMatchObject({ orders: 1, amountYuan: 99 })
  })

  it('偶尔一份正好读在滚动的末尾，成交额先到、单数差一点：后面都一起变，很快恢复写金额', () => {
    ready(100, 5000.5)
    see(POLL, 100, 5099.5)
    for (let n = 1; n <= 101; n++) for (let i = 0; i < 4; i++) see(POLL, 100 + n, 5000.5 + n * 99)
    expect(alerts).toHaveLength(101)
    const written = alerts.filter((a) => a.amountYuan !== undefined)
    expect(written.length).toBeGreaterThan(85)
    for (const a of written) expect(a.amountYuan).toBe(99)
  })

  it('早就看准了一起刷新的，偶尔对不齐一次不受影响', () => {
    proven(100, 5000.5)
    for (let n = 1; n <= 6; n++) ready(100 + n, 5000.5 + n * 99)
    see(POLL, 106, 5693.5)
    ready(107, 5693.5)
    ready(108, 5792.5)
    expect(alerts.slice(-2)).toMatchObject([{ amountYuan: 99 }, { amountYuan: 99 }])
  })

  it('快照稀到 10 秒一份的时候看不出是不是一起变的，变过多少次都不算看准', () => {
    for (let n = 0; n <= 10; n++) for (let i = 0; i < 3; i++) see(10_000, 100 + n, 5000 + n * 99)
    alerts = []
    for (let n = 11; n <= 14; n++) for (let i = 0; i < 2; i++) see(POLL, 100 + n, 5000 + n * 99)
    expect(total()).toBe(4)
    // 头一单是停够了才来的，写得出；后面 5 秒一单，没看准就不写
    expect(alerts.map((a) => a.amountYuan)).toEqual([99, undefined, undefined, undefined])
  })

  it('真的各变各的（停了一阵以后单数自己变）：之后一起变十几次也不信', () => {
    proven(100, 5000)
    ready(101, 5000)
    for (let n = 1; n <= 15; n++) ready(101 + n, 5000 + n * 99)
    expect(alerts).toHaveLength(16)
    for (const a of alerts) expect(a.amountYuan).toBeUndefined()
  })

  it('成交额还在滚就到时间了：不写半路上的钱，也不把零头算给下一单', () => {
    ready(100, 1000)
    see(POLL, 101, 1099)
    see(POLL, 101, 1122.91)
    see(POLL, 102, 1168)
    see(POLL, 102, 1168)
    wait(5_000)
    expect(total()).toBe(2)
    for (const a of alerts) expect(a.amountYuan).toBeUndefined()
    for (let i = 0; i < 8; i++) see(POLL, 102, 1168)
    see(POLL, 103, 1207)
    see(POLL, 103, 1207)
    expect(alerts.at(-1)).toMatchObject({ orders: 1, amountYuan: 39 })
  })

  it('成交额自己涨了、停下来单数还没动：后面一起涨的也不敢写，要等三样都停一阵，或者只来一单、正好一行涨了这么多', () => {
    ready(10, 1000, rows(500, 300, 200))
    // 12 号单先算进了成交额
    see(POLL, 11, 1168, rows(500, 399, 200))
    see(POLL, 11, 1168, rows(500, 399, 269))
    see(POLL, 11, 1168, rows(500, 399, 269))
    see(POLL, 13, 1267, rows(599, 399, 269))
    see(POLL, 13, 1267, rows(599, 399, 269))
    wait(5_000)
    expect(total()).toBe(3)
    expect(alerts.at(-1)!.amountYuan).toBeUndefined()
    for (let i = 0; i < 8; i++) see(POLL, 13, 1267, rows(599, 399, 269))
    see(POLL, 14, 1336, rows(599, 399, 338))
    see(POLL, 14, 1336, rows(599, 399, 338))
    expect(alerts.at(-1)).toMatchObject({ orders: 1, amountYuan: 69, cartIndexes: [3] })
  })

  it('没有单数、只能报成交额：等它停住再报，不报滚到一半的钱；一直停不下来，10 秒左右也要报', () => {
    ready(undefined, 3000)
    see(POLL, undefined, 3122.91)
    see(POLL, undefined, 3199)
    expect(alerts).toEqual([])
    see(POLL, undefined, 3199)
    expect(alerts).toMatchObject([{ amountYuan: 199 }])
    for (let i = 1; i <= 8; i++) see(POLL, undefined, 3199 + i * 99)
    expect(alerts).toHaveLength(3)
    expect(alerts[2]!.at - alerts[1]!.at).toBeLessThanOrEqual(12_500)
  })

  it('没有单数、只能报成交额：读到一次以后快照停了，满 10 秒也要报', () => {
    ready(undefined, 3000)
    const since = Date.now()
    see(POLL, undefined, 3099)
    wait(5_000)
    expect(alerts).toEqual([])
    wait(25_000)
    expect(alerts).toMatchObject([{ amountYuan: 99 }])
    expect(alerts[0]!.at - since).toBeLessThanOrEqual(10_000)
  })

  it('一次来了很多单：只写单数', () => {
    ready(100, 5000, rows(500, 300, 200))
    see(POLL, 108, 5800, rows(1300, 300, 200))
    see(POLL, 108, 5800, rows(1300, 300, 200))
    expect(alerts).toEqual([{ id: expect.any(String), at: expect.any(Number), orders: 8 }])
  })
})

describe('下单提示：商品表只看得见一部分', () => {
  const pick = (gmv: Record<number, number>, ...indexes: number[]): RowInput[] => indexes.map((i) => [i, gmv[i]])

  it.each([
    ['有成交额', (yuan: number) => yuan],
    ['没有成交额', () => undefined],
    ['成交额带“万”', () => 18_100]
  ])('往下滚了一阵再滚回来，露出来的行以前就涨过：不算到新来的一单头上（%s）', (_name, yuan) => {
    const gmv = { 1: 500, 2: 400, 5: 300 }
    ready(10, yuan(1000), pick(gmv, 1, 5))
    // 5 号卖了一单，这时看不见它
    see(POLL, 11, yuan(1099), pick(gmv, 1, 2))
    ready(11, yuan(1099), pick(gmv, 1, 2))
    gmv[5] = 399
    // 滚回来，5 号露出来；新的一单是看不见的 7 号
    see(POLL, 12, yuan(1198), pick(gmv, 1, 5))
    see(POLL, 12, yuan(1198), pick(gmv, 1, 5))
    wait(5_000)
    expect(total()).toBe(2)
    for (const a of alerts) expect(a.cartIndexes).toBeUndefined()
  })

  it.each([
    ['有成交额', (yuan: number) => yuan],
    ['成交额带“万”', () => 18_100]
  ])('切到别的页签再切回来，商品行晚一份：不写成切走时卖过的那个（%s）', (_name, yuan) => {
    const gmv = { 1: 500, 2: 400, 3: 300, 4: 200 }
    ready(10, yuan(1000), pick(gmv, 1, 2, 3, 4))
    ready(11, yuan(1099), pick(gmv, 1, 2))
    gmv[3] = 399
    see(POLL, 11, yuan(1099), pick(gmv, 1, 2, 3, 4))
    see(POLL, 12, yuan(1198), pick(gmv, 1, 2, 3, 4))
    see(POLL, 12, yuan(1198), pick(gmv, 1, 2, 3, 4))
    wait(5_000)
    expect(total()).toBe(2)
    for (const a of alerts) expect(a.cartIndexes ?? [1]).toEqual([1])
  })

  it('有的商品一会儿看得见一会儿看不见：不写序号，金额照写；看不见的那几行十分钟没再出现，当成下架了，恢复写', () => {
    const gmv = { 1: 500, 2: 400, 3: 300 }
    proven(10, 1000, pick(gmv, 1, 2, 3))
    ready(11, 1099, pick({ ...gmv, 1: 599 }, 1, 2))
    expect(alerts).toMatchObject([{ orders: 1, amountYuan: 99 }])
    expect(alerts[0]!.cartIndexes).toBeUndefined()
    for (let i = 0; i < 240; i++) see(POLL, 11, 1099, pick({ ...gmv, 1: 599 }, 1, 2))
    ready(12, 1198, pick({ ...gmv, 1: 698 }, 1, 2))
    expect(alerts[1]).toMatchObject({ orders: 1, amountYuan: 99, cartIndexes: [1] })
  })
})

describe('下单提示：断开以后可能漏了几单', () => {
  const missed = (): number | undefined => tracker.getState().missed?.orders

  it.each([40_000, 62_500, 120_000])('快照停了 %s 毫秒，回来多了 20 单：不提示，如实说', (ms) => {
    ready(100)
    see(ms, 120)
    ready(120)
    expect(alerts).toEqual([])
    expect(missed()).toBe(20)
  })

  it.each([16, 24, 48])('连着 %s 份读不到，回来多了 9 单', (n) => {
    ready(100)
    for (let i = 0; i < n; i++) see(POLL)
    ready(109)
    expect(alerts).toEqual([])
    expect(missed()).toBe(9)
  })

  it('大屏标签断开重连、换到新开的标签，都算', () => {
    ready(100)
    tracker.setConnected(false)
    wait(3_000)
    tracker.setConnected(true)
    ready(110)
    expect(missed()).toBe(10)
    for (let i = 0; i < 8; i++) see(POLL, 113, undefined, [], 2)
    expect(missed()).toBe(3)
    expect(alerts).toEqual([])
  })

  it('等着提示的时候断开，那一单也算漏的', () => {
    ready(100)
    see(POLL, 102)
    tracker.setConnected(false)
    tracker.setConnected(true)
    ready(102)
    expect(alerts).toEqual([])
    expect(missed()).toBe(2)
  })

  it('单数读不到时改按成交额盯：报过的不算漏，没报过的算', () => {
    ready(100, 5000)
    for (let i = 0; i < 8; i++) see(POLL, undefined, 5000)
    ready(undefined, 5099)
    expect(alerts).toMatchObject([{ amountYuan: 99 }])
    ready(108, 5500)
    expect(missed()).toBe(7)
  })

  it('没多出来的不算；自己关掉开关的、换了一场的不算', () => {
    ready(100)
    for (const back of [100, 97, 100]) {
      tracker.setConnected(false)
      tracker.setConnected(true)
      ready(back)
    }
    expect(missed()).toBeUndefined()
    tracker.setEnabled(false)
    tracker.setEnabled(true)
    ready(105)
    expect(missed()).toBeUndefined()
    newLive()
    ready(300)
    expect(missed()).toBeUndefined()
    expect(alerts).toEqual([])
  })

  it('重连以后先读到的数偏小、过几秒才跳到原来的数：是没加载完，不提示', () => {
    ready(100)
    tracker.setConnected(false)
    tracker.setConnected(true)
    for (let i = 0; i < 3; i++) see(POLL, 98)
    ready(100)
    expect(alerts).toEqual([])
    see(POLL, 101)
    see(POLL, 101)
    expect(alerts).toMatchObject([{ orders: 1 }])
  })
})

describe('下单提示：来单快的时候', () => {
  it.each([3, 5, 8])('每份快照涨 %s 单，中间断一份：一单不漏，断完 10 秒内接着提示', (by) => {
    ready(1000)
    let n = 1000
    for (let i = 0; i < 6; i++) see(POLL, (n += by))
    n += by
    see(POLL)
    const cut = alerts.length
    const cutAt = Date.now()
    for (let i = 0; i < 12; i++) see(POLL, (n += by))
    see(POLL, n)
    wait(5_000)
    expect(alerts[cut]!.at - cutAt).toBeLessThanOrEqual(10_000)
    expect(total()).toBe(n - 1000)
    expect(tracker.getState()).not.toHaveProperty('missed')
  })

  it('平时没单，断一份以后多了 7 单：分不清是来单还是读错了，不提示，但如实说可能漏了几单；换场清掉', () => {
    ready(100)
    see(POLL)
    for (let i = 0; i < 8; i++) see(POLL, 107)
    expect(alerts).toEqual([])
    expect(tracker.getState()).toMatchObject({ status: 'ready', totalOrders: 107, missed: { at: expect.any(Number), orders: 7 } })
    expect(states.at(-1)).toHaveProperty('missed')
    see(POLL, 108)
    see(POLL, 108)
    expect(alerts).toMatchObject([{ orders: 1 }])
    tracker.setLive(Date.now())
    expect(tracker.getState()).not.toHaveProperty('missed')
  })

  it('读不到超过 5 秒再回来：中间来的单也算进可能漏了的；没来单、只是掉下去又恢复的不算', () => {
    ready(100)
    for (let i = 0; i < 4; i++) see(POLL)
    for (let i = 0; i < 4; i++) see(POLL, 100)
    for (let i = 0; i < 8; i++) see(POLL, 94)
    for (let i = 0; i < 8; i++) see(POLL, 100)
    expect(tracker.getState()).not.toHaveProperty('missed')
    for (let i = 0; i < 4; i++) see(POLL)
    for (let i = 0; i < 4; i++) see(POLL, 104)
    expect(alerts).toEqual([])
    expect(tracker.getState()).toMatchObject({ missed: { orders: 4 } })
  })

  it('快照 10 秒才来一份、每份涨 6 单：头几份只当基准，后面都提示', () => {
    ready(100)
    let n = 100
    for (let i = 0; i < 20; i++) see(10_000, (n += 6))
    wait(5_000)
    expect(total()).toBeGreaterThanOrEqual(100)
    expect(total() + (tracker.getState() as { missed?: { orders: number } }).missed!.orders).toBeGreaterThanOrEqual(114)
  })

  it('2.5 秒一份的快照连着两份都在涨：从大屏上涨了算起，5 秒内提示', () => {
    ready(100)
    const unchanged = Date.now()
    see(POLL, 101)
    see(POLL, 102)
    expect(alerts).toMatchObject([{ orders: 2 }])
    expect(alerts[0]!.at - unchanged).toBeLessThanOrEqual(5_000)
  })

  it('读到涨了以后有一份没读到，也不多等', () => {
    ready(100)
    const unchanged = Date.now()
    see(POLL, 101)
    see(POLL)
    expect(alerts).toMatchObject([{ orders: 1 }])
    expect(alerts[0]!.at - unchanged).toBeLessThanOrEqual(5_000)
  })
})

describe('商品屏不刷新时，用百应原页核对成交链接', () => {
  const cart = (sold: number, gmvYuan: number, pageRowId = '乙') => [
    { cartIndex: 1, title: '正在讲解', explaining: true, sold: 5, gmvYuan: 500 },
    { cartIndex: 2, title: '另一款', pageRowId, explaining: false, sold, gmvYuan }
  ]
  const visible = (sold: number, yuan: number) => cart(sold, yuan).map((r) => ({ ...r, cartIndex: r.cartIndex + 34 }))
  const screen = (n: number, yuan: number) => {
    wait(500)
    tracker.ingest(sample(n, yuan, [[1, 599]]), 1, { rowsStale: true })
  }
  beforeEach(() => {
    tracker.noteCart(cart(5, 500))
    for (let i = 0; i < 40; i++) screen(10, 1000)
  })

  it('售出与金额都涨了，大屏确认后提示实际成交的 2 号，忽略讲解和大屏旧行', () => {
    tracker.noteCart(cart(7, 599))
    screen(10, 1000)
    expect(alerts).toEqual([])
    screen(11, 1099)
    screen(11, 1099)
    expect(alerts).toMatchObject([{ orders: 1, amountYuan: 99, cartIndexes: [2] }])
  })

  it('百应成交晚到，大盘复核后才在原提示上补号，时间不变', () => {
    screen(11, 1099)
    screen(11, 1099)
    expect(alerts).toMatchObject([{ orders: 1, amountYuan: 99 }])
    const first = alerts[0]!
    expect(first.cartIndexes).toBeUndefined()
    tracker.noteCart(cart(6, 599))
    tracker.noteCart(cart(6, 599))
    expect(tracker.getState().recent).toEqual([first])
    screen(11, 1099)
    expect(tracker.getState().recent).toEqual([{ ...first, cartIndexes: [2] }])
  })

  it.each([false, true])('视野外的 37 号先成交，下一单同价的 36 号先涨，不能补给上一单（多读一帧 %s）', (repeat) => {
    tracker.noteCart(visible(3, 200))
    for (let i = 0; i < 40; i++) screen(10, 1000)
    screen(11, 1099)
    screen(11, 1099)
    const first = alerts[0]!
    expect(first.cartIndexes).toBeUndefined()
    tracker.noteCart(visible(4, 299))
    if (repeat) screen(11, 1099)
    expect(tracker.getState().recent).toEqual([first])
    screen(12, 1198)
    screen(12, 1198)
    wait(2000)
    expect(total()).toBe(2)
    expect(tracker.getState().recent[1]).toEqual(first)
  })

  it.each([
    ['虚拟列表只画了前两号', 500, { cartPartial: true }],
    ['估计总数多于可见行', 500, { cartTotalEstimate: 37 }],
    ['可见行总额与大盘不符', 200, {}]
  ] as const)('%s，大盘先涨一帧后百应才涨，不认作同一单', (_name, yuan, coverage) => {
    tracker.noteCart(cart(5, yuan), coverage)
    for (let i = 0; i < 40; i++) screen(10, 1000)
    screen(11, 1099)
    tracker.noteCart(cart(6, yuan + 99), coverage)
    screen(11, 1099)
    screen(11, 1099)
    expect(tracker.getState().recent).toMatchObject([{ orders: 1, amountYuan: 99 }])
    expect(tracker.getState().recent[0]!.cartIndexes).toBeUndefined()
  })

  it.each([
    ['只看到第 35、36 号', visible, {}],
    ['虚拟列表只画了前两号', cart, { cartPartial: true, cartTotalEstimate: 37 }]
  ] as const)('%s，即使可见行金额碰巧等于大盘，也不补号', (_name, rows, coverage) => {
    tracker.noteCart(rows(5, 500), coverage)
    for (let i = 0; i < 40; i++) screen(10, 1000)
    screen(11, 1099)
    screen(11, 1099)
    const first = alerts[0]!
    expect(first.cartIndexes).toBeUndefined()
    tracker.noteCart(rows(6, 599), coverage)
    screen(11, 1099)
    expect(tracker.getState().recent).toEqual([first])
  })

  it.each([
    ['单数缺失且金额先涨', sample(undefined, 1198)],
    ['单数回落', sample(10, 1099)],
    ['金额变化', sample(11, 1198)],
    ['金额缺失', sample(11)],
    ['大屏被挡', { ...sample(11, 1099), blocked: true }]
  ] as const)('%s，恢复后也不能再给原提示补号', (_name, interrupted) => {
    screen(11, 1099)
    screen(11, 1099)
    const first = alerts[0]!
    expect(first.cartIndexes).toBeUndefined()
    wait(500)
    tracker.ingest(interrupted, 1, { rowsStale: true })
    tracker.noteCart(cart(6, 599))
    screen(11, 1099)
    expect(tracker.getState().recent).toEqual([first])
  })

  it('虚拟列表只画了 35、36 号，核对这两行的增量，不拿它们的累计额当全场', () => {
    tracker.noteCart(visible(3, 200))
    for (let i = 0; i < 40; i++) screen(10, 1000)
    tracker.noteCart(visible(4, 299))
    screen(11, 1099)
    screen(11, 1099)
    expect(alerts).toMatchObject([{ orders: 1, cartIndexes: [36] }])
  })

  it('列表滚走再滚回来，视野外的旧变化不能算到这一单', () => {
    tracker.noteCart(cart(5, 500).slice(1))
    tracker.noteCart(cart(6, 599))
    screen(11, 1099)
    screen(11, 1099)
    expect(alerts).toHaveLength(1)
    expect(alerts[0]!.cartIndexes).toBeUndefined()
  })

  it('接连两次来单，单数、金额、百应售出同步且增量相符，两次都带链接', () => {
    tracker.noteCart(cart(6, 599))
    screen(11, 1099)
    for (let i = 0; i < 6; i++) screen(11, 1099)
    tracker.noteCart(cart(7, 698))
    screen(12, 1198)
    screen(12, 1198)
    expect(alerts).toMatchObject([{ orders: 1, cartIndexes: [2] }, { orders: 1, cartIndexes: [2] }])
  })

  it('原页很早就涨过的同金额，不能补给后来的一单', () => {
    tracker.noteCart(cart(6, 599))
    for (let i = 0; i < 14; i++) screen(10, 1000)
    screen(11, 1099)
    screen(11, 1099)
    expect(alerts).toHaveLength(1)
    expect(alerts[0]!.cartIndexes).toBeUndefined()
  })

  it('售出件数少于新增单数，即使金额相同也不写链接', () => {
    tracker.noteCart(cart(6, 599))
    screen(12, 1099)
    screen(12, 1099)
    expect(alerts).toHaveLength(1)
    expect(alerts[0]!.cartIndexes).toBeUndefined()
  })

  it.each([
    ['只涨了金额', cart(5, 599)],
    ['金额对不上', cart(6, 598)],
    ['同号换品', cart(6, 599, '丙')],
    ['有行看不到', cart(6, 599).slice(1)],
    ['离开原页', undefined]
  ] as const)('%s，不猜链接号', (_name, rows) => {
    tracker.noteCart(rows)
    screen(11, 1099)
    screen(11, 1099)
    expect(alerts).toHaveLength(1)
    expect(alerts[0]!.cartIndexes).toBeUndefined()
  })

  it('换场或断开后，不能把补来的商品认到上一条', () => {
    screen(11, 1099)
    screen(11, 1099)
    tracker.setConnected(false)
    tracker.noteCart(cart(6, 599))
    expect(tracker.getState().recent[0]!.cartIndexes).toBeUndefined()
    tracker.newRoom()
    expect(tracker.getState().recent).toEqual([])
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
      { status: 'ready', totalOrders: 5, totalYuan: 100, recent: [] },
      { status: 'off', recent: [] },
      { status: 'noScreen', recent: [] }
    ])
  })

  it('刚接上、重新接上的 45 秒里不说读不到（大屏先停在“商品”）；读到过以后再读不到，照旧 5 秒就说', () => {
    const t = createOrderAlertTracker({ onChange: () => {} })
    t.setLive(T0)
    for (let i = 0; i < 2; i++) {
      t.setConnected(false)
      t.setConnected(true)
      wait(44_000)
      expect(t.getState().status).toBe('noScreen')
      wait(1_000)
      expect(t.getState().status).toBe('noData')
    }
    t.setConnected(false)
    t.setConnected(true)
    t.ingest(sample(5), 1)
    expect(t.getState().status).toBe('ready')
    for (let i = 0; i < 3; i++) {
      wait(POLL)
      t.ingest(sample(), 1)
    }
    expect(t.getState().status).toBe('noData')
  })

  it('大屏换到另一场：上一场报到过的数不带过来，新一场追上时照样提示，也不说漏了', () => {
    ready(32)
    tracker.newRoom()
    tracker.setConnected(false)
    tracker.setConnected(true)
    ready(1)
    for (let n = 2; n <= 35; n++) for (let i = 0; i < 4; i++) see(POLL, n)
    expect(total()).toBe(34)
    expect(tracker.getState()).not.toHaveProperty('missed')
  })

  it('商品行是上次停在“商品”时留下的：几号不写', () => {
    const rows = (a: number, b: number): RowInput[] => [[1, a], [2, b]]
    const see2 = (n: number, r: RowInput[]): void => {
      wait(POLL)
      tracker.ingest(sample(n, n * 199, r), 1, { rowsStale: true })
    }
    for (let i = 0; i < 12; i++) see2(100, rows(0, 0))
    // 101 单是 1 号买的，页面上的旧行要到下次切屏才更新
    for (let i = 0; i < 12; i++) see2(101, rows(0, 0))
    for (let i = 0; i < 12; i++) see2(102, rows(199, 0))
    expect(total()).toBe(2)
    expect(alerts.filter((a) => a.cartIndexes)).toEqual([])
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
