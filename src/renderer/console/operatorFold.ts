/**
 * 操作台折叠：折叠后只留一行摘要（正在讲解哪一个 + 商品读到多少），不显示商品列表和搜索框。
 * 折叠只是不显示：面板本身一直挂着，商品列表的读取和轮询在上层（source.ts 的 useCartRead / 引擎状态），
 * 点讲解后等结果、搜索框里的字都留在面板里，折叠再展开不丢。
 * 折叠状态记在这台电脑上（localStorage），不进开播配置。纯函数，不碰 React、不碰 window。
 */
import type { CartReadStatus, CartRow, EngineState } from '@shared/types'

export const OPERATOR_FOLD_KEY = 'wzk.console.operatorFolded'

/** 只用到 localStorage 的这两个方法，测试时换成假的 */
export type FoldStorage = Pick<Storage, 'getItem' | 'setItem'>

/** 读折叠状态；没存过、存储用不了都当作展开 */
export function loadFolded(storage: FoldStorage | null | undefined): boolean {
  try {
    return storage?.getItem(OPERATOR_FOLD_KEY) === '1'
  } catch {
    return false
  }
}

/** 存折叠状态；存不进去（存储满了、被禁了）就算了，本次照样折叠 */
export function saveFolded(storage: FoldStorage | null | undefined, folded: boolean): void {
  try {
    storage?.setItem(OPERATOR_FOLD_KEY, folded ? '1' : '0')
  } catch {
    // 忽略
  }
}

/** 折叠 / 展开各显示哪几块 */
export interface OperatorSections {
  /** 折叠时的那一行摘要 */
  summary: boolean
  /** “读全部商品”和读到哪了的那一条 */
  readBar: boolean
  search: boolean
  list: boolean
  /** 后台页面停止刷新的警告：跟安全有关，折叠了也照样显示 */
  stalledWarning: boolean
}

export function operatorSections(folded: boolean): OperatorSections {
  return folded
    ? { summary: true, readBar: false, search: false, list: false, stalledWarning: true }
    : { summary: false, readBar: true, search: true, list: true, stalledWarning: true }
}

/** 标题超过这么多字就截断（界面上还会按宽度再截一次） */
export const SUMMARY_TITLE_MAX = 14

export function truncateTitle(title: string, max = SUMMARY_TITLE_MAX): string {
  const chars = Array.from(title.trim())
  return chars.length > max ? `${chars.slice(0, max).join('')}…` : chars.join('')
}

export interface OperatorSummary {
  /** “讲解中 5 号 羊毛围巾” / “没有商品在讲解” */
  explainText: string
  /** 正在讲解的序号；没在讲解为 undefined（摘要里的“再弹一次”按钮看它） */
  explainingIndex?: number
  /** 讲解的完整标题，鼠标放上去看 */
  explainTitle?: string
  /** “已读到 41 个 / 共约 56 个” / “已读全 56 个” / “正在读… 已读到 46 个” */
  countText: string
  /** 没读全时醒目一点 */
  countWarn: boolean
}

function countText(status: CartReadStatus | null | undefined, cart: CartRow[] | undefined): { text: string; warn: boolean } {
  if (status) {
    const of = status.total === undefined ? '' : ` / 共${status.totalConfirmed ? '' : '约'} ${status.total} 个`
    if (status.state === 'reading') return { text: `正在读… 已读到 ${status.known} 个${of}`, warn: false }
    if (status.complete) return { text: `已读全 ${status.known} 个`, warn: false }
    return { text: `已读到 ${status.known} 个${of}`, warn: status.state !== 'waiting' }
  }
  if (!cart || cart.length === 0) return { text: '还没读到商品', warn: true }
  return { text: `已读到 ${cart.length} 个`, warn: false }
}

export function operatorSummary(opts: {
  cart: CartRow[] | undefined
  currentExplain: EngineState['currentExplain']
  cartRead: CartReadStatus | null | undefined
}): OperatorSummary {
  const row = opts.cart?.find((r) => r.explaining)
  const index = row?.cartIndex ?? opts.currentExplain?.cartIndex
  const title = row?.title ?? opts.currentExplain?.title
  const count = countText(opts.cartRead, opts.cart)
  if (index === undefined) return { explainText: '没有商品在讲解', countText: count.text, countWarn: count.warn }
  return {
    explainText: `讲解中 ${index} 号${title ? ` ${truncateTitle(title)}` : ''}`,
    explainingIndex: index,
    explainTitle: title,
    countText: count.text,
    countWarn: count.warn
  }
}

/** 标题行那个按钮上的字和读屏文字 */
export function foldToggle(folded: boolean): { arrow: string; label: string; aria: string } {
  return folded ? { arrow: '▸', label: '展开', aria: '展开操作台' } : { arrow: '▾', label: '收起', aria: '收起操作台' }
}
