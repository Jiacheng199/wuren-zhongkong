/** 控制台里极克制的“提词屏 · 直播大屏商品榜”前置状态条与快捷采集设置抽屉：提示后台采集中/前台查看、大盘实时概况、空白/0商品告警、缺列引导、独立商家会话登录与被动网络诊断，支持一键前后台切换与动态修改采集内容（只读不点，RD-0068 / RD-0074 / RD-0075 / RD-0078 / RD-0082） */
import { useEffect, useRef, useState } from 'react'
import {
  DEFAULT_PRODUCT_COLLECT_FIELDS,
  DEFAULT_PROMPTER_PRODUCT_RANK,
  type LiveScreenVariant,
  type OpenLiveScreenOptions,
  type ProductCollectFields,
  type ProductMetricsState,
  type ProductRankSortBy,
  type PrompterProductRankConfig,
  type ScreenAutoReason,
  type ScreenAutoState,
  type ScreenNetworkDiagnostic,
  type ScreenOverviewMetrics
} from '@shared/productMetrics'
import type { SessionConfig } from '@shared/types'

interface Props {
  enabled: boolean
  now: number
  /** 为 true 时，即使已暂停采集也保留一条极紧凑的收起态状态条，方便用户直接在前置 UI 重新开启；不传时兼容旧行为（返回 null） */
  allowDisabledBar?: boolean
  /** 本场完整配置（用于前置 UI 快捷写回 prompterProductRank） */
  config?: SessionConfig | null
  /** 乐观更新本场配置回调 */
  onConfigChange?: (next: SessionConfig) => void
}

/** 刚打开大屏且尚未收到首帧快照时的温和等待窗口（超过后转黄色空白提醒） */
export const LIVE_SCREEN_BLANK_GRACE_MS = 5_000

const COLLECT_FIELD_OPTIONS: ReadonlyArray<{ key: keyof ProductCollectFields; label: string }> = [
  { key: 'clicks5m', label: '近5分点击' },
  { key: 'clickRate', label: '点击率' },
  { key: 'conversionRate', label: '转化率' },
  { key: 'gmv', label: '成交额' },
  { key: 'stock', label: '库存' },
  { key: 'overview', label: '大盘概况' }
]

const SORT_OPTIONS: ReadonlyArray<{ key: ProductRankSortBy; label: string }> = [
  { key: 'clicks5m', label: '近5分点击' },
  { key: 'clickRate', label: '点击率' },
  { key: 'conversionRate', label: '转化率' },
  { key: 'gmv', label: '成交额' }
]

const TOP_N_OPTIONS = [3, 5, 8, 10] as const

export interface LiveScreenBarSecondaryAction {
  label: string
  variant?: LiveScreenVariant
  options?: OpenLiveScreenOptions
  testId?: string
}

export interface LiveScreenBarView {
  tone: 'neutral' | 'ok' | 'warn'
  title: string
  sub: string
  btnLabel: string
  primaryVariant?: LiveScreenVariant
  primaryOptions?: OpenLiveScreenOptions
  primaryTestId?: string
  secondaryBtn?: LiveScreenBarSecondaryAction
  overviewLine: string | null
  diagLine: string | null
  isBackground: boolean
}

export interface DeriveLiveScreenBarOptions {
  collectOverview?: boolean
  enabled?: boolean
  /** 下单提示开着：商品榜关了，软件照样要用大屏读成交数（RD-0089） */
  orderAlert?: boolean
  /** 直播脚本里有启用的“在线人数超过 N”规则：商品榜、下单提示都关了，软件照样要用大屏读在线人数（RD-0027） */
  onlineRule?: boolean
  /** 软件会不会自己连大屏；不传按会 */
  autoConnect?: boolean
  /** 配置里选的是哪一版。大屏没开着时按它打开；不传按达人版 */
  sourceVariant?: LiveScreenVariant
}

function formatInt(value: number): string {
  return Math.round(value).toLocaleString('en-US')
}

function formatYuanCompact(yuan: number): string {
  if (yuan >= 1_000_000) return `¥${Math.round(yuan / 10_000)}万`
  if (yuan >= 10_000) {
    const w = (yuan / 10_000).toFixed(1).replace(/\.0$/, '')
    return `¥${w}万`
  }
  return `¥${formatInt(yuan)}`
}

export function formatScreenOverviewLine(
  overview: ScreenOverviewMetrics | undefined,
  collectOverview = true
): string | null {
  if (!collectOverview || !overview) return null
  const parts: string[] = []
  if (overview.onlineCount !== undefined && Number.isFinite(overview.onlineCount)) {
    parts.push(`在线 ${formatInt(overview.onlineCount)}`)
  }
  if (overview.orderCount !== undefined && Number.isFinite(overview.orderCount)) {
    parts.push(`成交 ${formatInt(overview.orderCount)} 单`)
  }
  if (overview.gmvYuan !== undefined && Number.isFinite(overview.gmvYuan)) {
    parts.push(formatYuanCompact(overview.gmvYuan))
  }
  if (overview.productClicks !== undefined && Number.isFinite(overview.productClicks)) {
    parts.push(`点击 ${formatInt(overview.productClicks)}`)
  }
  return parts.length > 0 ? `大盘：${parts.join(' · ')}` : null
}

function normalizeCollectFields(
  raw: Partial<ProductCollectFields> | undefined
): ProductCollectFields {
  return {
    clicks5m: raw?.clicks5m ?? DEFAULT_PRODUCT_COLLECT_FIELDS.clicks5m,
    clickRate: raw?.clickRate ?? DEFAULT_PRODUCT_COLLECT_FIELDS.clickRate,
    conversionRate: raw?.conversionRate ?? DEFAULT_PRODUCT_COLLECT_FIELDS.conversionRate,
    gmv: raw?.gmv ?? DEFAULT_PRODUCT_COLLECT_FIELDS.gmv,
    stock: raw?.stock ?? DEFAULT_PRODUCT_COLLECT_FIELDS.stock,
    overview: raw?.overview ?? DEFAULT_PRODUCT_COLLECT_FIELDS.overview
  }
}

function normalizeRankConfig(
  raw: Partial<PrompterProductRankConfig> | undefined,
  fallbackEnabled = true
): PrompterProductRankConfig {
  return {
    enabled: raw?.enabled ?? fallbackEnabled,
    topN: raw?.topN ?? DEFAULT_PROMPTER_PRODUCT_RANK.topN,
    highlightSignals: raw?.highlightSignals ?? DEFAULT_PROMPTER_PRODUCT_RANK.highlightSignals,
    autoConnect: raw?.autoConnect ?? DEFAULT_PROMPTER_PRODUCT_RANK.autoConnect ?? true,
    sourceVariant: raw?.sourceVariant ?? DEFAULT_PROMPTER_PRODUCT_RANK.sourceVariant ?? 'talent',
    sortBy: raw?.sortBy ?? DEFAULT_PROMPTER_PRODUCT_RANK.sortBy ?? 'clicks5m',
    collectFields: normalizeCollectFields(raw?.collectFields)
  }
}

function formatNetworkDiagLine(diag: ScreenNetworkDiagnostic | undefined, showAll200Hint: boolean): string | null {
  if (!diag) return null
  if (diag.failCount > 0 && diag.recentErrors.length > 0) {
    const top = diag.recentErrors[0]!
    const code = top.statusCode !== undefined ? `HTTP ${top.statusCode}` : (top.netError || '网络错误')
    const shortPath = top.path.replace(/^compass\.jinritemai\.com/, '')
    return `接口诊断：异常 ${diag.failCount} 次（${code} ×${top.count} ${shortPath}），正常 ${diag.okCount} 次`
  }
  if (showAll200Hint && diag.okCount > 0 && diag.failCount === 0) {
    return `接口诊断：已观测 ${diag.okCount} 次 HTTP 200（无 4xx/5xx 或断连，疑似接口业务层返回空/拦截）`
  }
  return null
}

const AUTO_REASON_TEXT: Record<ScreenAutoReason, string> = {
  noRoom: '没读到这场的编号',
  transitStuck: '卡在登录跳转的页面上，没进到大屏',
  login: '大屏要重新登录',
  role: '大屏提示账号身份不符',
  loadFailed: '大屏页面没打开',
  crashed: '大屏页面崩溃了',
  left: '大屏跳到别的页面去了',
  blank: '大屏打开了，但一直没有数据',
  noProducts: '大屏的商品列表是空的',
  locked: '大屏要求人工验证',
  tabsFull: '业务页开满了，请先关掉几个不用的'
}

const openLabel = (shop: boolean): string => (shop ? '打开商家罗盘' : '打开直播大屏')

/** 软件自己连大屏走到哪一步了。只在还没读到商品时用；没什么可说的返回 null，按读到的数据写 */
function describeAuto(
  auto: ScreenAutoState | undefined,
  now: number,
  rankOn: boolean,
  shop: boolean,
  tab: 'closed' | 'background' | 'foreground'
): { warn: boolean; title: string; sub: string } | null {
  if (!auto) return null
  const why = auto.reason ? AUTO_REASON_TEXT[auto.reason] : '原因不明'
  switch (auto.step) {
    case 'waitLive':
      return { warn: false, title: '等开播', sub: shop ? '开播后自动在后台打开商家罗盘，再由你点进大屏' : '开播后自动连大屏' }
    case 'waitRoom':
      return auto.reason === 'noRoom'
        ? {
            warn: true,
            title: '还没连上大屏',
            sub: `没读到这场的编号，请在百应页面点一次「直播大屏」${rankOn ? '，后面会自己切到商品' : ''}`
          }
        : { warn: false, title: '正在读这场的编号', sub: '读到这场的编号就自动连大屏，不用点' }
    case 'landed':
    case 'ok':
      if (auto.reason === 'blank' || auto.reason === 'left') {
        return { warn: true, title: '大屏没连上', sub: `${why}。你正看着它，软件先不动，收到后台后会自己重新连` }
      }
      if (auto.reason === 'login') return { warn: true, title: '大屏要重新登录', sub: '在大屏标签里登录，登录好后会自己接着连' }
      if (auto.reason) return null
      if (tab === 'foreground') {
        return { warn: false, title: '大屏已连上，还没读到商品', sub: '你正看着大屏，软件不切页；点「收至后台」后会自己切到商品' }
      }
      if (tab === 'background') return { warn: false, title: '大屏已连上，正在切到商品', sub: '不用点，读到商品后自动显示' }
      if (auto.step === 'ok') return null
    // 落地了、还没接上读数，和正在打开一样写
    case 'opening':
    case 'transit':
      return {
        warn: false,
        title: '正在自动连大屏…',
        // 商家罗盘开着的是直播列表，要运营自己点进大屏，软件不会切过去
        sub: shop
          ? '打开后在直播列表点「直播大屏」，没登录的先登录抖店'
          : rankOn
            ? '不用点，连上后自己切到商品'
            : '不用点，连上后自己读成交数'
      }
    case 'retrying': {
      const sec = auto.nextAt === undefined ? 0 : Math.floor((auto.nextAt - now) / 1000)
      const when = sec > 0 ? `${sec} 秒后再试` : '马上再试'
      // 没有原因：上一次不是没连上，只是刚打开过，两次之间要隔一会儿
      if (!auto.reason) return { warn: false, title: '等一下再连大屏', sub: `刚打开过一次，${when}` }
      return { warn: true, title: '大屏没连上，等着再试', sub: `${why}。第 ${auto.attempt}/${auto.max} 次，${when}` }
    }
    case 'gaveUp': {
      // 有 nextAt 是一小时内重开太多次，先停一停；没有就是不再自己试
      if (auto.reason === 'login') return { warn: true, title: '大屏要重新登录', sub: '点「去登录大屏」登录，登录好后会自己接着连' }
      const min = auto.nextAt === undefined ? undefined : Math.max(1, Math.ceil((auto.nextAt - now) / 60_000))
      return {
        warn: true,
        title: '大屏没连上，已停下',
        sub: min === undefined ? `${why}。软件不再自己试，处理好后点「重新连大屏」` : `${why}。重开了好几次还是断，${min} 分钟后再自动连`
      }
    }
    case 'userClosed':
      return { warn: false, title: '大屏已被关掉', sub: `这一场软件不再自己打开，要用就点「${openLabel(shop)}」` }
    default:
      return null
  }
}

export function deriveLiveScreenBarView(
  metrics: ProductMetricsState | null,
  now: number,
  connectedSince?: number,
  options?: DeriveLiveScreenBarOptions
): LiveScreenBarView {
  const isBackground = Boolean(metrics?.connected && metrics.background === true)
  const isForeground = Boolean(metrics?.connected && metrics.background === false)
  const collectOverview =
    options?.collectOverview ?? metrics?.collectFields?.overview ?? DEFAULT_PRODUCT_COLLECT_FIELDS.overview

  const rankOn = options?.enabled !== false
  if (!rankOn && !options?.orderAlert && !options?.onlineRule) {
    return {
      tone: 'neutral',
      title: '提词屏商品榜 · 已暂停采集',
      sub: '点「重新开启」立即恢复后台采集与提词屏商品榜',
      btnLabel: '重新开启',
      overviewLine: null,
      diagLine: null,
      isBackground: false
    }
  }

  const stale = metrics?.connected === true && metrics.lastSampleAt !== undefined && now - metrics.lastSampleAt >= metrics.staleAfterMs
  const hasNetFailures = (metrics?.networkDiagnostic?.failCount ?? 0) > 0
  const variant = metrics?.screenVariant
  const isolated = metrics?.isolatedShopSession === true
  const variantTag = variant === 'shop' ? (isolated ? '商家罗盘·独立会话' : '商家大屏') : variant === 'talent' ? '直播大屏' : '大屏'

  const connectedEmpty = Boolean(metrics?.connected && metrics.ranking.length === 0 && metrics.totalRows === 0)
  const waitedTooLongWithoutSample =
    connectedEmpty &&
    metrics?.lastSampleAt === undefined &&
    connectedSince !== undefined &&
    now - connectedSince >= LIVE_SCREEN_BLANK_GRACE_MS
  const emptyConfirmed = connectedEmpty && (metrics?.lastSampleAt !== undefined || waitedTooLongWithoutSample || hasNetFailures)
  const rowsWithoutMetrics = Boolean(metrics?.connected && metrics.ranking.length === 0 && metrics.totalRows > 0)
  const hasRanking = Boolean(metrics?.connected && metrics.ranking.length > 0)
  const focusOpts: OpenLiveScreenOptions | undefined = isBackground ? { background: false } : undefined
  const hideOpts: OpenLiveScreenOptions = { hide: true }
  const hideBtn: LiveScreenBarSecondaryAction | undefined = isForeground
    ? { label: '收至后台', options: hideOpts, testId: 'console-screen-hide-bg' }
    : undefined
  const head = rankOn ? '提词屏商品榜' : '直播大屏'
  const locked = rankOn && Boolean(metrics?.connected && metrics.productsLocked)
  /** 大屏没开着时，按配置里选的那一版打开 */
  const target = variant ?? options?.sourceVariant ?? 'talent'
  // 读到数据以后以数据为准；没连上、或连上了还一片空时，写软件自己连到哪一步了
  const step = metrics?.auto?.step
  const stuck = step === 'retrying' || step === 'gaveUp' || step === 'waitRoom' || metrics?.auto?.reason === 'blank'
  /** 正在重开、等着重开或已停下：页面上留着的是上一次的数和提示，不照着说 */
  const redoing = step === 'opening' || step === 'transit' || step === 'retrying' || step === 'gaveUp'
  /** 达人版这两种软件会自己重试；掉登录、弹窗要运营去处理 */
  const retryable = variant !== 'shop' && (metrics?.blockedReason === 'loadFailed' || metrics?.blockedReason === 'roleMismatch')
  const connecting = variant !== 'shop' && rankOn && connectedEmpty
  const useAuto =
    !metrics?.connected ||
    (metrics.blocked ? redoing && retryable : stale ? redoing : !locked && (connecting || (stuck && (!rankOn || connectedEmpty))))
  const auto = useAuto
    ? describeAuto(metrics?.auto, now, rankOn, target === 'shop', !metrics?.connected ? 'closed' : isForeground ? 'foreground' : 'background')
    : null

  const warn = auto
    ? auto.warn
    : Boolean(metrics?.blocked || stale || locked || (rankOn && (metrics?.missingColumnHint || rowsWithoutMetrics || emptyConfirmed)))

  let title = `${head} · 未开直播大屏`
  let sub =
    target === 'shop'
      ? '点「打开商家罗盘」，在直播列表点「直播大屏」，没登录的先登录抖店；也可以切「达人版」'
      : '点「打开直播大屏」复用百应登录一键同步近 5 分钟点击排行，或切独立会话「商家罗盘」'
  let btnLabel = openLabel(target === 'shop')
  let primaryVariant: LiveScreenVariant | undefined = target
  let primaryOptions: OpenLiveScreenOptions | undefined
  let primaryTestId: string | undefined
  let secondaryBtn: LiveScreenBarSecondaryAction | undefined =
    target === 'shop' ? { label: '达人版', variant: 'talent' } : { label: '商家罗盘', variant: 'shop' }
  const viewOrHide = (): void => {
    btnLabel = hideBtn?.label ?? '查看大屏'
    primaryVariant = undefined
    primaryOptions = hideBtn?.options ?? focusOpts
    primaryTestId = hideBtn?.testId
  }

  if (metrics?.blocked && !auto) {
    if (metrics.blockedReason === 'loginRequired') {
      title = isolated ? `${head} · 商家罗盘待登录抖店` : `${head} · 大屏登录已失效`
      sub = isolated
        ? '独立商家会话首次使用，请切到商家罗盘登录一次抖店（与左侧百应达人完全隔离）'
        : '请切到大屏重新登录后自动恢复同步'
      btnLabel = '去登录大屏'
      primaryVariant = undefined
      primaryOptions = focusOpts
      secondaryBtn = isForeground
        ? { label: '收至后台', options: hideOpts, testId: 'console-screen-hide-bg' }
        : variant === 'shop'
          ? { label: '达人版', variant: 'talent' }
          : { label: '商家罗盘', variant: 'shop' }
    } else if (metrics.blockedReason === 'roleMismatch') {
      title = `${head} · 罗盘提示账号身份不符`
      sub = isolated
        ? '当前独立商家会话账号类型与大屏不匹配，请改用店铺商家主/子号登录，或切「达人版」'
        : '当前会话混用了达人身份，请切「商家罗盘」（独立会话）登录抖店，或切「达人版」'
      btnLabel = isolated ? '查看大屏' : '切商家罗盘'
      primaryVariant = isolated ? undefined : 'shop'
      primaryOptions = isolated ? focusOpts : undefined
      secondaryBtn = isForeground
        ? { label: '收至后台', options: hideOpts, testId: 'console-screen-hide-bg' }
        : { label: '达人版', variant: 'talent' }
    } else if (metrics.blockedReason === 'loadFailed') {
      title = `${head} · 罗盘部分接口加载失败`
      sub = `请切回大屏点「重新加载」或核对下方脱敏接口诊断${variant === 'shop' ? '，也可切「达人版」' : ''}`
      btnLabel = '查看大屏'
      primaryVariant = undefined
      primaryOptions = focusOpts
      secondaryBtn = hideBtn ?? (variant === 'shop' ? { label: '达人版', variant: 'talent' } : undefined)
    } else {
      title = `${head} · 大屏被弹窗遮挡`
      sub = '大屏数据已暂停更新，切回大屏处理弹窗后自动恢复'
      btnLabel = '查看大屏'
      primaryVariant = undefined
      primaryOptions = focusOpts
      secondaryBtn = isForeground
        ? { label: '收至后台', options: hideOpts, testId: 'console-screen-hide-bg' }
        : undefined
    }
  } else if (stale && !auto) {
    const mins = Math.max(1, Math.floor((now - (metrics?.lastSampleAt ?? now)) / 60_000))
    title = `${head} · 数据已超过 ${mins} 分钟未更新`
    sub = '大屏页面可能卡住了，点「查看大屏」看看，或在大屏标签上点刷新'
    btnLabel = '查看大屏'
    primaryVariant = undefined
    primaryOptions = focusOpts
    secondaryBtn = hideBtn ?? (variant === 'talent' ? undefined : { label: '达人版', variant: 'talent' })
  } else if (locked && !auto) {
    title = '提词屏商品榜 · 大屏要求人工验证'
    // 遮罩只盖在“商品”那一屏，大屏在前台时软件又不切屏，要说清楚先切过去
    sub = `${isForeground ? '请切到大屏' : '请打开大屏，切到'}左边的「商品」，点「立即验证」`
    secondaryBtn = undefined
    viewOrHide()
  } else if (!rankOn) {
    // 商品榜关着、下单提示开着：只用大屏的成交数，缺商品列、0 个商品都不算问题
    const online = options?.onlineRule === true
    const user = !options?.orderAlert ? '在线人数规则' : online ? '下单提示和在线人数规则' : '下单提示'
    title = metrics?.connected && !auto ? `商品榜已关 · ${user}还在读直播大屏` : `商品榜已关 · ${user}要连直播大屏`
    const howToStop = [
      '不需要就到开播配置的',
      options?.orderAlert ? '「提词屏」里关掉「下单提示」' : '',
      options?.orderAlert && online ? '，再到' : '',
      online ? '「直播脚本」里停用这类规则' : ''
    ].join('')
    sub =
      auto?.sub ??
      (metrics?.connected
        ? howToStop
        : options?.autoConnect === false
          ? `软件不会自己连，打开直播大屏后才有${options?.orderAlert ? '下单提示' : '在线人数'}；${howToStop}`
          : `开播后软件会在后台打开大屏读${options?.orderAlert ? '成交数' : '在线人数'}；${howToStop}`)
    secondaryBtn = undefined
    if (metrics?.connected) viewOrHide()
  } else if (auto) {
    title = `提词屏商品榜 · ${auto.title}`
    sub = auto.sub
    secondaryBtn = undefined
    if (metrics?.connected) viewOrHide()
  } else if (metrics?.connected) {
    const kindText = metrics.conversionRateKind === 'click' ? '点击转化' : metrics.conversionRateKind === 'exposure' ? '曝光转化' : '待勾列'
    if (metrics.missingColumnHint) {
      title =
        metrics.ranking.length > 0
          ? isBackground
            ? `提词屏商品榜 · 后台采集中 Top ${metrics.ranking.length}（${kindText}）`
            : `提词屏商品榜 · 实时同步 Top ${metrics.ranking.length}（${kindText}）`
          : `提词屏商品榜 · 大屏缺少关键指标列`
      sub = metrics.missingColumnHint
      btnLabel = '去大屏配置'
      primaryVariant = undefined
      primaryOptions = focusOpts
      secondaryBtn = isForeground
        ? { label: '收至后台', options: hideOpts, testId: 'console-screen-hide-bg' }
        : undefined
    } else if (hasRanking) {
      if (isBackground) {
        title = `提词屏商品榜 · 后台采集中 Top ${metrics.ranking.length}（${kindText}）`
        sub = '后台运行中：切回百应页面也不中断采集，绝不点击大屏'
        btnLabel = '查看大屏'
        primaryVariant = undefined
        primaryOptions = { background: false }
        secondaryBtn = undefined
      } else if (isForeground) {
        title = `提词屏商品榜 · 实时同步 Top ${metrics.ranking.length}（${kindText}）`
        sub = '正在前台查看大屏；点「收至后台」切回百应并继续静默采集'
        btnLabel = '收至后台'
        primaryVariant = undefined
        primaryOptions = hideOpts
        primaryTestId = 'console-screen-hide-bg'
        secondaryBtn = undefined
      } else {
        title = `提词屏商品榜 · 实时同步 Top ${metrics.ranking.length}（${kindText}）`
        sub = '切回中控台/浏览页时后台持续只读同步，绝不点击大屏'
        btnLabel = '查看大屏'
        primaryVariant = undefined
        secondaryBtn = undefined
      }
    } else if (rowsWithoutMetrics) {
      title = isBackground
        ? `提词屏商品榜 · 后台采集中（已读 ${metrics.totalRows} 个商品，等待点击数据）`
        : `提词屏商品榜 · 已读到 ${metrics.totalRows} 个商品，等待点击数据`
      sub = '商品列表已加载但暂无近 5 分钟点击指标，请确认大屏已勾选点击列并切到「商品」页'
      btnLabel = '查看大屏'
      primaryVariant = undefined
      primaryOptions = focusOpts
      secondaryBtn = isForeground
        ? { label: '收至后台', options: hideOpts, testId: 'console-screen-hide-bg' }
        : variant === 'shop'
          ? { label: '切达人版', variant: 'talent' }
          : { label: '商家罗盘', variant: 'shop' }
    } else if (emptyConfirmed) {
      // 绝不在 0/0 商品时呈现绿色就绪态，明确区分空白/未进商品页并给出从罗盘重进的一键路径（RD-0078）
      if (variant === 'shop') {
        title =
          metrics.tab === 'unknown' || metrics.conversionRateKind === 'none'
            ? '提词屏商品榜 · 商家罗盘暂无商品数据（请进直播大屏）'
            : '提词屏商品榜 · 商家大屏暂无商品数据'
        sub = isolated
          ? '请在左侧罗盘直播列表点「直播大屏」进入并切到「商品」页；若页面空白请在左侧大屏标签点刷新'
          : '请在大屏左侧切到「商品」页，或在左侧大屏标签点刷新'
        btnLabel = '查看大屏'
        primaryVariant = undefined
        primaryOptions = focusOpts
        secondaryBtn = isForeground
          ? { label: '收至后台', options: hideOpts, testId: 'console-screen-hide-bg' }
          : { label: '切达人版', variant: 'talent' }
      } else {
        const likelyBlank =
          metrics.lastNonEmptyAt === undefined || metrics.tab === 'unknown' || metrics.conversionRateKind === 'none'
        const noProducts = metrics.auto?.reason === 'noProducts'
        title = noProducts
          ? '提词屏商品榜 · 大屏已连上，商品列表是空的'
          : likelyBlank
            ? '提词屏商品榜 · 大屏暂无商品数据（页面可能空白或未进商品页）'
            : '提词屏商品榜 · 大屏当前暂无商品数据'
        sub = noProducts
          ? '停在「商品」页也没读到商品，点「查看大屏」核对一下'
          : '点「查看大屏」，切到左边的「商品」；页面是空白的就点刷新'
        btnLabel = '查看大屏'
        primaryVariant = undefined
        primaryOptions = focusOpts
        secondaryBtn = hideBtn
      }
    } else {
      // 刚打开大屏的前几秒且尚未收到首帧快照：保持中性态（绝不显示绿色 ls-bar-ok）
      title = isBackground
        ? `提词屏商品榜 · 后台连接${variantTag}…`
        : `提词屏商品榜 · 正在打开${variantTag}…`
      sub =
        variant === 'shop'
          ? '独立商家会话加载中：进入罗盘直播列表后请点「直播大屏」并切到「商品」页'
          : '正在等页面加载，读到商品后自动显示'
      btnLabel = '查看大屏'
      primaryVariant = undefined
      primaryOptions = focusOpts
      secondaryBtn = hideBtn ?? (variant === 'shop' ? { label: '切达人版', variant: 'talent' } : undefined)
    }
  }
  if (auto && step === 'gaveUp') {
    const login = metrics?.auto?.reason === 'login'
    btnLabel = login ? '去登录大屏' : '重新连大屏'
    primaryVariant = target
    // 登录要运营自己来，得切到前台
    primaryOptions = { background: !login && !isForeground }
    primaryTestId = undefined
    secondaryBtn =
      hideBtn ?? (metrics?.connected ? { label: '查看大屏', options: focusOpts, testId: 'console-open-live-screen-view' } : undefined)
  }

  const overviewLine =
    metrics?.connected && !metrics.blocked
      ? formatScreenOverviewLine(metrics.overview, collectOverview)
      : null

  const diagLine =
    metrics?.connected && (metrics.ranking.length === 0 || metrics.blocked)
      ? formatNetworkDiagLine(
          metrics.networkDiagnostic,
          Boolean(metrics.blockedReason === 'loadFailed' || metrics.tab !== 'unknown' || emptyConfirmed)
        )
      : null

  const tone: LiveScreenBarView['tone'] = warn ? 'warn' : rankOn && hasRanking && !auto ? 'ok' : 'neutral'
  return {
    tone,
    title,
    sub,
    btnLabel,
    primaryVariant,
    primaryOptions,
    primaryTestId,
    secondaryBtn,
    overviewLine,
    diagLine,
    isBackground
  }
}

export function LiveScreenBar({ enabled, now, allowDisabledBar = false, config, onConfigChange }: Props) {
  const [metrics, setMetrics] = useState<ProductMetricsState | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [connectedSince, setConnectedSince] = useState<number | undefined>(undefined)
  const [settingsOpen, setSettingsOpen] = useState(false)
  const [draftRank, setDraftRank] = useState<PrompterProductRankConfig | null>(null)
  const hasApi = typeof window !== 'undefined' && typeof window.wzk?.getProductMetrics === 'function'
  // 没有这一项 = 主程序是旧版，它不会为下单提示连大屏，不能按默认值当成开着
  const orderAlert = config?.prompterScreen?.orderAlert?.enabled === true
  /** 直播脚本里有“在线人数超过 N”的规则，也要连大屏。没有 prompterScreen = 旧主程序，它不会为这个连 */
  const onlineRule = config?.prompterScreen !== undefined && config.timeline?.some((r) => r.enabled && r.trigger.type === 'onlineAbove') === true

  /** 还没存完的有几次。没存完就丢掉草稿，晚到的回传会把后面点的冲掉 */
  const saving = useRef(0)

  // 配置变更时同步本地草稿，避免切回旧值
  useEffect(() => {
    if (saving.current === 0) setDraftRank(null)
  }, [config?.prompterProductRank])

  useEffect(() => {
    if (!hasApi || !(enabled || orderAlert || onlineRule)) return
    let alive = true
    void window.wzk.getProductMetrics?.().then((s) => {
      if (alive && s) setMetrics(s)
    }, () => undefined)
    const off = window.wzk.onProductMetrics?.((s) => {
      if (alive) setMetrics(s)
    })
    return () => {
      alive = false
      off?.()
    }
  }, [hasApi, enabled, orderAlert, onlineRule])

  const isConnected = metrics?.connected === true
  const currentVariant = metrics?.screenVariant
  useEffect(() => {
    if (!isConnected) {
      setConnectedSince(undefined)
      return
    }
    setConnectedSince(Date.now())
  }, [isConnected, currentVariant])

  if (!hasApi) return null
  if (!enabled && !allowDisabledBar) return null

  const rankCfg = normalizeRankConfig(draftRank ?? config?.prompterProductRank, enabled)
  const fields = normalizeCollectFields(rankCfg.collectFields)
  const activeFieldCount = COLLECT_FIELD_OPTIONS.filter((opt) => fields[opt.key]).length
  const effectiveEnabled = draftRank ? draftRank.enabled : enabled
  /** 软件还在用大屏：商品榜或下单提示任意一个开着 */
  const reading = effectiveEnabled || orderAlert || onlineRule

  const openScreen = (variant?: LiveScreenVariant, options?: OpenLiveScreenOptions): void => {
    setError(null)
    const call =
      options !== undefined
        ? window.wzk.openLiveScreen?.(variant, options)
        : window.wzk.openLiveScreen?.(variant)
    void call?.then((res) => {
      if (res && !res.ok && res.message) setError(res.message)
    }, () => setError('暂时无法打开直播大屏'))
  }

  const persistRankPatch = (
    patch: Partial<PrompterProductRankConfig>,
    afterSave?: (nextRank: PrompterProductRankConfig) => void
  ): void => {
    setError(null)
    const nextRank: PrompterProductRankConfig = {
      ...rankCfg,
      ...patch,
      collectFields: patch.collectFields
        ? normalizeCollectFields(patch.collectFields)
        : { ...fields }
    }
    setDraftRank(nextRank)

    const applySave = (base: SessionConfig): void => {
      const nextConfig: SessionConfig = { ...base, prompterProductRank: nextRank }
      onConfigChange?.(nextConfig)
      saving.current++
      void Promise.resolve(window.wzk.setConfig?.(nextConfig)).then(
        () => {
          if (--saving.current === 0) setDraftRank(null)
          afterSave?.(nextRank)
        },
        () => {
          saving.current--
          setDraftRank(null)
          setError('保存采集设置失败，请重试')
        }
      )
    }

    if (config) {
      applySave(config)
      return
    }
    if (typeof window.wzk.getConfig === 'function') {
      void window.wzk.getConfig().then(
        (fetched) => applySave(fetched),
        () => {
          setDraftRank(null)
          setError('读取配置失败，暂时无法保存采集设置')
        }
      )
    }
  }

  const toggleField = (key: keyof ProductCollectFields): void => {
    const nextVal = !fields[key]
    if (!nextVal && activeFieldCount <= 1) return
    persistRankPatch({
      collectFields: { ...fields, [key]: nextVal }
    })
  }

  const selectVariant = (nextVariant: LiveScreenVariant): void => {
    persistRankPatch({ sourceVariant: nextVariant })
    openScreen(nextVariant, { background: metrics?.background !== false })
  }

  const view = deriveLiveScreenBarView(metrics, now, connectedSince, {
    collectOverview: fields.overview,
    enabled: effectiveEnabled,
    orderAlert,
    onlineRule,
    autoConnect: rankCfg.autoConnect !== false,
    sourceVariant: rankCfg.sourceVariant
  })
  const toneClass = view.tone === 'warn' ? ' ls-bar-warn' : view.tone === 'ok' ? ' ls-bar-ok' : ''
  const showSettingsBtn = typeof window.wzk.setConfig === 'function' || Boolean(config)

  return (
    <section
      className={`ls-bar-wrap${toneClass}${!reading ? ' ls-bar-disabled' : ''}`}
      data-testid="console-live-screen-bar"
      aria-label="直播大屏商品榜状态"
    >
      <div className="ls-bar">
        <div className="ls-bar-main">
          <div className="ls-bar-title">
            {view.isBackground && reading ? (
              <span className="ls-bar-bg-badge">后台</span>
            ) : null}
            <span>{view.title}</span>
          </div>
          <div className="ls-bar-sub">{error || view.sub}</div>
          {view.overviewLine ? (
            <div className="ls-bar-overview" data-testid="console-live-screen-overview">
              {view.overviewLine}
            </div>
          ) : null}
          {view.diagLine ? (
            <div className="ls-bar-diag" data-testid="console-live-screen-diag">
              {view.diagLine}
            </div>
          ) : null}
        </div>
        <div className="ls-bar-actions">
          {reading ? (
            <button
              type="button"
              className="btn btn-small ls-bar-btn"
              data-testid={view.primaryTestId ?? 'console-open-live-screen'}
              onClick={() => openScreen(view.primaryVariant, view.primaryOptions)}
            >
              {view.btnLabel}
            </button>
          ) : (
            <button
              type="button"
              className="btn btn-small ls-bar-btn ls-bar-btn-enable"
              data-testid="console-screen-enable"
              onClick={() => persistRankPatch({ enabled: true })}
            >
              重新开启
            </button>
          )}
          <div className="ls-bar-sub-actions">
            {reading && view.secondaryBtn ? (
              <button
                type="button"
                className="btn btn-small ls-bar-btn ls-bar-btn-sub"
                data-testid={view.secondaryBtn.testId ?? `console-open-live-screen-${view.secondaryBtn.variant ?? 'alt'}`}
                onClick={() => openScreen(view.secondaryBtn!.variant, view.secondaryBtn!.options)}
              >
                {view.secondaryBtn.label}
              </button>
            ) : null}
            {reading && !effectiveEnabled ? (
              <button
                type="button"
                className="btn btn-small ls-bar-btn ls-bar-btn-sub"
                data-testid="console-screen-enable"
                onClick={() => persistRankPatch({ enabled: true })}
              >
                重新开启商品榜
              </button>
            ) : null}
            {showSettingsBtn ? (
              <button
                type="button"
                className={`btn btn-small ls-bar-btn ls-bar-btn-sub${settingsOpen ? ' is-active' : ''}`}
                data-testid="console-screen-settings-toggle"
                aria-expanded={settingsOpen}
                onClick={() => setSettingsOpen((open) => !open)}
              >
                {settingsOpen ? '收起设置' : '采集设置'}
              </button>
            ) : null}
          </div>
        </div>
      </div>

      {settingsOpen ? (
        <div className="ls-settings" data-testid="console-screen-settings-panel">
          <div className="ls-settings-row">
            <label className="ls-check-inline">
              <input
                type="checkbox"
                data-testid="console-screen-auto-connect"
                checked={rankCfg.autoConnect !== false}
                onChange={(e) => persistRankPatch({ autoConnect: e.target.checked })}
              />
              <span>开播后自动在后台连大屏</span>
            </label>
            <label className="ls-check-inline">
              <input
                type="checkbox"
                data-testid="console-screen-highlight-signals"
                checked={rankCfg.highlightSignals}
                onChange={(e) => persistRankPatch({ highlightSignals: e.target.checked })}
              />
              <span>信号高亮</span>
            </label>
          </div>

          <div className="ls-settings-row">
            <span className="ls-settings-label">数据源</span>
            <div className="ls-chip-group">
              <button
                type="button"
                className={`ls-chip${rankCfg.sourceVariant !== 'shop' ? ' is-on' : ''}`}
                data-testid="console-screen-variant-talent"
                onClick={() => selectVariant('talent')}
              >
                达人版
              </button>
              <button
                type="button"
                className={`ls-chip${rankCfg.sourceVariant === 'shop' ? ' is-on' : ''}`}
                data-testid="console-screen-variant-shop"
                onClick={() => selectVariant('shop')}
              >
                商家罗盘
              </button>
            </div>
          </div>

          <div className="ls-settings-row">
            <span className="ls-settings-label">收集内容</span>
            <div className="ls-chip-group">
              {COLLECT_FIELD_OPTIONS.map((opt) => {
                const checked = fields[opt.key]
                const isLast = checked && activeFieldCount <= 1
                return (
                  <button
                    key={opt.key}
                    type="button"
                    className={`ls-chip${checked ? ' is-on' : ''}`}
                    data-testid={`console-screen-field-${opt.key}`}
                    aria-pressed={checked}
                    disabled={isLast}
                    title={isLast ? '至少保留一项收集内容' : undefined}
                    onClick={() => toggleField(opt.key)}
                  >
                    {opt.label}
                  </button>
                )
              })}
            </div>
          </div>

          <div className="ls-settings-row">
            <span className="ls-settings-label">排序口径</span>
            <div className="ls-chip-group">
              {SORT_OPTIONS.map((opt) => {
                const active = (rankCfg.sortBy ?? 'clicks5m') === opt.key
                return (
                  <button
                    key={opt.key}
                    type="button"
                    className={`ls-chip${active ? ' is-on' : ''}`}
                    data-testid={`console-screen-sort-${opt.key}`}
                    aria-pressed={active}
                    onClick={() => persistRankPatch({ sortBy: opt.key })}
                  >
                    {opt.label}
                  </button>
                )
              })}
            </div>
          </div>

          <div className="ls-settings-row">
            <span className="ls-settings-label">榜单条数</span>
            <div className="ls-chip-group">
              {TOP_N_OPTIONS.map((n) => {
                const active = rankCfg.topN === n
                return (
                  <button
                    key={n}
                    type="button"
                    className={`ls-chip ls-chip-num${active ? ' is-on' : ''}`}
                    data-testid={`console-screen-topn-${n}`}
                    aria-pressed={active}
                    onClick={() => persistRankPatch({ topN: n })}
                  >
                    {n}
                  </button>
                )
              })}
            </div>
            {effectiveEnabled ? (
              <button
                type="button"
                className="ls-pause-link"
                data-testid="console-screen-pause"
                onClick={() => persistRankPatch({ enabled: false })}
              >
                {orderAlert ? '关掉商品榜' : '暂停采集'}
              </button>
            ) : null}
          </div>
        </div>
      ) : null}
    </section>
  )
}
