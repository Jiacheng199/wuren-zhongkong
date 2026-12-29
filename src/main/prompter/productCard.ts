/**
 * 弹商品信息（RD-0103）：管弹出、计时、收起、换商品时怎么办。是哪一款、上屏什么由 cardProduct.ts 认。纯逻辑，不依赖 electron。
 *
 * 弹着的时候换了商品，就跟着换成新的那一款、重新计时；新的认不出来就收起来，并告诉中控为什么。旧的一直挂着，主播会照着念错。
 */
import { pageProductId } from '@shared/productCatalog'
import { DEFAULT_PRODUCT_CARD, PRODUCT_CARD_ACK_MS, type ProductCard, type ProductCardConfig, type ProductCardResult, type ProductCardState } from '@shared/productCard'
import type { EngineState, LogEntry } from '@shared/types'

type Explain = NonNullable<EngineState['currentExplain']>

/** 认出来的那一款要上屏的内容；没认出来就是给中控看的原因 */
export type CardPick =
  | { ok: true; explain: Explain; content: Pick<ProductCard, 'cartIndex' | 'name' | 'styleNo' | 'key' | 'more'> }
  | { ok: false; message: string; cartIndex?: number; styleNo?: string }

/** 换商品的那一下，页面上新旧两个会短暂来回跳：新的停住这么久才算换了 */
export const SWITCH_SETTLE_MS = 1_000

type Same = 'yes' | 'no' | 'unsure'
/** 是不是同一款：有编号比编号，没有就看标题和序号。标题一样、序号不一样的说不准：可能只是换了位置，也可能是两条同名的链接 */
export function sameExplain(a: Explain, b: Explain): Same {
  const [x, y] = [pageProductId(a), pageProductId(b)]
  if (x && y) return x === y ? 'yes' : 'no'
  if (a.title && b.title && a.title.trim() !== b.title.trim()) return 'no'
  if (a.cartIndex === b.cartIndex) return 'yes'
  return a.title && b.title ? 'unsure' : 'no'
}

export interface ProductCards {
  getState(): ProductCardState
  setScreenOpen(open: boolean): void
  setConfig(config: ProductCardConfig | undefined): void
  /** 现在讲解的是哪一款，引擎状态每次变都调 */
  noteExplain(explain: EngineState['currentExplain']): void
  /** 中控点的 */
  show(): ProductCardResult
  hide(): void
  shown(id: unknown): void
  dispose(): void
}

export interface ProductCardsOptions {
  pick(): CardPick
  onChange(state: ProductCardState): void
  log?(entry: Pick<LogEntry, 'at' | 'feature' | 'kind' | 'summary' | 'status' | 'detail' | 'cartIndex'>): void
  now?: () => number
}

/** 上屏的内容，不算几号 */
const bodyOf = ({ name, styleNo, key, more }: Pick<ProductCard, 'name' | 'styleNo' | 'key' | 'more'>): string => JSON.stringify([name, styleNo, key, more])

const WHAT = { click: '弹商品信息', auto: '自动弹商品信息', follow: '换了商品，跟着弹商品信息' } as const

export function createProductCards(options: ProductCardsOptions): ProductCards {
  const now = options.now ?? Date.now
  let config = DEFAULT_PRODUCT_CARD
  let screenOpen = false
  let card: ProductCard | null = null
  let seq = 0
  let closing: NodeJS.Timeout | undefined
  /** 等提词屏回报“画出来了” */
  let waiting: { timer: NodeJS.Timeout; what: string } | undefined
  /** 最近认定在讲的那一款；弹着的时候，弹的就是它 */
  let last: Explain | undefined
  /** last 这一款弹过的内容（不算几号）；没弹过就是空的 */
  let popped = ''
  let missed: ProductCardState['missed']
  let switching: { to: Explain; timer: NodeJS.Timeout } | undefined

  const getState = (): ProductCardState => ({ screenOpen, card, ...(missed ? { missed } : {}) })
  const changed = (): void => options.onChange(getState())
  const log = (what: string, about: { cartIndex?: number; styleNo?: string }, status: 'succeeded' | 'failed', detail: string, at = now()): void => {
    const { cartIndex, styleNo } = about
    const which = cartIndex === undefined ? '' : `：${cartIndex} 号${styleNo ? `（货号 ${styleNo}）` : ''}`
    try {
      options.log?.({ at, feature: 'F4', kind: 'productCard', summary: `${what}${which}`, status, detail, ...(cartIndex === undefined ? {} : { cartIndex }) })
    } catch {
      // 日志写不进去（磁盘满、文件被占用）不影响弹，也不能让主程序退出
    }
  }
  /** 这一次弹出的结果只记一条 */
  const settle = (status: 'succeeded' | 'failed', detail: string): void => {
    if (!waiting || !card) return
    clearTimeout(waiting.timer)
    log(waiting.what, card, status, detail, card.at)
    waiting = undefined
  }
  const close = (why = '没显示出来就收起了'): void => {
    if (!card) return
    settle('failed', why)
    clearTimeout(closing)
    card = null
    changed()
  }
  const stopSwitching = (): void => {
    clearTimeout(switching?.timer)
    switching = undefined
  }

  const pick = (): CardPick => {
    if (!screenOpen) return { ok: false, message: '提词屏没开，主播看不到，没弹' }
    try {
      return options.pick()
    } catch {
      // 换商品那条走的是定时器，定时器里抛错会触发一键接管：只是显示，不能连累别的
      return { ok: false, message: '查资料时出错了，没弹' }
    }
  }
  const pop = (how: keyof typeof WHAT, r = pick()): ProductCardResult => {
    if (!r.ok) {
      log(WHAT[how], r, 'failed', r.message)
      if (how !== 'click') {
        missed = { at: now(), message: `${how === 'auto' ? '自动弹' : '换了商品，上一款收起了'}：${r.message}` }
        changed()
      }
      return { ok: false, message: r.message }
    }
    settle('failed', '还没显示出来就又弹了一次')
    clearTimeout(closing)
    stopSwitching()
    missed = undefined
    last = r.explain
    popped = bodyOf(r.content)
    const at = now()
    card = { id: `c${at.toString(36)}-${++seq}`, ...r.content, at, until: at + config.seconds * 1000 }
    waiting = { what: WHAT[how], timer: setTimeout(() => settle('failed', '提词屏没显示出来（可能最小化了或被挡住）'), PRODUCT_CARD_ACK_MS) }
    closing = setTimeout(close, config.seconds * 1000)
    changed()
    return { ok: true }
  }

  return {
    getState,
    setScreenOpen(open) {
      if (open === screenOpen) return
      screenOpen = open
      missed = undefined
      if (card) close('没显示出来提词屏就关了')
      else changed()
    },
    setConfig(next) {
      config = next ?? DEFAULT_PRODUCT_CARD
    },
    noteExplain(explain) {
      // 读不到了：多半是一会儿的事，弹着的照样到点再收
      if (!explain) return stopSwitching()
      if (last && sameExplain(last, explain) === 'yes') {
        stopSwitching()
        last = explain
        // 还是这一款，只是排到别的序号去了
        if (card && card.cartIndex !== explain.cartIndex) {
          card = { ...card, cartIndex: explain.cartIndex }
          changed()
        }
        return
      }
      if (switching && sameExplain(switching.to, explain) === 'yes') return
      stopSwitching()
      switching = {
        to: explain,
        timer: setTimeout(() => {
          switching = undefined
          const unsure = last && sameExplain(last, explain) === 'unsure'
          last = explain
          const r = pick()
          if (unsure && r.ok && bodyOf(r.content) === popped) {
            // 货号、资料都没变，只改几号
            if (card) {
              card = { ...card, cartIndex: r.content.cartIndex }
              changed()
            }
            return
          }
          popped = ''
          if (card) {
            if (!pop('follow', r).ok) close()
          } else if (config.autoOnSwitch && screenOpen) pop('auto', r)
        }, SWITCH_SETTLE_MS)
      }
    },
    show: () => pop('click'),
    hide: () => close(),
    shown(id) {
      if (!card || card.id !== id || card.shownAt !== undefined) return
      const at = now()
      settle('succeeded', `${((at - card.at) / 1000).toFixed(1)} 秒后显示在提词屏上，显示 ${Math.round((card.until - card.at) / 1000)} 秒`)
      card = { ...card, shownAt: at }
      changed()
    },
    dispose() {
      clearTimeout(closing)
      clearTimeout(waiting?.timer)
      stopSwitching()
    }
  }
}
