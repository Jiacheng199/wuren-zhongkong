/**
 * 新来的几单一共多少钱、是几号商品（RD-0089）。纯逻辑，给 orderAlert.ts 用。
 *
 * 大屏上的单数、成交额、商品行不一定同时刷新：成交额晚一拍，写出来的就是上一单的钱；商品行晚一拍，就是别人的序号。
 * 所以记着“对齐的一刻”：几单的时候，成交额、商品行说的也正好是这几单。上一条提示和这一条提示都对齐，
 * 中间差的钱和行才是这几单的；差一头就不写。宁可不写，也不写错。
 *
 * 都停了 CALM_MS，就是对齐了。没停那么久的，要先看出单数和成交额是一起刷新的，之后它俩停住才算：
 * 从停住的地方一起变，记一次；各变各的，扣回去。刚接上的时候什么都没看出来，不能先当成一起刷新的。
 * 商品行可以晚一点，拿它涨的钱去对成交额涨的钱，正好相等才算跟上。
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
  /** 从上一条提示到 count，多少钱、哪几个商品；对不上的不给。waiting = 商品行还没跟上，再等等可能对得上 */
  match(from: number, count: number): { yuan?: number; cartIndexes?: number[]; waiting: boolean }
  /** 刚按最近读到的数报过 */
  reported(): void
}

/** 停了这么久，说的就是同一批单了：最慢 10 秒刷一次，再加上错开和轮询 */
const CALM_MS = 15_000
/** 成交额偶尔一份没读到，等下一份；超过这么久就当没有成交额 */
const NO_YUAN_MS = 5_000

/** 单数和成交额从停住的地方一起变过这么多次，才当成一起刷新的；多对上的最多再攒一倍 */
const NEED = 6
/** 快照 2.5 秒一份，隔这么久以内是紧挨着的两份。隔得更久的看不出是不是一起变的 */
const NEXT_MS = 4_000
/** 成交额先变、紧挨着单数才变：可能只是正好读在滚动的末尾，扣一份；不是那样的，就是真的各变各的，要再对上几十次才信 */
const SLIP = NEED
const APART = 10 * NEED
/** 一直每隔十来秒一单、停不够 CALM_MS 的：连着 SPARSE_RUN 次都是隔了这么久才来一单，也算从停住的地方变的 */
const SPARSE_MS = 8_000
const SPARSE_RUN = 3
/** 还没看准时，一下子来的单比这多就不当场认：来单快，刷新差半秒也会多算、少算一单 */
const FEW = 3
/** 这么久以内见过的商品行现在看不见，说明商品表只露出一部分：卖的可能是看不见的那一行，不写序号 */
const HIDDEN_MS = 10 * 60_000

/** 对齐的一刻：盯的数是 count 时，成交额、商品行说的也是这同一批单 */
interface Mark {
  count: number
  yuan?: number
  rows: Rows
}
const NONE: Mark = { count: NaN, rows: new Map() }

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
  /** 单数或者成交额上次变的时间；商品行上次变的时间 */
  let movedAt = 0
  let soldAt = 0
  /** 单数和成交额从停住的地方一起变过几次；各变各的就扣 */
  let together = 0
  /** 成交额读到以后停住过没有：页面刚加载出来时它自己会滚，不算和单数各变各的 */
  let settled = false
  /** 成交额刚刚自己变了，单数没动 */
  let ahead = false
  /** 连着几次都是隔了 SPARSE_MS 以上才来一单 */
  let sparse = 0
  /** 最近一次变就是从停住的地方一起变的，之后没再动 */
  let jumped = false
  const seenAt = new Map<number, number>()
  let hidden = false
  let money = NONE
  let goods = NONE
  /** 上一条提示时的 */
  let told = { money, goods }

  /** 有一个没读到、或者拿不准就是 NaN，跟什么都对不上 */
  const grew = (from: number | undefined, to: number | undefined): number => (exact(from) && exact(to) ? cents(to - from) : NaN)

  return {
    start(r) {
      if (r.count !== last?.count || r.yuan !== last.yuan) movedAt = r.at
      if (!last || rowChanges(last.rows, r.rows).length > 0) soldAt = r.at
      last = r
      settled = ahead = jumped = false
      money = r.at - movedAt >= CALM_MS ? r : NONE
      goods = r.at - soldAt >= CALM_MS ? money : NONE
      told = { money, goods }
    },

    see(r, reported) {
      const was = last!
      if (r.yuan === undefined && was.yuan !== undefined && r.at - was.at < NO_YUAN_MS) return
      const rows = r.rows.size > 0 ? r.rows : was.rows
      for (const index of r.rows.keys()) seenAt.set(index, r.at)
      hidden = [...seenAt].some(([index, at]) => !rows.has(index) && r.at - at < HIDDEN_MS)
      last = { ...r, rows }

      const quiet = r.at - movedAt
      const added = r.count - was.count
      const paid = r.yuan !== was.yuan
      if (added !== 0 || paid) {
        jumped = false
        movedAt = r.at
      }
      if (rowChanges(was.rows, rows).length > 0) soldAt = r.at
      // 大屏上没有单数，盯的就是成交额
      const byYuan = r.count === r.yuan
      if (!byYuan && exact(was.yuan) && exact(r.yuan)) {
        if (added !== 0) sparse = added === 1 && quiet >= SPARSE_MS ? sparse + 1 : 0
        if (!paid && (added !== 0 || ahead)) together = Math.max(together - (added !== 0 && quiet < NEXT_MS ? SLIP : APART), -APART)
        else if (added !== 0 && (quiet >= CALM_MS || sparse >= SPARSE_RUN)) {
          if (r.at - was.at < NEXT_MS) together = Math.min(together + 1, 2 * NEED)
          jumped = together >= 0 && added <= FEW
        }
      }
      ahead = paid && added === 0 && settled
      settled = r.yuan !== undefined && (settled || !paid)

      const mark = { count: r.count, yuan: r.yuan, rows }
      if (r.at - movedAt >= CALM_MS) {
        money = mark
        // 商品表收起来的时候不算：手里的行是旧的
        if (r.rows.size > 0 && r.at - soldAt >= CALM_MS) goods = mark
      } else if (added === 0 && !paid && (byYuan || jumped || together >= NEED)) {
        // 涨的行比单还多，加起来又正好是涨的钱：把后面的单也算进来了
        const rose = goods.count === money.count ? rowChanges(goods.rows, rows) : []
        if (rose.length <= r.count - money.count || total(rose) !== grew(money.yuan, r.yuan)) money = mark
      }
      // 商品行：从上次对齐起，各行涨的加起来正好是成交额涨的，就是跟上了
      if (money.count === r.count && goods.count !== r.count && total(rowChanges(goods.rows, rows)) === grew(goods.yuan, money.yuan)) goods = { ...mark, yuan: money.yuan }
      if (reported) told = { money, goods }
    },

    match(from, count) {
      const paid = told.money.count === from && money.count === count ? grew(told.money.yuan, money.yuan) : NaN
      const known = !hidden && told.goods.count === from
      const rows = known ? rowChanges(told.goods.rows, goods.count === count ? goods.rows : last!.rows) : []
      // 没有准的成交额可对账：只来了一单、只涨了一行才写
      const listed = goods.count === count || (!exact(last!.yuan) && count - from === 1 && rows.length === 1 && rows[0]!.by > 0)
      return {
        ...(paid > 0 ? { yuan: paid } : {}),
        ...(listed && rows.length > 0 ? { cartIndexes: rows.map((r) => r.index) } : {}),
        waiting: known && told.goods.rows.size > 0 && !listed
      }
    },

    reported() {
      told = { money, goods }
    }
  }
}
