/**
 * 直播大屏商品近 5 分钟点击排行、时间序列与高亮信号引擎（主进程，RD-0068）。
 *
 * - 接收大屏只读 preload 上报的不可信快照，防御性清洗后维护近 30 分钟内存时间序列；
 * - 按近 5 分钟点击次数输出 Top N（3–5）排行、涨跌趋势与「正在起量 / 点高转化低」信号；
 * - 转化率优先采用「点击-成交转化率」，未勾选时自动回退「曝光-成交转化率」并给出温和缺列提示。
 */
import {
  DEFAULT_PRODUCT_COLLECT_FIELDS,
  DEFAULT_PROMPTER_PRODUCT_RANK,
  EMPTY_SCREEN_COLUMNS,
  PRODUCT_METRICS_STALE_MS,
  PROMPTER_PRODUCT_RANK_TOP_N,
  emptyProductMetricsState,
  type ConversionRateKind,
  type LiveScreenVariant,
  type ProductCollectFields,
  type ProductMetricsState,
  type ProductRankSortBy,
  type ProductSignal,
  type PrompterProductRankConfig,
  type RankedProductMetric,
  type ScreenAutoState,
  type ScreenBlockedReason,
  type ScreenNetworkDiagnostic,
  type ScreenOverviewMetrics,
  type ScreenProductColumns,
  type ScreenProductRow,
  type ScreenProductSample,
  type ScreenProductTab
} from '@shared/productMetrics'

const DEFAULT_KEEP_HISTORY_MS = 30 * 60_000
const MAX_HISTORY_POINTS_PER_ITEM = 600
const MAX_ROWS_PER_SAMPLE = 500
const BASELINE_MAX_AGE_MS = 5 * 60_000
const BASELINE_MIN_AGE_MS = 45_000
const BASELINE_TARGET_AGE_MS = 3 * 60_000

export interface ClickHistoryPoint {
  at: number
  clicks5m: number
}

export interface ProductMetricsTrackerOptions {
  now?: () => number
  staleAfterMs?: number
  keepHistoryMs?: number
  onChange?: (state: ProductMetricsState) => void
}

export interface ProductMetricsTracker {
  setConnected(connected: boolean): void
  setBackground(background: boolean): void
  setScreenVariant(variant?: LiveScreenVariant): void
  setIsolatedShopSession(isolated: boolean): void
  setNetworkDiagnostic(diagnostic?: ScreenNetworkDiagnostic): void
  /** 自动连大屏走到哪一步了。和大屏接没接上无关，断开时保留 */
  setAuto(auto?: ScreenAutoState): void
  setConfig(config?: Partial<PrompterProductRankConfig>): void
  setCurrentExplainIndex(cartIndex?: number): void
  ingestSample(raw: unknown): ProductMetricsState
  getState(at?: number): ProductMetricsState
  reset(): void
}

export function clampProductRankTopN(topN: unknown): number {
  if (typeof topN !== 'number' || !Number.isFinite(topN)) return DEFAULT_PROMPTER_PRODUCT_RANK.topN
  const rounded = Math.round(topN)
  return Math.min(PROMPTER_PRODUCT_RANK_TOP_N.max, Math.max(PROMPTER_PRODUCT_RANK_TOP_N.min, rounded))
}

function asNonNegativeNumber(value: unknown, max: number): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > max) return undefined
  return value
}

function asNonNegativeInt(value: unknown, max: number): number | undefined {
  const n = asNonNegativeNumber(value, max)
  return n !== undefined ? Math.round(n) : undefined
}

function sanitizeTab(raw: unknown): ScreenProductTab {
  return raw === 'cart' || raw === 'recommend' || raw === 'unknown' ? raw : 'unknown'
}

function sanitizeBlockedReason(raw: unknown): ScreenBlockedReason | undefined {
  return raw === 'modal' || raw === 'loginRequired' || raw === 'roleMismatch' || raw === 'loadFailed'
    ? raw
    : undefined
}

function sanitizeSortBy(raw: unknown, fallback: ProductRankSortBy): ProductRankSortBy {
  return raw === 'clicks5m' || raw === 'clickRate' || raw === 'conversionRate' || raw === 'gmv'
    ? raw
    : fallback
}

function sanitizeCollectFields(
  raw: Partial<ProductCollectFields> | undefined,
  fallback: ProductCollectFields
): ProductCollectFields {
  if (!raw || typeof raw !== 'object') return { ...fallback }
  return {
    clicks5m: typeof raw.clicks5m === 'boolean' ? raw.clicks5m : fallback.clicks5m,
    clickRate: typeof raw.clickRate === 'boolean' ? raw.clickRate : fallback.clickRate,
    conversionRate: typeof raw.conversionRate === 'boolean' ? raw.conversionRate : fallback.conversionRate,
    gmv: typeof raw.gmv === 'boolean' ? raw.gmv : fallback.gmv,
    stock: typeof raw.stock === 'boolean' ? raw.stock : fallback.stock,
    overview: typeof raw.overview === 'boolean' ? raw.overview : fallback.overview
  }
}

function sanitizeOverview(raw: unknown): ScreenOverviewMetrics | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const obj = raw as Record<string, unknown>
  const out: ScreenOverviewMetrics = {}
  const onlineCount = asNonNegativeInt(obj['onlineCount'], 1_000_000_000)
  if (onlineCount !== undefined) out.onlineCount = onlineCount
  const productClicks = asNonNegativeInt(obj['productClicks'], 1_000_000_000)
  if (productClicks !== undefined) out.productClicks = productClicks
  const orderCount = asNonNegativeInt(obj['orderCount'], 1_000_000_000)
  if (orderCount !== undefined) out.orderCount = orderCount
  const gmvYuan = asNonNegativeNumber(obj['gmvYuan'], 100_000_000_000)
  if (gmvYuan !== undefined) out.gmvYuan = Math.round(gmvYuan * 100) / 100
  return Object.keys(out).length > 0 ? out : undefined
}

function sanitizeColumns(raw: unknown): ScreenProductColumns {
  if (!raw || typeof raw !== 'object') return { ...EMPTY_SCREEN_COLUMNS }
  const obj = raw as Record<string, unknown>
  return {
    hasClicks5m: obj['hasClicks5m'] === true,
    hasClickRate: obj['hasClickRate'] === true,
    hasClickConvertRate: obj['hasClickConvertRate'] === true,
    hasExposureConvertRate: obj['hasExposureConvertRate'] === true
  }
}

function sanitizeTags(raw: unknown): string[] | undefined {
  if (!Array.isArray(raw)) return undefined
  const out: string[] = []
  const seen = new Set<string>()
  for (const item of raw) {
    if (typeof item !== 'string') continue
    const clean = item.replace(/\s+/g, ' ').trim().slice(0, 30)
    if (!clean || seen.has(clean)) continue
    seen.add(clean)
    out.push(clean)
    if (out.length >= 10) break
  }
  return out.length > 0 ? out : undefined
}

function mergeSanitizedRow(existing: ScreenProductRow, incoming: ScreenProductRow): ScreenProductRow {
  const merged: ScreenProductRow = {
    cartIndex: existing.cartIndex,
    title: existing.title || incoming.title
  }
  if (existing.explaining || incoming.explaining) merged.explaining = true
  const explainCount = existing.explainCount ?? incoming.explainCount
  if (explainCount !== undefined) merged.explainCount = explainCount
  const stock = existing.stock ?? incoming.stock
  if (stock !== undefined) merged.stock = stock
  const clicks5m = existing.clicks5m ?? incoming.clicks5m
  if (clicks5m !== undefined) merged.clicks5m = clicks5m
  const clickRatePct = existing.clickRatePct ?? incoming.clickRatePct
  if (clickRatePct !== undefined) merged.clickRatePct = clickRatePct
  const clickConvertRatePct = existing.clickConvertRatePct ?? incoming.clickConvertRatePct
  if (clickConvertRatePct !== undefined) merged.clickConvertRatePct = clickConvertRatePct
  const exposureConvertRatePct = existing.exposureConvertRatePct ?? incoming.exposureConvertRatePct
  if (exposureConvertRatePct !== undefined) merged.exposureConvertRatePct = exposureConvertRatePct
  const gmvYuan = existing.gmvYuan ?? incoming.gmvYuan
  if (gmvYuan !== undefined) merged.gmvYuan = gmvYuan
  if (existing.recommendTags?.length || incoming.recommendTags?.length) {
    merged.recommendTags = Array.from(new Set([...(existing.recommendTags ?? []), ...(incoming.recommendTags ?? [])]))
  }
  return merged
}

/** 防御性校验并清洗来自不可信 IPC 的大屏快照；结构非法时返回 null（绝不抛错） */
export function sanitizeScreenSample(raw: unknown, fallbackAt: number): ScreenProductSample | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const obj = raw as Record<string, unknown>

  const rawAt = obj['at']
  const at =
    typeof rawAt === 'number' && Number.isFinite(rawAt) && rawAt > 0
      ? Math.floor(rawAt)
      : Math.floor(fallbackAt)

  const tab = sanitizeTab(obj['tab'])
  const columns = sanitizeColumns(obj['columns'])
  const blocked = obj['blocked'] === true ? true : undefined
  const blockedReason = blocked ? sanitizeBlockedReason(obj['blockedReason']) : undefined
  const explicitlyEmpty = obj['explicitlyEmpty'] === true ? true : undefined

  const rowsByIndex = new Map<number, ScreenProductRow>()
  if (Array.isArray(obj['rows'])) {
    const rawRows = obj['rows'].slice(0, MAX_ROWS_PER_SAMPLE)
    for (const entry of rawRows) {
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue
      const r = entry as Record<string, unknown>
      const cartIndex = r['cartIndex']
      if (typeof cartIndex !== 'number' || !Number.isInteger(cartIndex) || cartIndex < 1 || cartIndex > 100_000) {
        continue
      }
      const title = typeof r['title'] === 'string' ? r['title'].replace(/\s+/g, ' ').trim().slice(0, 200) : ''
      const row: ScreenProductRow = { cartIndex, title }
      if (r['explaining'] === true) row.explaining = true
      const explainCount = asNonNegativeInt(r['explainCount'], 1_000_000)
      if (explainCount !== undefined) row.explainCount = explainCount
      const stock = asNonNegativeInt(r['stock'], 1_000_000_000)
      if (stock !== undefined) row.stock = stock
      const clicks5m = asNonNegativeInt(r['clicks5m'], 1_000_000_000)
      if (clicks5m !== undefined) row.clicks5m = clicks5m
      const clickRatePct = asNonNegativeNumber(r['clickRatePct'], 1_000)
      if (clickRatePct !== undefined) row.clickRatePct = Math.round(clickRatePct * 10_000) / 10_000
      const clickConvertRatePct = asNonNegativeNumber(r['clickConvertRatePct'], 1_000)
      if (clickConvertRatePct !== undefined) row.clickConvertRatePct = Math.round(clickConvertRatePct * 10_000) / 10_000
      const exposureConvertRatePct = asNonNegativeNumber(r['exposureConvertRatePct'], 1_000)
      if (exposureConvertRatePct !== undefined) {
        row.exposureConvertRatePct = Math.round(exposureConvertRatePct * 10_000) / 10_000
      }
      const gmvYuan = asNonNegativeNumber(r['gmvYuan'], 10_000_000_000)
      if (gmvYuan !== undefined) row.gmvYuan = Math.round(gmvYuan * 100) / 100
      const recommendTags = sanitizeTags(r['recommendTags'])
      if (recommendTags) row.recommendTags = recommendTags

      const prev = rowsByIndex.get(cartIndex)
      rowsByIndex.set(cartIndex, prev ? mergeSanitizedRow(prev, row) : row)
    }
  }

  const sample: ScreenProductSample = {
    at,
    tab,
    columns,
    rows: Array.from(rowsByIndex.values())
  }
  const overview = sanitizeOverview(obj['overview'])
  if (overview) sample.overview = overview
  if (blocked) {
    sample.blocked = true
    if (blockedReason) sample.blockedReason = blockedReason
  }
  if (explicitlyEmpty) sample.explicitlyEmpty = true
  if (obj['productsLocked'] === true) sample.productsLocked = true
  return sample
}

/** 整体转化率口径：优先点击-成交转化率，未勾选时自动回退曝光-成交转化率 */
export function resolveConversionRateKind(
  columns: ScreenProductColumns,
  rows: readonly ScreenProductRow[]
): ConversionRateKind {
  if (columns.hasClickConvertRate || rows.some((r) => r.clickConvertRatePct !== undefined)) {
    return 'click'
  }
  if (columns.hasExposureConvertRate || rows.some((r) => r.exposureConvertRatePct !== undefined)) {
    return 'exposure'
  }
  return 'none'
}

/** 根据大屏已勾选列、前置 UI 采集勾选与回退口径生成温和的缺列引导文案 */
export function buildMissingColumnHint(
  columns: ScreenProductColumns,
  rows: readonly ScreenProductRow[],
  conversionRateKind: ConversionRateKind,
  collectFields: ProductCollectFields = DEFAULT_PRODUCT_COLLECT_FIELDS
): string | undefined {
  const hasTableInfo =
    rows.length > 0 ||
    columns.hasClicks5m ||
    columns.hasClickRate ||
    columns.hasClickConvertRate ||
    columns.hasExposureConvertRate
  if (!hasTableInfo) return undefined

  const missingClickRate =
    collectFields.clickRate && !(columns.hasClickRate || rows.some((r) => r.clickRatePct !== undefined))
  const missingClickConvert =
    collectFields.conversionRate &&
    !(columns.hasClickConvertRate || rows.some((r) => r.clickConvertRatePct !== undefined))

  if (missingClickRate && missingClickConvert) {
    if (conversionRateKind === 'exposure') {
      return '大屏未勾选“曝光-点击转化率”和“点击-成交转化率”，请在大屏右上角「配置列表」勾选（当前转化率暂按曝光-成交转化率显示）'
    }
    return '大屏未勾选“曝光-点击转化率”和“点击-成交转化率”，请在大屏右上角「配置列表」勾选'
  }
  if (missingClickRate) {
    return '大屏未勾选“曝光-点击转化率”，请在大屏右上角「配置列表」勾选以显示点击率'
  }
  if (missingClickConvert) {
    if (conversionRateKind === 'exposure') {
      return '大屏未勾选“点击-成交转化率”，当前暂按“曝光-成交转化率”显示，可在大屏「配置列表」切换勾选'
    }
    return '大屏未勾选“点击-成交转化率”，请在大屏右上角「配置列表」勾选以显示转化率'
  }
  return undefined
}

/** 从历史序列中计算 [at - 5m, at - 45s] 窗口基准点与涨跌趋势 */
export function computeClicksTrend(
  history: readonly ClickHistoryPoint[] | undefined,
  currentClicks5m: number,
  at: number
): { base?: number; clicksDelta?: number; clicksTrend?: 'up' | 'down' | 'flat' } {
  if (!history || history.length === 0) return {}
  const minAt = at - BASELINE_MAX_AGE_MS
  const maxAt = at - BASELINE_MIN_AGE_MS
  const targetAt = at - BASELINE_TARGET_AGE_MS

  let best: ClickHistoryPoint | undefined
  let bestDist = Number.POSITIVE_INFINITY
  for (const point of history) {
    if (point.at < minAt || point.at > maxAt) continue
    const dist = Math.abs(point.at - targetAt)
    if (dist < bestDist || (dist === bestDist && best && point.at < best.at)) {
      best = point
      bestDist = dist
    }
  }
  if (!best) return {}

  const delta = currentClicks5m - best.clicks5m
  const clicksTrend: 'up' | 'down' | 'flat' =
    Math.abs(delta) < 2 ? 'flat' : delta >= 2 ? 'up' : 'down'
  return { base: best.clicks5m, clicksDelta: delta, clicksTrend }
}

function formatPct(pct: number): string {
  const fixed = pct.toFixed(2)
  return fixed.replace(/\.00$/, '').replace(/(\.\d)0$/, '$1')
}

function formatDeltaSuffix(delta: number | undefined): string {
  if (delta === undefined || delta === 0) return ''
  return delta > 0 ? `（+${delta}）` : `（${delta}）`
}

/** 评估单品高亮信号：同时命中“正在起量”与“点高转化低”时优先输出“点高转化低”并保留涨幅说明 */
export function evaluateProductSignal(params: {
  rank: number
  clicks5m: number
  base?: number
  clicksDelta?: number
  clickRatePct?: number
  conversionRatePct?: number
  conversionRateKind: ConversionRateKind
}): ProductSignal | undefined {
  const { rank, clicks5m, base, clicksDelta, clickRatePct, conversionRatePct, conversionRateKind } = params

  const isHighClickLowConvert =
    (clicks5m >= 8 || (clickRatePct !== undefined && clickRatePct >= 8 && clicks5m >= 5)) &&
    conversionRatePct !== undefined &&
    (conversionRateKind === 'click' ? conversionRatePct < 2.0 : conversionRateKind === 'exposure' ? conversionRatePct < 0.5 : false)

  const isSurging =
    clicks5m >= 5 &&
    (base !== undefined && clicksDelta !== undefined
      ? clicksDelta >= 5 && (base === 0 || clicks5m >= base * 1.5)
      : rank <= 2 && clicks5m >= 10)

  if (isHighClickLowConvert && conversionRatePct !== undefined) {
    const convLabel = conversionRateKind === 'click' ? '点击转化' : '曝光转化'
    const deltaPart = formatDeltaSuffix(clicksDelta)
    const detail = `近5分点击 ${clicks5m}${deltaPart}，${convLabel} ${formatPct(conversionRatePct)}%，建议补讲卖点/尺码`
    return {
      kind: 'highClickLowConvert',
      label: '点高转化低',
      detail
    }
  }

  if (isSurging) {
    const deltaPart = formatDeltaSuffix(clicksDelta)
    const detail =
      clicksDelta !== undefined
        ? `近5分点击 ${clicks5m}${deltaPart}，热度上升`
        : `近5分点击 ${clicks5m}，热度靠前`
    return {
      kind: 'surging',
      label: '正在起量',
      detail
    }
  }

  return undefined
}

function hasAnyValidMetric(row: ScreenProductRow, collectFields: ProductCollectFields): boolean {
  if (collectFields.stock && row.stock !== undefined) return true
  return (
    row.clicks5m !== undefined ||
    row.clickRatePct !== undefined ||
    row.clickConvertRatePct !== undefined ||
    row.exposureConvertRatePct !== undefined ||
    row.gmvYuan !== undefined
  )
}

function resolveRowConversion(row: ScreenProductRow): { pct?: number; kind: ConversionRateKind } {
  if (row.clickConvertRatePct !== undefined) {
    return { pct: row.clickConvertRatePct, kind: 'click' }
  }
  if (row.exposureConvertRatePct !== undefined) {
    return { pct: row.exposureConvertRatePct, kind: 'exposure' }
  }
  return { kind: 'none' }
}

function cloneState(state: ProductMetricsState): ProductMetricsState {
  return {
    ...state,
    columns: { ...state.columns },
    ...(state.overview ? { overview: { ...state.overview } } : {}),
    ...(state.auto ? { auto: { ...state.auto } } : {}),
    ...(state.collectFields ? { collectFields: { ...state.collectFields } } : {}),
    ...(state.networkDiagnostic
      ? {
          networkDiagnostic: {
            ...state.networkDiagnostic,
            recentErrors: state.networkDiagnostic.recentErrors.map((e) => ({ ...e }))
          }
        }
      : {}),
    ranking: state.ranking.map((item) => ({
      ...item,
      ...(item.recommendTags ? { recommendTags: [...item.recommendTags] } : {}),
      ...(item.signal ? { signal: { ...item.signal } } : {})
    }))
  }
}

interface EffectiveProductRankConfig {
  enabled: boolean
  topN: number
  highlightSignals: boolean
  sortBy: ProductRankSortBy
  collectFields: ProductCollectFields
}

export function createProductMetricsTracker(options: ProductMetricsTrackerOptions = {}): ProductMetricsTracker {
  const now = options.now ?? Date.now
  const staleAfterMs = options.staleAfterMs ?? PRODUCT_METRICS_STALE_MS
  const keepHistoryMs = options.keepHistoryMs ?? DEFAULT_KEEP_HISTORY_MS
  const onChange = options.onChange

  let config: EffectiveProductRankConfig = {
    enabled: DEFAULT_PROMPTER_PRODUCT_RANK.enabled,
    topN: DEFAULT_PROMPTER_PRODUCT_RANK.topN,
    highlightSignals: DEFAULT_PROMPTER_PRODUCT_RANK.highlightSignals,
    sortBy: DEFAULT_PROMPTER_PRODUCT_RANK.sortBy ?? 'clicks5m',
    collectFields: { ...DEFAULT_PRODUCT_COLLECT_FIELDS }
  }
  let connected = false
  let background: boolean | undefined
  let screenVariant: LiveScreenVariant | undefined
  let isolatedShopSession = false
  let tab: ScreenProductTab = 'unknown'
  let lastSampleAt: number | undefined
  let lastNonEmptyAt: number | undefined
  let blocked: boolean | undefined
  let blockedReason: ScreenBlockedReason | undefined
  let productsLocked = false
  let auto: ScreenAutoState | undefined
  let networkDiagnostic: ScreenNetworkDiagnostic | undefined
  let columns: ScreenProductColumns = { ...EMPTY_SCREEN_COLUMNS }
  let currentRows: ScreenProductRow[] = []
  let currentOverview: ScreenOverviewMetrics | undefined
  let currentExplainIndex: number | undefined

  const history = new Map<number, ClickHistoryPoint[]>()
  let lastSerialized = ''
  let cachedState: ProductMetricsState = {
    ...emptyProductMetricsState(staleAfterMs),
    sortBy: config.sortBy,
    collectFields: { ...config.collectFields }
  }

  const pruneHistory = (at: number): void => {
    const cutoff = at - keepHistoryMs
    for (const [cartIndex, points] of history.entries()) {
      let start = 0
      while (start < points.length && points[start]!.at < cutoff) start++
      let next = start > 0 ? points.slice(start) : points
      if (next.length > MAX_HISTORY_POINTS_PER_ITEM) {
        next = next.slice(next.length - MAX_HISTORY_POINTS_PER_ITEM)
      }
      if (next.length === 0) history.delete(cartIndex)
      else history.set(cartIndex, next)
    }
  }

  const recordHistory = (rows: readonly ScreenProductRow[], at: number): void => {
    for (const row of rows) {
      if (row.clicks5m === undefined) continue
      const list = history.get(row.cartIndex) ?? []
      const last = list[list.length - 1]
      if (last && last.at === at) {
        last.clicks5m = row.clicks5m
      } else {
        list.push({ at, clicks5m: row.clicks5m })
      }
      history.set(row.cartIndex, list)
    }
    pruneHistory(at)
  }

  const buildState = (refAt?: number): ProductMetricsState => {
    const conversionRateKind = resolveConversionRateKind(columns, currentRows)
    const missingColumnHint = buildMissingColumnHint(columns, currentRows, conversionRateKind, config.collectFields)
    const trendAt = refAt ?? lastSampleAt ?? now()

    const eligible = currentRows
      .filter((row) => hasAnyValidMetric(row, config.collectFields))
      .map((row) => {
        const conv = resolveRowConversion(row)
        return { row, conv }
      })

    eligible.sort((a, b) => {
      if (config.sortBy === 'clickRate') {
        const rateDiff = (b.row.clickRatePct ?? -1) - (a.row.clickRatePct ?? -1)
        if (rateDiff !== 0) return rateDiff
        const clicksDiff = (b.row.clicks5m ?? -1) - (a.row.clicks5m ?? -1)
        if (clicksDiff !== 0) return clicksDiff
        return a.row.cartIndex - b.row.cartIndex
      }
      if (config.sortBy === 'conversionRate') {
        const convDiff = (b.conv.pct ?? -1) - (a.conv.pct ?? -1)
        if (convDiff !== 0) return convDiff
        const clicksDiff = (b.row.clicks5m ?? -1) - (a.row.clicks5m ?? -1)
        if (clicksDiff !== 0) return clicksDiff
        return a.row.cartIndex - b.row.cartIndex
      }
      if (config.sortBy === 'gmv') {
        const gmvDiff = (b.row.gmvYuan ?? -1) - (a.row.gmvYuan ?? -1)
        if (gmvDiff !== 0) return gmvDiff
        const clicksDiff = (b.row.clicks5m ?? -1) - (a.row.clicks5m ?? -1)
        if (clicksDiff !== 0) return clicksDiff
        return a.row.cartIndex - b.row.cartIndex
      }
      const clicksDiff = (b.row.clicks5m ?? -1) - (a.row.clicks5m ?? -1)
      if (clicksDiff !== 0) return clicksDiff
      const convDiff = (b.conv.pct ?? -1) - (a.conv.pct ?? -1)
      if (convDiff !== 0) return convDiff
      return a.row.cartIndex - b.row.cartIndex
    })

    const fields = config.collectFields
    const topRows = eligible.slice(0, config.topN)
    const ranking: RankedProductMetric[] = topRows.map(({ row, conv }, idx) => {
      const rank = idx + 1
      const clicks5m = row.clicks5m ?? 0
      const explaining =
        row.explaining === true || (currentExplainIndex !== undefined && row.cartIndex === currentExplainIndex)

      const trend =
        row.clicks5m !== undefined ? computeClicksTrend(history.get(row.cartIndex), row.clicks5m, trendAt) : {}

      const signal =
        config.highlightSignals && row.clicks5m !== undefined
          ? evaluateProductSignal({
              rank,
              clicks5m: row.clicks5m,
              base: trend.base,
              clicksDelta: trend.clicksDelta,
              clickRatePct: fields.clickRate ? row.clickRatePct : undefined,
              conversionRatePct: fields.conversionRate ? conv.pct : undefined,
              conversionRateKind: fields.conversionRate ? conv.kind : 'none'
            })
          : undefined

      const metric: RankedProductMetric = {
        rank,
        cartIndex: row.cartIndex,
        title: row.title,
        explaining,
        clicks5m,
        conversionRateKind: fields.conversionRate ? conv.kind : 'none'
      }
      if (fields.clicks5m) {
        if (trend.clicksDelta !== undefined) metric.clicksDelta = trend.clicksDelta
        if (trend.clicksTrend !== undefined) metric.clicksTrend = trend.clicksTrend
      }
      if (fields.clickRate && row.clickRatePct !== undefined) metric.clickRatePct = row.clickRatePct
      if (fields.conversionRate) {
        if (conv.pct !== undefined) metric.conversionRatePct = conv.pct
        if (row.clickConvertRatePct !== undefined) metric.clickConvertRatePct = row.clickConvertRatePct
        if (row.exposureConvertRatePct !== undefined) metric.exposureConvertRatePct = row.exposureConvertRatePct
      }
      if (fields.stock && row.stock !== undefined) metric.stock = row.stock
      if (fields.gmv && row.gmvYuan !== undefined) metric.gmvYuan = row.gmvYuan
      if (row.recommendTags?.length) metric.recommendTags = [...row.recommendTags]
      if (signal) metric.signal = signal

      return metric
    })

    const state: ProductMetricsState = {
      connected,
      tab,
      sortBy: config.sortBy,
      collectFields: { ...fields },
      columns: { ...columns },
      conversionRateKind,
      ranking,
      totalRows: currentRows.length,
      staleAfterMs
    }
    if (background !== undefined) state.background = background
    if (screenVariant) state.screenVariant = screenVariant
    if (isolatedShopSession) state.isolatedShopSession = true
    if (auto) state.auto = { ...auto }
    if (productsLocked) state.productsLocked = true
    if (fields.overview && currentOverview) state.overview = { ...currentOverview }
    if (lastSampleAt !== undefined) state.lastSampleAt = lastSampleAt
    if (lastNonEmptyAt !== undefined) state.lastNonEmptyAt = lastNonEmptyAt
    if (blocked) {
      state.blocked = true
      if (blockedReason) state.blockedReason = blockedReason
    }
    if (networkDiagnostic) {
      state.networkDiagnostic = {
        ...networkDiagnostic,
        recentErrors: networkDiagnostic.recentErrors.map((e) => ({ ...e }))
      }
    }
    if (missingColumnHint) state.missingColumnHint = missingColumnHint
    return state
  }

  const commit = (refAt?: number): ProductMetricsState => {
    cachedState = buildState(refAt)
    const serialized = JSON.stringify(cachedState)
    if (serialized !== lastSerialized) {
      lastSerialized = serialized
      onChange?.(cloneState(cachedState))
    }
    return cloneState(cachedState)
  }

  return {
    setConnected(nextConnected: boolean): void {
      const value = nextConnected === true
      if (connected === value) return
      connected = value
      if (!value) {
        background = undefined
        currentOverview = undefined
        screenVariant = undefined
        isolatedShopSession = false
        blocked = undefined
        blockedReason = undefined
        productsLocked = false
        networkDiagnostic = undefined
      } else {
        // 新接入大屏时清理上一次关闭会话遗留的过期时间戳与遮挡态，避免新开大屏瞬间误报过期/旧状态（RD-0078）
        lastSampleAt = undefined
        blocked = undefined
        blockedReason = undefined
        if (currentRows.length === 0) {
          tab = 'unknown'
          columns = { ...EMPTY_SCREEN_COLUMNS }
        }
      }
      commit()
    },

    setBackground(nextBackground: boolean): void {
      const value = nextBackground === true
      if (background === value) return
      background = value
      commit()
    },

    setScreenVariant(nextVariant?: LiveScreenVariant): void {
      const value = nextVariant === 'shop' || nextVariant === 'talent' ? nextVariant : undefined
      if (screenVariant === value) return
      const switchedBetweenVariants = screenVariant !== undefined && value !== undefined && screenVariant !== value
      screenVariant = value
      if (switchedBetweenVariants) {
        // 切换商家罗盘/达人版时重置上一视角的阻断、空表与样本时间，确保新视角从干净状态起步（RD-0078）
        tab = 'unknown'
        lastSampleAt = undefined
        lastNonEmptyAt = undefined
        blocked = undefined
        blockedReason = undefined
        productsLocked = false
        columns = { ...EMPTY_SCREEN_COLUMNS }
        currentRows = []
        currentOverview = undefined
      }
      commit()
    },

    setIsolatedShopSession(isolated: boolean): void {
      const value = isolated === true
      if (isolatedShopSession === value) return
      isolatedShopSession = value
      commit()
    },

    setNetworkDiagnostic(nextDiagnostic?: ScreenNetworkDiagnostic): void {
      networkDiagnostic = nextDiagnostic
        ? {
            ...nextDiagnostic,
            recentErrors: nextDiagnostic.recentErrors.map((e) => ({ ...e }))
          }
        : undefined
      commit()
    },

    setAuto(next?: ScreenAutoState): void {
      auto = next ? { ...next } : undefined
      commit()
    },

    setConfig(next?: Partial<PrompterProductRankConfig>): void {
      if (!next) return
      const updated: EffectiveProductRankConfig = {
        enabled: typeof next.enabled === 'boolean' ? next.enabled : config.enabled,
        topN: next.topN !== undefined ? clampProductRankTopN(next.topN) : config.topN,
        highlightSignals:
          typeof next.highlightSignals === 'boolean' ? next.highlightSignals : config.highlightSignals,
        sortBy: next.sortBy !== undefined ? sanitizeSortBy(next.sortBy, config.sortBy) : config.sortBy,
        collectFields:
          next.collectFields !== undefined
            ? sanitizeCollectFields(next.collectFields, config.collectFields)
            : { ...config.collectFields }
      }
      config = updated
      commit()
    },

    setCurrentExplainIndex(cartIndex?: number): void {
      const normalized =
        typeof cartIndex === 'number' && Number.isInteger(cartIndex) && cartIndex >= 1 ? cartIndex : undefined
      if (currentExplainIndex === normalized) return
      currentExplainIndex = normalized
      commit()
    },

    ingestSample(raw: unknown): ProductMetricsState {
      const sample = sanitizeScreenSample(raw, now())
      if (!sample) return cloneState(cachedState)

      connected = true
      lastSampleAt = sample.at

      if (sample.blocked) {
        blocked = true
        blockedReason = sample.blockedReason
        if (sample.tab !== 'unknown') tab = sample.tab
        return commit(sample.at)
      }

      blocked = undefined
      blockedReason = undefined
      productsLocked = sample.productsLocked === true
      tab = sample.tab
      columns = { ...sample.columns }
      currentOverview = sample.overview ? { ...sample.overview } : undefined

      if (sample.rows.length > 0) {
        lastNonEmptyAt = sample.at
        currentRows = sample.rows
        recordHistory(sample.rows, sample.at)
      } else {
        // 非 blocked 下的空表（含 explicitlyEmpty 或当前无商品行）：清空排行并记录 totalRows=0
        currentRows = []
        pruneHistory(sample.at)
      }

      return commit(sample.at)
    },

    getState(at?: number): ProductMetricsState {
      if (at !== undefined && Number.isFinite(at)) {
        return cloneState(buildState(at))
      }
      return cloneState(cachedState)
    },

    reset(): void {
      connected = false
      background = undefined
      screenVariant = undefined
      isolatedShopSession = false
      tab = 'unknown'
      lastSampleAt = undefined
      lastNonEmptyAt = undefined
      blocked = undefined
      blockedReason = undefined
      productsLocked = false
      auto = undefined
      networkDiagnostic = undefined
      columns = { ...EMPTY_SCREEN_COLUMNS }
      currentRows = []
      currentOverview = undefined
      currentExplainIndex = undefined
      history.clear()
      commit()
    }
  }
}

export interface ScreenSampleArbiterOptions {
  now?: () => number
  /** 其他大屏标签在窗口内刚上报过有效商品行或大盘概况时，忽略当前标签的空快照，防止后台空页覆盖有效数据 */
  activeWindowMs?: number
}

export interface ScreenSampleArbiter {
  /** 返回 true 表示应交给 tracker 处理；false 表示忽略（畸形包或被其他有效标签抑制） */
  accept(sourceId: number, raw: unknown): boolean
  remove(sourceId: number): void
  clear(): void
}

export function createScreenSampleArbiter(options: ScreenSampleArbiterOptions = {}): ScreenSampleArbiter {
  const now = options.now ?? Date.now
  const activeWindowMs = options.activeWindowMs ?? 15_000
  const sources = new Map<number, { hasRows: boolean; hasOverview: boolean; at: number }>()

  return {
    accept(sourceId: number, raw: unknown): boolean {
      const at = now()
      const sample = sanitizeScreenSample(raw, at)
      if (!sample) return false
      const hasRows = sample.rows.length > 0
      const hasOverview = sample.overview !== undefined && Object.keys(sample.overview).length > 0
      if (hasRows || sample.blocked) {
        sources.set(sourceId, { hasRows, hasOverview, at })
        return true
      }
      if (hasOverview) {
        for (const [otherId, info] of sources) {
          if (otherId !== sourceId && info.hasRows && at - info.at < activeWindowMs) {
            sources.set(sourceId, { hasRows: false, hasOverview: true, at })
            return false
          }
        }
        sources.set(sourceId, { hasRows: false, hasOverview: true, at })
        return true
      }
      for (const [otherId, info] of sources) {
        if (otherId !== sourceId && (info.hasRows || info.hasOverview) && at - info.at < activeWindowMs) {
          sources.set(sourceId, { hasRows: false, hasOverview: false, at })
          return false
        }
      }
      sources.set(sourceId, { hasRows: false, hasOverview: false, at })
      return true
    },
    remove(sourceId: number): void {
      sources.delete(sourceId)
    },
    clear(): void {
      sources.clear()
    }
  }
}
