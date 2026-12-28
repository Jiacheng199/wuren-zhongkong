/**
 * 下单提示的随机模拟：假大屏知道每一单真实的时间、金额、商品，按真实的读取节奏交快照，再拿提示逐条核对。
 * 真实大屏的单数、成交额、商品行是不是一起刷新、数字滚不滚动没有核实过，所以各种情况都跑一遍。随机种子固定。
 */
import { beforeAll, describe, expect, it } from 'vitest'
import type { OrderAlert } from '@shared/prompterScreen'
import { createOrderAlertTracker, type OrderAlertTrackerState } from './orderAlert'

interface Screen {
  /** 几秒刷新一次 */
  period: number
  /** own = 三个数各刷各的，刷到的是当时的数；late = 数是同一刻取的，显示出来有先有后 */
  mode: 'own' | 'late'
  /** 单数、成交额、商品行各错开几毫秒；random = 每次都不一样，0～5 秒 */
  lag: [orders: number, yuan: number, rows: number] | 'random'
  /** 数字滚动多久 */
  roll: number
  /** 页面一直在变，只剩 2.5 秒一份的快照；不然变动停下 0.4 秒后多来一份 */
  busy: boolean
  perMinute: number
  /** 商品表里有没有成交额 */
  rows: boolean
  /** 平均每 3 分钟刷新一次页面：2～20 秒没有数、或者是 0，再从 0 滚到真实的数 */
  reload?: boolean
}
const NONE = { orders: 0, missed: 0, extra: 0, admitted: 0, timed: 0, slow: 0, alerts: 0, amounts: 0, wrongAmounts: 0, listed: 0, wrongLists: 0 }
type Report = typeof NONE

/** 2% 的快照读不到、或者读成 0 */
const BAD = 0.02
const PRICES = [99, 199, 69, 39.9, 59, 129, 99, 299]
const START = { orders: 206, yuan: 18_050.4 }
const cents = (n: number): number => Math.round(n * 100) / 100

const random = (seed: number) => (): number => {
  seed = (seed + 0x6d2b79f5) | 0
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed)
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
  return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32
}

function simulate(s: Screen, seed: number, minutes: number): Report {
  const rnd = random(seed)
  const end = minutes * 60_000
  const report = { ...NONE }

  // 四成的单是同一个热卖的商品，一成的单买两件
  const orders: Array<{ at: number; yuan: number; index: number }> = []
  const hot = Math.floor(rnd() * PRICES.length)
  for (let at = 0; ; ) {
    at += (-Math.log(1 - rnd()) * 60_000) / s.perMinute
    if (at >= end) break
    const index = rnd() < 0.4 ? hot : Math.floor(rnd() * PRICES.length)
    orders.push({ at, index: index + 1, yuan: PRICES[index]! * (rnd() < 0.1 ? 2 : 1) })
  }
  const money = [START.yuan]
  for (const o of orders) money.push(cents(money.at(-1)! + o.yuan))

  /** 三个数各在什么时候显示到第几单 */
  const period = s.period * 1_000
  const phase = rnd() * period
  const wobble = Array.from({ length: 4 }, () => Array.from({ length: Math.ceil(end / period) + 1 }, () => rnd() * 200))
  const steps = [0, 1, 2].map((c) => {
    const list = [{ at: -period, count: 0 }]
    let count = 0
    for (let k = 0; k * period < end; k++) {
      const asked = phase + k * period + wobble[3]![k]!
      // 错开得一样的数是同一个请求拿的，永远同时出来
      const lag = s.lag === 'random' ? rnd() * 5_000 : s.lag[c]! + wobble[s.lag.indexOf(s.lag[c]!)]![k]!
      const at = Math.max(asked + lag, list.at(-1)!.at + 1)
      while (count < orders.length && orders[count]!.at <= (s.mode === 'late' ? asked : at)) count++
      if (count !== list.at(-1)!.count) list.push({ at, count })
    }
    return list
  })
  /** 屏上现在的数，越滚越慢 */
  const screen = (c: 0 | 1, value: (count: number) => number, round: (n: number) => number): ((at: number) => number) => {
    let i = 0
    let from = value(0)
    const part = (at: number): number => {
      const step = steps[c]![i]!
      const x = s.roll === 0 ? 1 : Math.min(1, (at - step.at) / s.roll)
      return x >= 1 ? value(step.count) : from + (value(step.count) - from) * (1 - (1 - x) ** 3)
    }
    return (at) => {
      for (let next = steps[c]![i + 1]; next && next.at <= at; next = steps[c]![i + 1]) {
        from = part(next.at)
        i++
      }
      const v = part(at)
      return v === value(steps[c]![i]!.count) ? v : round(v)
    }
  }
  const shownOrders = screen(0, (n) => START.orders + n, Math.floor)
  const shownYuan = screen(1, (n) => money[n]!, cents)
  /** 每一单在屏上露出来的时刻 */
  const visibleAt: number[] = []
  const eye = screen(0, (n) => n, Math.floor)
  for (const at of steps[0]!.flatMap((st) => Array.from({ length: s.roll / 20 + 1 }, (_, i) => st.at + i * 20)).sort((a, b) => a - b))
    if (at >= 0) while (visibleAt.length < eye(at)) visibleAt.push(at)
  const reloads: Array<{ from: number; to: number; zero: boolean }> = []
  if (s.reload) for (let t = 60_000 + rnd() * 180_000; t < end; t += 30_000 + rnd() * 300_000) reloads.push({ from: t, to: t + 2_000 + rnd() * 18_000, zero: rnd() < 0.5 })

  let now = 0
  const jobs: Array<{ at: number; fn: () => void }> = []
  const clearTimeout = (job: unknown): void => {
    const i = jobs.indexOf(job as (typeof jobs)[number])
    if (i >= 0) jobs.splice(i, 1)
  }

  let read = 0
  let reported: number | undefined
  /** 有一份没读到的时间：前后 10 秒里的单不算延迟，刚接上的 20 秒也不算 */
  let brokenAt = 10_000
  let lastId: string | undefined
  let lastMissed: OrderAlertTrackerState['missed']
  const check = (a: OrderAlert): void => {
    const to = read - START.orders
    const from = to - a.orders!
    report.alerts++
    if (from < reported!) report.extra += reported! - from
    else report.missed += from - reported!
    reported = to
    for (let i = from; i < to; i++) {
      if (brokenAt >= visibleAt[i]! - 10_000) continue
      report.timed++
      if (now - visibleAt[i]! > 5_000) report.slow++
    }
    const real = orders.slice(from, to)
    if (a.amountYuan !== undefined) {
      report.amounts++
      if (a.amountYuan !== cents(real.reduce((n, o) => n + o.yuan, 0))) report.wrongAmounts++
    }
    if (a.cartIndexes) {
      report.listed++
      if ([...new Set(real.map((o) => o.index))].sort().join() !== a.cartIndexes.join()) report.wrongLists++
    }
  }
  const tracker = createOrderAlertTracker({
    timers: {
      now: () => now,
      setTimeout: (fn, ms) => {
        const job = { at: now + ms, fn }
        jobs.push(job)
        return job
      },
      clearTimeout
    },
    onChange: ({ recent, missed }) => {
      if (recent[0] && recent[0].id !== lastId) check(recent[0])
      lastId = recent[0]?.id
      if (missed && missed !== lastMissed) report.admitted += missed.orders
      lastMissed = missed
    }
  })
  tracker.setConnected(true)
  tracker.setLive(1)

  const send = (): void => {
    let o: number | undefined = shownOrders(now)
    let y: number | undefined = shownYuan(now)
    const out = reloads.find((r) => now >= r.from && now < r.to + 1_500)
    if (out) {
      const part = 1 - (1 - (now - out.to) / 1_500) ** 3
      const blank = out.zero ? 0 : undefined
      o = now < out.to ? blank : Math.floor(o * part)
      y = now < out.to ? blank : cents(y * part)
    }
    const kind = rnd() < BAD ? Math.floor(rnd() * 6) : -1
    if (kind === 0 || kind === 1) o = undefined
    if (kind === 0 || kind === 2) y = undefined
    if (kind === 3 || kind === 4) o = 0
    if (kind === 3) y = 0
    if (out || kind >= 0) brokenAt = Math.max(brokenAt, now)
    if (o && (!out || o > read)) read = o
    if (o) reported ??= o - START.orders
    const count = steps[2]!.filter((st) => st.at <= now).at(-1)!.count
    const sold = PRICES.map(() => 500)
    for (const r of orders.slice(0, count)) sold[r.index - 1]! += r.yuan
    const rows = s.rows && !out && kind !== 5 ? sold.map((gmvYuan, i) => ({ cartIndex: i + 1, title: `商品${i + 1}`, gmvYuan })) : []
    tracker.ingest({ at: now, tab: 'cart', columns: {}, rows, overview: { onlineCount: 300, orderCount: o, gmvYuan: y } }, 1)
  }

  const changes = s.busy ? [] : steps.flatMap((list, c) => (c === 2 && !s.rows ? [] : list.slice(1).map((st) => ({ at: st.at, until: st.at + (c === 2 ? 0 : s.roll) })))).sort((a, b) => a.at - b.at)
  let poll = rnd() * 2_500
  let change = 0
  let calmAt = Infinity
  for (;;) {
    const job = jobs.reduce<(typeof jobs)[number] | undefined>((a, b) => (a && a.at <= b.at ? a : b), undefined)
    now = Math.min(poll, changes[change]?.at ?? Infinity, calmAt, job?.at ?? Infinity)
    if (now >= end) break
    if (now === changes[change]?.at) {
      calmAt = Math.max(calmAt === Infinity ? 0 : calmAt, changes[change]!.until + 400)
      change++
    } else if (now === calmAt) {
      calmAt = Infinity
      send()
    } else if (now === job?.at) {
      clearTimeout(job)
      job.fn()
    } else {
      poll += 2_500
      send()
    }
  }
  report.orders = visibleAt.filter((t) => t < end - 10_000).length
  report.missed += Math.max(0, report.orders - reported!)
  return report
}

/** 每种错开的办法，配上各种刷新周期、滚不滚动、页面动不动、来单快慢、有没有商品行 */
function run(lags: Array<Pick<Screen, 'mode' | 'lag'>>, more: Partial<Screen> = {}): Report {
  const all = { ...NONE }
  let seed = 1
  for (const lag of lags)
    for (const period of [3, 5, 10])
      for (const roll of [0, 1_000])
        for (const busy of [false, true])
          for (const perMinute of [3, 6, 20])
            for (const rows of [true, false]) {
              const r = simulate({ ...lag, period, roll, busy, perMinute, rows, ...more }, seed++, 20)
              for (const k of Object.keys(all) as Array<keyof Report>) all[k] += r[k]
            }
  return all
}
const APART: Array<Screen['lag']> = [[0, 1_000, 1_000], [0, 2_500, 500], [1_500, 0, 3_000], [0, 5_000, 5_000], [4_000, 0, 0], 'random']

/** 行尾写的是现在跑出来的数，括号里是换 8 组随机种子跑出来的范围 */
describe('下单提示：随机模拟', () => {
  let same: Report
  let apart: Report
  let reload: Report
  beforeAll(() => {
    // 单数和成交额一起刷新；商品行一起，或者晚 2.5 秒
    same = run([{ mode: 'own', lag: [0, 0, 0] }, { mode: 'own', lag: [0, 0, 2_500] }, { mode: 'late', lag: [0, 0, 2_500] }])
    apart = run((['own', 'late'] as const).flatMap((mode) => APART.map((lag) => ({ mode, lag }))))
    reload = run([{ mode: 'own', lag: [0, 0, 0] }], { reload: true })
  }, 120_000)

  it('单数从不多报', () => {
    expect([same.extra, apart.extra, reload.extra]).toEqual([0, 0, 0])
  })

  it('大屏读得到的时候，从屏上涨了算起都在 5 秒内提示', () => {
    expect(same.timed + apart.timed).toBeGreaterThan(170_000)
    expect([same.slow, apart.slow]).toEqual([0, 0])
  })

  it('漏掉的不到 0.3%，都在刚接上、刚断过的时候', () => {
    expect(same.missed / same.orders).toBeLessThan(0.003) // 0.18%（0.12%～0.24%）
    expect(apart.missed / apart.orders).toBeLessThan(0.003) // 0.12%（0.10%～0.14%）
  })

  it('大屏老在刷新：刷新时来的单不提示，九成以上如实说可能漏了几单', () => {
    expect(reload.missed / reload.orders).toBeLessThan(0.08) // 7.2%（6.0%～7.2%）
    expect(reload.admitted / reload.missed).toBeGreaterThan(0.9) // 95%（95%～99%）
    expect([reload.wrongAmounts, reload.wrongLists]).toEqual([0, 0])
  })

  it('单数和成交额一起刷新的大屏：写出来的金额、序号全对，六成以上的提示写得出金额', () => {
    expect([same.wrongAmounts, same.wrongLists]).toEqual([0, 0])
    expect(same.amounts / same.alerts).toBeGreaterThan(0.6) // 66%（64%～67%）
  })

  // 剩下的错都在还没看出它们错开的时候，来单快的更多：每分钟 6 单以内错 0.5% 左右
  it('错开刷新的大屏：大多不写，写出来的金额错不到 2%、序号错不到 0.5%', () => {
    expect(apart.amounts).toBeGreaterThan(8_000) // 87991 条提示里写了 8780 条左右
    expect(apart.wrongAmounts / apart.amounts).toBeLessThan(0.02) // 0.72%（0.72%～1.55%）
    expect(apart.wrongLists / apart.listed).toBeLessThan(0.005) // 0.10%（0.03%～0.29%）
  })
})
