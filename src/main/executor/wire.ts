/**
 * 接线：把页面桥上报的东西转给引擎。src/main/index.ts 归集成会话管，这里只提供函数。
 *
 * 集成时在 src/main/index.ts 里（createMainWindow 之后）加：
 *
 *   import { installPageAdapter, MOCK_RULES, BAIYING_RULES_DRAFT } from './executor'
 *   const adapter = installPageAdapter({
 *     webContents: main.page.webContents,
 *     engine,
 *     rules: process.env['WZK_MOCK'] === '1' ? MOCK_RULES : BAIYING_RULES_DRAFT
 *   })
 *   // 运营手动校正开播时间（“已经播了 N 分钟”）：adapter.setLiveElapsedMinutes(n)
 *   // 真实页面只接读的一半时：const connection = connectPageToEngine(readOnly, engine); connection.setLiveElapsedMinutes(n)
 *   // 规则以后从配置 / 远程下发时：adapter.bridge.setRules(newRules)
 *   // 上报给引擎的 currentExplain 可能带 unverifiedSince（见 CurrentExplainEx）：正在讲解的那一行滚出屏幕、读不到了，值是沿用的
 *   // 手动点击的详情（几号、按钮文字、离软件点击多久多远）：connect: { onManualAction: (a) => 写进日志 }
 *   // 评论助手（L 路）：adapter.bridge.onComment(...)
 *   // 回复评论（replyComment）：执行器已经支持，引擎把带 replyText 的动作发过来就行；
 *   //   开了回复评论时，开播自检可以用 adapter.bridge.readInput('commentInput') 看回复框找不找得到（found）
 *   // 开播自检（J 路）：adapter.bridge.getSnapshot() 看 loggedIn / missing
 */
import type { PageRules } from '@shared/adapter'
import type { ActionExecutor, Engine } from '@shared/engine'
import type { CartRow, LogEntry } from '@shared/types'
import type { ManualActionPayload, PageSnapshotEx } from '../../preload/page/protocol'
import { createPageBridge, type PageBridgeEx, type PageWebContents } from './bridge'
import { createCartCatalog, type CartCatalog } from './cartCatalog'
import { createCartSweeper, type CartSweepBridge, type CartSweeper, type CartSweepOptions } from './cartSweep'
import { createExecutor, type ExecutorOptions } from './executor'
import { automaticCart } from './autoCart'
import { installBackgroundExplain } from './backgroundExplain'
import { IDLE_MODAL_ALERT_MESSAGE, IDLE_MODAL_HINT, IDLE_MODAL_SUMMON_MESSAGE } from './blockerMessage'
import { createIdleModalDismisser, type IdleModalDismisserOptions } from './idleModalDismiss'
import type { BackgroundExplainState, GuardVerdict, SameSessionDiag } from './sameSessionGuard'

export type EnginePort = Pick<Engine, 'reportPage' | 'noteManualAction' | 'raiseAlert' | 'clearAlert'>

const MISSING_NAMES: Record<string, string> = {
  rules: '页面规则',
  cart: '购物车列表',
  'cart.index': '购物车里的商品序号',
  'cart.editPrice': '商品的改价入口',
  luckyBag: '福袋列表',
  'luckyBag.name': '福袋名称',
  coupon: '优惠券列表',
  'coupon.name': '优惠券名称',
  onlineCount: '在线人数',
  comments: '评论列表',
  commentInput: '评论回复框',
  hostMessageInput: '给主播发消息的输入框'
}

/** 页面上的时长按秒跳，同一场直播每次估出来的开播时间会有不到 1 秒的抖动；差在这个范围内不算变化 */
const LIVE_JITTER_MS = 2000
/** 估计比原来晚了这么多、并且页面上的时长倒退了，才算“新的一场” */
const NEW_SESSION_MS = 3 * 60 * 1000

/** 开播时间是怎么来的（和 EngineState.liveStartSource 一致） */
export type LiveStartSource = 'page' | 'seen' | 'manual'
/**
 * 开播时间是“第一次看到直播中”或运营手动校正的时候，页面读成“没开播”要连续这么久才算真的下播。
 * 运营刷新页面、页面跳转回来时，有几秒到十几秒读不到“直播中”；这时把开播时间清掉再从头记，
 * 下游会当成新的一场直播（脚本重新触发、单场次数清零），运营校正过的时间也丢了。
 */
export const NOT_LIVE_GRACE_MS = 30_000
/**
 * 中控台页面上“找不到某样东西”要连续这么久才告警。
 * 软件刚打开、页面刷新或跳转回来时，页面的框架先出来、商品列表过几秒才画出来；
 * 这几秒里读不到购物车是正常的，不该每次打开都报一条“找不到：购物车列表”。
 */
export const MISSING_GRACE_MS = 15_000

/**
 * 当前讲解的商品。比 EngineState.currentExplain 多一个 unverifiedSince：
 * 真实中控台的商品列表是虚拟列表，正在讲解的那一行滚出屏幕后元素就没了，页面上读不到任何“讲解中”。
 * 这时不能报成“没有在讲解”（提词屏会丢掉当前商品，时间轴会把“又看到它在讲解”当成一次新的切换），
 * 所以保留上一次读到的值，并记下从什么时候起没法核实。
 * 清掉的条件：那一行画出来了、而且不在讲解；别的行在讲解（换成新的）；已经下播。
 */
export interface CurrentExplainEx {
  cartIndex: number
  title: string
  productId?: string
  /** 这一行的行标识，只用来查产品资料，不用来点击 */
  pageRowId?: string
  /** 从这个时间起，正在讲解的那一行没画在页面上，这个值是沿用的、没法核实。读得到时没有这个字段 */
  unverifiedSince?: number
}

export interface ExplainTracker {
  /** 喂一份中控台快照，返回当前认定的讲解商品。live = 现在算不算在直播 */
  update(snap: Pick<PageSnapshotEx, 'at' | 'cart' | 'currentExplainCartIndex'> & Partial<Pick<PageSnapshotEx, 'cartPartial' | 'missing'>>, live: boolean): CurrentExplainEx | undefined
  /** 登出、换场或会话失效时清空沿用的旧值，避免跨场误沿用 */
  reset(): void
}

export function createExplainTracker(): ExplainTracker {
  let last: CurrentExplainEx | undefined
  return {
    update(snap, live) {
      const item = snap.currentExplainCartIndex === undefined ? undefined : snap.cart.find((c) => c.cartIndex === snap.currentExplainCartIndex)
      if (item) {
        last = { cartIndex: item.cartIndex, title: item.title, ...(item.productId ? { productId: item.productId } : {}), ...(item.pageRowId ? { pageRowId: item.pageRowId } : {}) }
        return last
      }
      if (!last) return undefined
      const fullCart = snap.cartPartial === false && snap.cart.length > 0 && !(snap.missing?.includes('cart') || snap.missing?.includes('cart.index'))
      // 上次在讲解的那一行现在画出来了且不在讲解，或整份非虚拟列表不含该行，或已下播：确实停了
      if (!live || fullCart || snap.cart.some((c) => c.cartIndex === last!.cartIndex)) {
        last = undefined
        return undefined
      }
      // 那一行没画出来（滚出屏幕了，或者页面正在重新加载）：沿用上一次的，标上“没法核实”
      if (last.unverifiedSince === undefined) last = { ...last, unverifiedSince: snap.at }
      return last
    },
    reset() {
      last = undefined
    }
  }
}

/** 手动校正最多填这么多分钟（24 小时） */
const MAX_MANUAL_MINUTES = 24 * 60

export interface LiveClock {
  /** 喂一份页面快照，返回当前认定的开播时间（没开播是 undefined） */
  update(snap: Pick<PageSnapshotEx, 'at' | 'live' | 'liveElapsedSec'>): number | undefined
  /** 当前认定的开播时间 */
  startedAt(): number | undefined
  /** 开播时间的来源；没开播是 undefined */
  source(): LiveStartSource | undefined
  /** 运营手动校正：“到 now 这一刻已经播了 minutes 分钟”。没在直播、或者数字不合理时不起作用，返回 false */
  setManualElapsed(minutes: number, now: number): boolean
  /**
   * 到点检查：页面读成“没开播”已经满了宽限时间，就把开播时间清掉。
   * 页面下播后可能不再有任何变化（也就不再有快照），所以要由外面定时调一次。返回当前认定的开播时间。
   */
  expire(now: number): number | undefined
  /** 正在宽限期里的话，宽限到什么时候（没有就是 undefined） */
  graceUntil(): number | undefined
}

/**
 * 推算开播时间。
 *
 * 一、页面上读得到“已开播时长”（来源 page）：每次读数给出一个估计：读到的时刻 − 时长。
 * 页面上的时长显示会滞后（窗口不可见时定时器被降频、页面卡顿、平台自己的计时停住），
 * 滞后只会让估计偏晚，不会偏早。所以同一场直播里只取最早的一次估计，偏晚的一律不理——
 * 否则开播时间往后一跳，下游会当成新的一场直播：脚本重新触发、单场发放次数清零。
 * 只有这些情况才换开播时间：
 * - 页面先变成“没开播”，再开播；
 * - 新估计比原来早了 2 秒以上（之前那次读数是滞后的，这次更准）；
 * - 新估计比原来晚了 3 分钟以上，并且页面上的时长比上次读到的小（计时从头开始了 = 新的一场）。
 *
 * 二、页面上读不到时长（真实的百应中控台就没有这一项；来源 seen）：
 * 开播时间 = 第一次看到“直播中”的那份快照的时间。软件开得比开播晚，它就偏晚，要靠运营校正。
 * 之后要是读到了时长，并且估出来的不比 seen 的晚，就换成 page。
 *
 * 三、运营手动校正（来源 manual）：开播时间 = 校正那一刻 − 填的分钟数。
 * 校正之后不会被 seen 覆盖，也【不会被 page 覆盖】：运营是看着直播间填的，而页面读数只可能偏晚；
 * 再说校正之后开播时间自己又跳一次，运营会搞不清现在按哪个算。想改就再校正一次。
 *
 * 什么时候清掉：页面变成“没开播”。来源是 page 时立刻清（再开播能从时长重新算出同一个时间，不怕清错）；
 * 来源是 seen / manual 时要连续“没开播”满 NOT_LIVE_GRACE_MS 才清，中间又读到“直播中”就当没发生过。
 */
export function createLiveClock(): LiveClock {
  let startedAt: number | undefined
  let source: LiveStartSource | undefined
  let lastElapsedSec: number | undefined
  /** 从什么时候开始读成“没开播”的（只在宽限期里有值） */
  let notLiveSince: number | undefined

  const clear = (): undefined => {
    startedAt = undefined
    source = undefined
    lastElapsedSec = undefined
    notLiveSince = undefined
    return undefined
  }

  const expire = (now: number): number | undefined => {
    if (notLiveSince !== undefined && now - notLiveSince >= NOT_LIVE_GRACE_MS) return clear()
    return startedAt
  }

  return {
    update(snap) {
      if (!snap.live) {
        if (startedAt === undefined || source === 'page') return clear()
        if (notLiveSince === undefined) notLiveSince = snap.at
        return expire(snap.at)
      }
      notLiveSince = undefined
      const elapsed = snap.liveElapsedSec
      if (elapsed === undefined) {
        if (startedAt === undefined) {
          startedAt = snap.at
          source = 'seen'
        }
        return startedAt
      }
      const estimate = snap.at - elapsed * 1000
      const wentBack = lastElapsedSec !== undefined && elapsed < lastElapsedSec
      lastElapsedSec = elapsed
      if (source === 'manual') return startedAt
      if (startedAt === undefined) startedAt = estimate
      else if (source === 'seen') {
        // 读到时长了：估出来的不比“第一次看到”的晚，就用它；更晚说明这次读数滞后了，先不换
        if (estimate > startedAt + LIVE_JITTER_MS) return startedAt
        startedAt = estimate
      } else if (estimate < startedAt - LIVE_JITTER_MS) startedAt = estimate
      else if (estimate > startedAt + NEW_SESSION_MS && wentBack) startedAt = estimate
      source = 'page'
      return startedAt
    },
    startedAt: () => startedAt,
    source: () => source,
    setManualElapsed(minutes, now) {
      if (startedAt === undefined) return false
      if (!Number.isFinite(minutes) || minutes < 0 || minutes > MAX_MANUAL_MINUTES) return false
      startedAt = now - Math.round(minutes * 60_000)
      source = 'manual'
      return true
    },
    expire,
    graceUntil: () => (notLiveSince === undefined ? undefined : notLiveSince + NOT_LIVE_GRACE_MS)
  }
}

/**
 * 该把收在后台的百应页面调出来给运营看的情况（后台操作页）。由集成会话接到“自动调出 + 告警”：
 * - loginExpired：登录失效了（快照 page 是 login，或者 loggedIn 是 false），要运营重新登录；
 * - notConsole：页面不在直播中控台上（跳到了别处），连续 NOT_CONSOLE_GRACE_MS 才报，刷新、跳转回来的那几秒不算；
 * - covered：执行动作时要点的按钮（或者整个商品列表）被弹窗、浮层压着，软件没点。
 *   只是“不在屏幕内”的不算：执行器会先滚动列表去找，找不到才失败，那是普通的执行失败；
 * - idleModal：百应弹出“检测到您长时间未操作”保护弹窗，挡住了商品列表和讲解按钮，需切回原页由运营点击弹窗里的“恢复”。
 */
export type SummonReason = 'loginExpired' | 'notConsole' | 'covered' | 'idleModal'

export interface SummonSignal {
  reason: SummonReason
  /** 给运营看的一句话 */
  message: string
  at: number
  /** 排查用的补充（挡在上面的东西的形状、页面网址的种类之类；不带页面上的文字内容） */
  detail?: string
}

/** 页面不在中控台上要连续这么久才算“跳到别处了” */
export const NOT_CONSOLE_GRACE_MS = 5000
/** 商品列表没变时，cartUpdatedAt 至少隔这么久才重报一次（免得每份快照都触发一次广播） */
export const CART_REFRESH_MS = 30_000

export interface ConnectOptions {
  /** 登录失效、元素找不到时要不要由这里发告警（开播自检接手后可以关掉）。默认开 */
  alerts?: boolean
  /** “找不到某样东西”连续多久才告警，毫秒。默认 MISSING_GRACE_MS */
  missingGraceMs?: number
  /**
   * 页面上每一次被认成“运营手动操作”的点击的详情：点的是几号、按钮上写着什么、
   * 离软件自己最近一次点击有多久、坐标差多少。引擎的操作记录里只有“运营在页面上手动操作”一句，
   * 排查“是不是把软件自己的点击记成了运营的”要看这里。
   */
  onManualAction?: (action: ManualActionPayload) => void
  /** 要不要把商品列表（EngineState.cart / cartUpdatedAt）报给引擎。默认报 */
  cart?: boolean
  /** 该把页面调出来给运营看的情况（见 SummonSignal）。每次进入这种情况调一次 */
  onSummonNeeded?: (signal: SummonSignal) => void
  /** 上面那种情况过去了（重新登录了、回到中控台了）。covered 没有“过去了”，下一次点击成功就算过去 */
  onSummonResolved?: (reason: SummonReason) => void
  /** 是否由 connectPageToEngine 直接发 idleModal 的告警与调出信号（默认 true；installPageAdapter 接入自动恢复控制器时置 false） */
  manageIdleModal?: boolean
}

/** connectPageToEngine 的返回值：本身是“取消接线”的函数（老用法照旧），另外带两个方法 */
export interface PageConnection {
  (): void
  /** 取消接线（和直接调用它一样） */
  dispose(): void
  /**
   * 运营手动校正开播时间：“现在已经播了 minutes 分钟”。会立刻向引擎 reportPage 一次，不等下一份快照。
   * 没在直播（页面没读到“直播中”）或数字不合理时不起作用，返回 false。
   */
  setLiveElapsedMinutes(minutes: number): boolean
  /**
   * 额外喂一份快照（空闲时滚动列表的那边读到的），和页面自己报上来的一样处理：拼进商品列表、更新当前讲解。
   */
  ingest(snapshot: PageSnapshotEx): void
  /** 原页快照交给自动读取器，后台只提交商品目录。 */
  setCartReader(reader: (s: PageSnapshotEx) => void): void
  reportCart(): void
  readonly catalog: CartCatalog
}

/**
 * 页面状态 → engine.reportPage；运营手动点击 → engine.noteManualAction；
 * 登录失效 / 必需元素找不到 → engine.raiseAlert（恢复后 clearAlert）。
 */
export function connectPageToEngine(bridge: Pick<PageBridgeEx, 'onSnapshot' | 'onManualAction'>, engine: EnginePort, options: ConnectOptions = {}): PageConnection {
  const alerts = options.alerts ?? true
  const manageIdleModal = options.manageIdleModal ?? true
  let lastReported = ''
  const liveClock = createLiveClock()
  /** 最近一份中控台快照里要上报的东西（手动校正后要立刻重报一次，用得上） */
  let lastPage: { onlineCount: number | undefined; currentExplain: CurrentExplainEx | undefined } | undefined
  const explainTracker = createExplainTracker()
  let lastIdentityKey: string | undefined
  let sessionInvalidated = false
  const missingGraceMs = Math.max(0, options.missingGraceMs ?? MISSING_GRACE_MS)
  /** 现在缺的东西、从什么时候开始缺的、已经为哪些报过警 */
  let missingNames: string[] = []
  let missingSince: number | undefined
  let missingTimer: ReturnType<typeof setTimeout> | undefined
  let expiryTimer: ReturnType<typeof setTimeout> | undefined
  let loginAlert = false
  let idleModalAlert = false
  let missingAlert = ''
  let reader: ((s: PageSnapshotEx) => void) | undefined
  const reportCart = options.cart ?? true
  const catalog = createCartCatalog()
  let lastCartKey = ''
  let lastCartUpdatedAt: number | undefined
  /** 调出页面的信号：登录失效报过了没有；长时间未操作保护弹窗报过了没有；从什么时候起不在中控台、报过了没有 */
  let loginSignaled = false
  let idleModalSignaled = false
  let notConsoleSince: number | undefined
  let notConsoleSignaled = false
  let notConsoleTimer: ReturnType<typeof setTimeout> | undefined
  let lastNonConsoleKind = ''

  const signal = (reason: SummonReason, message: string, detail?: string): void => {
    try {
      options.onSummonNeeded?.({ reason, message, at: Date.now(), ...(detail ? { detail } : {}) })
    } catch (e) {
      console.error('[page-wire] onSummonNeeded 出错:', e)
    }
  }
  const resolved = (reason: SummonReason): void => {
    try {
      options.onSummonResolved?.(reason)
    } catch (e) {
      console.error('[page-wire] onSummonResolved 出错:', e)
    }
  }

  /** 登录失效、跳到别处：报“该调出页面了”；恢复了报“过去了” */
  function checkSummon(snap: PageSnapshotEx): void {
    const expired = snap.page === 'login' || !snap.loggedIn
    if (expired && !loginSignaled) signal('loginExpired', '百应登录已失效，请调出页面重新登录（登录好以后收回，再手动恢复）')
    if (!expired && loginSignaled) resolved('loginExpired')
    loginSignaled = expired

    if (manageIdleModal) {
      const idleModal = snap.page === 'liveConsole' && snap.loggedIn && snap.idleProtectionModal === true
      if (idleModal && !idleModalSignaled) signal('idleModal', IDLE_MODAL_SUMMON_MESSAGE)
      if (!idleModal && idleModalSignaled) resolved('idleModal')
      idleModalSignaled = idleModal
    }

    const elsewhere = !expired && snap.page !== 'liveConsole'
    if (!elsewhere) {
      if (notConsoleTimer !== undefined) clearTimeout(notConsoleTimer)
      notConsoleTimer = undefined
      notConsoleSince = undefined
      if (notConsoleSignaled) resolved('notConsole')
      notConsoleSignaled = false
      return
    }
    lastNonConsoleKind = snap.page
    notConsoleSince ??= Date.now()
    checkNotConsole()
  }

  function checkNotConsole(): void {
    if (notConsoleSince === undefined || notConsoleSignaled) return
    const left = notConsoleSince + NOT_CONSOLE_GRACE_MS - Date.now()
    if (left > 0) {
      notConsoleTimer ??= setTimeout(() => {
        notConsoleTimer = undefined
        checkNotConsole()
      }, left)
      return
    }
    notConsoleSignaled = true
    signal('notConsole', '百应页面不在直播中控台上了，请点标签栏的“直播中控台”回去', lastNonConsoleKind === 'shopAdmin' ? '页面在抖店后台' : '页面在别的网址上')
  }

  const onSnapshot = (snap: PageSnapshotEx): void => {
    if (alerts) {
      const expired = snap.page === 'login' || !snap.loggedIn
      if (expired && !loginAlert) engine.raiseAlert({ code: 'loginExpired', message: '百应登录已失效，请在左边的页面里重新登录', feature: 'F5' })
      if (!expired && loginAlert) engine.clearAlert('loginExpired')
      loginAlert = expired

      if (manageIdleModal) {
        const idleModal = snap.page === 'liveConsole' && snap.loggedIn && snap.idleProtectionModal === true
        if (idleModal && !idleModalAlert) engine.raiseAlert({ code: 'pageBlocked', feature: 'F5', message: IDLE_MODAL_ALERT_MESSAGE })
        if (!idleModal && idleModalAlert) engine.clearAlert('pageBlocked')
        idleModalAlert = idleModal
      }

      missingNames = snap.page === 'liveConsole' ? snap.missing : []
      checkMissing()
    }
    checkSummon(snap)

    if (snap.page === 'login' || !snap.loggedIn) {
      sessionInvalidated = true
      explainTracker.reset()
    }
    if (reportCart) reader?.(snap)
    if (snap.page !== 'liveConsole') {
      if (reader) report()
      return
    }
    if (snap.loggedIn) {
      const idKey = snap.liveIdentity ? JSON.stringify(snap.liveIdentity) : snap.observedIdentity ? JSON.stringify(snap.observedIdentity) : undefined
      if (sessionInvalidated || (lastIdentityKey && idKey && idKey !== lastIdentityKey)) {
        explainTracker.reset()
        sessionInvalidated = false
      }
      if (idKey) lastIdentityKey = idKey
    }
    if (reportCart && !reader) catalog.ingest(snap)
    liveClock.update(snap)
    const currentExplain = explainTracker.update(snap, snap.loggedIn && (snap.live || liveClock.startedAt() !== undefined))
    lastPage = { onlineCount: snap.onlineCount, currentExplain }
    report()
    scheduleExpiry()
  }

  /**
   * “找不到某样东西”：连续缺了 missingGraceMs 才告警（页面刚加载时读不到是正常的）；一读到就立刻撤掉。
   * 页面停在读不到的状态时不会再有新的快照，所以到点要自己再看一次。
   */
  function checkMissing(): void {
    const key = missingNames.join(',')
    if (!key) {
      if (missingTimer !== undefined) clearTimeout(missingTimer)
      missingTimer = undefined
      missingSince = undefined
      if (missingAlert) engine.clearAlert('elementMissing')
      missingAlert = ''
      return
    }
    const at = Date.now()
    missingSince ??= at
    if (at - missingSince < missingGraceMs) {
      missingTimer ??= setTimeout(() => {
        missingTimer = undefined
        checkMissing()
      }, missingSince + missingGraceMs - at)
      return
    }
    if (key === missingAlert) return
    engine.raiseAlert({ code: 'elementMissing', message: `在中控台页面上找不到：${missingNames.map((m) => MISSING_NAMES[m] ?? m).join('、')}。相关的自动操作不要用，可能是平台改版了` })
    missingAlert = key
  }

  /** 拼好的商品列表，讲解中的那一行按当前讲解标（那一行滚出屏幕了也照样标） */
  function cartRows(): CartRow[] {
    const explaining = lastPage?.currentExplain?.cartIndex
    return catalog.rows().map((r) => ({
      cartIndex: r.cartIndex,
      ...(r.productId !== undefined ? { productId: r.productId } : {}),
      ...(r.pageRowId !== undefined ? { pageRowId: r.pageRowId } : {}),
      title: r.title,
      ...(r.price !== undefined ? { price: r.price } : {}),
      explaining: r.cartIndex === explaining
    }))
  }

  /** 上报当前的页面状态、开播时间和商品列表（和上次一样就不报；几样一起变只报一次） */
  function report(): void {
    if (!lastPage) return
    const liveStartedAt = liveClock.startedAt()
    const liveStartSource = liveClock.source()
    const key = JSON.stringify([lastPage.onlineCount, lastPage.currentExplain, liveStartedAt, liveStartSource])
    const patch: Parameters<EnginePort['reportPage']>[0] = {}
    if (key !== lastReported) {
      lastReported = key
      // 明确写出 undefined：没有人在讲解 / 没开播时，要把引擎里的旧值清掉
      Object.assign(patch, { onlineCount: lastPage.onlineCount, currentExplain: lastPage.currentExplain, liveStartedAt, liveStartSource })
    }
    if (reportCart && (reader || catalog.rows().length > 0)) {
      const cart = cartRows()
      const cartPartial = catalog.partial() === true && !(catalog.totalConfirmed() && catalog.missing().length === 0) ? true : undefined
      const cartKey = JSON.stringify([cart, cartPartial])
      const updatedAt = catalog.oldestSeenAt()
      // 列表变了就报；没变的话“读到的时刻”往后挪了 CART_REFRESH_MS 以上才重报一次
      const fresher = updatedAt !== undefined && (lastCartUpdatedAt === undefined || updatedAt - lastCartUpdatedAt >= CART_REFRESH_MS)
      if (cartKey !== lastCartKey || fresher) {
        lastCartKey = cartKey
        lastCartUpdatedAt = updatedAt
        Object.assign(patch, { cart, cartPartial, cartUpdatedAt: updatedAt })
      }
    }
    if (Object.keys(patch).length > 0) engine.reportPage(patch)
  }

  /** 宽限期到点后再看一次：页面下播后可能不再有快照，得自己把开播时间清掉 */
  function scheduleExpiry(): void {
    const until = liveClock.graceUntil()
    if (until === undefined) {
      if (expiryTimer !== undefined) clearTimeout(expiryTimer)
      expiryTimer = undefined
      return
    }
    if (expiryTimer !== undefined) return
    expiryTimer = setTimeout(() => {
      expiryTimer = undefined
      liveClock.expire(Date.now())
      report()
      scheduleExpiry()
    }, Math.max(0, until - Date.now()) + 50)
  }

  const onManual = (action: ManualActionPayload): void => {
    options.onManualAction?.(action)
    engine.noteManualAction(action.kind)
  }

  const off = [bridge.onSnapshot(onSnapshot), bridge.onManualAction(onManual)]
  const dispose = (): void => {
    off.forEach((f) => f())
    if (expiryTimer !== undefined) clearTimeout(expiryTimer)
    expiryTimer = undefined
    if (missingTimer !== undefined) clearTimeout(missingTimer)
    missingTimer = undefined
    if (notConsoleTimer !== undefined) clearTimeout(notConsoleTimer)
    notConsoleTimer = undefined
  }
  return Object.assign(() => dispose(), {
    dispose,
    ingest: (snapshot: PageSnapshotEx) => onSnapshot(snapshot),
    setCartReader(fn: (s: PageSnapshotEx) => void) { reader = fn },
    reportCart: report,
    catalog,
    setLiveElapsedMinutes(minutes: number): boolean {
      if (!liveClock.setManualElapsed(minutes, Date.now())) return false
      report()
      return true
    }
  })
}

export interface InstallOptions {
  webContents: PageWebContents
  engine: EnginePort & Pick<Engine, 'setExecutor'> & Partial<Pick<Engine, 'getState' | 'subscribe'>>
  rules: PageRules
  executor?: Omit<ExecutorOptions, 'bridge'>
  connect?: ConnectOptions
  /** 可审计日志写入回调（供闲置保护弹窗自动恢复等记录操作日志） */
  log?: (entry: Omit<LogEntry, 'id' | 'at'>) => void
  /** 百应“检测到您长时间未操作”闲置保护弹窗自动点击“恢复”控制器参数（RD-0072） */
  idleModal?: Partial<Pick<IdleModalDismisserOptions, 'enabled' | 'cooldownMs' | 'verifyTimeoutMs' | 'verifyPollMs'>>
  /**
   * 该把收在后台的页面调出来给运营看的情况：登录失效、跳到别处（来自页面快照），
   * 执行动作时按钮或整个商品列表被弹窗挡住（来自执行器）。见 SummonSignal
   */
  onSummonNeeded?: (signal: SummonSignal) => void
  onSummonResolved?: (reason: SummonReason) => void
  /** 后台工作页因弹窗遮挡触发暂停时切回原百应工作页 */
  onSummonOriginal?: () => void
  /**
   * 接管中（运行中）是否允许软件覆盖运营在百应页面上的手动操作，且讲解状态变化不退出接管（RD-0081）。
   * 不传默认返回 true；集成会话可传入 `() => config.get().overrideManualWhileRunning !== false`。
   */
  overrideManualWhileRunning?: () => boolean
  /** 藏着的原页是不是停止刷新了（见 ./stallGuard）：停着时不点、不滚 */
  isStalled?: () => boolean
  /**
   * 读全部商品（见 ./cartSweep）。运营手动要求（adapter.sweeper.readAll()）总是可以用；
   * 传了 sweep 才会空闲时自动读，whyNotAllowed / isAllowed 由集成会话组合（比如页面收在后台、页面在刷新）。
   */
  sweep?: CartSweepSettings
}

/** 读全部商品的设置（集成会话能调的部分） */
export type CartSweepSettings = Partial<
  Pick<CartSweepOptions, 'whyNotAllowed' | 'isAllowed' | 'onStatus' | 'quietMs' | 'stepGapMs' | 'checkEveryMs' | 'refreshEveryMs' | 'retryMs' | 'idleAfterActionMs' | 'maxSteps' | 'endWaitMs' | 'manualWaitMs' | 'onStep' | 'now' | 'sleep' | 'setInterval' | 'clearInterval'>
>

/**
 * 给一条接线装上“读全部商品”。installPageAdapter 会自己装；只读模式（只接了 connectPageToEngine）这样装：
 *
 *   const sweeper = attachCartSweeper({ bridge: readOnly, connection, onStatus })
 *   sweeper.readAll()          // 运营在操作台点“读全部商品”
 *   sweeper.start()            // 要空闲时自动读的话（同时给 whyNotAllowed）
 *
 * 读的时候只发滚轮（主进程按坐标发），不点、不输入。isBusy 不给就当执行器永远不忙（只读模式没有执行器）。
 */
export function attachCartSweeper(options: { bridge: CartSweepBridge; connection: Pick<PageConnection, 'catalog' | 'ingest'>; isBusy?: () => boolean } & CartSweepSettings): CartSweeper {
  const { bridge, connection, isBusy, ...settings } = options
  return createCartSweeper({
    ...settings,
    bridge,
    catalog: connection.catalog,
    ingest: (snap) => connection.ingest(snap),
    isBusy: isBusy ?? (() => false)
  })
}

export interface PageAdapterBackground {
  getState(): BackgroundExplainState
  diagnostics(): SameSessionDiag[]
  describeGuard(snap?: PageSnapshotEx): GuardVerdict | undefined
  whyNotAct(): string | undefined
}

export interface PageAdapter {
  bridge: PageBridgeEx
  setLiveElapsedMinutes(minutes: number): boolean
  /** 接线本身（拼好的商品列表在 connection.catalog） */
  connection: PageConnection
  /** 读全部商品：sweeper.readAll()（运营手动要求）、sweeper.getStatus()（给操作台显示）。传了 sweep 才会自动读 */
  sweeper: CartSweeper
  /** 后台工作页状态、护栏分类与脱敏诊断（单页联调夹具时为 undefined） */
  background?: PageAdapterBackground
  /** 执行器现在在不在干活 */
  isBusy(): boolean
  dispose(): void
}

/** 一步到位：建页面桥、下发规则、建执行器并交给引擎、把页面上报接到引擎 */
export function installPageAdapter(options: InstallOptions): PageAdapter {
  const bridge = createPageBridge(options.webContents, {
    rules: options.rules,
    onRuleErrors: (errors) => options.engine.raiseAlert({ code: 'other', message: `页面规则有 ${errors.length} 处写错了，已忽略：${errors.slice(0, 3).join('；')}` })
  })
  const onSummonNeeded = options.onSummonNeeded ?? options.connect?.onSummonNeeded
  const onSummonResolved = options.onSummonResolved ?? options.connect?.onSummonResolved
  const hasEngineState = typeof options.engine.getState === 'function' && typeof options.engine.subscribe === 'function'
  const idleModalManaged = hasEngineState && options.connect?.manageIdleModal !== true
  const connection = connectPageToEngine(bridge, options.engine, {
    ...options.connect,
    ...(idleModalManaged ? { manageIdleModal: false } : {}),
    ...(onSummonNeeded ? { onSummonNeeded } : {}),
    ...(onSummonResolved ? { onSummonResolved } : {})
  })
  const idleDismisser = idleModalManaged
    ? createIdleModalDismisser({
        bridge,
        engine: options.engine as Pick<Engine, 'getState' | 'subscribe' | 'raiseAlert' | 'clearAlert'>,
        allowAutoClick: true,
        enabled: options.idleModal?.enabled ?? true,
        alerts: options.connect?.alerts ?? true,
        ...(onSummonNeeded ? { onFallbackSummon: onSummonNeeded } : {}),
        ...(onSummonResolved ? { onResolved: () => onSummonResolved('idleModal') } : {}),
        ...(options.log ? { log: options.log } : {}),
        ...(options.idleModal?.cooldownMs !== undefined ? { cooldownMs: options.idleModal.cooldownMs } : {}),
        ...(options.idleModal?.verifyTimeoutMs !== undefined ? { verifyTimeoutMs: options.idleModal.verifyTimeoutMs } : {}),
        ...(options.idleModal?.verifyPollMs !== undefined ? { verifyPollMs: options.idleModal.verifyPollMs } : {})
      })
    : undefined
  const overrideManual = options.overrideManualWhileRunning ?? (() => true)
  const background = installBackgroundExplain(
    options.webContents as Electron.WebContents,
    bridge,
    options.rules,
    options.engine as Engine,
    connection.catalog,
    false,
    options.onSummonOriginal,
    overrideManual,
    options.isStalled
  )
  const inner = createExecutor({
    ...options.executor,
    overrideManualWhileRunning: options.executor?.overrideManualWhileRunning ?? overrideManual,
    bridge,
    backgroundAction: background?.execute,
    onCovered: (info) => {
      options.executor?.onCovered?.(info)
      const isIdle = info.blockerKind === 'idleProtection'
      onSummonNeeded?.({
        reason: isIdle ? 'idleModal' : 'covered',
        message: isIdle
          ? `百应弹出“检测到您长时间未操作”保护弹窗，挡住了${info.label}，软件没有点。${IDLE_MODAL_HINT}`
          : `${info.label}被页面上的弹窗或浮层挡住了，软件没有点。请在百应页面上把它关掉`,
        at: Date.now(),
        ...(info.blocker ? { detail: `挡在上面的是 ${info.blocker}` } : {})
      })
    }
  })
  let busy = 0
  const manual = attachCartSweeper({ ...options.sweep, bridge, connection, isBusy: () => busy > 0 })
  const sweeper = background ? automaticCart(bridge, background, connection, manual, () => busy > 0) : manual
  // 执行器干活前先叫停空闲滚动，等它停稳；干完以后一阵子不滚（免得刚滚到的商品又被滚走）
  const executor: ActionExecutor = {
    async execute(record, signal) {
      busy++
      try {
        await sweeper.pause()
        return await inner.execute(record, signal)
      } finally {
        busy--
        sweeper.noteAction()
      }
    }
  }
  options.engine.setExecutor(executor)
  if (options.sweep) sweeper.start()
  // 页面可能已经加载完了（ready 早就发过）：主动下发一次规则。页面还没准备好时会超时，等它 ready 后自动重发
  void bridge.setRules(options.rules).catch(() => undefined)
  return {
    bridge,
    setLiveElapsedMinutes: (minutes) => connection.setLiveElapsedMinutes(minutes),
    connection,
    sweeper,
    ...(background
      ? {
          background: {
            getState: background.getState,
            diagnostics: background.diagnostics,
            describeGuard: background.describeGuard,
            whyNotAct: background.whyNotAct
          }
        }
      : {}),
    isBusy: () => busy > 0,
    dispose() {
      idleDismisser?.dispose()
      background?.dispose()
      sweeper.stop()
      connection.dispose()
      bridge.dispose()
    }
  }
}
