/**
 * 下单提示（RD-0089）：盯直播大屏的累计成交数，涨了就提示。纯逻辑，不依赖 electron。
 *
 * - 优先盯累计成交单数，提示里顺带写成交额涨了多少；大屏上没有单数时才按成交额盯。
 *   两个都没有准确的数（都带“万”）就没法盯，状态如实给 noData。
 * - 接上以后先等数字停住再当基准：刚打开、刚刷新的页面会自己从 0 或小的数滚到真实的数，那不是来单。
 * - 看到变化先不提示，等下一份快照（约 2.5 秒一份）还是这个数再提示：数字滚动的途中会读到中间的数。
 *   一直在变，或者成交额、商品行晚到，最多等到 MAX_WAIT_MS，保证 5 秒内出来。
 * - 读数变小、或一下子涨得离谱，先当没读到：页面重新加载会先显示 0；单数还是“-”的时候，读取会认到旁边别的数字。
 *   一直这样才认，认的时候只重新取基准，不提示。宁可少提示一次，不误报。
 * - 成交额、商品行可能比单数早到或晚到：早到的往回找几秒，晚到的等一下；还没等到就不填，并且记着欠了几单，后面补涨的先抵掉。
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
const KEYS = ['orders', 'yuan'] as const

/** 这么久没读到数：不再拿旧数比，重新取基准 */
const LOST_MS = 60_000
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

/** 基准刚定、刚从读不到恢复的 10 秒里，或者从 0 开始涨，一步涨得多更像是页面在加载，用 SMALL_STEP 卡 */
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

/** 两条提示至少隔这么久，中间来的单并进下一条 */
const MIN_INTERVAL_MS = 3_000
/** 读到变化以后快照停了，等这么久就按读到的提示 */
const QUIET_MS = 3_000
/** 单数已经稳定，成交额或商品行还没跟上，最多等到这时候 */
const ALIGN_MS = 3_500
const MAX_WAIT_MS = 4_500
/** 成交额、商品行比单数早到，在这个范围内算同一次 */
const NEARBY_MS = 8_000
/** 提示发出时成交额、商品行还没跟上：这么久以内补涨的都先算那一条的，不算到下一单头上 */
const OWED_MS = 120_000
/** 开着好几个大屏标签时，新开的这个停了这么久才换回旧的，免得来回换、一直在取基准 */
const SOURCE_IDLE_MS = 10_000

interface Reading {
  at: number
  /** 没读到、或者读数可疑时是 undefined */
  orders?: number
  yuan?: number
  /** 别的数已经加载出来了 */
  alive: boolean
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
  /** 已经认下来的数 */
  good: Partial<Record<Key, number>>
  /** 变小以后重新取的基准：原来是多少。再回到这个数是恢复，不是来单 */
  peak?: number
  /** key 没变的这几秒里的读数，旧的在前，至少一条 */
  idle: Reading[]
  odd: Partial<Record<Key, { since: number; high: boolean }>>
  pending?: Pending
  /** 上一条提示发出时成交额还没涨：在这之前补涨的算上一条的 */
  yuanOwedUntil: number
  /** 前面的提示里还没对上商品行的单数、金额（算不出来是 NaN） */
  rowsOwed?: { orders: number; yuan: number; until: number }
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
  /** 上一次读到能拿来盯的数的时间 */
  let usableAt: number | undefined
  /** 页面可能还在加载：读到过空的、0、或者数字在动，或者是中途才开始看的 */
  let loading = false
  let track: Track | undefined
  let alertTimer: unknown
  let lostTimer: unknown

  const getState = (): OrderAlertState => ({
    status: !enabled ? 'off' : !connected ? 'noScreen' : usableAt !== undefined ? 'ready' : 'noData',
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
    usableAt = undefined
    loading = false
    source = undefined
    olderSources.clear()
    exactBelow = { orders: 0, yuan: 0 }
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
  /** 成交额涨了多少；有一个没读到或拿不准就是 NaN，跟什么都对不上 */
  const grew = (from: number | undefined, to: number | undefined): number => (sure('yuan', from) && sure('yuan', to) ? cents(to - from) : NaN)

  const begin = (r: Reading, from?: Pick<Track, 'guardUntil' | 'peak'>): void => {
    stop()
    const key = KEYS.find((k) => sure(k, r[k])) ?? KEYS.find((k) => r[k] !== undefined)
    if (!key) return
    track = {
      key,
      based: false,
      stillSince: r.at,
      movingSince: r.at,
      guardUntil: from?.guardUntil,
      readAt: r.at,
      sureAt: r.at,
      good: { orders: r.orders, yuan: r.yuan },
      peak: from?.peak,
      idle: [],
      odd: {},
      yuanOwedUntil: 0
    }
    settleBase(track, r)
  }

  /** 基准还没定：跟着读数走，直到它停住 */
  const settleBase = (t: Track, r: Reading): void => {
    const value = r[t.key]!
    const was = t.good[t.key]!
    if (value !== was) {
      loading = true
      if (was === 0) t.movingSince = r.at
      t.stillSince = r.at
      t.idle = []
    }
    if (value === 0) loading = true
    if (value >= (t.peak ?? Infinity)) t.peak = undefined
    t.aliveSince = r.alive ? (t.aliveSince ?? r.at) : undefined
    t.good = { orders: r.orders, yuan: r.yuan }
    t.idle = [...t.idle.filter((i) => r.at - i.at <= NEARBY_MS), r]
    const still = r.at - t.stillSince
    t.based =
      value === 0
        ? still >= ZERO_MS || Math.min(still, r.at - (t.aliveSince ?? r.at)) >= ZERO_ALIVE_MS
        : still >= (loading ? BASE_STILL_MS : BASE_QUICK_MS) || r.at - t.movingSince >= BASE_MAX_MS
    if (t.based) t.guardUntil ??= r.at + GUARD_MS
  }

  /** 可疑的读数从这份快照里拿掉；返回 true = 已经持续够久，该认下来重新取基准了 */
  const doubt = (t: Track, key: Key, r: Reading): boolean => {
    const value = r[key]
    const good = t.good[key]
    if (value === undefined || good === undefined) return false
    const limit = r.at < t.guardUntil! || good === 0 ? SMALL_STEP[key] : Math.max(BIG_STEP[key], good / 2)
    const high = value - good > limit || (key === t.key && value >= (t.peak ?? Infinity))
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

  /** 成交额涨了的商品行，和各涨了多少 */
  const risenRows = (t: Track, rows: Reading['rows']): Array<{ index: number; by: number }> =>
    [...rows]
      .flatMap(([index, row]) => {
        const was = t.idle.find((i) => i.rows.has(index))?.rows.get(index)
        return was !== undefined && was.title === row.title && row.yuan > was.yuan ? [{ index, by: cents(row.yuan - was.yuan) }] : []
      })
      .sort((a, b) => a.index - b.index)
  const sameMoney = (rows: Array<{ by: number }>, yuan: number): boolean => rows.length > 0 && Math.abs(rows.reduce((n, r) => n + r.by, 0) - yuan) < 0.01

  /**
   * 商品表比总数刷新得慢时，后面涨的行先拿来抵前面没对上的单，抵完之前不算给新的单。
   * 同一个商品卖两单只涨一行，光数行数会一直差着，所以金额对上了也算抵完。
   */
  const oweRows = (t: Track, at: number, orders: number, yuan: number, rows: Array<{ by: number }>): void => {
    const old = t.rowsOwed ?? { orders: 0, yuan: 0, until: 0 }
    // 这一单的金额自己就对得上：不管涨了几行，都不多欠
    const left = orders > 0 && sameMoney(rows, yuan) ? old.orders : old.orders + orders - rows.length
    t.rowsOwed =
      left <= 0 || sameMoney(rows, old.yuan + yuan)
        ? undefined
        : { orders: left, yuan: rows.reduce((n, r) => n - r.by, old.yuan + yuan), until: left > old.orders ? at + OWED_MS : old.until }
  }

  const baseYuan = (t: Track): number | undefined => t.idle.find((i) => i.yuan !== undefined)?.yuan
  const newOrders = (t: Track, p: Pending): number | undefined => (t.key === 'orders' ? p.last.orders! - t.good.orders! : undefined)

  const flush = (): void => {
    timers.clearTimeout(alertTimer)
    const t = track
    const p = t?.pending
    if (!t || !p) return
    const at = now()
    const base = baseYuan(t)
    const grown = grew(base, p.last.yuan)
    const orders = newOrders(t, p)
    const rows = risenRows(t, p.rows)
    const behind = t.rowsOwed !== undefined
    recent = [
      {
        id: `order-${at}-${++seq}`,
        at,
        ...(orders !== undefined ? { orders } : {}),
        ...(grown > 0 && p.since >= t.yuanOwedUntil ? { amountYuan: grown } : {}),
        // 一单可能不止一个商品：行数比单数多，要金额正好对得上才算
        ...(rows.length > 0 && !behind && (rows.length <= (orders ?? 1) || sameMoney(rows, grown)) ? { cartIndexes: rows.map((r) => r.index) } : {})
      },
      ...recent
    ].slice(0, ORDER_ALERT_KEEP)
    lastAlertAt = at
    oweRows(t, at, orders ?? 1, behind ? grew(t.good.yuan, p.last.yuan) : grown, rows)
    t.yuanOwedUntil = t.key === 'orders' && grown <= 0 ? at + OWED_MS : 0
    t.good = { orders: p.last.orders, yuan: p.last.yuan ?? t.good.yuan }
    t.idle = [{ ...p.last, rows: p.rows }]
    t.pending = undefined
  }

  const arm = (t: Track, p: Pending): void => {
    const grown = grew(baseYuan(t), p.last.yuan)
    const rows = risenRows(t, p.rows)
    const lagging =
      (t.key === 'orders' && grown <= 0) ||
      (!t.rowsOwed && t.idle.some((i) => i.rows.size > 0) && rows.length < (newOrders(t, p) ?? 1) && !sameMoney(rows, grown))
    const settled = !p.stable ? p.changedAt + QUIET_MS : lagging ? p.since + ALIGN_MS : p.last.at
    const due = Math.max(lastAlertAt + MIN_INTERVAL_MS, Math.min(settled, p.since + MAX_WAIT_MS))
    timers.clearTimeout(alertTimer)
    if (due <= p.last.at) return flush()
    alertTimer = timers.setTimeout(() => {
      flush()
      update()
    }, Math.min(due - p.last.at, MAX_WAIT_MS))
  }
  const drop = (t: Track): void => {
    timers.clearTimeout(alertTimer)
    t.pending = undefined
  }

  /** key 没变：记下来，给下一次变化当基准。前面的提示还欠着的，这时补涨的算它的 */
  const settle = (t: Track, r: Reading): void => {
    drop(t)
    const late = r.yuan === undefined || r.yuan === t.good.yuan ? 0 : grew(t.good.yuan, r.yuan)
    t.idle = [...t.idle.filter((i) => r.at - i.at <= NEARBY_MS), r]
    if (r.at < t.yuanOwedUntil) {
      if (late > 0) t.yuanOwedUntil = 0
      for (const i of t.idle) i.yuan = r.yuan ?? i.yuan
    }
    if (t.rowsOwed) {
      oweRows(t, r.at, 0, late, risenRows(t, r.rows))
      const rows = new Map([...t.idle[0]!.rows, ...r.rows])
      for (const i of t.idle) i.rows = rows
    }
    t.good.yuan = r.yuan ?? t.good.yuan
  }

  const follow = (r: Reading): void => {
    if (track && r.at - track.readAt >= LOST_MS) stop()
    const t = track
    if (!t || (t.key === 'yuan' && sure('orders', r.orders))) return begin(r)
    const { key } = t
    const value = r[key]
    if (sure(key, value)) t.sureAt = r.at
    else if (key === 'orders' && r.at - t.sureAt >= SWITCH_MS && sure('yuan', r.yuan)) return begin(r)
    if (value === undefined) {
      t.lostAt ??= r.at
      return
    }
    if (t.lostAt !== undefined && r.at - t.lostAt >= NO_DATA_GRACE_MS) return begin(r)
    if (t.based && (t.lostAt !== undefined || r.at - t.readAt > GAP_MS)) t.guardUntil = r.at + GUARD_MS
    t.lostAt = undefined
    t.readAt = r.at
    if (!t.based) return settleBase(t, r)

    if (t.rowsOwed && r.at >= t.rowsOwed.until) t.rowsOwed = undefined
    if (doubt(t, key, r)) return begin(r, { guardUntil: t.guardUntil, peak: value < t.good[key]! ? t.good[key] : undefined })
    if (key === 'orders' && doubt(t, 'yuan', r)) {
      t.good.yuan = r.yuan
      for (const i of t.idle) i.yuan = r.yuan
    }
    if (r.odd[key]) {
      // 刚读到的涨可能只是滚动途中的数，一下子又涨得离谱时一起作废
      if (t.odd[key]?.high) drop(t)
      return
    }
    if (value === t.good[key]) return settle(t, r)
    if (!sure(key, value) || !sure(key, t.good[key])) return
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
      loading = true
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
      source = { id: sourceId, at }

      for (const key of KEYS) learn(key, values[key])
      const { rows } = sample
      const alive = !rows.some((row) => row.gmvYuan) && Boolean(overview?.onlineCount || overview?.productClicks || rows.some((row) => row.clicks5m))
      const r: Reading = { at, ...values, alive, rows: new Map(), odd: {} }
      for (const row of rows) if (row.gmvYuan !== undefined) r.rows.set(row.cartIndex, { title: row.title, yuan: row.gmvYuan })
      if (!readable) {
        loading = true
        if (track) track.lostAt ??= at
      } else {
        if (live !== undefined) follow(r)
        timers.clearTimeout(lostTimer)
        lostTimer = timers.setTimeout(() => {
          stop()
          seen = {}
          usableAt = undefined
          loading = true
          update()
        }, LOST_MS)
      }
      if (KEYS.some((key) => sure(key, values[key]))) usableAt = at
      else if (usableAt !== undefined && at - usableAt >= NO_DATA_GRACE_MS) usableAt = undefined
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
