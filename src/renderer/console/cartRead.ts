/**
 * 操作台：“商品列表读到哪了”和“读全部商品”。纯函数，不碰 React、不碰 window。
 * 读全部商品只发滚轮、不点不输入，所以暂停中、只读模式下都可以点，不跟“讲解”按钮一起置灰。
 */
import type { CartReadStatus } from '@shared/types'
import type { WzkApi } from '@shared/ipc'
import { formatAgo } from './format'

/** 平时多久读一次状态 */
export const CART_READ_POLL_MS = 2500
/** 正在读的时候多久读一次（数字要实时动） */
export const CART_READ_FAST_POLL_MS = 1000

export function cartReadPollMs(status: CartReadStatus | null, busy: boolean): number {
  return busy || status?.state === 'reading' || status?.state === 'waiting' ? CART_READ_FAST_POLL_MS : CART_READ_POLL_MS
}

export interface CartReadLine {
  /** 主要的一行 */
  text: string
  /** ok：读全了；warn：没读全（醒目）；info：正在读 / 在等 */
  tone: 'ok' | 'warn' | 'info'
  /** 下面的小字：在等什么、为什么没在读 */
  sub?: string
}

export function cartCountText(s: CartReadStatus): string {
  const total = s.totalConfirmed && s.total !== undefined ? ` / 共 ${s.total} 个` : ''
  return `已读到 ${s.known} 个${total}`
}

export function cartReadLine(status: CartReadStatus | null | undefined, now: number): CartReadLine | null {
  if (!status) return null
  if (status.state === 'reading') return { text: `正在读… ${cartCountText(status)}`, tone: 'info' }
  if (status.state === 'waiting') return { text: cartCountText(status), tone: 'info', sub: '等软件手上的动作做完再读' }
  if (status.complete) {
    const when = status.lastCompleteAt !== undefined ? `，${formatAgo(status.lastCompleteAt, now)}读全的` : ''
    return { text: `已读全，${status.known} 个${when}`, tone: 'ok' }
  }
  const missing = status.totalConfirmed && status.missing > 0 ? `，还缺 ${status.missing} 个` : ''
  return { text: `${cartCountText(status)}${missing}`, tone: 'warn', sub: status.reason?.message }
}

export interface ReadAllButton {
  label: string
  disabled: boolean
  title: string
}

/** “读全部商品”按钮：只在自己正在读时置灰；暂停、只读都能点 */
export function readAllButton(busy: boolean): ReadAllButton {
  return busy
    ? { label: '正在读…', disabled: true, title: '正在把百应的商品列表滚一遍，几十个商品大约半分钟' }
    : { label: '读全部商品', disabled: false, title: '把百应的商品列表滚一遍读全，再滚回原位（只滚动，不点、不输入）' }
}

export type ReadAllResult = { ok: boolean; message?: string; status: CartReadStatus | null }

/** 读完后的那句话：读全了灰字，没读全琥珀色 */
export function readAllMessage(r: ReadAllResult): { text: string; tone: 'info' | 'warn' } {
  const complete = r.ok && (r.status?.complete ?? true)
  const text = r.message || (complete ? `读全了${r.status ? `，一共 ${r.status.known} 个商品` : ''}` : '没读全')
  return { text, tone: complete ? 'info' : 'warn' }
}

/** 取状态；没有接口、出错都返回 null（旧版本、演示时整块不显示） */
export async function loadCartRead(api: Partial<Pick<WzkApi, 'getCartRead'>> | undefined): Promise<CartReadStatus | null> {
  if (!api || typeof api.getCartRead !== 'function') return null
  try {
    return (await api.getCartRead()) ?? null
  } catch {
    return null
  }
}

/** 点“读全部商品”；没有接口、抛错都给一句话 */
export async function readAllCart(api: Partial<Pick<WzkApi, 'readAllCart'>> | undefined): Promise<ReadAllResult> {
  if (!api || typeof api.readAllCart !== 'function') return { ok: false, message: '这个版本还不能读全部商品', status: null }
  try {
    return await api.readAllCart()
  } catch (e) {
    return { ok: false, message: `没读成：${e instanceof Error ? e.message : String(e)}`, status: null }
  }
}

/** 接口在不在：不在就整块不显示 */
export function hasCartReadApi(api: Partial<Pick<WzkApi, 'getCartRead'>> | undefined): boolean {
  return !!api && typeof api.getCartRead === 'function'
}
