/**
 * D 路自己加的约定（@shared/adapter 里还没有的部分）。集成时建议并进 src/shared/adapter.ts。
 * 这个文件不依赖 electron，主进程和预加载脚本都能引用。
 */
import type { LocateTarget, PageRules, PageSnapshot, Rect } from '@shared/adapter'
import type { ActionKind } from '@shared/types'

/** 主进程 → 页面的补充通道（和 PAGE_CHANNELS 一样是一问一答） */
export const PAGE_CHANNELS_EX = {
  /** 主进程马上要在这个坐标发点击，页面据此分清“软件点的”和“运营点的”。payload: ExpectClick */
  expectClick: 'page:expectClick',
  /** 导出“按钮和结构清单”（只在开发时用，只读） */
  probe: 'page:probe',
  /** 读一个表单 / 弹窗的状态（改价窗口）。payload: 规则的 key；回答 FormState */
  readForm: 'page:readForm',
  /** 购物车列表现在画出了哪些行、能往哪边滚（虚拟列表用）。payload: { passive?: boolean }（true = 只看不动）；回答 CartView */
  cartView: 'page:cartView',
  /**
   * 后备：在页面里把商品列表往下滚 deltaY 像素（负数往上）。payload: 数字；回答实际滚了多少。
   * 只在主进程发的滚轮事件不起作用时用（窗口被完全挡住、最小化时页面不处理滚轮）。
   */
  scrollCart: 'page:scrollCart'
} as const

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
}

export interface SetRulesResult {
  ok: boolean
  /** 写错的规则（会被忽略，对应功能会出现在 missing 里） */
  errors: string[]
}

/** PageSnapshot 之外多读的内容 */
export interface PageSnapshotEx extends PageSnapshot {
  /** 页面上显示的“已开播”时长，秒。用来推算开播时间 */
  liveElapsedSec?: number
  /**
   * 购物车是不是只读到了一部分。真实中控台的商品列表是虚拟列表：只有屏幕附近的行存在，
   * 滚出去的行连元素都没有。为 true 时 cart 里只有已画出来的那些行——
   * “cart 里没有 N 号”不等于“没有 N 号”，“没有讲解中的行”不等于“没有在讲解”。
   */
  cartPartial?: boolean
  /** 按滚动区域的总高度估出来的商品总数（cartPartial 时才有，只是估计） */
  cartTotalEstimate?: number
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
  /** 列表所在的滚动区域现在滚到了哪（像素）。持续讲解滚过去点完要滚回这个位置 */
  scrollTop?: number
  /**
   * 运营上一次自己动页面（滚轮、按下鼠标、触摸）是多少毫秒以前；页面加载后还没动过就没有。
   * 软件自己发的点击和滚轮不算。持续讲解要滚动列表之前先看它：运营刚动过就先不滚。
   */
  operatorInputAgoMs?: number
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
  | { type: 'cartButton'; cartIndex: number; button: string }
  /** 表单里的输入框 / 按钮，form 是表单规则的 key（改价窗口是 priceForm） */
  | { type: 'formField'; form: string; field: string }
  | { type: 'formButton'; form: string; button: string }

/** 一个表单 / 弹窗当前的状态 */
export interface FormState {
  /** 窗口是不是开着（标题找得到） */
  open: boolean
  /** 窗口里显示的“正在改哪个商品” */
  info: Record<string, string | undefined>
  fields: Record<string, { found: boolean; value?: string; focused?: boolean; editable?: boolean }>
  buttons: Record<string, { found: boolean; enabled?: boolean }>
}

export interface PageReadyPayload {
  url: string
  title: string
}

export type { LocateTarget, PageRules }
