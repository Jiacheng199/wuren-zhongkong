/**
 * 直播大屏（巨量百应「直播大屏·专业版」）商品近 5 分钟点击排行、点击率、转化率共享契约（RD-0068）。
 *
 * 严格遵循 CLAUDE.md 安全红线：
 * - 不走抖店开放平台接口，全部从内置浏览器「直播大屏」标签纯只读采集；
 * - 绝不点击、输入或修改大屏页面；
 * - 不包含账号、Cookie、观众昵称或 URL 查询参数。
 */

/** 直播大屏单品行原始只读读数 */
export interface ScreenProductRow {
  /** 购物车链接序号（1, 2, 3...），来自大屏表格「序号」列 */
  cartIndex: number
  /** 商品标题（用于与本场商品表/购物车短名回退匹配） */
  title: string
  /** 是否正在讲解（大屏行带声波/讲解中标记或操作列显示“取消讲解”） */
  explaining?: boolean
  /** 讲解次数（如“讲解 3 次”） */
  explainCount?: number
  /** 库存 */
  stock?: number
  /** 近 5 分钟商品点击次数（来自大屏「近5分钟商品点击次数」列） */
  clicks5m?: number
  /** 曝光-点击转化率 / 商品点击率（百分比数值，如 12.5 表示 12.5%） */
  clickRatePct?: number
  /** 点击-成交转化率（百分比数值，如 3.45 表示 3.45%；提词屏优先采用） */
  clickConvertRatePct?: number
  /** 曝光-成交转化率（百分比数值，如 0.62 表示 0.62%；未勾选点击-成交转化率时自动回退） */
  exposureConvertRatePct?: number
  /** 累计成交金额（元） */
  gmvYuan?: number
  /** 平台“商品推荐”子标签下的官方推荐原因标签（如 ['推荐引流', '推荐转化']） */
  recommendTags?: string[]
}

/** 大屏表格当前已勾选/可见的关键指标列 */
export interface ScreenProductColumns {
  hasClicks5m: boolean
  hasClickRate: boolean
  hasClickConvertRate: boolean
  hasExposureConvertRate: boolean
}

/** 大屏商品区当前所处的子标签 */
export type ScreenProductTab = 'cart' | 'recommend' | 'unknown'

/** 直播大屏入口视角：shop = 罗盘·经营（商家版，店铺自播首选）；talent = 罗盘·达人（百应达人版） */
export type LiveScreenVariant = 'shop' | 'talent'

/** 大屏阻断/异常原因枚举（纯脱敏状态，绝不包含账号、弹窗全文或业务数据） */
export type ScreenBlockedReason = 'modal' | 'loginRequired' | 'roleMismatch' | 'loadFailed'

/** 单条脱敏后的罗盘接口网络异常记录（仅含域名+脱敏路径与状态码/错误码，不含 query/cookie/header/body） */
export interface ScreenNetworkErrorEntry {
  /** 脱敏路径（如 compass.jinritemai.com/compass_api/...），长数字段已脱敏为 :id */
  path: string
  /** HTTP 状态码（>= 400）；底层网络错误时为 undefined */
  statusCode?: number
  /** Chromium 网络错误码（如 net::ERR_FAILED）；HTTP 响应时为 undefined */
  netError?: string
  /** 请求资源类型（xhr / fetch / webSocket / mainFrame / subFrame 等） */
  resourceType?: string
  /** 累计命中次数 */
  count: number
  /** 最近一次发生时间戳（ms） */
  lastAt: number
}

/** 罗盘大屏标签的被动只读网络诊断摘要（RD-0075） */
export interface ScreenNetworkDiagnostic {
  /** 观测到的罗盘接口正常响应次数（HTTP 2xx/3xx） */
  okCount: number
  /** 观测到的罗盘接口异常次数（HTTP >= 400 或底层网络错误，排除正常取消 ERR_ABORTED） */
  failCount: number
  /** 最近一次观测时间戳（ms） */
  lastAt?: number
  /** 最近发生的脱敏错误条目（最多 5 条，按最近时间倒序） */
  recentErrors: ScreenNetworkErrorEntry[]
  /** 三个关键接口最近一次成功的时间：概况、成交数据、商品列表。排查“大屏卡在哪一步”用 */
  lastOk?: { base?: number; core?: number; products?: number }
}

// ───── 自动连大屏（RD-0082 返工，2026-12-29）─────
// 场次号从百应页面自己发的请求网址里旁观得到，只在内存里传；全程不对大屏和浏览页发鼠标、键盘事件。

/** 大屏的两屏：data = “数据”（成交、在线这些大盘数），product = “商品”。页面只刷新当前这一屏 */
export type ScreenSection = 'data' | 'product'

/** 大屏标签现在的样子。roomId 只在主进程内存里用，不进日志、反馈、备份，不发给界面 */
export interface ScreenTabInfo {
  open: boolean
  /** transit = 还在入口跳转的路上；landed = 落到大屏了；elsewhere = 跳到别处了 */
  stage?: 'transit' | 'landed' | 'elsewhere'
  /** 跳到了单独的登录页。这时页面不报快照，只能看网址 */
  login?: boolean
  roomId?: string
  /** 按网址的真实锚点判断，不看软件自己以为切到了哪 */
  section?: ScreenSection | 'other'
  background: boolean
  failed: boolean
  loadedAt?: number
}

export type ScreenAutoStep = 'off' | 'waitLive' | 'waitRoom' | 'opening' | 'transit' | 'landed' | 'ok' | 'retrying' | 'gaveUp' | 'userClosed'
export type ScreenAutoReason = 'noRoom' | 'transitStuck' | 'login' | 'role' | 'loadFailed' | 'crashed' | 'left' | 'blank' | 'noProducts' | 'locked' | 'tabsFull'
export interface ScreenAutoState {
  step: ScreenAutoStep
  /** 这一场第几次、最多几次 */
  attempt: number
  max: number
  reason?: ScreenAutoReason
  /** 下一次什么时候再试 */
  nextAt?: number
}


/** 直播大屏实时核心大盘概况（纯只读采集，不含账号/昵称/URL参数，RD-0082） */
export interface ScreenOverviewMetrics {
  /** 实时在线人数 */
  onlineCount?: number
  /** 累计商品点击次数 */
  productClicks?: number
  /** 累计成交订单数 */
  orderCount?: number
  /** 累计成交金额（元） */
  gmvYuan?: number
}

/** 提词屏商品榜排序口径（RD-0082） */
export type ProductRankSortBy = 'clicks5m' | 'clickRate' | 'conversionRate' | 'gmv'

/** 前置 UI 可动态勾选的采集/展示内容字段（RD-0082） */
export interface ProductCollectFields {
  /** 近 5 分钟商品点击次数 */
  clicks5m: boolean
  /** 曝光-点击转化率（点击率） */
  clickRate: boolean
  /** 成交转化率（优先点击-成交，未勾选时回退曝光-成交） */
  conversionRate: boolean
  /** 累计成交金额（GMV） */
  gmv: boolean
  /** 商品库存 */
  stock: boolean
  /** 大屏实时核心大盘概况（在线/商品点击/成交订单/成交金额） */
  overview: boolean
}

export const DEFAULT_PRODUCT_COLLECT_FIELDS: ProductCollectFields = {
  clicks5m: true,
  clickRate: true,
  conversionRate: true,
  gmv: false,
  stock: false,
  overview: true
}

/** 打开或切换直播大屏时的展示模式选项（RD-0082） */
export interface OpenLiveScreenOptions {
  /** true = 后台静默打开并保活采数，不切走当前百应页面 */
  background?: boolean
  /** true = 将已打开的大屏切回后台静默运行（回到百应/浏览页） */
  hide?: boolean
}

/** 只读预加载脚本向主进程上报的一帧大屏商品快照 */
export interface ScreenProductSample {
  at: number
  tab: ScreenProductTab
  columns: ScreenProductColumns
  rows: ScreenProductRow[]
  /** 直播大屏实时核心大盘概况（仅在读到有效数值时携带，RD-0082） */
  overview?: ScreenOverviewMetrics
  /** 大屏页面是否被平台保护弹窗遮挡、未登录、身份不符或加载失败（仅布尔值，不采集弹窗原文） */
  blocked?: boolean
  /** 脱敏后的阻断原因枚举（仅在 blocked 为 true 时携带） */
  blockedReason?: ScreenBlockedReason
  /** 页面是否明确显示暂无商品 */
  explicitlyEmpty?: boolean
  /** 商品区被“需验证查看 / 立即验证”盖住：只有运营自己能点（不放进 blockedReason，大盘数字不受影响） */
  productsLocked?: boolean
}

/** 提词屏展示转化率时采用的口径：优先点击-成交转化率，未勾选时回退曝光-成交转化率 */
export type ConversionRateKind = 'click' | 'exposure' | 'none'

/** 提词屏单品高亮信号 */
export type ProductSignalKind = 'surging' | 'highClickLowConvert'

export interface ProductSignal {
  kind: ProductSignalKind
  /** 提词屏短标签（2–5 字，便于 2–3 米远扫读） */
  label: string
  /** 简短依据（带数字） */
  detail: string
}

export interface RankedProductMetric {
  rank: number
  cartIndex: number
  /** 大屏读到的标题（提词屏优先展示本场商品短名，缺省回退此标题） */
  title: string
  explaining: boolean
  /** 近 5 分钟商品点击次数 */
  clicks5m: number
  /** 较前基准窗口的点击变化量；样本不足时为 undefined */
  clicksDelta?: number
  /** 较前基准窗口的涨跌方向 */
  clicksTrend?: 'up' | 'down' | 'flat'
  /** 曝光-点击转化率（点击率 %）；大屏未勾选时为 undefined */
  clickRatePct?: number
  /** 实际展示的转化率（%）：优先点击-成交转化率，未勾选时自动回退曝光-成交转化率 */
  conversionRatePct?: number
  /** 实际展示转化率对应的口径 */
  conversionRateKind: ConversionRateKind
  /** 原始点击-成交转化率（%） */
  clickConvertRatePct?: number
  /** 原始曝光-成交转化率（%） */
  exposureConvertRatePct?: number
  stock?: number
  gmvYuan?: number
  recommendTags?: string[]
  /** 命中“正在起量”或“点高转化低”时的主高亮信号 */
  signal?: ProductSignal
}

/** 主进程向提词屏和控制台广播的大屏商品排行状态 */
export interface ProductMetricsState {
  /** 大屏标签页是否已打开并接入只读采集 */
  connected: boolean
  /** 大屏当前是否在后台静默采集（true = 隐藏后台运行，false = 前台展示中，RD-0082） */
  background?: boolean
  /** 当前接入的大屏视角（脱敏路径枚举，不含任何查询参数） */
  screenVariant?: LiveScreenVariant
  /** 当前大屏是否运行在独立商家会话分区（与百应达人会话物理隔离，RD-0075） */
  isolatedShopSession?: boolean
  /** 自动连大屏走到哪一步了（RD-0082） */
  auto?: ScreenAutoState
  /** 商品区要人工验证才能看 */
  productsLocked?: boolean
  /** 大屏商品区当前子标签 */
  tab: ScreenProductTab
  /** 大屏实时核心大盘概况（受 collectFields.overview 控制，RD-0082） */
  overview?: ScreenOverviewMetrics
  /** 当前生效的排行排序维度（RD-0082） */
  sortBy?: ProductRankSortBy
  /** 当前生效的采集/展示内容勾选（RD-0082） */
  collectFields?: ProductCollectFields
  /** 最近一次收到大屏快照的时间戳（ms） */
  lastSampleAt?: number
  /** 最近一次读到非空商品行的时间戳（ms） */
  lastNonEmptyAt?: number
  /** 大屏是否疑似被保护弹窗遮挡、未登录、身份不符或加载失败 */
  blocked?: boolean
  /** 脱敏后的阻断原因枚举（RD-0075） */
  blockedReason?: ScreenBlockedReason
  /** 被动只读罗盘网络诊断摘要（仅含脱敏路径与状态码/错误码，RD-0075） */
  networkDiagnostic?: ScreenNetworkDiagnostic
  /** 大屏列勾选能力 */
  columns: ScreenProductColumns
  /** 当前整体采用的转化率口径 */
  conversionRateKind: ConversionRateKind
  /** 缺列温和提示（如提示去大屏右上角“配置列表”勾选曝光-点击转化率 / 点击-成交转化率） */
  missingColumnHint?: string
  /** 排行 Top N（默认按近 5 分钟点击，支持前置 UI 切换排序维度） */
  ranking: RankedProductMetric[]
  /** 当前大屏可见商品总行数 */
  totalRows: number
  /** 超过该毫秒数未刷新即在提词屏标示数据过期（默认 60 秒） */
  staleAfterMs: number
}

/** 开播配置与前置 UI 共用的“提词屏与大屏后台采集”配置（RD-0068 / RD-0082） */
export interface PrompterProductRankConfig {
  /** 是否启用直播大屏数据采集与提词屏榜单显示，默认 true */
  enabled: boolean
  /** 展示条数（3–10，默认 5） */
  topN: number
  /** 是否对“正在起量 / 点高转化低”做颜色高亮，默认 true */
  highlightSignals: boolean
  /** 进入百应直播中控台后是否自动在后台连接直播大屏数据页，默认 true（RD-0082） */
  autoConnect?: boolean
  /** 默认大屏数据源视角：talent = 达人版（复用百应登录），shop = 商家罗盘（独立会话），默认 talent（RD-0082） */
  sourceVariant?: LiveScreenVariant
  /** 榜单排序口径，默认 clicks5m（RD-0082） */
  sortBy?: ProductRankSortBy
  /** 前置 UI 勾选的采集/展示字段，默认点击+点击率+转化率+大盘概况（RD-0082） */
  collectFields?: ProductCollectFields
}

export const PROMPTER_PRODUCT_RANK_TOP_N = { min: 3, max: 10 } as const

export const DEFAULT_PROMPTER_PRODUCT_RANK: PrompterProductRankConfig = {
  enabled: true,
  topN: 5,
  highlightSignals: true,
  autoConnect: true,
  sourceVariant: 'talent',
  sortBy: 'clicks5m',
  collectFields: { ...DEFAULT_PRODUCT_COLLECT_FIELDS }
}

export const PRODUCT_METRICS_STALE_MS = 60_000

export const EMPTY_SCREEN_COLUMNS: ScreenProductColumns = {
  hasClicks5m: false,
  hasClickRate: false,
  hasClickConvertRate: false,
  hasExposureConvertRate: false
}

export function emptyProductMetricsState(staleAfterMs = PRODUCT_METRICS_STALE_MS): ProductMetricsState {
  return {
    connected: false,
    tab: 'unknown',
    columns: { ...EMPTY_SCREEN_COLUMNS },
    conversionRateKind: 'none',
    ranking: [],
    totalRows: 0,
    staleAfterMs
  }
}

/** 大屏只读 preload → 主进程、主进程 ↔ 提词屏/控制台 IPC 通道名 */
export const PRODUCT_METRICS_IPC = {
  /** 只读预加载脚本上报大屏商品快照 */
  screenSample: 'screenMetrics:sample',
  /** 渲染进程获取当前大屏商品排行状态 */
  getState: 'productMetrics:getState',
  /** 主进程广播大屏商品排行状态变化 */
  stateChanged: 'productMetrics:stateChanged',
  /** 控制台或提词屏请求打开/切到内置浏览器直播大屏标签 */
  openLiveScreen: 'productMetrics:openLiveScreen'
} as const
