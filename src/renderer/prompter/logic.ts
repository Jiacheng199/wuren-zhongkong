/**
 * 提词屏的纯函数：从引擎状态和本场配置算出要显示的文字。
 * 不碰 DOM、不读时钟，时间一律由调用方传入，方便单元测试。
 */
import type { ActionRecord, ActionStatus, EngineState, Product, SessionConfig, UpcomingItem } from '@shared/types'
import { pageProductId, SHOP_PRODUCT_ID } from '@shared/productCatalog'

/** 提醒在提词屏上停留多久（毫秒），最后 NOTICE_FADE_MS 内淡出 */
export const NOTICE_TTL_MS = 20_000
export const NOTICE_FADE_MS = 3_000
/** 在线人数趋势：和多久以前比 */
export const TREND_WINDOW_MS = 60_000
/** 在线人数样本最多保留多久（用于小折线） */
export const SAMPLE_KEEP_MS = 10 * 60_000

// ───────────── 商品 ─────────────

export interface ProductLabel {
  cartIndex: number
  /** 短名；没有短名用标题；都没有为空串 */
  name: string
}

/** 按序号找商品的短名，没有短名用标题，配置里没有这个序号就用页面上读到的标题 */
export function productName(cartIndex: number, products: readonly Product[] | undefined, fallbackTitle?: string, pageId?: string): string {
  const p = products?.find((x) => x.cartIndex === cartIndex)
  if (p && pageId && SHOP_PRODUCT_ID.test(p.id) && p.id !== pageId) return fallbackTitle?.trim() ?? ''
  return p?.shortName?.trim() || p?.title?.trim() || fallbackTitle?.trim() || ''
}

/** “3 号 小白鞋” */
export function formatProduct(label: ProductLabel): string {
  return label.name ? `${label.cartIndex} 号 ${label.name}` : `${label.cartIndex} 号`
}

/** 当前讲解的商品；没有讲解时为 null */
export function currentProduct(state: Pick<EngineState, 'currentExplain'>, config: Pick<SessionConfig, 'products'> | null): ProductLabel | null {
  const cur = state.currentExplain
  if (!cur) return null
  return { cartIndex: cur.cartIndex, name: productName(cur.cartIndex, config?.products, cur.title, pageProductId(cur)) }
}

// ───────────── 时间 ─────────────

/** 剩余时间的中文写法，秒数向上取整（还剩 0.2 秒时显示“1 秒”，不提前显示 0） */
export function formatRemaining(ms: number): string {
  const total = Math.max(0, Math.ceil(ms / 1000))
  if (total < 60) return `${total} 秒`
  const h = Math.floor(total / 3600)
  const m = Math.floor((total % 3600) / 60)
  const s = total % 60
  if (h > 0) return m > 0 ? `${h} 小时 ${m} 分` : `${h} 小时`
  return s > 0 ? `${m} 分 ${s} 秒` : `${m} 分`
}

/** 倒数用的秒数：向上取整，最小 0 */
export function secondsLeft(deadlineAt: number | undefined, now: number): number {
  if (deadlineAt === undefined) return 0
  return Math.max(0, Math.ceil((deadlineAt - now) / 1000))
}

/** 开播时长 “1:02:03” / “12:05” */
export function formatElapsed(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000))
  const h = Math.floor(total / 3600)
  const m = Math.floor((total % 3600) / 60)
  const s = total % 60
  const pad = (n: number): string => String(n).padStart(2, '0')
  return h > 0 ? `${h}:${pad(m)}:${pad(s)}` : `${pad(m)}:${pad(s)}`
}

// ───────────── 下一个脚本动作 ─────────────

/** 已经到点但时间轴还没撤下的条目，最多再显示这么久（显示为“马上”） */
const UPCOMING_GRACE_MS = 3_000

/** upcoming 里最近一条没被跳过、还没过点的 */
export function nextUpcoming(upcoming: readonly UpcomingItem[], now: number): UpcomingItem | null {
  let best: UpcomingItem | null = null
  for (const u of upcoming) {
    if (u.skipped || u.dueAt < now - UPCOMING_GRACE_MS) continue
    if (!best || u.dueAt < best.dueAt) best = u
  }
  return best
}

/** “2 分 10 秒后：发福袋” / “马上：发福袋” */
export function formatUpcoming(item: UpcomingItem, now: number): { when: string; what: string; text: string } {
  const ms = item.dueAt - now
  const when = ms <= 0 ? '马上' : `${formatRemaining(ms)}后`
  return { when, what: item.summary, text: `${when}：${item.summary}` }
}

// ───────────── 倒数 / 等确认 ─────────────

export interface PendingView {
  id: string
  phase: 'countdown' | 'confirm'
  /** 给主播看的状态词 */
  phaseText: string
  summary: string
  seconds: number
}

/** 正在倒数和等确认的动作，快到期的排前面 */
export function pendingViews(pending: readonly ActionRecord[], now: number): PendingView[] {
  return pending
    .filter((p) => p.status === 'countdown' || p.status === 'pendingConfirm')
    .map<PendingView>((p) => ({
      id: p.id,
      phase: p.status === 'countdown' ? 'countdown' : 'confirm',
      phaseText: p.status === 'countdown' ? '即将执行' : '等中控确认',
      summary: p.summary,
      seconds: secondsLeft(p.deadlineAt, now)
    }))
    .sort((a, b) => a.seconds - b.seconds)
}

// ───────────── 给主播的提醒 ─────────────

export interface NoticeView {
  id: string
  /** prompterNotice：脚本给主播的话；switch：提示档下“该切到 N 号了” */
  type: 'notice' | 'switch'
  text: string
  at: number
  /** 0–1，最后 NOTICE_FADE_MS 内从 1 降到 0 */
  opacity: number
}

const DEAD_STATUSES: ReadonlySet<ActionStatus> = new Set(['blocked', 'cancelled', 'expired', 'failed'])

/**
 * 还在显示期内的提醒，最新的排前面。
 * - prompterNotice 动作：显示 summary（没被拦下、没被取消的）
 * - 提示档下的讲解（explain 且 status 为 hinted）：显示“该切到 3 号 小白鞋 了”；
 *   如果当前讲解已经是这个商品，说明已经切过去了，不再显示
 */
export function activeNotices(
  state: Pick<EngineState, 'recent' | 'currentExplain'>,
  config: Pick<SessionConfig, 'products'> | null,
  now: number,
  ttl = NOTICE_TTL_MS,
  fade = NOTICE_FADE_MS
): NoticeView[] {
  const out: NoticeView[] = []
  for (const r of state.recent) {
    const at = r.createdAt
    const age = now - at
    if (age < 0 || age >= ttl) continue
    let view: Omit<NoticeView, 'opacity'> | null = null
    if (r.kind === 'prompterNotice' && !DEAD_STATUSES.has(r.status)) {
      const text = r.summary.trim()
      if (text) view = { id: r.id, type: 'notice', text, at }
    } else if (r.kind === 'explain' && r.status === 'hinted' && r.cartIndex !== undefined) {
      if (state.currentExplain?.cartIndex !== r.cartIndex) {
        const name = productName(r.cartIndex, config?.products)
        view = { id: r.id, type: 'switch', text: `该切到 ${formatProduct({ cartIndex: r.cartIndex, name })} 了`, at }
      }
    }
    if (!view) continue
    const remain = ttl - age
    out.push({ ...view, opacity: remain >= fade ? 1 : Math.max(0, remain / fade) })
  }
  return out.sort((a, b) => b.at - a.at)
}

// ───────────── 在线人数 ─────────────

export interface OnlineSample {
  at: number
  count: number
}

/** 加一个样本并丢掉过旧的。数值没变时只更新不重复加（每秒刷新也不会无限增长） */
export function pushSample(samples: readonly OnlineSample[], at: number, count: number | undefined, keepMs = SAMPLE_KEEP_MS): OnlineSample[] {
  const kept = samples.filter((s) => s.at >= at - keepMs && s.at <= at)
  if (count === undefined || !Number.isFinite(count)) return kept
  const last = kept[kept.length - 1]
  // 同一秒内的多个样本只留最后一个（按整秒分桶，界面每 250 毫秒刷新也能逐秒积累）
  if (last && Math.floor(at / 1000) === Math.floor(last.at / 1000)) return [...kept.slice(0, -1), { at, count }]
  return [...kept, { at, count }]
}

export interface OnlineTrend {
  delta: number
  direction: 'up' | 'down' | 'flat'
}

/** 和 windowMs 之前（取窗口内最早的样本）比，变化不到 2% 且不到 5 人算持平。样本不够返回 null */
export function onlineTrend(samples: readonly OnlineSample[], now: number, windowMs = TREND_WINDOW_MS): OnlineTrend | null {
  const last = samples[samples.length - 1]
  if (!last) return null
  const base = samples.find((s) => s.at >= now - windowMs)
  if (!base || base === last || last.at - base.at < 5_000) return null
  const delta = last.count - base.count
  const flat = Math.abs(delta) < Math.max(5, base.count * 0.02)
  return { delta, direction: flat ? 'flat' : delta > 0 ? 'up' : 'down' }
}

/** 12345 → “1.2万”，999 → “999” */
export function formatCount(n: number): string {
  if (n >= 10_000) {
    const w = n / 10_000
    return `${w >= 100 ? Math.round(w) : Number(w.toFixed(1))}万`
  }
  return String(Math.round(n))
}

/** 小折线的点（SVG polyline 的 points），x 按时间、y 按人数归一化到 width × height */
export function sparklinePoints(samples: readonly OnlineSample[], width: number, height: number): string {
  if (samples.length < 2) return ''
  const t0 = samples[0]!.at
  const t1 = samples[samples.length - 1]!.at
  const counts = samples.map((s) => s.count)
  const lo = Math.min(...counts)
  const hi = Math.max(...counts)
  const span = t1 - t0 || 1
  const range = hi - lo || 1
  return samples
    .map((s) => {
      const x = ((s.at - t0) / span) * width
      const y = hi === lo ? height / 2 : height - ((s.count - lo) / range) * height
      return `${round1(x)},${round1(y)}`
    })
    .join(' ')
}

const round1 = (n: number): number => Math.round(n * 10) / 10
