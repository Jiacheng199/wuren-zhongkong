/**
 * D 路自己加的约定（@shared/adapter 里还没有的部分）。集成时建议并进 src/shared/adapter.ts。
 * 这个文件不依赖 electron，主进程和预加载脚本都能引用。
 */
import type { LocateTarget, PageRules, PageSnapshot } from '@shared/adapter'
import type { ActionKind } from '@shared/types'

/** 主进程 → 页面的补充通道（和 PAGE_CHANNELS 一样是一问一答） */
export const PAGE_CHANNELS_EX = {
  /** 主进程马上要在这个坐标发点击，页面据此分清“软件点的”和“运营点的”。payload: ExpectClick */
  expectClick: 'page:expectClick',
  /** 导出“按钮和结构清单”（只在开发时用，只读） */
  probe: 'page:probe',
  /** 读一个表单 / 弹窗的状态（改价窗口）。payload: 规则的 key；回答 FormState */
  readForm: 'page:readForm'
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
