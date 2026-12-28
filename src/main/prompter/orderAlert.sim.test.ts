/**
 * 下单提示的随机模拟：假大屏知道每一单真实的时间、金额、商品，按真实的读取节奏交快照，再拿提示逐条核对。
 * 真实大屏的单数、成交额、商品行是不是一起刷新、数字滚不滚动、商品表画不画得全都没有核实过，所以各种情况都跑一遍。随机种子固定。
 */
import { beforeAll, describe, expect, it } from 'vitest'
import type { OrderAlert } from '@shared/prompterScreen'
import { createOrderAlertTracker } from './orderAlert'
import type { OrderAlertState } from '@shared/prompterScreen'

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
  /** 商品表里一次看得见几行，0 = 没有成交额这一列；不到 8 行的每 40 秒换一批 */
  rows: number
  /** 商品都是一个价 */
  flat?: boolean
  /** 成交额写成“1.81万” */
  wan?: boolean
  /** 平均每 3 分钟刷新一次页面：2～20 秒没有数、或者是 0，再从 0 滚到真实的数；成交额再晚这么久才出来 */
  reload?: number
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

  // 四成的单是同一个热卖的商品，一成的单买两件。接上之前一分钟就在来单
  const before = 60_000
  const orders: Array<{ at: number; yuan: number; index: number }> = []
  const hot = Math.floor(rnd() * PRICES.length)
  for (let at = -before; ; ) {
    at += (-Math.log(1 - rnd()) * 60_000) / s.perMinute
    if (at >= end) break
    const index = rnd() < 0.4 ? hot : Math.floor(rnd() * PRICES.length)
    orders.push({ at, index: index + 1, yuan: (s.flat ? 99 : PRICES[index]!) * (rnd() < 0.1 ? 2 : 1) })
  }
  const money = [START.yuan]
  for (const o of orders) money.push(cents(money.at(-1)! + o.yuan))

  /** 三个数各在什么时候显示到第几单 */
  const period = s.period * 1_000
  const phase = rnd() * period - before
  const ticks = Math.ceil((end - phase) / period)
  const wobble = Array.from({ length: 4 }, () => Array.from({ length: ticks }, () => rnd() * 200))
  const steps = [0, 1, 2].map((c) => {
    const list = [{ at: phase - period, count: 0 }]
    let count = 0
    for (let k = 0; k < ticks; k++) {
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
  for (const at of steps[0]!.flatMap((st) => Array.from({ length: s.roll / 20 + 1 }, (_, i) => st.at + i * 20)).sort((a, b) => a - b)) while (visibleAt.length < eye(at)) visibleAt.push(at)
  const reloads: Array<{ from: number; to: number; zero: boolean }> = []
  if (s.reload !== undefined) for (let t = 60_000 + rnd() * 180_000; t < end; t += 30_000 + rnd() * 300_000) reloads.push({ from: t, to: t + 2_000 + rnd() * 18_000, zero: rnd() < 0.5 })

  let now = 0
  const jobs: Array<{ at: number; fn: () => void }> = []
  const clearTimeout = (job: unknown): void => {
    const i = jobs.indexOf(job as (typeof jobs)[number])
    if (i >= 0) jobs.splice(i, 1)
  }

  let read = 0
  let first: number | undefined
  let reported = 0
  /** 有一份没读到的时间：前后 10 秒里的单不算延迟，刚接上的 20 秒也不算 */
  let brokenAt = 10_000
  let lastId: string | undefined
  let lastMissed: OrderAlertState['missed']
  const check = (a: OrderAlert): void => {
    const to = read - START.orders
    const from = to - a.orders!
    report.alerts++
    if (from < reported) report.extra += reported - from
    else report.missed += from - reported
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

  const sold = PRICES.map(() => 500)
  let soldTo = 0
  let rowStep = 0
  const views = Array.from({ length: Math.ceil(end / 40_000) }, () => PRICES.map((_, i) => ({ i, by: rnd() })).sort((a, b) => a.by - b.by).slice(0, s.rows).map((v) => v.i).sort())
  const rowsNow = (): Array<{ cartIndex: number; title: string; gmvYuan: number }> => {
    while (steps[2]![rowStep + 1] && steps[2]![rowStep + 1]!.at <= now) rowStep++
    for (; soldTo < steps[2]![rowStep]!.count; soldTo++) sold[orders[soldTo]!.index - 1]! += orders[soldTo]!.yuan
    return views[Math.floor(now / 40_000)]!.map((i) => ({ cartIndex: i + 1, title: `商品${i + 1}`, gmvYuan: cents(sold[i]!) }))
  }
  const send = (): void => {
    let o: number | undefined = shownOrders(now)
    let y: number | undefined = shownYuan(now)
    let rows = rowsNow()
    const late = s.reload ?? 0
    const out = reloads.find((r) => now >= r.from && now < r.to + late + 1_500)
    if (out) {
      const loading = (value: number, from: number, round: (n: number) => number): number | undefined =>
        now < from ? (out.zero ? 0 : undefined) : now >= from + 1_500 ? value : round(value * (1 - (1 - (now - from) / 1_500) ** 3))
      o = loading(o, out.to, Math.floor)
      y = loading(y, out.to + late, cents)
      if (now < out.to + late) rows = []
    }
    const kind = rnd() < BAD ? Math.floor(rnd() * 6) : -1
    if (kind === 0 || kind === 1) o = undefined
    if (kind === 0 || kind === 2) y = undefined
    if (kind === 3 || kind === 4) o = 0
    if (kind === 3) y = 0
    if (kind === 5) rows = []
    if (y && s.wan) y = Math.round(y / 100) * 100
    if (out || kind >= 0) brokenAt = Math.max(brokenAt, now)
    if (o && (!out || o > read)) read = o
    if (o && first === undefined) first = reported = o - START.orders
    tracker.ingest({ at: now, tab: 'cart', columns: {}, rows, overview: { onlineCount: 300, orderCount: o, gmvYuan: y } }, 1)
  }

  const changes = s.busy
    ? []
    : steps
        .flatMap((list, c) => (c === 2 && !s.rows ? [] : list.map((st) => ({ at: st.at, until: st.at + (c === 2 ? 0 : s.roll) }))))
        .filter((c) => c.at > 0)
        .sort((a, b) => a.at - b.at)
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
  const all = visibleAt.filter((t) => t < end - 10_000).length
  report.orders = all - first!
  report.missed += Math.max(0, all - reported)
  return report
}

/** 各种刷新周期、滚不滚动、页面动不动、来单快慢、有没有商品行，每种跑一场 */
function run(cases: Array<Partial<Screen>>, minutes: number, rates = [3, 6, 20], tables = [PRICES.length, 0]): Report {
  const all = { ...NONE }
  let seed = 1
  for (const c of cases)
    for (const period of [3, 5, 10])
      for (const roll of [0, 1_000])
        for (const busy of [false, true])
          for (const perMinute of rates)
            for (const rows of tables) {
              const r = simulate({ mode: 'own', lag: [0, 0, 0], period, roll, busy, perMinute, rows, ...c }, seed++, minutes)
              for (const k of Object.keys(all) as Array<keyof Report>) all[k] += r[k]
            }
  return all
}
const HOURS = 60
const APART: Array<Screen['lag']> = [[0, 500, 500], [0, 1_000, 1_000], [0, 2_500, 500], [1_500, 0, 3_000], [0, 5_000, 5_000], [4_000, 0, 0], 'random']

/** 行尾写的是现在跑出来的数，括号里是换 8 组随机种子跑出来的范围 */
describe('下单提示：随机模拟', () => {
  let same: Report
  let long: Report
  let apart: Report
  let apartLong: Report
  let part: Report
  let reload: Report
  beforeAll(() => {
    // 单数和成交额一起刷新；商品行一起，或者晚 2.5 秒
    same = run([{}, { lag: [0, 0, 2_500] }, { mode: 'late', lag: [0, 0, 2_500] }], 20)
    long = run([{}], 4 * HOURS, [6, 20], [PRICES.length])
    apart = run(APART.flatMap((lag) => (['own', 'late'] as const).map((mode) => ({ mode, lag }))), 20, [3, 20])
    // 错开得少、停在一个固定的间隔上，轮询几个小时都碰不到，最难看出来
    apartLong = run([{ lag: [0, 500, 500] }, { lag: [0, 1_000, 1_000] }], 4 * HOURS, [6, 20], [PRICES.length])
    part = run([{ flat: true }, { flat: true, lag: [0, 0, 2_500] }, { flat: true, wan: true, lag: [0, 0, 2_500] }], HOURS, [6], [4])
    reload = run([{ reload: 0 }, { reload: 3_000 }], 20)
  }, 120_000)

  it('单数从不多报', () => {
    expect([same, long, apart, apartLong, part, reload].map((r) => r.extra)).toEqual([0, 0, 0, 0, 0, 0])
  })

  it('大屏读得到的时候，从屏上涨了算起都在 5 秒内提示', () => {
    const all = [same, long, apart, apartLong, part]
    expect(all.reduce((n, r) => n + r.timed, 0)).toBeGreaterThan(350_000)
    expect(all.map((r) => r.slow)).toEqual([0, 0, 0, 0, 0])
  })

  it('漏掉的不到 0.5%，都在刚接上、刚断过的时候，播得越久占得越少', () => {
    expect(same.missed / same.orders).toBeLessThan(0.005) // 0.32%（0.23%～0.40%）
    expect(apart.missed / apart.orders).toBeLessThan(0.005) // 0.32%（0.30%～0.35%）
    expect(long.missed / long.orders).toBeLessThan(0.001) // 0.05%（0.03%～0.07%）
  })

  it('大屏老在刷新：刷新时来的单不提示，九成以上如实说可能漏了几单', () => {
    expect(reload.missed / reload.orders).toBeLessThan(0.08) // 7.1%（6.3%～7.1%）
    expect(reload.admitted / reload.missed).toBeGreaterThan(0.9) // 96%（94%～97%）
  })

  it('单数和成交额一起刷新的大屏：写出来的金额、序号全对', () => {
    for (const r of [same, long, part, reload]) expect([r.wrongAmounts, r.wrongLists]).toEqual([0, 0])
  })

  it('一起刷新的大屏要先看准：头 20 分钟三成左右的提示写得出金额，播 4 小时算下来六成上下', () => {
    expect(same.amounts / same.alerts).toBeGreaterThan(0.28) // 33%（30%～35%）
    expect(long.amounts / long.alerts).toBeGreaterThan(0.5) // 69%（55%～70%）
  })

  it('错开刷新的大屏：绝大多数不写，写出来的金额错不到 2%、序号错不到 0.5%', () => {
    expect(apart.wrongAmounts / apart.amounts).toBeLessThan(0.02) // 0.45%（0.20%～1.0%）
    expect(apart.wrongLists / apart.listed).toBeLessThan(0.005) // 8 组都是 0
  })

  it('只错开半秒一秒、几个小时都不好看出来的：每 192 小时写错的金额不超过三十条', () => {
    expect(apartLong.wrongAmounts).toBeLessThan(30) // 3（0～23）
    expect(apartLong.wrongLists).toBeLessThan(15) // 0（0～12）
  })

  it('商品表只露出一半：不写序号，金额照写', () => {
    expect(part.listed / part.alerts).toBeLessThan(0.002)
    expect(part.amounts / part.alerts).toBeGreaterThan(0.4) // 51%（46%～51%），其中三分之一场次的成交额带“万”，写不了
  })
})
