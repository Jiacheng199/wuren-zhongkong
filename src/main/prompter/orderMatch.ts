/**
 * 新来的几单一共多少钱、是几号商品（RD-0089）。纯逻辑，给 orderAlert.ts 用。
 *
 * 大屏上的单数、成交额、商品行不一定同时刷新：成交额晚一拍，写出来的就是上一单的钱；商品行晚一拍，就是别人的序号。
 * 所以记着“对齐的一刻”：几单的时候，成交额、商品行说的也正好是这几单。上一条提示和这一条提示都对齐，
 * 中间差的钱和行才是这几单的；差一头就不写。宁可不写，也不写错。
 */

/** 商品行的累计成交额，按序号；标题用来确认还是同一个商品 */
export type Rows = ReadonlyMap<number, { title: string; yuan: number }>

export interface MatchReading {
  at: number
  /** 盯的数：累计单数；大屏上没有单数时就是成交额 */
  count: number
  yuan?: number
  rows: Rows
}

export interface OrderMatcher {
  /** 重新取基准。看出来过的“是不是一起刷新”留着 */
  start(r: MatchReading): void
  /** 又读到一份。reported = 现在这个数已经报过了 */
  see(r: MatchReading, reported: boolean): void
  /** 从上一条提示到 count，多少钱、哪几个商品；对不上的不给。waiting = 再等等可能对得上 */
  match(from: number, count: number): { yuan?: number; cartIndexes?: number[]; waiting: boolean }
  /** 刚按最近读到的数报过 */
  reported(): void
}

/** 三样都停了这么久，说的就是同一批单了：最慢 10 秒刷一次，再加上错开和轮询 */
const CALM_MS = 15_000
/** 成交额偶尔一份没读到，等下一份；超过这么久就当没有成交额 */
const NO_YUAN_MS = 5_000
/** 单数和成交额先当成一起刷新的；看到过它们各变各的，这么久以内都不当 */
const APART_MS = 30 * 60_000

/** 一次来的单比这多，说明来单很快，刷新只差半秒也会多算、少算一单，看不出来：金额和序号都不写 */
const FEW = 3

/** 对齐的一刻：盯的数是 count 时，成交额、商品行说的也是这同一批单 */
interface Mark {
  count: number
  yuan?: number
  rows: Rows
  /** 三样都停够了才定的 */
  calm?: boolean
}
const NONE: Mark = { count: NaN, rows: new Map() }

/** 大屏上没有单数，盯的就是成交额 */
const byYuan = (r: MatchReading): boolean => r.count === r.yuan

const cents = (n: number): number => Math.round(n * 100) / 100

/** 商品行各涨了多少；变小的也算上，对账时才会对不上 */
const rowChanges = (from: Rows, to: Rows): Array<{ index: number; by: number }> =>
  [...to]
    .flatMap(([index, row]) => {
      const was = from.get(index)
      return was && was.title === row.title && row.yuan !== was.yuan ? [{ index, by: cents(row.yuan - was.yuan) }] : []
    })
    .sort((a, b) => a.index - b.index)
const total = (rows: Array<{ by: number }>): number => cents(rows.reduce((n, r) => n + r.by, 0))

/** exact：这个成交额是完整的数，不是四舍五入成“万”的 */
export function createOrderMatcher(exact: (yuan: number | undefined) => yuan is number): OrderMatcher {
  let last: MatchReading | undefined
  /** 三样里有一个变了的时间 */
  let movedAt = 0
  /** 看到单数和成交额各变各的时间 */
  let apartAt = -Infinity
  /** 对齐以后成交额涨过几次；early = 都是单数还没动的时候涨的 */
  let paidTimes = 0
  let early = true
  let money = NONE
  let goods = NONE
  /** 上一条提示时的 */
  let told = { money, goods }

  /** 有一个没读到、或者拿不准就是 NaN，跟什么都对不上 */
  const grew = (from: number | undefined, to: number | undefined): number => (exact(from) && exact(to) ? cents(to - from) : NaN)
  const align = (mark: Mark): void => {
    money = mark
    paidTimes = 0
    early = true
  }

  return {
    start(r) {
      // 正在变的不算对齐：可能滚到一半，也可能是后面的单先到了
      const paying = last?.yuan !== undefined && r.yuan !== last.yuan
      const selling = last !== undefined && rowChanges(last.rows, r.rows).length > 0
      last = r
      movedAt = r.at
      align(paying ? NONE : { count: r.count, yuan: r.yuan, rows: r.rows })
      goods = selling ? NONE : money
      told = { money, goods }
    },

    see(r, reported) {
      const was = last!
      if (r.yuan === undefined && was.yuan !== undefined && r.at - was.at < NO_YUAN_MS) return
      const rows = new Map([...was.rows, ...r.rows])
      last = { ...r, rows }
      const counted = r.count !== was.count
      const paid = r.yuan !== was.yuan
      const still = !counted && !paid
      if (counted || paid || rowChanges(was.rows, rows).length > 0) movedAt = r.at
      if (paid) paidTimes++
      if (paid && (counted || r.count !== money.count)) early = false
      // 单数自己变了；或者对齐以后成交额自己变了，停下来单数还没动
      if (exact(r.yuan) && !paid && (counted || (money.count === r.count && paidTimes > 0))) {
        // 头一次发现：之前当成一起刷新的，对齐得不对
        if (r.at - apartAt >= APART_MS && !money.calm) money = NONE
        apartAt = r.at
      }
      const together = r.at - apartAt >= APART_MS

      const mark = { count: r.count, yuan: r.yuan, rows }
      if (r.at - movedAt >= CALM_MS) {
        align({ ...mark, calm: true })
        // 商品表收起来的时候不算：手里的行是旧的
        if (r.rows.size > 0) goods = money
      } else if (money.count === r.count) {
        if (money.yuan === undefined) money = mark
      } else {
        const count = r.count - money.count
        const by = grew(money.yuan, r.yuan)
        const rose = goods.count === money.count ? rowChanges(goods.rows, rows) : []
        const audited = rose.length > 0 && total(rose) === by
        // 不是一起刷新的，只认两种：来了一单，正好一行涨了这么多；来了一单，成交额在它前面涨的（多不出后面的单）
        const single = !counted && count === 1 && paidTimes === 1 && ((audited && rose.length === 1) || (still && early && by > 0))
        // 一起刷新的，停住了就是跟上了。涨的行比单还多，是把后面的单也算进来了
        const settled = still && (byYuan(r) || (together && !(audited && rose.length > count)))
        if (single || settled) align(mark)
      }
      // 商品行：从上次对齐起，各行涨的加起来正好是成交额涨的，就是跟上了
      if (money.count === r.count && goods.count !== r.count && total(rowChanges(goods.rows, rows)) === grew(goods.yuan, money.yuan)) goods = { ...mark, yuan: money.yuan }
      if (reported) told = { money, goods }
    },

    match(from, count) {
      if (count - from > FEW && !byYuan(last!)) return { waiting: false }
      const paid = told.money.count === from && money.count === count ? grew(told.money.yuan, money.yuan) : NaN
      const known = told.goods.count === from
      const rows = known ? rowChanges(told.goods.rows, goods.count === count ? goods.rows : last!.rows) : []
      // 没有准的成交额可对账：只来了一单、只涨了一行才写
      const listed = goods.count === count || (!exact(last!.yuan) && count - from === 1 && rows.length === 1 && rows[0]!.by > 0)
      return {
        ...(paid > 0 ? { yuan: paid } : {}),
        ...(listed && rows.length > 0 ? { cartIndexes: rows.map((r) => r.index) } : {}),
        waiting: (known && told.goods.rows.size > 0 && !listed) || (told.money.count === from && money.count !== count && last!.at - apartAt >= APART_MS && exact(last!.yuan))
      }
    },

    reported() {
      told = { money, goods }
    }
  }
}
