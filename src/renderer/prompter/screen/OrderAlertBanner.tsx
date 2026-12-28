/** 提词屏上的下单提示（RD-0089）：直播大屏的成交数涨了，亮一条 8 秒，自己消失。 */
import type { OrderAlert, OrderAlertState } from '@shared/prompterScreen'
import { formatYuan } from '../productRankLogic'

/** 一条提示亮多久；最后这一小段用来淡出（界面每 0.25 秒刷新一次，留两次刷新的余量） */
export const ORDER_ALERT_SHOW_MS = 8_000
export const ORDER_ALERT_LEAVE_MS = 500

/** 大屏断过以后，“可能漏了几单”那一行留多久 */
export const ORDER_MISSED_SHOW_MS = 45_000

export interface OrderAlertView {
  id: string
  /** “+2 单” */
  orders?: string
  /** “¥398” */
  amount?: string
  /** “3 号”“3、5 号”“3、5 号等” */
  items?: string
  leaving: boolean
}

const positive = (n: number | undefined): n is number => n !== undefined && Number.isFinite(n) && n > 0

/** 一单的金额要看得到角分（¥19.9），上万的和商品榜写法一样 */
const amountText = (yuan: number): string => (yuan >= 10_000 ? formatYuan(yuan) : `¥${yuan.toLocaleString('en-US', { maximumFractionDigits: 2 })}`)

function itemsText(cartIndexes: number[] | undefined): string | undefined {
  const list = (cartIndexes ?? []).filter((i) => Number.isInteger(i) && i > 0)
  if (list.length === 0) return undefined
  return `${list.slice(0, 2).join('、')} 号${list.length > 2 ? '等' : ''}`
}

/** 该亮的那一条：只看最新一条，过了 8 秒、或者单数和金额都没有，就没有 */
export function orderAlertView(recent: readonly OrderAlert[], now: number): OrderAlertView | null {
  const latest = recent[0]
  if (!latest) return null
  const age = now - latest.at
  // 界面的时钟最多晚 0.25 秒，刚到的提示会“早于现在”
  if (age >= ORDER_ALERT_SHOW_MS || age < -1000) return null
  const orders = positive(latest.orders) ? `+${latest.orders} 单` : undefined
  const amount = positive(latest.amountYuan) ? amountText(latest.amountYuan) : undefined
  if (!orders && !amount) return null
  return { id: latest.id, orders, amount, items: itemsText(latest.cartIndexes), leaving: age >= ORDER_ALERT_SHOW_MS - ORDER_ALERT_LEAVE_MS }
}

export function OrderAlertBanner({ state, now }: { state: OrderAlertState | undefined; now: number }) {
  if (!state || state.status === 'off') return null
  const view = orderAlertView(state.recent, now)
  if (view) {
    return (
      <div className="ps-order-slot">
        {/* key 用提示的编号：同一条重画时不会再播一遍动画，来了新的才换 */}
        <div key={view.id} className={`ps-order${view.leaving ? ' ps-order-leaving' : ''}`} role="status" data-testid="prompter-order-alert" data-order-id={view.id}>
          <span className="ps-order-title">新成交</span>
          {view.orders && <span className="ps-order-main pp-num">{view.orders}</span>}
          {view.amount && <span className="ps-order-main pp-num">{view.amount}</span>}
          {view.items && <span className="ps-order-items pp-num">· {view.items}</span>}
        </div>
      </div>
    )
  }
  if (state.status === 'noData') {
    return (
      <div className="ps-order-nodata" data-testid="prompter-order-nodata">
        直播大屏上读不到成交数，有新订单时不会提示
      </div>
    )
  }
  const missed = state.missed
  if (missed && missed.orders > 0 && now - missed.at < ORDER_MISSED_SHOW_MS && now - missed.at > -1000) {
    return (
      <div className="ps-order-nodata" data-testid="prompter-order-missed">
        刚才大屏断过一下，可能有 {missed.orders} 单没提示到
      </div>
    )
  }
  return null
}
