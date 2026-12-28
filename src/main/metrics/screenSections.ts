/**
 * 大屏收在后台时在“数据”和“商品”两屏之间轮换，并决定每份快照怎么喂给商品榜和下单提示（RD-0082）。
 *
 * 页面只刷新当前这一屏：停在“商品”时成交数不动，停在“数据”时商品不动，所以两样都要就得轮着看。
 * 切屏只改网址锚点，不点击。现在在哪一屏一律看网址的真实锚点，运营自己切的也算。
 */
import type { ScreenOverviewMetrics, ScreenProductSample, ScreenSection, ScreenTabInfo } from '@shared/productMetrics'

export const SECTION_PLAN = {
  /** 刚落到大屏先停在“商品”，读到商品或者等满这么久才开始轮换，让提词屏最快有榜 */
  firstProductMs: 15_000,
  productMs: 5_000,
  dataMs: 25_000,
  /** 不用盯下单时平时停在“商品”，隔 overviewEveryMs 去“数据”看 overviewMs */
  overviewEveryMs: 60_000,
  overviewMs: 6_000,
  /** 切屏后读到空的，用多久以内的上一份顶上；离开那一屏超过这么久，留在页面上的旧数也不再当真 */
  holdMs: 45_000
}

/** 锚点没切动时，隔这么久再切一次 */
const RETRY_MS = 5_000
/** 切回“数据”后页面先清成“-”，再从小往上滚到真实的数，这么久以内变小的不当真 */
const ROLL_MS = 5_000

export interface ScreenNeeds {
  products: boolean
  orders: boolean
  overview: boolean
}

export interface ScreenSections {
  /** 每秒一次 */
  tick(info: ScreenTabInfo, live: boolean): void
  /** metrics 给商品榜；orders 不在就是这份不喂下单提示。sample 要先清洗过 */
  observe(sample: ScreenProductSample, section: ScreenSection | 'other'): { metrics: ScreenProductSample; orders?: { resumed: boolean } }
  /** 断开、整页重载、换场 */
  reset(): void
}

const OVERVIEW_KEYS = ['onlineCount', 'productClicks', 'orderCount', 'gmvYuan'] as const satisfies ReadonlyArray<keyof ScreenOverviewMetrics>

/** 下单提示盯的那两个数；都没读到是 undefined */
const readOrders = (s: ScreenProductSample): ScreenOverviewMetrics | undefined =>
  !s.blocked && (s.overview?.orderCount !== undefined || s.overview?.gmvYuan !== undefined) ? s.overview : undefined
/** 读到单数时只看单数：滚动途中成交额常常先超过旧值，单数还是比原来小的中间数 */
const grown = (from: ScreenOverviewMetrics | undefined, to: ScreenOverviewMetrics): boolean =>
  to.orderCount !== undefined ? to.orderCount > (from?.orderCount ?? Infinity) : (to.gmvYuan ?? 0) > (from?.gmvYuan ?? Infinity)

export function createScreenSections(deps: { now?: () => number; needs(): ScreenNeeds; goto(section: ScreenSection): boolean }): ScreenSections {
  // 只在这里面比先后，用不受系统校时影响的钟：时间往回拨时不会干等
  const now = deps.now ?? (() => performance.now())

  let current: ScreenSection | 'other' | undefined
  let since = 0
  let switchedAt: number | undefined
  let asked: { section: ScreenSection; at: number } | undefined

  /** 载入完、真的停在“商品”上的时间。没载入完切不动，不能算进开头那 15 秒 */
  let firstSince: number | undefined
  /** 开头那次“商品”看完了，可以轮换 */
  let started = false
  let dataVisited = false

  let table: (Pick<ScreenProductSample, 'tab' | 'columns' | 'rows'> & { at: number }) | undefined
  const numbers = new Map<keyof ScreenOverviewMetrics, { value: number; at: number }>()

  let lastOrders: ScreenOverviewMetrics | undefined
  /** 读到过成交数以后离开了“数据” */
  let away = false

  const reset = (): void => {
    current = switchedAt = asked = firstSince = table = lastOrders = undefined
    started = dataVisited = away = false
    numbers.clear()
  }

  const notice = (section: ScreenSection | 'other'): void => {
    if (section === current) return
    if (current !== undefined) switchedAt = now()
    current = section
    since = asked?.section === section ? asked.at : now()
    asked = undefined
  }

  const choose = (section: ScreenSection | 'other', loaded: boolean, at: number): ScreenSection | undefined => {
    const { products, orders, overview } = deps.needs()
    if (!products) return orders || overview ? 'data' : undefined
    if (section === 'product' && loaded) firstSince ??= at
    if (firstSince !== undefined && at - firstSince >= SECTION_PLAN.firstProductMs) started = true
    if (!started || !(orders || overview)) return 'product'
    if (section === 'data') dataVisited = true
    const rotate = orders || !dataVisited
    const stay = section === 'data' ? (orders ? SECTION_PLAN.dataMs : SECTION_PLAN.overviewMs) : rotate ? SECTION_PLAN.productMs : SECTION_PLAN.overviewEveryMs
    if (section !== 'other' && at - since < stay) return section
    return section === 'data' ? 'product' : 'data'
  }

  /**
   * 切屏前后页面会空一下，拿刚才读到的顶上，免得提词屏一闪。没切过屏的空就是真的空。
   * 离开一屏以后，旧的行和数还留在页面上、不再更新：过了时限就当没有，不然会一直当成刚读到的。
   * 没切过屏的（商家版、两屏一起更新的旧页面）原样给。
   */
  const hold = (sample: ScreenProductSample, section: ScreenSection | 'other', at: number): ScreenProductSample => {
    if (sample.blocked) return sample
    const switched = switchedAt !== undefined
    const holding = switched && at - switchedAt! <= SECTION_PLAN.holdMs
    const out = { ...sample }

    // 第一次读到的商品不管停在哪一屏都是新的：切走以后才载入完
    if (sample.rows.length > 0 && (!switched || section === 'product' || !table)) table = { at, tab: sample.tab, columns: sample.columns, rows: sample.rows }
    else if (sample.productsLocked) table = undefined
    else if (switched && (!table || at - table.at > SECTION_PLAN.holdMs)) out.rows = []
    else if (holding && table && sample.rows.length === 0) {
      Object.assign(out, { tab: table.tab, columns: table.columns, rows: table.rows })
      delete out.explicitlyEmpty
    }

    // 不盯下单时大盘本来就隔一分钟才看一次
    const keepMs = SECTION_PLAN.holdMs + (deps.needs().orders ? 0 : SECTION_PLAN.overviewEveryMs)
    const own = !switched || section === 'data'
    const overview: ScreenOverviewMetrics = {}
    for (const key of OVERVIEW_KEYS) {
      const value = sample.overview?.[key]
      const old = numbers.get(key)
      const rolling = switched && key !== 'onlineCount' && old !== undefined && value !== undefined && value < old.value && (!own || at - since < ROLL_MS)
      if (value !== undefined && !rolling) numbers.set(key, { value, at: own || !old ? at : old.at })
      const kept = numbers.get(key)
      if (kept && at - kept.at <= keepMs && (value !== undefined || holding)) overview[key] = kept.value
    }
    if (Object.keys(overview).length > 0) out.overview = overview
    else delete out.overview
    return out
  }

  return {
    reset,
    tick(info, live) {
      if (!info.open || info.stage !== 'landed' || info.failed) return reset()
      if (!info.section) return
      notice(info.section)
      // 前台是运营自己在看，不切
      if (!live || !info.background) return
      const at = now()
      const next = choose(info.section, info.loadedAt !== undefined, at)
      if (!next || next === info.section || (asked?.section === next && at - asked.at < RETRY_MS)) return
      if (deps.goto(next)) asked = { section: next, at }
    },
    observe(sample, section) {
      notice(section)
      const at = now()
      const metrics = hold(sample, section, at)
      if (section === 'product' && sample.rows.length > 0) started = true

      const read = readOrders(sample)
      if (section !== 'data') {
        lastOrders = read ?? lastOrders
        away = lastOrders !== undefined
        return { metrics }
      }
      // 刚切回来：没读到的、还没清掉的旧数、滚动途中的小数都先不喂，不然会当成断过、或者拿小数当基准
      if (away && (!read || (at - since < ROLL_MS && !grown(lastOrders, read)))) return { metrics }
      const resumed = away
      away = false
      lastOrders = read ?? lastOrders
      return { metrics, orders: { resumed } }
    }
  }
}
