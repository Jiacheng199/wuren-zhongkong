/**
 * 改价未恢复的检查（需求文档 F1）：从操作日志里找“秒杀改价成功、之后没有对应的恢复原价成功”的商品。
 * 只负责找出来、拼提示文字；不改价。不 import electron。
 *
 * 配对规则：
 * - 日志里带商品信息（productId 或 cartIndex）的，按商品配对：同一个商品后面有 flashEnd 成功，就算恢复了。
 * - 日志里没带商品信息的（现在引擎写的日志就没带，见汇报），只能按先后顺序一对一抵掉：
 *   一条 flashEnd 成功抵掉最早的一条还没抵掉的 flashStart。
 * - 运营在页面上手动点的“恢复原价”（日志里没有 status）认不出是哪个商品，不拿来抵。宁可多提示。
 */
import type { LogEntry } from '@shared/types'

/** 日志里可能带的额外字段（@shared 的 LogEntry 里还没有；引擎以后写了这里就能用上） */
export type FlashLogEntry = LogEntry & {
  actionId?: string
  productId?: string
  cartIndex?: number
  toPrice?: number
  fromPrice?: number
}

export interface UnrestoredFlash {
  /** 改价成功的时间 */
  at: number
  summary: string
  productId?: string
  cartIndex?: number
  toPrice?: number
  fromPrice?: number
}

export interface FlashCheckOptions {
  now?: number
  /** 只看多久以内的改价，默认 48 小时 */
  lookbackMs?: number
}

export const FLASH_LOOKBACK_MS = 48 * 60 * 60 * 1000

const productKey = (e: FlashLogEntry): string | undefined => (e.productId !== undefined ? `id:${e.productId}` : e.cartIndex !== undefined ? `no:${e.cartIndex}` : undefined)

/** entries 的顺序不限（logStore.recent 是新的在前），这里会按时间排好 */
export function findUnrestoredFlash(entries: readonly FlashLogEntry[], options: FlashCheckOptions = {}): UnrestoredFlash[] {
  const now = options.now ?? Date.now()
  const since = now - (options.lookbackMs ?? FLASH_LOOKBACK_MS)
  const ordered = entries
    .filter((e) => (e.kind === 'flashStart' || e.kind === 'flashEnd') && e.status === 'succeeded' && e.at >= since)
    .map((e, i) => ({ e, i }))
    // 时间相同的保持原来的相对顺序不可靠（recent 是倒序），所以相同时间时改价排在恢复前面
    .sort((a, b) => a.e.at - b.e.at || (a.e.kind === b.e.kind ? b.i - a.i : a.e.kind === 'flashStart' ? -1 : 1))
    .map((x) => x.e)

  const open = new Map<string, FlashLogEntry>()
  let anonymous: FlashLogEntry[] = []
  for (const e of ordered) {
    const key = productKey(e)
    if (e.kind === 'flashStart') {
      if (key !== undefined) open.set(key, e)
      else anonymous.push(e)
    } else if (key !== undefined) {
      open.delete(key)
    } else {
      anonymous = anonymous.slice(1)
    }
  }

  return [...open.values(), ...anonymous]
    .sort((a, b) => a.at - b.at)
    .map((e) => ({ at: e.at, summary: e.summary, productId: e.productId, cartIndex: e.cartIndex, toPrice: e.toPrice, fromPrice: e.fromPrice }))
}

const pad = (n: number): string => String(n).padStart(2, '0')
function clock(at: number, now: number): string {
  const d = new Date(at)
  const hm = `${pad(d.getHours())}:${pad(d.getMinutes())}`
  return new Date(now).toDateString() === d.toDateString() ? hm : `${d.getMonth() + 1} 月 ${d.getDate()} 日 ${hm}`
}

/** 拼成一条给运营看的告警文字；最多列 3 个，其余只说数量 */
export function formatUnrestoredFlash(items: readonly UnrestoredFlash[], now: number = Date.now()): string {
  const shown = items.slice(0, 3).map((it) => `“${it.summary}”（${clock(it.at, now)} 改的）`)
  const more = items.length > shown.length ? ` 等 ${items.length} 条` : ''
  return `有秒杀改价后没有恢复原价的商品：${shown.join('、')}${more}。请到中控台核对价格并手动处理，软件不会自动改回`
}
