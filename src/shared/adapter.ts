/**
 * 页面适配层的约定：内置浏览器页面（百应中控台 / 抖店后台）里的预加载脚本 ↔ 主进程。
 * 实现：src/preload/page.ts 和 src/main/executor（D 路）。
 *
 * 原则：
 * - 预加载脚本只“读页面、找元素位置”，不调用 element.click()。
 * - 点击由主进程用 webContents.sendInputEvent 按坐标发出。
 * - 找元素的规则（PageRules）从配置读取，平台改版后改配置即可，支持远程下发。
 */

import type { PageRowTarget } from './types'

export interface Rect {
  x: number
  y: number
  width: number
  height: number
}

export interface CartItem {
  cartIndex: number
  pageRowId?: string
  productId?: string
  title: string
  price?: number
  stock?: number
  /** 百应商品行的本场售出件数和成交金额，只给下单提示核对链接号 */
  sold?: number
  gmvYuan?: number
  explaining: boolean
}

export function matchesPageTarget(target: PageRowTarget, row: Partial<CartItem>): boolean {
  return 'productId' in target
    ? row.productId === target.productId
    : row.pageRowId === target.rowId && row.title === target.title
}

export interface GrantItem {
  kind: 'luckyBag' | 'coupon'
  name: string
  /** 是否处于可发放状态 */
  available: boolean
}

export interface PageSnapshot {
  at: number
  url: string
  page: 'liveConsole' | 'shopAdmin' | 'login' | 'other'
  loggedIn: boolean
  live: boolean
  onlineCount?: number
  currentExplainCartIndex?: number
  cart: CartItem[]
  grants: GrantItem[]
  /** 按规则找不到的必需元素（规则的 key）。开播自检用：非空就关闭对应功能并告警 */
  missing: string[]
}

export interface PageComment {
  /** 本次上报的编号，刷新页面后会变 */
  id: string
  /** 仅在评论行明确给出消息编号时有值 */
  messageId?: string
  /** 首屏或整屏重读时的行号（从 0 起），正常追加不设 */
  snapshotIndex?: number
  at: number
  user: string
  text: string
}

/** 要找的页面元素 */
export type LocateTarget =
  | { type: 'explainButton'; cartIndex: number; pageTarget?: PageRowTarget }
  | { type: 'grantButton'; kind: 'luckyBag' | 'coupon'; name: string }
  | { type: 'rule'; key: string }

export interface LocateResult {
  found: boolean
  rect?: Rect
  /** 元素上实际读到的文字，执行前用来二次核对 */
  text?: string
  visible?: boolean
}

/** 页面元素规则。按按钮文字和页面结构找，不依赖平台打包生成的随机样式名。 */
export interface PageRules {
  version: string
  /** 规则适用的网址前缀 */
  urlPatterns: { liveConsole: string[]; shopAdmin: string[]; login: string[] }
  /** key → 规则。具体结构由 D 路定，这里只约定是可序列化的 JSON */
  rules: Record<string, unknown>
}

/** 主进程 → 页面预加载脚本（ipcRenderer.invoke 风格，一问一答） */
export const PAGE_CHANNELS = {
  setRules: 'page:setRules',
  snapshot: 'page:snapshot',
  locate: 'page:locate'
} as const

/** 页面预加载脚本 → 主进程（ipcRenderer.send，单向上报） */
export const PAGE_EVENTS = {
  ready: 'page:ready',
  snapshotChanged: 'page:snapshotChanged',
  comment: 'page:comment',
  /** 运营手动点了页面上的按钮。payload: { kind: ActionKind } */
  manualAction: 'page:manualAction'
} as const

/** 主进程里给引擎和自检用的页面接口（D 路实现） */
export interface PageBridge {
  getSnapshot(): Promise<PageSnapshot>
  locate(target: LocateTarget): Promise<LocateResult>
  /** 按坐标发一次真实点击。调用方（执行器）负责限速和回读 */
  clickAt(rect: Rect): Promise<void>
  onSnapshot(listener: (snapshot: PageSnapshot) => void): () => void
  onComment(listener: (comment: PageComment) => void): () => void
}
