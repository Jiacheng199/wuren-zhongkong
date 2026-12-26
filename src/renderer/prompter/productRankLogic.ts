/**
 * 提词屏「近 5 分钟商品榜」纯函数视图模型（RD-0068 / RD-0082）。
 * 不碰 DOM、不读系统时钟，所有时间由调用方传入 `now`，便于单测。
 */
import {
  DEFAULT_PRODUCT_COLLECT_FIELDS,
  DEFAULT_PROMPTER_PRODUCT_RANK,
  PRODUCT_METRICS_STALE_MS,
  PROMPTER_PRODUCT_RANK_TOP_N,
  type ConversionRateKind,
  type ProductCollectFields,
  type ProductMetricsState,
  type ProductRankSortBy,
  type ProductSignal,
  type ScreenOverviewMetrics
} from '@shared/productMetrics'
import type { SessionConfig } from '@shared/types'
import { productName } from './logic'

export interface ClicksDeltaView {
  text: string
  direction: 'up' | 'down' | 'flat'
}

export interface ConversionKindBadge {
  label: string
  isFallback: boolean
}

export interface FreshnessView {
  stale: boolean
  label: string
}

export type ProductRankColumnKey = 'clicks5m' | 'clickRate' | 'conversionRate' | 'gmv' | 'stock'

export interface ProductRankColumnDef {
  key: ProductRankColumnKey
  label: string
}

export interface ProductOverviewItem {
  key: 'online' | 'productClicks' | 'orderCount' | 'gmvYuan'
  label: string
  value: string
}

export interface ProductRankRowView {
  rank: number
  cartIndex: number
  name: string
  explaining: boolean
  clicks5m: number
  delta: ClicksDeltaView | null
  clickRateText: string
  conversionRateText: string
  conversionRateKind: ConversionRateKind
  isConversionFallback: boolean
  gmvText: string
  stockText: string
  signal?: ProductSignal
}

export type ProductRankStatus = 'disconnected' | 'blocked' | 'stale' | 'empty' | 'ready'

export type ProductRankView =
  | { visible: false }
  | {
      visible: true
      status: ProductRankStatus
      title: string
      sortBy: ProductRankSortBy
      sortBadge: string | null
      topN: number
      highlightSignals: boolean
      collectFields: ProductCollectFields
      columns: ProductRankColumnDef[]
      overviewItems: ProductOverviewItem[]
      conversionKind: ConversionRateKind
      conversionBadge: ConversionKindBadge
      freshness: FreshnessView
      missingColumnHint?: string
      items: ProductRankRowView[]
      totalRows: number
    }

/** 百分比格式化：undefined 或非有限数返回 '—'；>= 10 保留 1 位小数，< 10 保留 2 位小数。 */
export function formatRatePct(pct: number | undefined): string {
  if (pct === undefined || !Number.isFinite(pct)) return '—'
  const normalized = Object.is(pct, -0) || Math.abs(pct) < 0.0005 ? 0 : pct
  const decimals = Math.abs(normalized) >= 10 ? 1 : 2
  const text = normalized.toFixed(decimals)
  // 避免极端情况下出现 "-0.0" / "-0.00"
  return `${/^-0(?:\.0+)?$/.test(text) ? text.slice(1) : text}%`
}

/** 金额格式化：undefined 或非有限数返回 '—'；< 1万 显示 `¥3,980`，>= 1万 显示 `¥1.8万`。 */
export function formatYuan(yuan: number | undefined): string {
  if (yuan === undefined || !Number.isFinite(yuan)) return '—'
  const safe = Math.max(0, yuan)
  if (safe >= 1_000_000) return `¥${Math.round(safe / 10_000)}万`
  if (safe >= 10_000) {
    const w = (safe / 10_000).toFixed(1).replace(/\.0$/, '')
    return `¥${w}万`
  }
  return `¥${Math.round(safe).toLocaleString('en-US')}`
}

/** 库存数字格式化 */
export function formatStock(stock: number | undefined): string {
  if (stock === undefined || !Number.isFinite(stock)) return '—'
  return Math.max(0, Math.round(stock)).toLocaleString('en-US')
}

function formatInteger(value: number): string {
  return Math.max(0, Math.round(value)).toLocaleString('en-US')
}

/** 实时大盘概况条目（仅在 collectFields.overview 开启且有有效数值时返回） */
export function buildOverviewItems(
  overview: ScreenOverviewMetrics | undefined,
  enabled: boolean
): ProductOverviewItem[] {
  if (!enabled || !overview) return []
  const items: ProductOverviewItem[] = []
  if (overview.onlineCount !== undefined && Number.isFinite(overview.onlineCount)) {
    items.push({ key: 'online', label: '在线', value: formatInteger(overview.onlineCount) })
  }
  if (overview.productClicks !== undefined && Number.isFinite(overview.productClicks)) {
    items.push({ key: 'productClicks', label: '点击', value: formatInteger(overview.productClicks) })
  }
  if (overview.orderCount !== undefined && Number.isFinite(overview.orderCount)) {
    items.push({ key: 'orderCount', label: '订单', value: formatInteger(overview.orderCount) })
  }
  if (overview.gmvYuan !== undefined && Number.isFinite(overview.gmvYuan)) {
    items.push({ key: 'gmvYuan', label: '成交', value: formatYuan(overview.gmvYuan) })
  }
  return items
}

/** 合并生效的采集/展示字段：本场配置优先，其次主进程回传字段，最后默认契约 */
export function resolveCollectFields(
  cfgFields: Partial<ProductCollectFields> | undefined,
  metricsFields: Partial<ProductCollectFields> | undefined
): ProductCollectFields {
  const src = cfgFields ?? metricsFields
  return {
    clicks5m: src?.clicks5m ?? DEFAULT_PRODUCT_COLLECT_FIELDS.clicks5m,
    clickRate: src?.clickRate ?? DEFAULT_PRODUCT_COLLECT_FIELDS.clickRate,
    conversionRate: src?.conversionRate ?? DEFAULT_PRODUCT_COLLECT_FIELDS.conversionRate,
    gmv: src?.gmv ?? DEFAULT_PRODUCT_COLLECT_FIELDS.gmv,
    stock: src?.stock ?? DEFAULT_PRODUCT_COLLECT_FIELDS.stock,
    overview: src?.overview ?? DEFAULT_PRODUCT_COLLECT_FIELDS.overview
  }
}

/** 非默认排序口径的胶囊文案（默认 clicks5m 返回 null） */
export function sortByBadgeLabel(sortBy: ProductRankSortBy): string | null {
  switch (sortBy) {
    case 'clickRate':
      return '按点击率'
    case 'conversionRate':
      return '按转化率'
    case 'gmv':
      return '按成交额'
    case 'clicks5m':
    default:
      return null
  }
}

/** 点击变化量格式化：上升 `↑11`，下降 `↓3`，持平 `持平`；无数据时返回 null。 */
export function formatClicksDelta(
  delta: number | undefined,
  trend: 'up' | 'down' | 'flat' | undefined
): ClicksDeltaView | null {
  const validDelta = delta !== undefined && Number.isFinite(delta) ? Math.round(delta) : undefined
  if (validDelta === undefined && trend === undefined) return null

  const direction: 'up' | 'down' | 'flat' =
    trend ?? (validDelta! > 0 ? 'up' : validDelta! < 0 ? 'down' : 'flat')

  if (direction === 'flat') return { text: '持平', direction: 'flat' }
  if (validDelta === undefined) return null
  const abs = Math.abs(validDelta)
  if (abs === 0) return { text: '持平', direction: 'flat' }
  return direction === 'up'
    ? { text: `↑${abs}`, direction: 'up' }
    : { text: `↓${abs}`, direction: 'down' }
}

/** 转化率口径小标 */
export function conversionKindBadge(kind: ConversionRateKind): ConversionKindBadge {
  switch (kind) {
    case 'click':
      return { label: '点击转化', isFallback: false }
    case 'exposure':
      return { label: '曝光转化（大屏未勾点击转化）', isFallback: true }
    case 'none':
    default:
      return { label: '转化率未勾选', isFallback: false }
  }
}

/** 更新新鲜度与过期判定 */
export function formatFreshness(
  lastSampleAt: number | undefined,
  staleAfterMs: number,
  now: number
): FreshnessView {
  if (lastSampleAt === undefined || !Number.isFinite(lastSampleAt)) {
    return { stale: false, label: '等待数据' }
  }
  const threshold = Number.isFinite(staleAfterMs) && staleAfterMs > 0 ? staleAfterMs : PRODUCT_METRICS_STALE_MS
  const age = Math.max(0, now - lastSampleAt)
  if (age >= threshold) {
    const mins = Math.max(1, Math.floor(age / 60_000))
    return { stale: true, label: `数据已超过 ${mins} 分钟未更新` }
  }
  if (age < 10_000) return { stale: false, label: '刚刚' }
  return { stale: false, label: `${Math.floor(age / 1000)} 秒前` }
}

function clampTopN(value: number | undefined): number {
  const n = value !== undefined && Number.isFinite(value) ? Math.round(value) : DEFAULT_PROMPTER_PRODUCT_RANK.topN
  return Math.min(PROMPTER_PRODUCT_RANK_TOP_N.max, Math.max(PROMPTER_PRODUCT_RANK_TOP_N.min, n))
}

function buildColumns(fields: ProductCollectFields, conversionBadge: ConversionKindBadge): ProductRankColumnDef[] {
  const cols: ProductRankColumnDef[] = []
  if (fields.clicks5m) cols.push({ key: 'clicks5m', label: '近5分点击' })
  if (fields.clickRate) cols.push({ key: 'clickRate', label: '点击率' })
  if (fields.conversionRate) {
    cols.push({
      key: 'conversionRate',
      label: conversionBadge.isFallback ? '曝光转化' : '转化率'
    })
  }
  if (fields.gmv) cols.push({ key: 'gmv', label: '成交额' })
  if (fields.stock) cols.push({ key: 'stock', label: '库存' })
  return cols
}

/** 从主进程状态 + 本场配置构建提词屏商品榜视图模型 */
export function buildProductRankView(
  metrics: ProductMetricsState | null | undefined,
  config: Pick<SessionConfig, 'products' | 'prompterProductRank'> | null,
  currentExplainIndex: number | undefined,
  now: number
): ProductRankView {
  const rankCfg = config?.prompterProductRank
  if (rankCfg?.enabled === false) return { visible: false }

  const topN = clampTopN(rankCfg?.topN)
  const highlightSignals = rankCfg?.highlightSignals !== false
  const collectFields = resolveCollectFields(rankCfg?.collectFields, metrics?.collectFields)
  const sortBy: ProductRankSortBy = rankCfg?.sortBy ?? metrics?.sortBy ?? DEFAULT_PROMPTER_PRODUCT_RANK.sortBy ?? 'clicks5m'
  const sortBadge = sortByBadgeLabel(sortBy)
  const title = sortBy === 'clicks5m' ? '近 5 分钟商品榜' : '实时商品榜'
  const freshness = formatFreshness(metrics?.lastSampleAt, metrics?.staleAfterMs ?? PRODUCT_METRICS_STALE_MS, now)
  const conversionKind: ConversionRateKind = metrics?.conversionRateKind ?? 'none'
  const conversionBadge = conversionKindBadge(conversionKind)
  const columns = buildColumns(collectFields, conversionBadge)
  const overviewItems = buildOverviewItems(metrics?.overview, collectFields.overview)

  const items: ProductRankRowView[] = (metrics?.ranking ?? []).slice(0, topN).map((row) => {
    const explaining =
      currentExplainIndex !== undefined ? row.cartIndex === currentExplainIndex : Boolean(row.explaining)
    return {
      rank: row.rank,
      cartIndex: row.cartIndex,
      name: productName(row.cartIndex, config?.products, row.title),
      explaining,
      clicks5m: row.clicks5m,
      delta: formatClicksDelta(row.clicksDelta, row.clicksTrend),
      clickRateText: formatRatePct(row.clickRatePct),
      conversionRateText: formatRatePct(row.conversionRatePct),
      conversionRateKind: row.conversionRateKind,
      isConversionFallback: row.conversionRateKind === 'exposure',
      gmvText: formatYuan(row.gmvYuan),
      stockText: formatStock(row.stock),
      signal: highlightSignals ? row.signal : undefined
    }
  })

  let status: ProductRankStatus
  if (!metrics || (!metrics.connected && !metrics.lastSampleAt)) {
    status = 'disconnected'
  } else if (metrics.blocked) {
    status = 'blocked'
  } else if (freshness.stale) {
    status = 'stale'
  } else if (items.length === 0) {
    status = 'empty'
  } else {
    status = 'ready'
  }

  return {
    visible: true,
    status,
    title,
    sortBy,
    sortBadge,
    topN,
    highlightSignals,
    collectFields,
    columns,
    overviewItems,
    conversionKind,
    conversionBadge,
    freshness,
    missingColumnHint: status === 'ready' ? metrics?.missingColumnHint : undefined,
    items,
    totalRows: metrics?.totalRows ?? 0
  }
}
