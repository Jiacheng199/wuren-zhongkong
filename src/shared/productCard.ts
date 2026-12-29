/**
 * 弹商品信息（RD-0103）：中控在控制台点一下，提词屏整屏换成正在讲解的那一款的资料，几秒后回到原来的样子。
 *
 * - 只在这台电脑的提词屏上显示，不碰百应页面：暂停中、只读模式、没开播（只要认得出商品）都能弹，一键接管不影响它。
 * - 内容只来自产品信息表里能公开的列（productCatalog.ts 的 PRODUCT_FACT_COLUMNS），空的列不显示。
 */
import type { ProductFact } from './productCatalog'

/** 显示几秒 */
export const PRODUCT_CARD_SECONDS = { min: 3, max: 30, default: 5 } as const
/** 弹出去这么久提词屏还没画出来，就告诉中控 */
export const PRODUCT_CARD_ACK_MS = 3_000

export interface ProductCardConfig {
  seconds: number
  /** 换了讲解的商品就自动弹一次 */
  autoOnSwitch: boolean
}
export const DEFAULT_PRODUCT_CARD: ProductCardConfig = { seconds: PRODUCT_CARD_SECONDS.default, autoOnSwitch: false }

/** 重点列，按这个先后排 */
const KEY_LABELS = ['跟高', '增高', '内里材料', '内里加绒', '加绒克数', '尺码建议', '尺码范围'] as const
/** 其余的，放不下时从最后一个开始不显示 */
const MORE_LABELS = ['鞋面材料', '材质', '大底材料', '中底材料', '颜色', '特殊工艺', '卖点'] as const

/** 资料分成重点和其余两份；不在这两份名单里的（比如品牌，名称里就有）不上屏 */
export function splitCardFacts(facts: readonly ProductFact[]): Pick<ProductCard, 'key' | 'more'> {
  const pick = (labels: readonly string[]): ProductFact[] =>
    labels.flatMap((label) => {
      const value = facts.find((f) => f.label === label)?.value.trim()
      // 太长的在收表时已经截成“…”，正好截在数字中间的话，剩下半个数字会念错
      return value ? [{ label, value: value.replace(/[\d.~～—-]+…$/, '…') }] : []
    })
  return { key: pick(KEY_LABELS), more: pick(MORE_LABELS) }
}

export interface ProductCard {
  id: string
  cartIndex: number
  name: string
  /** 公司货号；没填就没有 */
  styleNo?: string
  key: ProductFact[]
  more: ProductFact[]
  at: number
  until: number
  /** 提词屏真的画出来的时间；没有就是还没画出来 */
  shownAt?: number
}

export interface ProductCardState {
  /** 提词屏窗口开着（加载好了） */
  screenOpen: boolean
  card: ProductCard | null
  /** 换商品时软件自己要弹、没弹成：为什么、什么时候。中控没点过，得主动告诉他 */
  missed?: { at: number; message: string }
}

/** message 是直接给中控看的一句话：为什么没弹 */
export type ProductCardResult = { ok: true } | { ok: false; message: string }

export const PRODUCT_CARD_IPC = {
  get: 'productCard:get',
  changed: 'productCard:changed',
  show: 'productCard:show',
  hide: 'productCard:hide',
  shown: 'productCard:shown'
} as const

/** window.wzkPrompter.productCard */
export interface ProductCardApi {
  /** 取一次现在的状态，并开始收 onChange */
  get(): Promise<ProductCardState>
  onChange(listener: (state: ProductCardState) => void): () => void
  /** 弹正在讲解的那一款；已经弹着就重新计时 */
  show(): Promise<ProductCardResult>
  hide(): Promise<void>
  /** 提词屏画出来以后回报 */
  shown(id: string): void
}
