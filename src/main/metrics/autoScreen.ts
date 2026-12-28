/**
 * 自动连直播大屏：什么时候开、没连上怎么重试（RD-0082 返工）。
 *
 * 纯状态机，不依赖 Electron：每秒喂一次现状，该打开时返回一个动作，其余时候返回 none。
 * 开播并且读到场次号才开；大屏在前台时什么都不做；运营点“×”关掉的，这一场不再开。
 * 一次没连上就换一种走法再试（入口、直达轮着来），试满 4 次停下并告警。
 * 连上以后又崩溃、跳走、断了数据的，从头再试，但一小时最多重开 3 次。
 * 场次号只用来比较，不进 state()、trail()、alert()。
 */
import type {
  LiveScreenVariant,
  ProductMetricsState,
  ScreenAutoReason,
  ScreenAutoState,
  ScreenAutoStep,
  ScreenBlockedReason,
  ScreenTabInfo
} from '@shared/productMetrics'

const HOUR_MS = 3_600_000

export const AUTO_SCREEN = {
  maxAttempts: 4,
  retryMs: [30_000, 60_000, 120_000],
  /** 开播后这么久还没读到场次号，才提示运营 */
  noRoomMs: 20_000,
  /** 打开动作发出后标签一直没出现，就是没开成（业务页满了） */
  createMs: 3_000,
  landMs: 20_000,
  blankMs: 40_000,
  /** 连上过、后来一直没有新数。两屏轮换时每样最久 1 分钟才更新一次，所以比那个长 */
  stallMs: 120_000,
  /** 跳走、要登录这类要稳定一会儿才算数，避免把一闪而过的当真 */
  settleMs: 5_000,
  /** 任何情况下两次打开至少隔这么久 */
  minGapMs: 30_000,
  reopensPerHour: 3,
  /** 兜底：不管什么原因，一小时最多打开这么多次 */
  opensPerHour: 12
} as const

export type AutoScreenVia = 'entry' | 'direct'

export interface AutoScreenInput {
  now: number
  /** 要不要连大屏（商品榜或下单提示开着，且没关掉自动连接） */
  wanted: boolean
  /** 会不会去“数据”那一屏看大盘（下单提示或大盘概况开着）。不去看的时候才认 data.emptyAt */
  overviewWanted: boolean
  /** 现在开着的是哪一版，没开着才是配置里的那一版：一律用 currentScreenVariant 算。传错了会把运营自己点开的商家罗盘换掉 */
  variant: LiveScreenVariant
  onConsole: boolean
  live: boolean
  roomId?: string
  screen: ScreenTabInfo
  data: {
    /** 最近一帧读到大盘数字的时间 */
    overviewAt?: number
    /** 最近一帧读到商品行的时间 */
    rowsAt?: number
    /** 最近一帧一行商品都没有、页面明确写着没有商品（explicitlyEmpty）的时间 */
    emptyAt?: number
    /** 现在被什么挡着。挡着的时候底下的旧数字照样读得到，这期间读到的都不算新数 */
    blocked?: ScreenBlockedReason
    productsLocked?: boolean
  }
}

/** 执行 open 时一律强制载入（force: true）：走到这一步说明现在这一页不能用，同一场也要重新载入 */
export type AutoScreenAction = { type: 'none' } | { type: 'open'; via: AutoScreenVia }

/** 按哪一版管大屏：开着就看开着的那一版，没开着才看配置。运营点“切商家罗盘”不改配置，所以不能只看配置 */
export function currentScreenVariant(
  open: Pick<ProductMetricsState, 'connected' | 'isolatedShopSession' | 'screenVariant'>,
  configured: LiveScreenVariant | undefined
): LiveScreenVariant {
  if (open.connected && open.isolatedShopSession) return 'shop'
  return (open.connected ? open.screenVariant : undefined) ?? configured ?? 'talent'
}

export interface AutoScreen {
  step(input: AutoScreenInput): AutoScreenAction
  state(): ScreenAutoState
  /** 最近 30 步，只有步骤名和离上一步多久 */
  trail(): string[]
  /** 现在该挂着的告警；没有就是 undefined。变了才需要重新告警或清掉 */
  alert(): string | undefined
  /** 诊断用：最近一次怎么走的、大屏最近一次是谁关的 */
  last(): { via?: AutoScreenVia; closed?: { by: 'user' | 'other'; at: number } }
  closed(by: 'user' | 'other'): void
  /** 运营点了“打开直播大屏”“重新连大屏” */
  manualOpened(): void
  /** 掉登录、改了开关：忘掉试过几次和“运营关过” */
  reset(): void
}

export const SCREEN_AUTO_REASON_TEXT: Record<ScreenAutoReason, string> = {
  noRoom: '没读到这场的编号',
  transitStuck: '一直停在跳转页',
  login: '大屏要求登录',
  role: '大屏提示身份不符',
  loadFailed: '网页没打开',
  crashed: '大屏意外关闭',
  left: '跳到了别的页面',
  blank: '打开了但没有数据',
  noProducts: '商品列表是空的',
  locked: '商品区要人工验证',
  tabsFull: '标签开满了，开不了新的'
}

/** 标签现在在哪：right = 本场大屏；bare = 大屏但没带场次号；other = 别的场次；away = 别的页面 */
type Place = 'none' | 'transit' | 'right' | 'bare' | 'other' | 'away'

const PLACE_TEXT: Record<Place, string> = { none: '没有标签', transit: '中转', right: '大屏', bare: '大屏没带场次', other: '大屏是别的场次', away: '跳到别处' }

/** 一次尝试。运营自己打开的也算一次，接着看 */
interface Try {
  at: number
  /** 没有 = 不是软件开的，不知道走没走过入口 */
  via?: AutoScreenVia
  /** 从这里到 blockedSince 几个钟：在前台、弹窗挡着、没场次号时不计时，往后推 */
  startedAt: number
  landedAt?: number
  awaySince?: number
  blockedSince?: number
  /** 标签出现过 */
  seen: boolean
  /** 读到过数 */
  good: boolean
  /** 没成的时间；之后又读到数就清掉 */
  overAt?: number
  /** 没成以后标签没了 */
  gone?: boolean
  place?: Place
  productSince?: number
  productSeenAt?: number
  noted: Set<string>
}

function gapText(ms: number): string {
  return ms < 120_000 ? `${(Math.max(0, ms) / 1000).toFixed(1)}s` : `${Math.round(ms / 60_000)} 分钟`
}

export function createAutoScreen(): AutoScreen {
  const cfg = AUTO_SCREEN
  let clock = 0
  let state: ScreenAutoState = { step: 'off', attempt: 0, max: cfg.maxAttempts }
  let alertText: string | undefined
  const steps: string[] = []
  let notedAt: number | undefined

  let live = false
  let noRoomSince: number | undefined
  let room: string | undefined
  let attempt = 0
  let cur: Try | undefined
  let nextAt: number | undefined
  let reason: ScreenAutoReason | undefined
  /** 下一次打开算不算“重开”（连上以后又断的、崩溃的），这种一小时最多 3 次 */
  let again = false
  let stopped: { reason: ScreenAutoReason; auth?: boolean; until?: number } | undefined
  let opens: { at: number; again: boolean }[] = []
  let lastOpenAt: number | undefined
  /** room 为空 = 关的时候还不知道是哪一场，等读到号再对上 */
  let userClosed: { at: number; room?: string; gone: boolean } | undefined
  /** 运营刚点开的，停在登录页、列表页也先看着，不马上换掉 */
  let manual = false
  let lastVia: AutoScreenVia | undefined
  let lastClosed: { by: 'user' | 'other'; at: number } | undefined

  const note = (name: string): void => {
    steps.push(notedAt === undefined ? name : `${name} +${gapText(clock - notedAt)}`)
    if (steps.length > 30) steps.shift()
    notedAt = clock
  }

  const show = (step: ScreenAutoStep, why?: ScreenAutoReason, more: { attempt?: number; nextAt?: number } = {}): AutoScreenAction => {
    state = {
      step,
      attempt: more.attempt ?? attempt,
      max: cfg.maxAttempts,
      ...(why ? { reason: why } : {}),
      ...(more.nextAt !== undefined ? { nextAt: more.nextAt } : {})
    }
    return { type: 'none' }
  }

  const fresh = (): void => {
    attempt = 0
    cur = undefined
    nextAt = undefined
    reason = undefined
    again = false
    stopped = undefined
    alertText = undefined
    manual = false
  }

  /** 电脑的时间被往回拨时，等待和统计都拉回到现在，不然要干等拨回去的那一段 */
  const rewind = (now: number): void => {
    const back = (at: number | undefined): number | undefined => (at === undefined ? undefined : Math.min(at, now))
    for (const o of opens) o.at = Math.min(o.at, now)
    lastOpenAt = back(lastOpenAt)
    noRoomSince = back(noRoomSince)
    notedAt = back(notedAt)
    if (nextAt !== undefined) nextAt = Math.min(nextAt, now + cfg.blankMs)
    if (stopped?.until !== undefined) stopped.until = Math.min(stopped.until, now + HOUR_MS)
    if (userClosed) userClosed.at = Math.min(userClosed.at, now)
    if (!cur) return
    cur.at = Math.min(cur.at, now)
    cur.startedAt = Math.min(cur.startedAt, now)
    cur.landedAt = back(cur.landedAt)
    cur.awaySince = back(cur.awaySince)
    cur.blockedSince = back(cur.blockedSince)
    cur.overAt = back(cur.overAt)
    cur.productSince = back(cur.productSince)
    cur.productSeenAt = back(cur.productSeenAt)
  }

  const pause = (): void => {
    if (!cur) return
    cur.startedAt = clock
    if (cur.landedAt !== undefined) cur.landedAt = clock
    cur.awaySince = undefined
    cur.blockedSince = undefined
  }

  const adopt = (): void => {
    attempt = Math.max(1, attempt)
    nextAt = undefined
    stopped = undefined
    cur = { at: clock, startedAt: clock, seen: true, good: false, noted: new Set() }
  }

  const stop = (why: ScreenAutoReason, more: { auth?: boolean; until?: number } = {}): void => {
    stopped = { reason: why, ...more }
    nextAt = undefined
    note(`停下：${SCREEN_AUTO_REASON_TEXT[why]}`)
    alertText = more.until !== undefined
      ? `直播大屏一小时内重开了好几次还是断（${SCREEN_AUTO_REASON_TEXT[why]}），先停一停，过一会儿再自动连。商品榜和下单提示暂时没有新数，讲解和回复不受影响`
      : why === 'login'
        ? '直播大屏要重新登录，软件先不重试。请点控制台上的“去登录大屏”，登录好后会自己接着连。讲解和回复不受影响'
        : `直播大屏没连上（${SCREEN_AUTO_REASON_TEXT[why]}），不再自动重试。要用的话点“重新连大屏”。讲解和回复不受影响`
  }

  const fail = (now: Try, why: ScreenAutoReason): void => {
    now.overAt = clock
    reason = why
    note(`没成：${SCREEN_AUTO_REASON_TEXT[why]}`)
    again = now.good || why === 'crashed'
    const wasGood = now.good
    now.good = false
    if (wasGood) attempt = 0
    if ((why === 'login' || why === 'role') && !wasGood) {
      // 刚走过入口（会换登录身份）还要登录，再试也一样，等运营处理
      if (now.via === 'entry') return stop(why, { auth: true })
      // 接手来的没走过，下一次从入口开始
      if (now.via === undefined) attempt = 0
    }
    if (attempt >= cfg.maxAttempts) return stop(why)
    nextAt = clock + cfg.retryMs[Math.min(Math.max(attempt - 1, 0), cfg.retryMs.length - 1)]!
    if (why === 'crashed') alertText = '直播大屏意外关闭，正在后台重开，商品榜和下单提示会停一会儿。要是原直播页露在前面了，请点“开启后台运行”，不然软件不会自动讲解和回复'
  }

  const tryOpen = (): AutoScreenAction => {
    opens = opens.filter((o) => clock - o.at < HOUR_MS)
    const reopened = opens.filter((o) => o.again)
    const full = again && reopened.length >= cfg.reopensPerHour ? reopened : opens.length >= cfg.opensPerHour ? opens : undefined
    if (full) {
      const why = reason ?? 'blank'
      stop(why, { until: full[0]!.at + HOUR_MS })
      return show('gaveUp', why, { nextAt: full[0]!.at + HOUR_MS })
    }
    const gate = Math.max(nextAt ?? 0, lastOpenAt === undefined ? 0 : lastOpenAt + cfg.minGapMs)
    if (clock < gate) return show('retrying', reason, { attempt: attempt + 1, nextAt: gate })
    attempt++
    const via: AutoScreenVia = attempt % 2 === 1 ? 'entry' : 'direct'
    cur = { at: clock, via, startedAt: clock, seen: false, good: false, noted: new Set() }
    opens.push({ at: clock, again })
    lastOpenAt = clock
    lastVia = via
    again = false
    nextAt = undefined
    note(`第 ${attempt} 次打开（${via === 'entry' ? '走入口' : '直达'}）`)
    show('opening')
    return { type: 'open', via }
  }

  const placeOf = (input: AutoScreenInput): Place => {
    const { screen, data } = input
    if (!screen.open) return 'none'
    // 商家版从直播列表进，要运营自己登录选场，停在哪都不算错
    if (input.variant === 'shop') return 'right'
    if (screen.stage === 'elsewhere') return 'away'
    if (screen.stage !== 'landed') return 'transit'
    if (screen.roomId !== undefined) return room === undefined || screen.roomId === room ? 'right' : 'other'
    // 不带场次的真实大屏读不到商品；读得到（假页面）就是能用，不去动它
    const { rowsAt = -Infinity } = data
    return rowsAt >= (cur?.at ?? clock - 10_000) && clock - rowsAt < cfg.stallMs ? 'right' : 'bare'
  }

  /** 这一次没成的原因；还在等就是 undefined */
  const failure = (now: Try, place: Place, input: AutoScreenInput, aliveAt: number): ScreenAutoReason | undefined => {
    if (place === 'none') return now.seen ? 'crashed' : clock - now.at >= cfg.createMs ? 'tabsFull' : undefined
    now.seen = true
    if (input.variant === 'shop') {
      now.good = true
      now.blockedSince = undefined
      return undefined
    }
    if (input.screen.failed) return 'loadFailed'
    const { productsLocked } = input.data
    const blocked = place === 'away' && input.screen.login ? 'loginRequired' : input.data.blocked
    if (blocked && blocked !== 'modal' && place !== 'transit') {
      now.blockedSince ??= clock
      if (clock - now.blockedSince < cfg.settleMs) return undefined
      return blocked === 'loginRequired' ? 'login' : blocked === 'roleMismatch' ? 'role' : 'loadFailed'
    }
    now.blockedSince = undefined
    if (place === 'right') {
      now.landedAt ??= clock
      // 弹窗、验证只有运营能处理，重新载入没用
      if (blocked === 'modal' || productsLocked) {
        pause()
        return undefined
      }
    }
    if (now.landedAt === undefined) {
      if (clock - now.startedAt < cfg.landMs) return undefined
      return place === 'transit' ? 'transitStuck' : place === 'bare' ? 'blank' : 'left'
    }
    if (place === 'right' || place === 'transit') now.awaySince = undefined
    else if (clock - (now.awaySince ??= clock) >= cfg.settleMs) return 'left'
    // 落地的时间只记第一次：在大屏和跳转页之间来回跳的，也照样到点
    const quiet = clock - Math.max(now.landedAt, now.good ? aliveAt : 0)
    if (quiet < (now.good ? cfg.stallMs : cfg.blankMs)) return undefined
    return place === 'transit' ? 'transitStuck' : 'blank'
  }

  /** 商品榜现在有没有问题。只在大屏真的停在“商品”时才说列表是空的 */
  const productTrouble = (now: Try, input: AutoScreenInput): ScreenAutoReason | undefined => {
    if (input.data.productsLocked) return 'locked'
    const { section } = input.screen
    if (section === 'product') {
      if (now.productSeenAt === undefined || clock - now.productSeenAt > 60_000) now.productSince = clock
      now.productSeenAt = clock
    }
    if (now.productSince === undefined || now.productSeenAt === undefined || clock - now.productSeenAt > 60_000) return undefined
    return clock - Math.max(now.productSince, input.data.rowsAt ?? 0) >= cfg.blankMs ? 'noProducts' : undefined
  }

  const observe = (now: Try, place: Place, input: AutoScreenInput): void => {
    const once = (name: string, yes: boolean): void => {
      if (!yes || now.noted.has(name)) return
      now.noted.add(name)
      note(name)
    }
    if (place !== now.place) {
      now.place = place
      if (place !== 'none') note(PLACE_TEXT[place])
    }
    if (place !== 'right') return
    once('切商品', input.screen.section === 'product')
    if (input.data.blocked) return
    once('大盘', (input.data.overviewAt ?? -1) >= now.at)
    once('商品行', (input.data.rowsAt ?? -1) >= now.at)
  }

  const step = (raw: AutoScreenInput): AutoScreenAction => {
    if (raw.now < clock) rewind(raw.now)
    clock = raw.now
    // 时间往回拨以后，之前读到的数看着像是“将来”读到的，不能一直当成新的
    const past = (at: number | undefined): number | undefined => (at !== undefined && at <= clock + 5_000 ? at : undefined)
    const data = { ...raw.data, overviewAt: past(raw.data.overviewAt), rowsAt: past(raw.data.rowsAt) }
    const input: AutoScreenInput = { ...raw, data }
    const { screen } = input
    // 坏掉的页面也常写着“暂无数据”，所以要去看大盘时以大盘为准，不认这个
    const emptyAt = !raw.overviewWanted && screen.section === 'product' ? past(raw.data.emptyAt) : undefined
    const shop = input.variant === 'shop'

    if (!input.wanted || !input.live || !input.onConsole) {
      live = false
      noRoomSince = undefined
      alertText = undefined
      pause()
      if (!userClosed?.room) userClosed = undefined
      return show(input.wanted ? 'waitLive' : 'off')
    }
    if (!live) {
      live = true
      // 不知道场次号（商家版）时，重新开播就当成新的一场
      if (room === undefined) fresh()
      note('开播')
    }
    if (input.roomId === undefined) noRoomSince ??= clock
    else {
      noRoomSince = undefined
      if (input.roomId !== room) {
        if (userClosed && userClosed.room === undefined && room === undefined) userClosed.room = input.roomId
        else userClosed = undefined
        room = input.roomId
        fresh()
        note('场次号')
      }
    }

    if (userClosed) {
      if (!screen.open) userClosed.gone = true
      // 关掉以后又出现了：运营从别处点开的
      if (screen.open && (userClosed.gone || clock - userClosed.at >= cfg.settleMs)) userClosed = undefined
      else return show('userClosed')
    }

    const place = placeOf(input)
    const watching = screen.open && !screen.background
    // 断了以后标签又自己出现了：同样是运营从别处点开的，重新计次
    if (cur?.overAt !== undefined) {
      if (place === 'none') cur.gone = true
      else if (cur.gone) fresh()
    }
    if (!cur && (place === 'right' || place === 'transit' || (manual && place === 'away'))) adopt()
    if (cur) observe(cur, place, input)

    const aliveAt = Math.max(data.overviewAt ?? -Infinity, data.rowsAt ?? -Infinity, emptyAt ?? -Infinity)
    if (cur && place === 'right' && !data.blocked && aliveAt >= (cur.overAt ?? cur.at) && clock - aliveAt < cfg.stallMs) {
      cur.good = true
      cur.seen = true
      cur.landedAt ??= clock
      cur.overAt = undefined
      cur.awaySince = undefined
      cur.blockedSince = undefined
      attempt = Math.max(1, attempt)
      nextAt = undefined
      reason = undefined
      again = false
      stopped = undefined
      alertText = undefined
      if (shop) return show('ok')
      const trouble = productTrouble(cur, input)
      // 大盘先到、商品还没切过去的那几秒不算连好；一直没有商品就按 trouble 如实说（只开下单提示时本来就不去看商品）
      const early = !trouble && (data.rowsAt ?? -Infinity) < cur.at && clock - cur.landedAt < cfg.blankMs
      return show(early ? 'landed' : 'ok', trouble)
    }

    if (stopped) {
      const handled = stopped.auth && place === 'right' && !data.blocked
      if (handled && cur) {
        // 运营登录好了：接着看这一页，不算新的一次
        stopped = undefined
        cur.overAt = undefined
        cur.good = false
        cur.startedAt = clock
        cur.landedAt = undefined
      } else if (stopped.until !== undefined && clock >= stopped.until) {
        stopped = undefined
      } else return show('gaveUp', stopped.reason, stopped.until !== undefined ? { nextAt: stopped.until } : {})
    }

    const noRoom = !shop && input.roomId === undefined
    const waitRoom = (): AutoScreenAction => show('waitRoom', clock - (noRoomSince ?? clock) >= cfg.noRoomMs ? 'noRoom' : undefined)
    const showPlace = (): AutoScreenAction => {
      if (place === 'right') return show('landed', data.productsLocked ? 'locked' : undefined)
      if (cur?.landedAt === undefined && (place === 'none' || place === 'bare' || place === 'other')) return show('opening')
      return show('transit')
    }

    if (watching) {
      // 运营正看着：不动它。收到后台以后从头计时，正等着重试的也给它一段时间缓过来
      if (cur) cur.seen = true
      pause()
      if (cur?.overAt !== undefined) nextAt = Math.max(nextAt ?? 0, clock + cfg.blankMs)
      if (noRoom && place !== 'right' && place !== 'transit') return waitRoom()
      if (place === 'right' || place === 'transit') return showPlace()
      return show('landed', place === 'bare' ? 'blank' : screen.login ? 'login' : 'left')
    }
    if (noRoom) {
      pause()
      return waitRoom()
    }
    if (cur && cur.overAt === undefined) {
      const why = failure(cur, place, input, aliveAt)
      // 连着的时候冒出登录提示：等它稳定下来再说，一闪而过的不算断
      if (!why) return cur.good && cur.blockedSince !== undefined ? { type: 'none' } : showPlace()
      fail(cur, why)
      if (stopped) return show('gaveUp', why)
    }
    return tryOpen()
  }

  return {
    step,
    state: () => ({ ...state }),
    trail: () => [...steps],
    alert: () => alertText,
    last: () => ({ ...(lastVia ? { via: lastVia } : {}), ...(lastClosed ? { closed: { ...lastClosed } } : {}) }),
    closed(by) {
      // 点“×”以后标签销毁还会再报一次，不能把“运营关的”盖掉
      if (by === 'other' && userClosed && !userClosed.gone) return
      lastClosed = { by, at: clock }
      note(by === 'user' ? '运营关掉' : '断开')
      if (by === 'other') {
        // 两步之间就开了又崩：标签其实出现过，不是没开成
        if (cur) cur.seen = true
        return
      }
      fresh()
      userClosed = { at: clock, gone: false, ...(room !== undefined ? { room } : {}) }
      show('userClosed')
    },
    manualOpened() {
      note('运营打开')
      fresh()
      userClosed = undefined
      opens = []
      manual = true
    },
    reset() {
      fresh()
      userClosed = undefined
    }
  }
}
