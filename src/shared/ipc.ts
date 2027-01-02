/**
 * 我们自己的三个界面（控制台、配置页、提词屏）↔ 主进程的约定。
 * 界面里通过 window.wzk 调用（src/preload/console.ts 暴露）。
 */
import type { UsageSnapshot } from '../main/admin/usage'
import type { CommentAssistantState } from '../main/comments/types'
import type { SelfCheckReport } from '../main/selfcheck/types'
import type { ConsoleComment, ManualReplyInput, ManualReplyResult } from './consoleComments'
import type { HotfixActionResult, HotfixStatus, HotfixTarget } from './hotfix'
import type { LiveScreenVariant, OpenLiveScreenOptions, ProductMetricsState } from './productMetrics'
import type { LiveRoiView } from './liveRoi'
import type { ProductTableView, SessionProductsView } from './productCatalog'
import type { CommentHistory, ImportApi, RecapReport, RecapSession } from './recap'
import type { AppSettingsInput, AppSettingsStatus, CartReadStatus, EngineState, LogEntry, ModelApiInput, ModelApiStatus, ModelApiTestResult, ModelHealth, ModelListResult, ModelPurpose, PageProbeExportResult, PageWindowState, SessionConfig, UpdateInfo } from './types'

export const IPC = {
  getState: 'engine:getState',
  stateChanged: 'engine:stateChanged',
  takeover: 'engine:takeover',
  resume: 'engine:resume',
  confirm: 'engine:confirm',
  cancel: 'engine:cancel',
  skipUpcoming: 'engine:skipUpcoming',
  stopKeepExplain: 'engine:stopKeepExplain',
  // 手动校正开播时间：运营填“已经播了 N 分钟”
  setLiveElapsed: 'page:setLiveElapsed',
  /** 回复模型的接口设置：读状态、保存、测试连接（密钥只写不读） */
  adminPair: 'admin:pair',
  getModelApi: 'modelApi:get',
  setModelApi: 'modelApi:set',
  testModelApi: 'modelApi:test',
  /** 模型最近答得怎么样 */
  getModelHealth: 'modelApi:health',
  listModels: 'modelApi:list',
  getModelUsage: 'modelApi:usage',
  /** 这台电脑上的软件设置：允许在页面上操作、语音密钥（只写不读）；重开软件 */
  getAppSettings: 'appSettings:get',
  setAppSettings: 'appSettings:set',
  relaunchApp: 'app:relaunch',
  getUpdateInfo: 'update:info',
  checkForUpdate: 'update:check',
  installUpdate: 'update:install',
  openTranscriptFolder: 'transcript:openFolder',
  getPageWindowState: 'pageWindow:get',
  explainNow: 'operator:explain',
  dismissAlert: 'alert:dismiss',
  getCartRead: 'cart:readStatus',
  readAllCart: 'cart:readAll',
  setPageSummoned: 'pageWindow:setSummoned',
  enterBackgroundBrowse: 'pageWindow:enterBackgroundBrowse',
  closeBackgroundBrowse: 'pageWindow:closeBackgroundBrowse',
  /** 一键只读导出当前百应页的脱敏结构探针（仅人工点击触发，不自动抓取） */
  exportPageProbe: 'page:exportProbe',
  /** 阿里云 OSS Ed25519 签名热更新（BAIYING_RULES 与纯静态前端 UI） */
  getHotfixStatus: 'hotfix:status',
  checkHotfix: 'hotfix:check',
  applyHotfix: 'hotfix:apply',
  rollbackHotfix: 'hotfix:rollback',
  setHotfixChannel: 'hotfix:setChannel',
  getConfig: 'config:get',
  setConfig: 'config:set',
  configChanged: 'config:changed',
  importProducts: 'config:importProducts',
  /** 本场商品挂上了哪些产品信息（RD-0092） */
  getSessionProducts: 'products:session',
  /** 产品信息表：飞书同步情况、马上同步、换用哪一份 */
  getProductTable: 'products:table',
  syncProductTable: 'products:table:sync',
  useProductTable: 'products:table:use',
  recentLogs: 'log:recent',
  openWindow: 'app:openWindow',
  /** 关掉在主窗口里打开的面板（开播配置、复盘、反馈）或提词屏 */
  closeWindow: 'app:closeWindow',
  /** 主窗口里现在开着哪些面板、哪个在最上面 */
  getPanels: 'app:getPanels',
  panelsChanged: 'app:panelsChanged',
  navigate: 'app:navigate',
  configSectionChanged: 'config:sectionChanged',
  /** 运营关主窗口时，主进程问开播配置“有没有没保存的修改”，界面回一句提醒文字或 null */
  unsavedAsk: 'app:unsavedAsk',
  unsavedAnswer: 'app:unsavedAnswer',
  /** 告警上的“去设置”要停在这一页的哪一格：界面换到那一页后来取一次（取完就清） */
  takeConfigFocus: 'config:takeFocus',
  /** 开播配置打开时该停在哪一页：界面一加载就取一次（取完就清）；窗口已经开着时走 gotoConfigSection */
  takeConfigSection: 'config:takeSection',
  gotoConfigSection: 'config:gotoSection',
  /** 下播复盘：列场次、取一场 */
  listRecaps: 'recap:list',
  chooseReport: 'recap:choose',
  finishImport: 'recap:confirm',
  getRecap: 'recap:get',
  getCommentHistory: 'recap:comments',
  // 开播自检（和 src/main/selfcheck/types.ts 的 SELF_CHECK_IPC 是同一组通道，tests/ipc-contract.test.ts 核对）
  selfCheckRun: 'selfCheck:run',
  selfCheckLast: 'selfCheck:last',
  selfCheckChanged: 'selfCheck:changed',
  // 评论助手（和 src/main/comments/ipc.ts 的 COMMENT_IPC 是同一组通道）
  commentsGetState: 'comments:getState',
  commentsChanged: 'comments:stateChanged',
  liveRoiGet: 'liveRoi:get',
  liveRoiChanged: 'liveRoi:changed',
  liveRoiConnect: 'liveRoi:connect',
  // 直播大屏近 5 分钟商品排行（和 src/shared/productMetrics.ts 的 PRODUCT_METRICS_IPC 保持一致，RD-0068）
  productMetricsGetState: 'productMetrics:getState',
  productMetricsChanged: 'productMetrics:stateChanged',
  openLiveScreen: 'productMetrics:openLiveScreen'
} as const

/** 开播配置的几页（左边的菜单） */
export const CONFIG_SECTIONS = ['products', 'explain', 'comments', 'media', 'prompter', 'script', 'ai', 'computer'] as const
export type ConfigSection = (typeof CONFIG_SECTIONS)[number]

/** 某一页里要指给运营看的一格。intentModel：“AI 模型”页里判断口令和播素材用的模型 */
export type ConfigFocus = 'intentModel'

export type WindowName = 'config' | 'prompter' | 'recap' | 'feedback'
/** 在主窗口里打开的面板（CLAUDE.md 第 31 条）；提词屏是独立窗口，不在里面 */
export type PanelName = Exclude<WindowName, 'prompter'>
export const WORKSPACES = ['live', 'baiying', 'products', 'media', 'config', 'recap', 'feedback'] as const
export type Workspace = (typeof WORKSPACES)[number]
export interface PanelState {
  current?: Workspace
  /** 已加载并保留草稿的页面 */
  open: PanelName[]
  /** 当前业务页，直播控制和百应为 null */
  top: PanelName | null
}

export interface WzkApi extends ImportApi {
  getState(): Promise<EngineState>
  /** 返回取消订阅的函数 */
  onState(listener: (state: EngineState) => void): () => void
  takeover(): Promise<void>
  resume(): Promise<void>
  confirm(id: string): Promise<void>
  cancel(id: string): Promise<void>
  skipUpcoming(id: string): Promise<void>
  /** 停止持续讲解（不取消页面上的讲解，只是不再续弹） */
  stopKeepExplain(): Promise<void>
  /** 手动校正开播时间：现在已经播了多少分钟（0 到 1440）。没在直播时调用不起作用 */
  setLiveElapsedMinutes(minutes: number): Promise<void>
  /** 回复模型的接口设置。密钥只写不读 */
  adminPair?(code?: string): Promise<{ address: string; online: boolean }>
  getModelApi(): Promise<ModelApiStatus>
  setModelApi(input: ModelApiInput): Promise<ModelApiStatus>
  /** 用已保存的设置、按真实用法发一个小请求，看通不通、多快。不传按 reply */
  testModelApi(purpose?: ModelPurpose): Promise<ModelApiTestResult>
  /** 模型最近答得怎么样（答上来几次、多久、最后一次为什么没答上来）；旧版主程序没有 */
  getModelHealth?(): Promise<ModelHealth>
  /** 用已保存的地址和密钥读可用的模型名 */
  listModels(): Promise<ModelListResult>
  getModelUsage(): Promise<UsageSnapshot>
  /** 这台电脑上的软件设置。保存后要重开软件才生效 */
  getAppSettings(): Promise<AppSettingsStatus>
  setAppSettings(input: AppSettingsInput): Promise<AppSettingsStatus>
  /** 重开软件（直播中、有卡片在等确认或执行时会拒绝，返回原因）。开发版不会自动重开，返回说明 */
  relaunchApp(): Promise<{ ok: boolean; message?: string }>
  /** 版本号和在线升级状态；界面打开时每隔几秒读一次 */
  getUpdateInfo(): Promise<UpdateInfo>
  /** 运营手动点“检查更新”：立刻查一次，有新版就在后台下载。直播中也可以（界面带警告） */
  checkForUpdate(): Promise<{ ok: boolean; message?: string }>
  /** 新版已下载好（ready / postponed）时，运营点“现在安装”：关掉软件安装并重开。直播中也可以（界面要二次确认并写明后果）；有待确认或正在执行的卡片时拒绝 */
  installUpdate(): Promise<{ ok: boolean; message?: string }>
  /** 在资源管理器里打开话术记录文件夹（每场直播一个文件，主播说的每句话，只存在本机） */
  openTranscriptFolder(): Promise<{ ok: boolean; message?: string }>
  /** 操作台：运营点某一行的“讲解”，软件代点（不出卡片）。失败时 message 是给运营看的一句话 */
  explainNow(cartIndex: number): Promise<{ ok: boolean; message?: string }>
  /** 操作台：商品列表读到哪了（读到几个 / 一共几个、在不在读、为什么没在读）。页面还没接上时是 null */
  getCartRead(): Promise<CartReadStatus | null>
  /**
   * 操作台：运营点“读全部商品”。软件把百应的商品列表滚一遍读全（只发滚轮，不点、不输入），读完滚回原位；
   * 页面显示着、暂停中、只读模式下都可以。要等读完才返回（几十个商品约半分钟）。
   */
  readAllCart(): Promise<{ ok: boolean; message?: string; status: CartReadStatus | null }>
  /** 运营点某条告警的“×”：这一条不再显示（同样的问题再出现会重新告警） */
  dismissAlert(id: string): Promise<{ ok: boolean; message?: string }>
  /** 百应页面是不是在独立窗口里、现在是显示着还是收在后台 */
  getPageWindowState(): Promise<PageWindowState>
  /** true = 把百应原页调到前面看（不暂停；原页在前面时软件不点）；false 现在一律拒绝，收回去用标签栏或“后台运行” */
  setPageSummoned(summoned: boolean): Promise<{ ok: boolean; message?: string; state: PageWindowState }>
  /** 一键开启“后台运行”（或切回已打开的直播浏览页），复用 webTabs 同一入口，不跳过同场确认 */
  enterBackgroundBrowse?(): Promise<{ ok: boolean; message?: string; state?: PageWindowState }>
  /** 一键关闭当前直播浏览页并返回原百应页（与点击“直播浏览”标签关闭按钮等价，不跳过暂停与同场护栏） */
  closeBackgroundBrowse?(): Promise<{ ok: boolean; message?: string; state?: PageWindowState }>
  /** 一键导出当前百应页的严格脱敏结构探针（本机保存，可选加密直传已配对 Mac 后台） */
  exportPageProbe?(options?: { upload?: boolean; openFolder?: boolean }): Promise<PageProbeExportResult>
  /** 读取签名热更新当前状态（规则与前端 UI 的生效来源、暂存版本与灰度分组） */
  getHotfixStatus?(): Promise<HotfixStatus>
  /** 手动向 OSS 检查最新签名热更新清单并下载验签（直播中只缓存，不中断页面） */
  checkHotfix?(): Promise<HotfixActionResult>
  /** 应用已验签暂存的热更新（直播中拒绝，避免中断直播） */
  applyHotfix?(target?: HotfixTarget): Promise<HotfixActionResult>
  /** 一键回滚到安装包内置版（规则或前端 UI） */
  rollbackHotfix?(target?: HotfixTarget): Promise<HotfixActionResult>
  /** 设置本机热更新灰度分组（如 stable / canary / shop-2） */
  setHotfixChannel?(channel: string): Promise<HotfixActionResult>

  getConfig(): Promise<SessionConfig>
  setConfig(config: SessionConfig): Promise<void>
  onConfig(listener: (config: SessionConfig) => void): () => void
  /** 弹出文件选择框导入商品表（CSV / Excel），返回导入后的配置 */
  importProducts(): Promise<SessionConfig | null>
  /** 本场商品（页面上读到的列表）挂上了哪些产品信息，只读；旧版主程序没有 */
  getSessionProducts?(): Promise<SessionProductsView>
  getProductTable?(): Promise<ProductTableView>
  syncProductTable?(): Promise<ProductTableView>
  useProductTable?(origin: 'file' | 'feishu'): Promise<ProductTableView>

  recentLogs(limit: number): Promise<LogEntry[]>
  /** section 只对 config 有用：打开后停在哪一页；focus：再指到那一页的哪一格 */
  openWindow(name: WindowName, section?: ConfigSection, focus?: ConfigFocus): Promise<void>
  /** 关掉一个界面。开播配置有没保存的修改时，由界面自己先问过再调 */
  closeWindow(name: WindowName): Promise<void>
  getPanels(): Promise<PanelState>
  navigate(page: Workspace): Promise<void>
  configSectionChanged(section: ConfigSection): void
  onPanels(listener: (state: PanelState) => void): () => void
  /** 开播配置用：运营关主窗口时主进程来问有没有没保存的修改，返回提醒文字或 null */
  onUnsavedAsk(listener: () => string | null): () => void
  takeConfigSection(): Promise<ConfigSection | null>
  /** 旧版主程序没有 */
  takeConfigFocus?(): Promise<ConfigFocus | null>
  onConfigSection(listener: (section: ConfigSection) => void): () => void

  /** 下播复盘：本机有记录的场次，新的在前（正在播的也在里面） */
  listRecaps(): Promise<RecapSession[]>
  /** 某一场的复盘，从本机的操作日志和话术记录现算；没有这一场为 null */
  getRecap(id: string): Promise<RecapReport | null>
  getCommentHistory(file?: string | null): Promise<CommentHistory>

  /** 开播自检：跑一次，返回结果（不会抛错） */
  runSelfCheck(): Promise<SelfCheckReport>
  /** 上一次自检的结果；没跑过为 null */
  lastSelfCheck(): Promise<SelfCheckReport | null>
  onSelfCheck(listener: (report: SelfCheckReport) => void): () => void

  /** 评论助手：高频问题、建议回复、标红评论（只读评论，不往页面上做任何操作） */
  getComments(): Promise<CommentAssistantState>
  onComments(listener: (state: CommentAssistantState) => void): () => void
  /** 最近的观众评论原话和昵称，新的在前。只有控制台取得到 */
  getConsoleComments?(): Promise<ConsoleComment[]>
  onConsoleComments?(listener: (rows: ConsoleComment[]) => void): () => void
  /** 运营在控制台手动回复一条，由软件代发（不出卡片）。等发完、回读完才返回；没发成时 message 是原因 */
  replyComment?(input: ManualReplyInput): Promise<ManualReplyResult>

  getLiveRoi?(): Promise<LiveRoiView>
  onLiveRoi?(listener: (view: LiveRoiView) => void): () => void
  connectLiveRoi?(origin?: string | null): Promise<boolean>

  /** 直播大屏近 5 分钟商品排行、点击率、转化率（纯只读采集，供提词屏与控制台展示，RD-0068） */
  getProductMetrics?(): Promise<ProductMetricsState>
  onProductMetrics?(listener: (state: ProductMetricsState) => void): () => void
  /** 在内置浏览器中打开、切到前台或收到后台运行抖音罗盘直播大屏（只读不点，支持 shop/talent 与后台静默模式，RD-0068 / RD-0082） */
  openLiveScreen?(variant?: LiveScreenVariant, options?: OpenLiveScreenOptions): Promise<{ ok: boolean; message?: string }>
}

declare global {
  interface Window {
    wzk: WzkApi
  }
}
