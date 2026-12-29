/** 控制台上“弹商品信息”的那一条写什么。纯函数，不碰 React、不碰 window */
import { PRODUCT_CARD_ACK_MS, type ProductCardState } from '@shared/productCard'
import { SENT_GONE_MS, type SentRow } from './prompterMessage'

/** 接着上次画的往下算：收起、到点以后原地再留一会儿，免得点“收起”的第二下点到底下的“讲解” */
export function cardRow(prev: SentRow | null, state: ProductCardState | null, now: number): SentRow | null {
  const card = state?.card
  if (!card || now >= card.until) {
    if (!prev) return null
    if (prev.goneAt === undefined) return { ...prev, note: '已收起', tone: 'muted', title: '提词屏上已经没有了', goneAt: now }
    return now - prev.goneAt < SENT_GONE_MS ? prev : null
  }
  const row = { id: card.id, text: `${card.cartIndex} 号 ${card.name}`, urgent: false }
  if (card.shownAt !== undefined) {
    // 界面的时钟会晚一点，刚弹出去时别写成多一秒
    return { ...row, note: `剩 ${Math.ceil((card.until - Math.max(now, card.at)) / 1000)} 秒`, tone: 'ok', title: '提词屏上正显示着这一款的资料' }
  }
  if (now - card.at < PRODUCT_CARD_ACK_MS) return { ...row, note: '正在显示…', tone: 'muted', title: '已经发给提词屏，等它画出来' }
  return { ...row, note: '没显示出来', tone: 'warn', title: '提词屏没有画出来：可能最小化了，或者被别的窗口挡住' }
}
