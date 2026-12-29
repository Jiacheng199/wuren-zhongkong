/**
 * 操作台（后台操作页第 1 步）：百应页面收到后台后，运营在控制台上直接看商品、点讲解。
 * 这里是纯函数：按序号 / 名称筛选、数据新不新、讲解按钮的状态、点了之后从最近操作里取结果。
 */
import { pageProductId, type StyleNoLookup } from '@shared/productCatalog'
import type { ActionRecord, CartRow, PageWindowState } from '@shared/types'

/** 超过这么久没更新，标成“可能不是最新” */
export const CART_STALE_MS = 15_000
/** 点了“讲解”以后最多等这么久的结果；等不到就恢复按钮，并说明没等到 */
export const EXPLAIN_RESULT_TIMEOUT_MS = 10_000

/** 内嵌百应也需要手动读全和讲解入口。 */
export function showOperator(page: PageWindowState | null | undefined): boolean {
  return page != null
}

/** 百应原页停止刷新时那条红字。藏着时旁边有“查看百应页面”按钮；已经在前面了就说清楚点哪里 */
export function stalledText(page: Pick<PageWindowState, 'hidden'>): string {
  return page.hidden === false
    ? '百应页面停止刷新了，看到的可能不是最新的。一直不动就点标签栏左边的重新加载，软件会暂停，好了再点“恢复”。'
    : '百应原页藏在后面，停止刷新了：这里的商品和讲解状态可能不是最新的，讲解和回复先不点。'
}

/**
 * 按输入筛选。输入纯数字：序号正好等于它的排最前，其次是序号以它开头的（输入 3 时 3、30–39 都在）；
 * 没有这个序号时，四位以上的数字再按货号找，六位以上的也按商品 ID 找；三位以内的只有货号正好就是它才算，免得没读到的号被别的商品顶替、急着点错。
 * 输入文字：标题或货号里包含它的。空输入原样返回（按序号排好）。styleNos 是商品 ID → 货号，还没取到就不按货号找。
 */
export function filterCart(rows: CartRow[], query: string, styleNos?: ReadonlyMap<string, StyleNoLookup>): CartRow[] {
  const sorted = [...rows].sort((a, b) => a.cartIndex - b.cartIndex)
  const q = query.trim().replace(/号$/, '').trim()
  if (!q) return sorted
  const fold = (s: string): string => s.normalize('NFKC').toLowerCase()
  const codesOf = (r: CartRow): string[] => {
    const found = styleNos?.get(pageProductId(r) ?? '')
    return found && typeof found !== 'string' ? found.map(fold) : []
  }
  if (/^\d+$/.test(q)) {
    const n = Number(q)
    const exact = sorted.filter((r) => r.cartIndex === n)
    const prefix = sorted.filter((r) => r.cartIndex !== n && String(r.cartIndex).startsWith(q))
    if (exact.length || prefix.length) return [...exact, ...prefix]
    return sorted.filter((r) => codesOf(r).some((c) => (q.length < 4 ? c === q : c.includes(q))) || (q.length >= 6 && !!pageProductId(r)?.includes(q)))
  }
  const lower = fold(q)
  return sorted.filter((r) => fold(r.title).includes(lower) || codesOf(r).some((c) => c.includes(lower)))
}

export interface Freshness {
  /** “3 秒前更新” / “还没读到商品列表” */
  text: string
  stale: boolean
}

export function cartFreshness(cart: CartRow[] | undefined, cartUpdatedAt: number | undefined, now: number): Freshness {
  if (!cart || cart.length === 0) return { text: '还没读到商品列表', stale: true }
  if (cartUpdatedAt === undefined) return { text: '不知道是什么时候读到的，可能不是最新', stale: true }
  const ms = Math.max(0, now - cartUpdatedAt)
  const sec = Math.floor(ms / 1000)
  const ago = sec < 60 ? `${sec} 秒前更新` : `${Math.floor(sec / 60)} 分钟前更新`
  if (ms > CART_STALE_MS) return { text: `${ago}，可能不是最新`, stale: true }
  return { text: ago, stale: false }
}

/** 点了“讲解”、还在等结果的那一行 */
export interface Inflight {
  cartIndex: number
  startedAt: number
  /** 点的是正在讲解的那一行（再弹一次）：结果是续弹记录，explainNow 成功并带着说明就算完成 */
  repop?: boolean
}

/**
 * explainNow 返回以后怎么办：
 * - 失败：结束等待，红字显示 message；
 * - 再弹一次成功、有说明：结束等待，显示说明；
 * - 讲解成功，或者再弹一次没带说明（这一行还没核对上，软件先到页面上找）：继续从最近操作里等结果，有返回的说明就先显示出来。
 */
export function afterExplainNow(inflight: Inflight, r: { ok: boolean; message?: string }): { keepWaiting: boolean; msg: RowMessage | null } {
  if (!r.ok) return { keepWaiting: false, msg: { cartIndex: inflight.cartIndex, text: r.message ?? '没点成', tone: 'error' } }
  if (inflight.repop && r.message) return { keepWaiting: false, msg: { cartIndex: inflight.cartIndex, text: r.message, tone: 'info' } }
  return { keepWaiting: true, msg: r.message ? { cartIndex: inflight.cartIndex, text: r.message, tone: 'info' } : null }
}

export interface RowMessage {
  cartIndex: number
  text: string
  /** error 红字；info 灰字（成功时的说明） */
  tone: 'error' | 'info'
}

export interface ExplainButton {
  label: string
  disabled: boolean
  /** 鼠标停上去的说明 */
  title?: string
}

export const REPOP_LABEL = '再弹一次'
export const REPOP_TITLE = '再弹一次讲解卡，并接上持续讲解'

/**
 * 讲解按钮的状态。优先级：已暂停 > 只读模式 > 这一行正在点 > 别的行正在点（防连点）> 可以点。
 * 正在讲解的那一行按钮写“再弹一次”：再点 = 再弹一次讲解卡并接上持续讲解。
 */
export function explainButton(opts: { cartIndex: number; paused: boolean; readOnly: boolean; inflight: Inflight | null; explaining?: boolean }): ExplainButton {
  if (opts.paused) return { label: '已暂停', disabled: true, title: '软件已暂停，点上面的“恢复”后才能代点讲解' }
  if (opts.readOnly) return { label: '只读模式', disabled: true, title: '只读模式：到开播配置里打开“允许软件在百应页面上操作”，再重开软件' }
  if (opts.inflight?.cartIndex === opts.cartIndex) return { label: '正在点…', disabled: true }
  const label = opts.explaining ? REPOP_LABEL : '讲解'
  if (opts.inflight) return { label, disabled: true, title: `等 ${opts.inflight.cartIndex} 号点完` }
  return opts.explaining ? { label, disabled: false, title: REPOP_TITLE } : { label, disabled: false }
}

export type InflightOutcome =
  | { done: false }
  /** ok 为 false 时 message 显示在这一行旁边 */
  | { done: true; ok: boolean; message?: string }

const FINAL = new Set(['succeeded', 'failed', 'blocked', 'cancelled', 'expired', 'hinted'])

/**
 * 从最近操作里找这次点讲解的结果：同一序号、kind 为 explain、在点击之后才有结果的记录。
 * 等太久没结果就结束等待，告诉运营去页面上看一眼。
 */
export function inflightOutcome(inflight: Inflight, recent: ActionRecord[], now: number): InflightOutcome {
  const r = recent.find((x) => x.kind === 'explain' && x.cartIndex === inflight.cartIndex && x.statusAt >= inflight.startedAt && FINAL.has(x.status))
  if (r) {
    if (r.status === 'succeeded' || r.status === 'hinted') return { done: true, ok: true }
    return { done: true, ok: false, message: r.detail || (r.status === 'blocked' ? '被拦下了' : r.status === 'cancelled' ? '被取消了' : '没点成') }
  }
  if (now - inflight.startedAt > EXPLAIN_RESULT_TIMEOUT_MS) return { done: true, ok: false, message: '等了 10 秒没等到结果，请看一眼百应页面' }
  return { done: false }
}

/** 价格：整数不带小数，其余保留两位 */
export function formatPrice(price: number | undefined): string {
  if (price === undefined) return ''
  return `¥${Number.isInteger(price) ? price : price.toFixed(2)}`
}
