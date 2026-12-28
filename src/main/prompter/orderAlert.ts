/**
 * 下单提示（RD-0089）：盯直播大屏的累计成交数，涨了就提示。纯逻辑，不依赖 electron。
 *
 * - 优先盯累计成交单数，提示里顺带写成交额涨了多少；大屏上没有单数时才按成交额盯。
 * - 看到变化先不提示，等下一份快照（约 2.5 秒一份）还是这个数再提示：数字滚动的途中会读到中间的数。
 *   一直在变，或者成交额、商品行晚到，最多等到 MAX_WAIT_MS，保证 5 秒内出来。
 * - 读数变小、或一下子涨得离谱，先当没读到：页面重新加载会先显示 0；单数还是“-”的时候，读取会认到旁边别的数字。
 *   一直这样才认，认的时候只重新取基准，不提示。宁可少提示一次，不误报。
 * - 成交额、商品行可能比单数早到或晚到一两份快照：早到的往回找几秒，晚到的等一下；还没等到就不填，也不算到下一单头上。
 */
import { DEFAULT_PROMPTER_SCREEN, ORDER_ALERT_KEEP, type OrderAlert, type OrderAlertState } from '@shared/prompterScreen'
import { realTimers, type Timers } from '../media/controller'
import { sanitizeScreenSample } from '../metrics/productMetrics'

export interface OrderAlertTracker {
  getState(): OrderAlertState
  setEnabled(enabled: boolean): void
  /** 大屏标签接上 / 断开 */
  setConnected(connected: boolean): void
  /** 一帧大屏快照（来自页面，按不可信数据校验）。sourceId 是哪个大屏标签，换了标签要重新取基准 */
  ingest(sample: unknown, sourceId: number): void
  /** 开播时间变了（换了一场、下播） */
  setLive(liveStartedAt: number | undefined): void
}

type Key = 'orders' | 'yuan'

/** 这么久没读到数：不再拿旧数比，重新取基准 */
const LOST_MS = 60_000
/** 偶尔一份没读到不改状态，免得界面一闪一闪 */
const NO_DATA_GRACE_MS = 5_000
/** 开播时间差这么多才算换了一场（同一场里会有几秒的修正） */
const NEW_SESSION_MS = 3 * 60_000

/** 刚接上的头 2 秒，页面可能还在从 0 滚到真实的数，基准跟着往上走 */
const BASE_SETTLE_MS = 2_000
/** 刚接上、刚从读不到恢复的 10 秒里，一步涨得多更像是页面在加载，用 SMALL_STEP 卡 */
const GUARD_MS = 10_000
/** 两次读到之间隔了这么久，也算断过 */
const GAP_MS = 6_000
const SMALL_STEP: Record<Key, number> = { orders: 20, yuan: 5_000 }
/** 平时一步最多涨这么多，或者原来的一半，取大的 */
const BIG_STEP: Record<Key, number> = { orders: 100, yuan: 50_000 }
/** 变小、涨得离谱，要持续这么久才认 */
const LOW_RESET_MS = 15_000
const HIGH_RESET_MS = 5_000
/** 单数一直读不到、只有成交额：过这么久改按成交额盯 */
const SWITCH_MS = 15_000

/** 两条提示至少隔这么久，中间来的单并进下一条 */
const MIN_INTERVAL_MS = 3_000
/** 读到变化以后快照停了，等这么久就按读到的提示 */
const QUIET_MS = 3_000
/** 单数已经稳定，成交额或商品行还没跟上，最多等到这时候 */
const ALIGN_MS = 3_500
const MAX_WAIT_MS = 4_500
/** 成交额、商品行比单数早到或晚到，在这个范围内算同一次 */
const NEARBY_MS = 8_000
/** 开着好几个大屏标签时，新开的这个停了这么久才换回旧的，免得来回换、一直在取基准 */
const SOURCE_IDLE_MS = 10_000

interface Reading {
  at: number
  /** 没读到、带“万”拿不准、或者读数可疑时是 undefined */
  orders?: number
  yuan?: number
  /** 商品行的累计成交额，按序号；标题用来确认还是同一个商品 */
  rows: Map<number, { title: string; yuan: number }>
  odd: Partial<Record<Key, boolean>>
}

interface Pending {
  since: number
  changedAt: number
  /** 连着两份快照是同一个数 */
  stable: boolean
  last: Reading
  /** 变化期间读到过的商品行（表格滚动、切标签时行会不在） */
  rows: Reading['rows']
}

interface Track {
  key: Key
  startedAt: number
  guardUntil: number
  /** 上一次读到 key 的时间 */
  readAt: number
  /** 中间有快照没读到 */
  shaky: boolean
  /** 已经认下来的数 */
  good: Partial<Record<Key, number>>
  /** key 没变的这几秒里的读数，旧的在前，至少一条 */
  idle: Reading[]
  odd: Partial<Record<Key, { since: number; high: boolean }>>
  pending?: Pending
  /** 上一条提示发出时成交额还没涨 */
  owed: boolean
  /** 在这之前补涨的成交额、商品行算上一条提示的 */
  lateUntil: number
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

  let source: { id: number; at: number } | undefined
  const olderSources = new Set<number>()
  let seen: Partial<Record<Key, { value: number; at: number }>> = {}
  let exactBelow: Record<Key, number> = { orders: 0, yuan: 0 }
  let track: Track | undefined
  let alertTimer: unknown
  let lostTimer: unknown

  const getState = (): OrderAlertState => ({
    status: !enabled ? 'off' : !connected ? 'noScreen' : seen.orders || seen.yuan ? 'ready' : 'noData',
    ...(seen.orders ? { totalOrders: seen.orders.value } : {}),
    ...(seen.yuan ? { totalYuan: seen.yuan.value } : {}),
    recent
  })
  let pushed = getState()
  const update = (): void => {
    const s = getState()
    if (s.status === pushed.status && s.totalOrders === pushed.totalOrders && s.totalYuan === pushed.totalYuan && s.recent === pushed.recent) return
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
  }
  const forget = (): void => {
    stop()
    timers.clearTimeout(lostTimer)
    seen = {}
    source = undefined
    olderSources.clear()
    exactBelow = { orders: 0, yuan: 0 }
  }

  /**
   * 带“万”的数四舍五入过（1.2万），快照里只剩 12000，看不出来：一万以上又是整百的，当作拿不准。
   * 读到过同样位数、不是整百的数，说明页面写的是完整的数，就都能用。
   */
  const exact = (key: Key, value: number | undefined): number | undefined => {
    if (value === undefined || value < 10_000) return value
    if (value % 100 !== 0) {
      exactBelow[key] = Math.max(exactBelow[key], 10 ** String(Math.trunc(value)).length)
      return value
    }
    return value < exactBelow[key] ? value : undefined
  }

  const begin = (r: Reading, from?: Track): void => {
    stop()
    const key: Key | undefined = r.orders !== undefined ? 'orders' : r.yuan !== undefined ? 'yuan' : undefined
    if (!key) return
    track = {
      key,
      startedAt: from?.startedAt ?? r.at,
      guardUntil: from?.guardUntil ?? r.at + GUARD_MS,
      readAt: r.at,
      shaky: false,
      good: { orders: r.orders, yuan: r.yuan },
      idle: [r],
      odd: {},
      owed: false,
      lateUntil: 0
    }
  }

  /** 可疑的读数从这份快照里拿掉；返回 true = 已经持续够久，该认下来重新取基准了 */
  const doubt = (t: Track, key: Key, r: Reading): boolean => {
    const value = r[key]
    const good = t.good[key]
    if (value === undefined || good === undefined) return false
    const limit = r.at < t.guardUntil || good === 0 ? SMALL_STEP[key] : Math.max(BIG_STEP[key], good / 2)
    const high = value - (t.pending?.last[key] ?? good) > limit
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

  const baseYuan = (t: Track): number | undefined => t.idle.find((i) => i.yuan !== undefined)?.yuan

  /** 变化期间成交额也涨了的商品序号 */
  const risenRows = (t: Track, p: Pending): number[] =>
    [...p.rows]
      .filter(([index, row]) => {
        const was = t.idle.find((i) => i.rows.has(index))?.rows.get(index)
        return was !== undefined && was.title === row.title && row.yuan > was.yuan
      })
      .map(([index]) => index)
      .sort((a, b) => a - b)
  const hasRows = (t: Track): boolean => t.idle.some((i) => i.rows.size > 0)

  const flush = (): void => {
    timers.clearTimeout(alertTimer)
    const t = track
    const p = t?.pending
    if (!t || !p) return
    const at = now()
    const base = baseYuan(t)
    const grown = p.last.yuan !== undefined && base !== undefined ? cents(p.last.yuan - base) : 0
    const orders = t.key === 'orders' ? p.last.orders! - t.good.orders! : undefined
    const mixed = t.owed && p.since < t.lateUntil
    const rows = risenRows(t, p)
    recent = [
      {
        id: `order-${at}-${++seq}`,
        at,
        ...(orders !== undefined ? { orders } : {}),
        ...(grown > 0 && !mixed ? { amountYuan: grown } : {}),
        // 一单可能不止一个商品，多一行还说得通；再多就是对不上了
        ...(rows.length > 0 && rows.length <= (orders ?? 1) + 1 ? { cartIndexes: rows } : {})
      },
      ...recent
    ].slice(0, ORDER_ALERT_KEEP)
    lastAlertAt = at
    t.owed = t.key === 'orders' && base !== undefined && grown <= 0
    t.lateUntil = t.owed || (hasRows(t) && rows.length === 0) ? at + NEARBY_MS : 0
    t.good = { orders: p.last.orders, yuan: p.last.yuan ?? t.good.yuan }
    t.idle = [{ ...p.last, rows: p.rows }]
    t.pending = undefined
  }

  const arm = (t: Track, p: Pending): void => {
    const base = baseYuan(t)
    const lagging = (t.key === 'orders' && base !== undefined && (p.last.yuan ?? 0) <= base) || (hasRows(t) && risenRows(t, p).length === 0)
    const settled = !p.stable ? p.changedAt + QUIET_MS : lagging ? p.since + ALIGN_MS : p.last.at
    const due = Math.max(lastAlertAt + MIN_INTERVAL_MS, Math.min(settled, p.since + MAX_WAIT_MS))
    timers.clearTimeout(alertTimer)
    if (due <= p.last.at) return flush()
    alertTimer = timers.setTimeout(() => {
      flush()
      update()
    }, Math.min(due - p.last.at, MAX_WAIT_MS))
  }

  /** key 没变：记下来，给下一次变化当基准 */
  const settle = (t: Track, r: Reading): void => {
    timers.clearTimeout(alertTimer)
    t.pending = undefined
    const late = r.at < t.lateUntil
    if (!late || (r.yuan ?? 0) > (t.good.yuan ?? Infinity)) t.owed = false
    t.idle = late ? [r] : [...t.idle.filter((i) => r.at - i.at <= NEARBY_MS), r]
    t.good.yuan = r.yuan ?? t.good.yuan
  }

  const follow = (r: Reading): void => {
    if (track && r.at - track.readAt >= LOST_MS) stop()
    const t = track
    if (!t || (t.key === 'yuan' && r.orders !== undefined)) return begin(r)
    const { key } = t
    if (r[key] !== undefined && (t.shaky || r.at - t.readAt > GAP_MS)) {
      t.shaky = false
      t.guardUntil = r.at + GUARD_MS
    }
    if (r.at - t.startedAt < BASE_SETTLE_MS && (r[key] ?? 0) > t.good[key]!) return begin(r, t)
    if (doubt(t, key, r)) return begin(r, t)
    if (key === 'orders' && doubt(t, 'yuan', r)) {
      t.good.yuan = r.yuan
      for (const i of t.idle) i.yuan = r.yuan
    }
    const value = r[key]
    if (value === undefined) {
      if (r.odd[key]) return
      t.shaky = true
      if (key === 'orders' && r.yuan !== undefined && r.at - t.readAt >= SWITCH_MS) begin(r)
      return
    }
    t.readAt = r.at
    if (value === t.good[key]) return settle(t, r)
    const p = t.pending
    const stable = p !== undefined && p.last[key] === value && p.last.yuan === r.yuan
    t.pending = {
      since: p?.since ?? r.at,
      changedAt: p && stable ? p.changedAt : r.at,
      stable,
      last: r,
      rows: new Map([...(p?.rows ?? []), ...r.rows])
    }
    arm(t, t.pending)
  }

  return {
    getState,
    setEnabled(value) {
      if (value === enabled) return
      enabled = value
      forget()
      update()
    },
    setConnected(value) {
      if (value === connected) return
      connected = value
      forget()
      update()
    },
    setLive(at) {
      const fresh = at !== undefined && (live === undefined || Math.abs(at - live) > NEW_SESSION_MS)
      live = at
      if (fresh && recent.length > 0) recent = []
      if (fresh || at === undefined) stop()
      update()
    },
    ingest(raw, sourceId) {
      if (!enabled || !connected) return
      const at = now()
      const sample = sanitizeScreenSample(raw, at)
      if (!sample) return
      // 被弹窗挡住、掉登录时页面上的数已经不更新了，当没读到
      const overview = sample.blocked ? undefined : sample.overview
      const values: Partial<Record<Key, number>> = { orders: overview?.orderCount, yuan: overview?.gmvYuan }
      const readable = values.orders !== undefined || values.yuan !== undefined

      if (source && source.id !== sourceId) {
        if (!readable || (olderSources.has(sourceId) && at - source.at < SOURCE_IDLE_MS)) return
        const older = [...olderSources, source.id]
        forget()
        for (const id of older) if (id !== sourceId) olderSources.add(id)
      }
      source = { id: sourceId, at }

      const r: Reading = { at, orders: exact('orders', values.orders), yuan: exact('yuan', values.yuan), rows: new Map(), odd: {} }
      for (const row of sample.rows) if (row.gmvYuan !== undefined) r.rows.set(row.cartIndex, { title: row.title, yuan: row.gmvYuan })
      if (!readable) {
        if (track) track.shaky = true
      } else {
        if (live !== undefined) follow(r)
        timers.clearTimeout(lostTimer)
        lostTimer = timers.setTimeout(() => {
          stop()
          seen = {}
          update()
        }, LOST_MS)
      }
      for (const key of ['orders', 'yuan'] as const) {
        const old = seen[key]
        const value = values[key]
        if (value !== undefined) seen[key] = { value: r.odd[key] && old ? old.value : value, at }
        else if (old && at - old.at >= NO_DATA_GRACE_MS) seen[key] = undefined
      }
      update()
    }
  }
}
