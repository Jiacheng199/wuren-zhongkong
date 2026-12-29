/**
 * 下单提示（RD-0089）：盯直播大屏的累计成交数，涨了就提示。纯逻辑，不依赖 electron。
 *
 * - 优先盯累计成交单数，提示里顺带写成交额涨了多少；大屏上没有单数时才按成交额盯。
 *   两个都没有准确的数（都带“万”）就没法盯，状态如实给 noData。
 * - 接上以后先等数字停住再当基准：刚打开、刚刷新的页面会自己从 0 或小的数滚到真实的数，那不是来单。
 * - 看到变化先复读，还是这个数就提示，商品行晚到只补链接。数字一直在变，最多等到 MAX_WAIT_MS。
 * - 读数变小、或一下子涨得离谱，先当没读到：页面重新加载会先显示 0；单数还是“-”的时候，读取会认到旁边别的数字。
 *   一直这样才认，认的时候只重新取基准，不提示。宁可少提示一次，不误报。
 * - 不管断了多久、换了哪个大屏标签，同一场里重新取基准时，比报到过的多出来几单，就在 missed 里如实说可能漏了几单。
 * - 新来的几单多少钱、是几号商品，见 orderMatch.ts：对得上才写。
 */
import type { CartItem } from '@shared/adapter'
import { DEFAULT_PROMPTER_SCREEN, ORDER_ALERT_KEEP, type OrderAlert, type OrderAlertState } from '@shared/prompterScreen'
import { realTimers, type Timers } from '../media/controller'
import { sanitizeScreenSample } from '../metrics/productMetrics'
import { cartSales, createOrderMatcher, paidLinks, sameProducts, type CartCoverage, type Rows } from './orderMatch'

export interface OrderAlertTracker {
  getState(): OrderAlertState
  setEnabled(enabled: boolean): void
  /** 大屏标签接上 / 断开 */
  setConnected(connected: boolean): void
  /** 百应原页售出和成交金额，只用来核对链接，不单独触发提示 */
  noteCart(cart: readonly CartItem[] | undefined, coverage?: CartCoverage): void
  /**
   * 一帧大屏快照（来自页面，按不可信数据校验）。sourceId 是哪个大屏标签，换了标签要重新取基准。
   * resumed：大屏刚从“商品”切回“数据”后第一份读到数的，中间没读不算断过。
   * rowsStale：页面上的商品行是上次停在“商品”时留下的旧数，不能拿来对这几单是几号
   */
  ingest(sample: unknown, sourceId: number, opts?: { resumed?: boolean; rowsStale?: boolean }): void
  /** 大屏换到另一场了（场次号变了）：上一场报到过的数不能带过来 */
  newRoom(): void
  /** 开播时间变了（换了一场、下播） */
  setLive(liveStartedAt: number | undefined): void
}

type Key = 'orders' | 'yuan'
const KEYS = ['orders', 'yuan'] as const

/** 这么久没读到数：不再拿旧数比，重新取基准 */
const LOST_MS = 60_000
/** 大屏刚接上时先停在“商品”，十几秒后才轮到“数据”：这么久还没读到过，才说读不到 */
const FIRST_READ_MS = 45_000
/** 偶尔一份没读到不改状态，免得界面一闪一闪；读不到超过这么久，再读到时重新取基准 */
const NO_DATA_GRACE_MS = 5_000
/** 开播时间差这么多才算换了一场（同一场里会有几秒的修正） */
const NEW_SESSION_MS = 3 * 60_000

/** 基准要停住不动这么久才算定了：刚打开的页面会自己从小滚到真实的数 */
const BASE_STILL_MS = 2_000
/** 第一份快照就有数、也没动过：页面早就加载好了，隔一下再读到一样就行 */
const BASE_QUICK_MS = 300
/** 一直在来单、数字停不下来：从第一次读到（0 不算）起过了这么久，加载时的滚动早该完了 */
const BASE_MAX_MS = 8_000
/** 0 单可能只是还没加载出来：别的数都出来了，它还停在 0 这么久才当真；看不出页面加载好了没有时要更久 */
const ZERO_ALIVE_MS = 10_000
const ZERO_MS = 30_000

/** 基准刚定、刚从读不到恢复的 10 秒里，或者从 0 开始涨，一步涨得多更像是页面在加载，用 SMALL_STEP 卡；来单快时按 FLOW_MS 放宽 */
const GUARD_MS = 10_000
/** 两次读到之间隔了这么久，也算断过 */
const GAP_MS = 6_000
const SMALL_STEP: Record<Key, number> = { orders: 5, yuan: 2_000 }
/** 平时一步最多涨这么多，或者原来的一半，取大的 */
const BIG_STEP: Record<Key, number> = { orders: 100, yuan: 50_000 }
/** 变小、涨得离谱，要持续这么久才认 */
const LOW_RESET_MS = 15_000
const HIGH_RESET_MS = 5_000
/** 单数一直读不到、或者带“万”没法盯，成交额是准的：过这么久改按成交额盯 */
const SWITCH_MS = 15_000

/** 两条提示至少隔这么久，中间来的单并进下一条；再等就超过 5 秒的除外 */
const MIN_INTERVAL_MS = 3_000
/** 只读到过一次的变化：快照停了，等这么久就按读到的提示 */
const QUIET_MS = 3_000
/** 从最后一次读到旧的数算起，最多等到这时候：2.5 秒一份的快照，读到第二次就得提示了，才能不超过 5 秒 */
const MAX_WAIT_MS = 4_800
/** 没有单数、只能报成交额时，等它停住再报，免得报出滚到一半的钱；一直停不下来（连着来单）最多等这么久 */
const YUAN_WAIT_MS = 10_000
/** SMALL_STEP 卡着的时候，最近这么久来的单多，就放宽到它的两倍：不然来单高峰里断一份，后面的都不敢认 */
const FLOW_MS = 30_000
/** 开着好几个大屏标签时，新开的这个停了这么久才换回旧的，免得来回换、一直在取基准 */
const SOURCE_IDLE_MS = 10_000

interface Reading {
  at: number
  /** 没读到、或者读数可疑时是 undefined */
  orders?: number
  yuan?: number
  /** 别的数已经加载出来了 */
  alive: boolean
  rows: Rows
  odd: Partial<Record<Key, boolean>>
}

interface Track {
  key: Key
  /** 基准定下来了没有。没定之前只跟着读数走，不提示 */
  based: boolean
  stillSince: number
  movingSince: number
  aliveSince?: number
  guardUntil?: number
  /** 上一次读到 key 的时间；拿不准的（带“万”）不算进 sureAt */
  readAt: number
  sureAt: number
  /** 从哪份快照起读不到 key */
  lostAt?: number
  /** 已经报过的数（刚接上时是基准），和最后一次读到它的时间 */
  good: number
  goodAt: number
  odd: Partial<Record<Key, { since: number; high: boolean }>>
  /** 涨了还没提示的。reads = 看到变化以后来过几份快照；still = 连着两次读到的都是它 */
  pending?: { value: number; since: number; readAt: number; reads: number; still: boolean }
  /** 已经报过的那一笔，商品行还没跟上 */
  before?: Rows
  /** 最近来的单（按成交额盯时是金额） */
  flow: Array<{ at: number; by: number }>
  /** 上一次认下来的成交额，用来看新读到的可不可疑 */
  yuan?: number
}

const cents = (n: number): number => Math.round(n * 100) / 100

export function createOrderAlertTracker(options: { onChange(state: OrderAlertState): void; now?: () => number; timers?: Timers }): OrderAlertTracker {
  const timers = options.timers ?? realTimers
  const now = options.now ?? timers.now

  let enabled = DEFAULT_PROMPTER_SCREEN.orderAlert.enabled
  let connected = false
  let live: number | undefined
  let recent: OrderAlert[] = []
  let seq = 0
  let lastAlertAt = -Infinity
  let missed: OrderAlertState['missed']
  /** 这一场报到过的最大的数，当过基准的也算。基准掉下去以后再回到这里是恢复，不是来单 */
  let reached: Partial<Record<Key, number>> = {}

  let source: { id: number; at: number } | undefined
  const olderSources = new Set<number>()
  let seen: Partial<Record<Key, { value: number; at: number }>> = {}
  let exactBelow: Record<Key, number> = { orders: 0, yuan: 0 }
  /** 上一次读到能拿来盯的数的时间 */
  let usableAt: number | undefined
  /** 页面可能还在加载：读到过空的、0、或者数字在动，或者是中途才开始看的 */
  let loading = false
  let track: Track | undefined
  let sales: Rows = new Map()
  let usingCart = false
  let alertTimer: unknown
  let lostTimer: unknown
  let opening = false
  let openTimer: unknown

  const getState = (): OrderAlertState => ({
    status: !enabled ? 'off' : !connected ? 'noScreen' : usableAt !== undefined ? 'ready' : opening ? 'noScreen' : 'noData',
    ...(seen.orders ? { totalOrders: seen.orders.value } : {}),
    ...(seen.yuan ? { totalYuan: seen.yuan.value } : {}),
    recent,
    ...(missed ? { missed } : {})
  })
  let pushed = getState()
  const update = (): void => {
    const s = getState()
    if (s.status === pushed.status && s.totalOrders === pushed.totalOrders && s.totalYuan === pushed.totalYuan && s.recent === pushed.recent && s.missed === pushed.missed) return
    pushed = s
    try {
      options.onChange(s)
    } catch (e) {
      console.error('[prompter] 下单提示推送出错:', e)
    }
  }

  const stop = (): void => {
    timers.clearTimeout(alertTimer)
    track = undefined
    matcher.clearRows()
  }
  const forget = (): void => {
    stop()
    timers.clearTimeout(lostTimer)
    seen = {}
    usableAt = undefined
    loading = false
    source = undefined
    olderSources.clear()
    exactBelow = { orders: 0, yuan: 0 }
  }

  const open = (): void => {
    timers.clearTimeout(openTimer)
    opening = enabled && connected
    if (!opening) return
    openTimer = timers.setTimeout(() => {
      opening = false
      update()
    }, FIRST_READ_MS)
  }

  /**
   * 带“万”的数四舍五入过（1.2万），快照里只剩 12000，看不出来：一万以上又是整百的，拿不准。
   * 读到过同样位数、不是整百的数，说明页面写的是完整的数，之前之后读到的整百数就都是准的。
   */
  const learn = (key: Key, value: number | undefined): void => {
    if (value !== undefined && value >= 10_000 && value % 100 !== 0) exactBelow[key] = Math.max(exactBelow[key], 10 ** String(Math.trunc(value)).length)
  }
  const sure = (key: Key, value: number | undefined): value is number =>
    value !== undefined && (value < 10_000 || value % 100 !== 0 || value < exactBelow[key])

  const matcher = createOrderMatcher((yuan) => sure('yuan', yuan))

  const begin = (r: Reading, from?: Pick<Track, 'key' | 'guardUntil' | 'flow'>): void => {
    stop()
    const key = KEYS.find((k) => sure(k, r[k])) ?? KEYS.find((k) => r[k] !== undefined)
    if (!key) return
    track = {
      key,
      based: false,
      stillSince: r.at,
      movingSince: r.at,
      readAt: r.at,
      sureAt: r.at,
      good: r[key]!,
      goodAt: r.at,
      odd: {},
      flow: [],
      ...(from?.key === key ? from : {})
    }
    settleBase(track, r)
  }

  const reach = (key: Key, value: number): void => {
    reached[key] = Math.max(value, reached[key] ?? 0)
  }

  /** 基准还没定：跟着读数走，直到它停住 */
  const settleBase = (t: Track, r: Reading): void => {
    const value = r[t.key]!
    if (value !== t.good) {
      loading = true
      if (t.good === 0) t.movingSince = r.at
      t.stillSince = r.at
    }
    if (value === 0) loading = true
    t.aliveSince = r.alive ? (t.aliveSince ?? r.at) : undefined
    t.good = value
    t.goodAt = r.at
    t.yuan = r.yuan
    matcher.start({ at: r.at, count: value, yuan: r.yuan, rows: r.rows })
    const still = r.at - t.stillSince
    t.based =
      value === 0
        ? still >= ZERO_MS || Math.min(still, r.at - (t.aliveSince ?? r.at)) >= ZERO_ALIVE_MS
        : still >= (loading ? BASE_STILL_MS : BASE_QUICK_MS) || r.at - t.movingSince >= BASE_MAX_MS
    if (!t.based) return
    t.guardUntil ??= r.at + GUARD_MS
    if (t.key === 'orders' && value > reached.orders!) missed = { at: r.at, orders: value - reached.orders! }
    reach(t.key, value)
  }

  /** 可疑的读数从这份快照里拿掉；返回 true = 已经持续够久，该认下来重新取基准了 */
  const doubt = (t: Track, key: Key, r: Reading): boolean => {
    const value = r[key]
    const good = key === t.key ? t.good : t.yuan
    if (value === undefined || good === undefined) return false
    const flow = t.flow.reduce((n, f) => (r.at - f.at <= FLOW_MS ? n + f.by : n), 0)
    const small = good === 0 ? SMALL_STEP[key] : SMALL_STEP[key] * Math.max(1, (2 * flow) / SMALL_STEP[t.key])
    const limit = r.at < t.guardUntil! || good === 0 ? small : Math.max(BIG_STEP[key], good / 2)
    // 从上一份读到的数算一步，不从报过的数算：等着提示的那几单已经认下来了
    const before = (key === t.key && t.pending?.value) || good
    const high = value - before > limit || (key === t.key && good < reached[key]! && value >= reached[key]!)
    if (value >= good && !high) {
      t.odd[key] = undefined
      return false
    }
    let odd = t.odd[key]
    if (!odd || odd.high !== high) t.odd[key] = odd = { since: r.at, high }
    if (r.at - odd.since >= (high ? HIGH_RESET_MS : LOW_RESET_MS)) {
      t.odd[key] = undefined
      return true
    }
    r[key] = undefined
    r.odd[key] = true
    return false
  }

  const flush = (): void => {
    timers.clearTimeout(alertTimer)
    const t = track
    const p = t?.pending
    const at = now()
    if (!t || !p) return
    const orders = p.value - t.good
    const { yuan, cartIndexes, before } = matcher.match(t.good, p.value, t.key === 'orders' ? orders : undefined)
    t.before = before
    const amountYuan = t.key === 'yuan' ? cents(orders) : yuan
    recent = [
      {
        id: `order-${at}-${++seq}`,
        at,
        ...(t.key === 'orders' ? { orders } : {}),
        ...(amountYuan !== undefined ? { amountYuan } : {}),
        ...(cartIndexes ? { cartIndexes } : {})
      },
      ...recent
    ].slice(0, ORDER_ALERT_KEEP)
    lastAlertAt = at
    t.flow = [...t.flow.filter((f) => at - f.at <= FLOW_MS), { at, by: orders }]
    t.good = p.value
    t.goodAt = p.readAt
    t.pending = undefined
    matcher.reported()
    reach(t.key, p.value)
    // 单数读不到时按成交额报过的，也至少是一单
    if (t.key === 'yuan' && reached.orders !== undefined) reached.orders++
  }

  const addLinks = (t: Track, rows: Rows): void => {
    const latest = recent[0]
    if (!t.before || !latest?.amountYuan) return
    const cartIndexes = paidLinks(t.before, rows, latest.amountYuan, latest.orders)
    if (!cartIndexes) return
    t.before = undefined
    recent = [{ ...latest, cartIndexes }, ...recent.slice(1)]
  }

  /** 连着两份一样就提示 */
  const arm = (t: Track, at: number): void => {
    const p = t.pending!
    const moving = t.key === 'yuan' && !p.still
    const latest = t.goodAt + (moving ? YUAN_WAIT_MS : MAX_WAIT_MS)
    const settled = p.still ? at : p.reads < 2 && !moving ? p.since + QUIET_MS : latest
    const due = Math.max(settled, Math.min(lastAlertAt + MIN_INTERVAL_MS, latest))
    timers.clearTimeout(alertTimer)
    if (due <= at) return flush()
    alertTimer = timers.setTimeout(() => {
      flush()
      update()
    }, due - at)
  }
  const drop = (t: Track): void => {
    timers.clearTimeout(alertTimer)
    t.pending = undefined
  }
  /** 等着提示的时候有一份没读到：也算来过一份，不能一直等 */
  const unread = (t: Track, at: number): void => {
    if (!t.pending) return
    t.pending.reads++
    arm(t, at)
  }

  const follow = (r: Reading): void => {
    if (track && r.at - track.readAt >= LOST_MS) stop()
    const t = track
    if (!t || (t.key === 'yuan' && sure('orders', r.orders))) return begin(r)
    const { key } = t
    const value = r[key]
    // 百应先涨的可能是下一单。大盘缺数、变动或超时，都不能再补给上一条。
    if (value !== t.good || r.yuan !== t.yuan || r.at - lastAlertAt > MAX_WAIT_MS) t.before = undefined
    if (sure(key, value)) t.sureAt = r.at
    else if (key === 'orders' && r.at - t.sureAt >= SWITCH_MS && sure('yuan', r.yuan)) return begin(r)
    if (value === undefined) {
      t.lostAt ??= r.at
      return unread(t, r.at)
    }
    const again = { key, guardUntil: t.guardUntil, flow: t.flow }
    if (t.lostAt !== undefined && r.at - t.lostAt >= NO_DATA_GRACE_MS) return begin(r, { ...again, guardUntil: undefined })
    if (t.based && (t.lostAt !== undefined || r.at - t.readAt > GAP_MS)) t.guardUntil = r.at + GUARD_MS
    t.lostAt = undefined
    t.readAt = r.at
    if (!t.based) return settleBase(t, r)

    if (doubt(t, key, r)) {
      // 涨得多到不敢认，其实可能是来单快：记下来，下一步的上限跟着放宽
      if (value > t.good && t.good > 0 && t.good === reached[key]) again.flow = [...t.flow, { at: r.at, by: value - t.good }]
      return begin(r, again)
    }
    if (r.odd[key]) {
      // 刚读到的涨可能只是滚动途中的数，一下子又涨得离谱时一起作废
      if (t.odd[key]?.high) return drop(t)
      return unread(t, r.at)
    }
    if (key === 'orders' && doubt(t, 'yuan', r)) matcher.start({ at: r.at, count: value, yuan: r.yuan, rows: r.rows })
    if (value !== t.good && (!sure(key, value) || !sure(key, t.good))) return
    t.yuan = r.yuan ?? t.yuan
    matcher.see({ at: r.at, count: value, yuan: r.yuan, rows: r.rows }, value === t.good)
    if (value === t.good) {
      addLinks(t, r.rows)
      t.goodAt = r.at
      return drop(t)
    }
    const p = t.pending
    t.pending = { value, since: p?.since ?? r.at, readAt: r.at, reads: (p?.reads ?? 0) + 1, still: p?.value === value }
    arm(t, r.at)
  }

  return {
    getState,
    noteCart(cart, coverage) {
      if (!enabled || live === undefined) return
      const rows = cartSales(cart, sales, now(), coverage)
      if (usingCart && !sameProducts(sales, rows)) {
        matcher.clearRows()
        if (track) track.before = undefined
      }
      sales = rows
    },
    setEnabled(value) {
      if (value === enabled) return
      enabled = value
      sales = new Map()
      forget()
      open()
      // 自己关掉的那一阵不算漏
      reached = {}
      loading = true
      update()
    },
    setConnected(value) {
      if (value === connected) return
      connected = value
      forget()
      open()
      update()
    },
    setLive(at) {
      const fresh = at !== undefined && (live === undefined || Math.abs(at - live) > NEW_SESSION_MS)
      live = at
      if (fresh) missed = undefined
      if (fresh && recent.length > 0) recent = []
      if (fresh || at === undefined) {
        sales = new Map()
        stop()
        reached = {}
      }
      update()
    },
    newRoom() {
      sales = new Map()
      stop()
      reached = {}
      missed = undefined
      if (recent.length > 0) recent = []
      update()
    },
    ingest(raw, sourceId, opts) {
      if (!enabled || !connected) return
      const at = now()
      const sample = sanitizeScreenSample(raw, at)
      if (!sample) return
      // 被弹窗挡住、掉登录时页面上的数已经不更新了，当没读到
      const overview = sample.blocked ? undefined : sample.overview
      const values: Partial<Record<Key, number>> = { orders: overview?.orderCount, yuan: overview?.gmvYuan }
      // 一个有数、一个是 0：是 0 的那个还没加载出来
      if (values.orders === 0 && values.yuan) values.orders = undefined
      if (values.yuan === 0 && values.orders) values.yuan = undefined
      const readable = values.orders !== undefined || values.yuan !== undefined

      if (source && source.id !== sourceId) {
        if (!readable || (olderSources.has(sourceId) && at - source.at < SOURCE_IDLE_MS)) return
        const older = [...olderSources, source.id]
        forget()
        loading = true
        for (const id of older) if (id !== sourceId) olderSources.add(id)
      }
      if (opts?.resumed && track && at - track.readAt < LOST_MS) {
        if (track.based) {
          track.readAt = at
          track.lostAt = undefined
        } else {
          // 基准没定就切走了：计时早过了，接着用会把滚动途中的小数当基准
          loading = true
          stop()
        }
      }
      source = { id: sourceId, at }

      for (const key of KEYS) learn(key, values[key])
      const { rows } = sample
      const alive = !rows.some((row) => row.gmvYuan) && Boolean(overview?.onlineCount || overview?.productClicks || rows.some((row) => row.clicks5m))
      // 两屏轮换时不用大屏上的旧商品行。只拿百应同一批可见行的增量去对大盘。
      usingCart = opts?.rowsStale === true
      const gmv = usingCart
        ? sales
        : new Map(rows.flatMap((row) => (row.gmvYuan === undefined ? [] : [[row.cartIndex, { title: row.title, yuan: row.gmvYuan }] as const])))
      const r: Reading = { at, ...values, alive, rows: gmv, odd: {} }
      if (!readable) loading = true
      if (live !== undefined) follow(r)
      if (readable) {
        timers.clearTimeout(lostTimer)
        lostTimer = timers.setTimeout(() => {
          stop()
          seen = {}
          usableAt = undefined
          loading = true
          update()
        }, LOST_MS)
      }
      if (KEYS.some((key) => sure(key, values[key]))) {
        usableAt = at
        opening = false
      } else if (usableAt !== undefined && at - usableAt >= NO_DATA_GRACE_MS) usableAt = undefined
      for (const key of KEYS) {
        const old = seen[key]
        const value = values[key]
        if (value !== undefined) seen[key] = { value: r.odd[key] && old ? old.value : value, at }
        else if (old && at - old.at >= NO_DATA_GRACE_MS) seen[key] = undefined
      }
      update()
    }
  }
}
