/**
 * D 路自己加的约定（@shared/adapter 里还没有的部分）。集成时建议并进 src/shared/adapter.ts。
 * 这个文件不依赖 electron，主进程和预加载脚本都能引用。
 */
import type { LocateResult, LocateTarget, PageComment, PageRules, PageSnapshot, Rect } from '@shared/adapter'
import type { ActionKind, PageRowTarget } from '@shared/types'

/** 主进程 → 页面的补充通道（和 PAGE_CHANNELS 一样是一问一答） */
export const PAGE_CHANNELS_EX = {
  /** 主进程马上要在这个坐标发点击，页面据此分清“软件点的”和“运营点的”。payload: ExpectClick */
  expectClick: 'page:expectClick',
  /** 导出“按钮和结构清单”（只在开发时用，只读） */
  probe: 'page:probe',
  /** 读一个表单 / 弹窗的状态（改价窗口）。payload: 规则的 key；回答 FormState */
  readForm: 'page:readForm',
  /** 购物车列表现在画出了哪些行、能往哪边滚（虚拟列表用）。payload: CartViewRequest；回答 CartView */
  cartView: 'page:cartView',
  /**
   * 后备：在页面里把商品列表往下滚 deltaY 像素（负数往上）。payload: 数字；回答实际滚了多少。
   * 只在主进程发的滚轮事件不起作用时用（窗口被完全挡住、最小化时页面不处理滚轮）。
   */
  scrollCart: 'page:scrollCart',
  /** 隐藏工作页返回可见前，还原隐藏期间记录的横纵向滚动位置（外层页面与内层滚动容器）。payload: { before?: number } | null；回答还原了几个容器 */
  restoreScroll: 'page:restoreScroll',
  /** 读一个输入框（评论回复框是 'commentInput'）现在的状态。payload: 规则的 key；回答 InputState */
  readInput: 'page:readInput',
  /** 读评论列表（回复评论后回读用）。回答 { user, text }[]，旧的在前、新的在后 */
  readComments: 'page:readComments',
  /**
   * 页面上弹出来的平台提示（message、notification、表单错误这类，常常一两秒就没了）。只读。
   * payload: { watchMs } = 从现在起留意这么多毫秒，之前记下的清掉；payload: null = 读留意到的文字。回答 string[]
   */
  tips: 'page:tips',
  /** 用几套规则各读一遍当前页面，比较谁读得到（只读，不改页面正在用的规则）。payload: PageRules[]；回答 RuleVitals[] */
  tryRules: 'page:tryRules'
} as const

/** 页面 → 主进程的补充事件（单向上报，和 PAGE_EVENTS 一样） */
export const PAGE_EVENTS_EX = {
  explainIntent: 'page:explainIntent',
  /** 帧心跳：页面每隔约 2 秒报一次这段时间画了几帧。payload: FrameBeat */
  frames: 'page:frames'
} as const

/**
 * 帧心跳。页面数 requestAnimationFrame 的回调次数，定时报给主进程。
 * 页面不再刷新（窗口收在后台时偶尔会这样）时 rAF 停了、定时器照跑，就会报 frames: 0；
 * 页面的脚本整个卡死时连报都报不上来。两种情况主进程都算“没有新帧”。
 */
export interface FrameBeat {
  /** 上次报到这次之间画了几帧 */
  frames: number
  /** 上次报到这次隔了多久，毫秒 */
  ms: number
  /** 页面自己认为可见吗（document.visibilityState === 'visible'） */
  visible: boolean
  /** 报的时刻（页面的时钟） */
  at: number
}

/** 上报的评论。比 @shared/adapter 的 PageComment 多两个标记 */
export interface PageCommentEx extends PageComment {
  /** 确定是在列表末尾新追加的 */
  appended?: boolean
  /** 运营翻评论时露出来的、以前没读到过的旧评论，排在同一次重读里读过的那些后面。同时带 snapshotIndex：只记录、不回复，也不当成最新的显示 */
  history?: boolean
}

/** idleProtection = 百应“长时间未操作”保护弹窗；sideMenu = 百应左边的导航菜单，鼠标移上去就展开成一块浮层（RD-0104） */
export type PageBlockerKind = 'idleProtection' | 'sideMenu'

/**
 * 找元素的结果。比 @shared/adapter 的 LocateResult 多一个“为什么不可见”：
 * covered = 在屏幕里、但上面压着别的东西（弹窗、浮层）——滚动也没用，要运营看一眼；
 * offscreen = 不在屏幕里（或者只露出一部分）——滚动列表能解决。
 */
export interface LocateResultEx extends LocateResult {
  /**
   * 为什么不可见：
   * - covered：中心点上压着不相干的东西（弹窗、浮层）——滚动也没用，要运营看一眼；
   * - offscreen：中心点不在屏幕里（或者只露出一部分）——滚动列表能解决；
   * - blocked：中心点在屏幕里，但点到的是按钮外面那一层（按钮本身 pointer-events: none，常见于按钮变灰、页面正在刷新）。
   */
  hidden?: 'covered' | 'offscreen' | 'blocked'
  /** 页面没有在刷新，所以不给能点的位置（这时 hidden 是 blocked） */
  undrawn?: boolean
  /** 按钮是灰的（disabled、aria-disabled="true"）。看得见也不该点 */
  disabled?: boolean
  /** 挡在上面的东西的形状（标签、class、大小、字数；不带文字内容）。covered 时才有；输入框只被盖住一部分、别处还点得到时也有 */
  blocker?: string
  /**
   * 挡在上面的元素属于已知平台保护弹窗时的脱敏枚举标识（不带任何原文）。
   * 输入框只被左边菜单盖住一部分、别处还点得到时，visible 是 true（rect 是露着的那一块），这里也会写 sideMenu
   */
  blockerKind?: PageBlockerKind
  /** 看不见的时候：按钮在哪、视口多大、中心点上是什么（只有数字和形状，不带文字内容），写进失败说明里排查用 */
  diag?: string
}

/** 页面 → 主进程：一问一答的“答”。payload: PageReply */
export const PAGE_REPLY_CHANNEL = 'page:reply'

/** 主进程发给页面的请求：{ id, payload }；页面用 PAGE_REPLY_CHANNEL 带同一个 id 回 */
export interface PageRequest<T = unknown> {
  id: number
  payload: T
}
export type PageReply<T = unknown> = { id: number; ok: true; result: T } | { id: number; ok: false; error: string }

export interface ExpectClick {
  /** 视口内的 CSS 像素坐标 */
  x: number
  y: number
  /** true = 马上要来的是一次软件发的滚轮（不是点击）。用来分清“运营自己在滚”和“软件在滚” */
  wheel?: boolean
  /** 这次滚轮要滚多少（页面里的像素，正数往下）。页面按“位置 + 方向 + 滚动量”认它，认完就作废 */
  deltaY?: number
  /** 马上要来的是软件发的这么多下按键（不是点击，x、y 不用）。页面据此分清“运营在按键盘”和“软件在按” */
  keys?: number
}

export interface SetRulesResult {
  ok: boolean
  /** 写错的规则（会被忽略，对应功能会出现在 missing 里） */
  errors: string[]
}

/** PageSnapshot 之外多读的内容 */
export interface PageSnapshotEx extends PageSnapshot {
  offline?: boolean
  browsing?: boolean
  currentProduct?: string
  observedIdentity?: { account?: string; shop?: string; room?: string }
  /** 双页必须由各自页面独立提供，不能从登录分区或开播时间推断。 */
  liveIdentity?: { account: string; shop: string; room: string }
  /** 页面上显示的“已开播”时长，秒。用来推算开播时间 */
  liveElapsedSec?: number
  /**
   * 购物车是不是只读到了一部分。真实中控台的商品列表是虚拟列表：只有屏幕附近的行存在，
   * 滚出去的行连元素都没有。为 true 时 cart 里只有已画出来的那些行——
   * “cart 里没有 N 号”不等于“没有 N 号”，“没有讲解中的行”不等于“没有在讲解”。
   */
  cartPartial?: boolean
  cartAtEnd?: boolean
  cartRestricted?: boolean
  /** 按滚动区域的总高度估出来的商品总数（cartPartial 时才有，只是估计） */
  cartTotalEstimate?: number
  /** 百应页面当前是否弹出“检测到您长时间未操作”全屏保护遮罩（预加载侧纯只读识别，是否自动点击由主进程受控决定） */
  idleProtectionModal?: boolean
}

export interface CartViewRequest {
  /** 只读取当前列表，不滚动页面。 */
  passive?: boolean
  /** 手动续弹找行时，及时上报途经的在讲商品。仅在 passive 为 true 时生效。 */
  observeExplain?: boolean
}

/** 购物车列表当前的“视野”：画出了哪些行、还能往哪边滚 */
export interface CartView {
  /**
   * 已画出来的行，按页面从上到下：序号、位置（视口内的 CSS 像素）、露出来多少。
   * full = 整行都露在屏幕上、没被挡住；partial = 中间露着，上边或下边被裁掉了；none = 画出来了但看不到（屏幕外的缓冲行）
   */
  rows: { cartIndex: number; rect: Rect; visible: 'full' | 'partial' | 'none' }[]
  /**
   * 发滚轮事件的位置：落在某一行里、而且那个点最上面一层就是这一行（没被弹窗挡住）。
   * 列表被挡住、或者滚不进屏幕时没有。
   */
  wheelPoint?: { x: number; y: number }
  /** 屏幕里露出来的那些行一共多高（用来定一步滚多少，保证不会跳过没看过的行） */
  visibleHeight: number
  /** 一行大概多高 */
  rowHeight: number
  /** 列表已经在最上面 / 最下面了（读不到滚动位置时是 undefined） */
  atStart?: boolean
  atEnd?: boolean
  /**
   * 排查“为什么没法滚”用的数字（只有数量和形状，没有页面上的文字内容）。
   */
  diag?: CartViewDiag
  /** 列表所在的滚动区域现在滚到了哪（像素）。持续讲解滚过去点完要滚回这个位置 */
  scrollTop?: number
  /**
   * 运营上一次自己动页面（滚轮、按下鼠标、触摸）是多少毫秒以前；页面加载后还没动过就没有。
   * 软件自己发的点击和滚轮不算。持续讲解要滚动列表之前先看它：运营刚动过就先不滚。
   */
  operatorInputAgoMs?: number
}

export interface CartViewDiag {
  /** 整行露出、露出一部分、看不到的各有几行 */
  full: number
  partial: number
  hidden: number
  /** 找滚轮落点时试了几个点 */
  tried: number
  /**
   * 选中的落点上最上面一层是什么：row = 就是这一行里的东西；container = 是包着这一行的容器
   * （列表滚动时有的页面会让行暂时点不到，滚轮照样能滚）。没选到落点就没有
   */
  wheelHit?: 'row' | 'container'
  /** 试过的点里，落在视口外的、被别的东西挡住的各有几个 */
  outside: number
  covered: number
  /** 挡在上面的那个东西的形状：标签、role、大小、里面有多少个字（不带文字内容） */
  blocker?: string
  /** 挡在上面的元素属于已知平台保护弹窗时的脱敏枚举标识（不带任何原文） */
  blockerKind?: PageBlockerKind
  /** 列表露在屏幕里的那一块（视口坐标）；整块都不在屏幕里就没有 */
  window?: { y: number; height: number }
  viewport: { width: number; height: number }
  /** 找没找到列表自己的滚动容器 */
  ownScroller: boolean
}

/** 运营手动点了页面上的按钮。比 @shared/adapter 约定的 { kind } 多带了是哪一个 */
export interface ManualActionPayload {
  kind: ActionKind
  cartIndex?: number
  /** 福袋或券的名称 */
  name?: string
  /** 被点的按钮上的文字 */
  text: string
  at: number
  /**
   * 排查“软件自己的点击被当成运营点击”用：这次点击离软件最近一次登记的点击有多久、坐标差多少。
   * 软件从没点过就没有。
   */
  sinceSoftwareClickMs?: number
  softwareClickDistancePx?: number
}

/** 比 @shared/adapter 的 LocateTarget 多出来的目标 */
export type LocateTargetEx =
  | LocateTarget
  /** 购物车某一行里的其他按钮，button 是规则 cart.buttons 里的名字（改价入口是 editPrice） */
  | { type: 'cartButton'; cartIndex: number; button: string; pageTarget?: PageRowTarget }
  /** 表单里的输入框 / 按钮，form 是表单规则的 key（改价窗口是 priceForm） */
  | { type: 'formField'; form: string; field: string }
  | { type: 'formButton'; form: string; button: string }
  /** 单独的输入框，key 是输入框规则的 key（评论回复框是 commentInput）。返回的 text 是它的提示文字 */
  | { type: 'input'; key: string }
  /** 百应“检测到您长时间未操作”闲置保护弹窗内唯一可见的“恢复”按钮（严禁匹配验证码、登录或其他弹窗） */
  | { type: 'idleProtectionResume' }

/** 一个表单 / 弹窗当前的状态 */
export interface FormState {
  /** 窗口是不是开着（标题找得到） */
  open: boolean
  /** 窗口里显示的“正在改哪个商品” */
  info: Record<string, string | undefined>
  fields: Record<string, { found: boolean; value?: string; focused?: boolean; editable?: boolean }>
  buttons: Record<string, { found: boolean; enabled?: boolean }>
}

/** 一个单独的输入框（评论回复框）当前的状态 */
export interface InputState {
  /** 页面上正好找到一个符合规则的输入框 */
  found: boolean
  /** 符合规则的输入框有几个（不是 1 就算没找到） */
  count: number
  value?: string
  /** 输入焦点是不是在它上面（键盘输入会进到有焦点的元素里） */
  focused?: boolean
  editable?: boolean
  /** 它的提示文字 */
  placeholder?: string
  /** 元素类型：textarea / input */
  tag?: string
  /** 焦点不在它上面时：焦点所在的输入框的提示文字（排查“字打到别处去了”用） */
  focusedPlaceholder?: string
  /** 运营到现在一共动过几次页面（滚轮、按下鼠标、触摸、按键盘；软件自己发的不算）。两次读到的数不一样 = 这期间运营动过 */
  operatorInputCount?: number
}

/** 一套规则在当前页面上读到了多少关键的东西。只有数量（live、replyInput 是 0 或 1），不带页面上的文字 */
export interface RuleVitals {
  page: PageSnapshot['page']
  live: number
  /** 序号和标题都读到了的商品行；其中有商品编号或行标识的；有讲解按钮的；在讲解中的；有“弹出讲解卡”的 */
  cart: number
  ids: number
  explain: number
  explaining: number
  pop: number
  comments: number
  replyInput: number
}

export interface PageReadyPayload {
  url: string
  title: string
}

export type { LocateTarget, PageRules }
