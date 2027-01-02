/**
 * 主进程入口：只做“把各模块接起来”这一件事。
 * 这个文件归集成会话管，各路开发不要改它（见 CLAUDE.md）。
 */
import { join } from 'node:path'
import { mkdirSync } from 'node:fs'
import { app, BaseWindow, BrowserWindow, globalShortcut, ipcMain, safeStorage, shell } from 'electron'
import type { PageRules } from '@shared/adapter'
import { CONFIG_SECTIONS, IPC, type ConfigSection, type WindowName } from '@shared/ipc'
import { PRODUCT_METRICS_IPC, type OpenLiveScreenOptions } from '@shared/productMetrics'
import { DEFAULT_PROMPTER_SCREEN } from '@shared/prompterScreen'
import type { EngineState, ModelPurpose, PageProbeExportResult, PageWindowState, SessionConfig, UpdateInfo } from '@shared/types'
import { createCommentAssistant, createCommentRecorder, createReplyProposer, wireCommentIpc, wireConsoleComments, type CommentAssistant, type CommentRecorder } from './comments'
import { createConfigStore } from './config'
import { createModelApiStore, registerModelApiIpc, type ModelApiEffective } from './config/modelApi'
import { createModelHealth, type ModelHealthTracker } from './config/modelHealth'
import { createModelProbe } from './config/modelProbe'
import { createAppSettingsStore } from './appSettings'
import { createEngine } from './engine'
import { automaticCart } from './executor/autoCart'
import { installBackgroundExplain } from './executor/backgroundExplain'
import { formatBackgroundFeedbackLines, summarizeBackgroundState } from './executor/sameSessionGuard'
import { exportPageInventoryDetailed } from './executor/probe'
import { BAIYING_RULES_DRAFT, MOCK_RULES, attachCartSweeper, connectPageToEngine, createPageBridge, createRenderWatch, createStallGuard, exportPageInventory, installPageAdapter, type CartSweeper, type PageBridgeEx, type RenderWatch, type StallGuard, type SummonSignal } from './executor'
import type { PageAdapterBackground } from './executor/wire'
import { asrStatusFromEnv, createSelfCheck, registerSelfCheckIpc } from './selfcheck'
import { bootStability, installStability } from './stability'
import { createLogStore } from './store'
import { createTimeline } from './timeline'
import { blockForImportantUpdate, startUpdater, type UpdaterHandle } from './updater'
import { startVoiceForApp } from './voice/app'
import { createRecapService } from './recap'
import { registerReportImports } from './recap/importIpc'
import { parseSpendFiles, readSpend } from './recap/spend'
import { parseBusinessFiles, readBusiness } from './recap/business'
import { readCommentHistory } from './comments/history'
import { createTranscriptRecorder, type TranscriptRecorder } from './voice/transcript'
import { createProductCatalog } from './catalog'
import { createFeishuSync, type FeishuSync } from './catalog/feishuSync'
import { STALE_EXPLAIN_MS } from './comments/replies'
import { buildSessionProducts, pageIdSummary, sessionProductsView } from './comments/sessionProducts'
import { installMediaCues, type MediaCues } from './media/app'
import { installCloudBackup, type CloudBackupHandle } from './backup/electron'
import { installFeedback, type FeedbackHandle } from './feedback'
import { micLine } from './feedback/micLine'
import { createDevice } from './admin/device'
import type { LiveDiagnosticsWire } from './admin/wire'
import { usageMeter } from './admin/usage'
import { allUiWebContents, closeWindow, configWindowOpen, createMainWindow, openWindow, panelState, setUiHotfixProvider, showLive, takeConfigFocus, takeConfigSection, windowMode, type MainWindow } from './windows'
import { createHotfixController, type HotfixController } from './hotfix'
import { createRulesWatch } from './hotfix/rulesWatch'
import type { HotfixTarget } from '@shared/hotfix'
import { installPrompterScreen } from './prompter'
import { pickProductCard } from './prompter/cardProduct'
import { createProductMetricsTracker, createScreenSampleArbiter, sanitizeScreenSample } from './metrics/productMetrics'
import { attachSessionScreenNetworkDiag, createScreenNetworkDiagTracker } from './metrics/screenNetworkDiag'
import { createAutoScreen, currentScreenVariant, type AutoScreenInput } from './metrics/autoScreen'
import { attachLiveRoomWatch, type LiveRoomWatch } from './metrics/liveRoom'
import { installConsoleRoi } from './metrics/consoleRoi'
import { screenAutoLine, screenDiagLines } from './metrics/screenDiagLines'
import { createScreenOnline } from './metrics/screenOnline'
import { createScreenSections } from './metrics/screenSections'
import { sanitizeAppUserAgent } from './userAgent'
import { createTakeoverHotkeys, hotkeySelfCheck } from './takeoverHotkey'
import { detectLiveScreenVariant, liveScreenRoomKey, screenSectionOf, type ScreenPageEventMeta } from './webTabs'

// 只该开发时生效的开关，在安装版里一律不认
const useMock = !app.isPackaged && process.env['WZK_MOCK'] === '1'
/** 假页面平时一直用自己的规则，不认热更规则。联调要测“改版 → 换规则 → 恢复”时放开；只在假页面模式里有用，安装版永远是关的 */
const mockHotfix = useMock && process.env['WZK_HOTFIX_MOCK'] === '1'
/**
 * 真实页面上默认只读、不点。要让软件在页面上操作（点击、输入、发送），有两条路：
 * - 正式的：开播配置里打开“允许软件在百应页面上操作”（存在本机，重开后生效，见 appSettings.ts）。
 * - 开发用：启动前设 WZK_ALLOW_REAL_CLICKS=1（安装版不认）。
 * 假页面不受限制。
 */
const allowRealClicksEnv = !app.isPackaged && process.env['WZK_ALLOW_REAL_CLICKS'] === '1'
/** 这台电脑上的软件设置。存储到用的时候才读写，所以 safeStorage 只会在 app ready 之后被调用 */
/** 升级模块的句柄：app ready 之后才有 */
let updater: UpdaterHandle | undefined

const appSettings = createAppSettingsStore({
  dir: () => app.getPath('userData'),
  safeStorage,
  envHasAsrKey: Boolean(process.env['DASHSCOPE_API_KEY']?.trim()),
  envAsrModel: process.env['WZK_ASR_MODEL']
})
/** 这次启动软件会不会在真实页面上操作；app ready 以后、装页面之前定下来 */
let allowRealClicks = allowRealClicksEnv

/**
 * 用户数据目录里有内置浏览器的登录状态。各路开发版默认共用这一份登录（用户同意的）。
 * 需要隔离时（比如自动化测试），用环境变量 WZK_USER_DATA 指到别的目录。必须在 app ready 之前设置。
 */
const overrideUserData = process.env['WZK_USER_DATA']
if (overrideUserData) app.setPath('userData', overrideUserData)

// 不抢前台的开发模式（WZK_WINDOW）：macOS 上不在程序坞里出现、不激活（只影响开发机；Windows 没有这个接口）
if (windowMode !== 'normal') app.dock?.hide()

// 正式版不开远程调试端口（别的程序能连进来操作已登录的店铺）
if (app.isPackaged && app.commandLine.hasSwitch('remote-debugging-port')) app.exit(1)

let main: MainWindow | undefined

/**
 * 页面探查（只在开发版、设了 WZK_PROBE=1 时）：页面每次跳转后、以及每隔 30 秒，
 * 把“按钮和结构清单”存到用户数据目录的 page-probe 里，用来给真实中控台写规则。
 * 对页面只读，不点任何东西；清单里没有 cookie、账号、商品名、评论内容。
 */
/** 手动校正开播时间的入口，由页面适配层接上（见 installPage） */
let setLiveElapsed: ((minutes: number) => void) | undefined

const probeEnabled = !app.isPackaged && process.env['WZK_PROBE'] === '1'
function startProbe(bridge: PageBridgeEx, webContents: Electron.WebContents): void {
  let count = 0
  const run = (): void => {
    if (count++ >= 60 || webContents.isDestroyed()) return
    void exportPageInventory(bridge, { dir: app.getPath('userData'), isPackaged: app.isPackaged })
      .then((file) => console.log('[probe] 已导出:', file, '|', webContents.getURL().split('?')[0]))
      .catch((error: unknown) => console.warn('[probe] 导出失败:', error instanceof Error ? error.message : error))
  }
  const soon = (): void => void setTimeout(run, 4000)
  webContents.on('did-finish-load', soon)
  webContents.on('did-navigate-in-page', soon)
  setInterval(run, 30_000)
}

// 稳定性：单实例（安装版）和“上次是不是异常退出”的判断，要在建日志和引擎之前
const boot = bootStability({ getMainWindow: () => main })
if (!boot.primary) app.exit(0)
else start()

function start(): void {
  const logStore = createLogStore({ dir: join(app.getPath('userData'), 'logs') })
  // 自动档 2026-12-14 起放开（CLAUDE.md 第 17 条）：默认仍是“确认”，运营在开播配置里手动选了“自动”才走倒数后自动执行
  const engine = createEngine({
    logStore, allowAuto: true, initialPausedBy: boot.crashed ? 'crashRecovery' : 'startup',
    backgroundReady: () => !pageStalled() && pageWindowState().background?.phase === 'ready'
  })
  const hotkeys = createTakeoverHotkeys({
    shortcuts: globalShortcut,
    onTakeover: () => engine.takeover('hotkey'),
    onState: (s) => {
      if (s.active.length) engine.clearAlert('takeoverHotkeyDown')
      else engine.raiseAlert({ code: 'takeoverHotkeyDown', feature: 'F5', message: `接管快捷键都没注册上：切到别的软件时按 ${s.failed.join(' 或 ')} 没反应，请点控制台的“一键接管”。软件会自动再试，不用重开` })
    }
  })
  // 本软件任何窗口里按 F12 都能接管（含百应页面、提词屏和以后新开的），要在建窗口之前挂上。只在主进程看按键，不往页面里注入东西
  app.on('web-contents-created', (_e, wc) => {
    wc.on('before-input-event', (e, input) => {
      if (hotkeys.handleInput(input)) e.preventDefault()
    })
  })
  const config = createConfigStore()
  // 直播脚本：到点把动作交给引擎，并告诉引擎未来 5 分钟要做什么
  const timeline = createTimeline({ engine, getConfig: () => config.get(), log: (e) => logStore.append(e) })
  // 断网接管、异常退出后保持暂停、页面崩溃后重新加载、改价未恢复检查、直播中防休眠
  const stability = installStability({ boot, engine, logStore, getMainWindow: () => main, isReadOnlyPage: (id) => main?.isScreenPage?.(id) === true })
  let voice: ReturnType<typeof startVoiceForApp> = null
  /** 语音触发播放预留素材（只在本机播放，不碰百应页面） */
  let media: MediaCues | undefined
  let catalog: ReturnType<typeof createProductCatalog> | undefined
  /** 飞书产品信息表：Mac 后台读好、筛好发过来，换进 catalog（RD-0092） */
  let feishuSync: FeishuSync | undefined
  /** 本场商品：页面上读到的列表，挂上产品信息表里的公开资料（RD-0092）。只在内存里查，不等网络 */
  const sessionProducts = () => {
    const { cart, currentExplain: ex } = engine.getState()
    // 讲解行太久没核实就不用它认商品，和评论回复同一个时限
    const explain = ex?.unverifiedSince !== undefined && Date.now() - ex.unverifiedSince > STALE_EXPLAIN_MS ? undefined : ex
    return buildSessionProducts({ products: config.get().products, cart, ...(explain ? { explain } : {}), ...(catalog ? { catalog } : {}) })
  }
  /** 云端备份（CLAUDE.md 第 19 条）：真实开播期间把运行记录传到运营自己的阿里云 OSS */
  let cloud: CloudBackupHandle | undefined
  /** 反馈（CLAUDE.md 第 27 条）：运营点“提交”才往外发 */
  let feedback: FeedbackHandle | undefined
  /** 签名热更新控制器（RD-0065）：管理百应规则与纯静态前端界面的 Ed25519 签名热更新 */
  let hotfix: HotfixController | undefined
  /** 放到页面上的规则。热更规则里的网址只能是真实百应的（验签后有校验），用到假页面上时只换掉网址 */
  const pageRules = (rules: PageRules = hotfix?.getActiveRules() ?? BAIYING_RULES_DRAFT): PageRules =>
    !useMock ? rules : mockHotfix ? { ...rules, urlPatterns: MOCK_RULES.urlPatterns } : MOCK_RULES
  let uiReloadTimer: NodeJS.Timeout | undefined
  const scheduleUiReload = (): void => {
    if (uiReloadTimer) clearTimeout(uiReloadTimer)
    uiReloadTimer = setTimeout(() => {
      uiReloadTimer = undefined
      if (engine.getState().liveStartedAt !== undefined) return
      main?.reloadUi?.()
    }, 120)
    uiReloadTimer.unref()
  }
  /** 页面桥：窗口建好以后才有。自检读页面、评论助手听评论都靠它 */
  let bridge: PageBridgeEx | undefined
  /** 有卡片等着处理，或者正在页面上执行：先不换规则，免得点之前和回读用的是两套 */
  const actionBusy = (): boolean => engine.isExecuting() || engine.getState().pending.length > 0
  /** 热更规则读不到页面、换之前的规则读得到：退回去 */
  const rulesWatch = createRulesWatch({
    getTrial: () => hotfix?.getRulesTrial(),
    tryRules: async (list) => (bridge ? bridge.tryRules(list.map((r) => pageRules(r))) : []),
    isBusy: () => engine.isExecuting(),
    onBroken: (to, lost) => hotfix?.rejectRules(to, lost),
    onWarn: (lost, gained) =>
      engine.raiseAlert({ code: 'other', feature: 'F5', key: 'hotfixRules', message: `百应规则热更新读不到${lost.join('、')}（换之前的规则读得到）${gained.length ? `，但多读到了${gained.join('、')}` : ''}，没有自动退回。请联系开发者核对规则` })
  })
  let comments: CommentAssistant | undefined
  let recorder: CommentRecorder | undefined
  /** 话术记录（CLAUDE.md 第 15 条）：主播说的每句话，按场次写成 CSV，只存在本机 */
  let transcript: TranscriptRecorder | undefined
  const recap = createRecapService({
    readBusiness,
    readSpend,
    transcriptDir: join(app.getPath('userData'), 'transcripts'),
    logDir: join(app.getPath('userData'), 'logs'),
    liveFile: () => transcript?.getInfo()?.path,
    flush: async () => transcript?.flush()
  })
  /** 各用途的模型现在生效的接口设置（地址、模型名、密钥）；只在主进程里用，不传给界面、不进日志 */
  let getModelApi: ((purpose?: ModelPurpose) => ModelApiEffective | undefined) | undefined
  let getModelSecrets: (() => string[]) | undefined
  let usage: ReturnType<typeof usageMeter> | undefined
  /** 模型最近答得怎么样：告警、“AI 模型”页、反馈都看它（RD-0102） */
  let modelHealth: ModelHealthTracker | undefined
  /** 语音服务和模型接口的密钥：云端备份、反馈往外送之前从文字里抹掉 */
  const extraSecrets = (): string[] => [process.env['DASHSCOPE_API_KEY'], ...(getModelSecrets?.() ?? [])].filter((x): x is string => typeof x === 'string' && x.length > 0)

  const broadcast = (channel: string, payload: unknown): void => {
    if (!main) return
    for (const wc of allUiWebContents(main)) if (!wc.isDestroyed()) wc.send(channel, payload)
  }

  /** 直播大屏近 5 分钟商品排行追踪器（RD-0068）：仅接收来自内置浏览器大屏标签的纯只读快照 */
  const productMetrics = createProductMetricsTracker({
    onChange: (state) => broadcast(IPC.productMetricsChanged, state)
  })
  const screenSampleArbiter = createScreenSampleArbiter()
  /** 大屏上的在线人数：百应中控台页面上没有，给“在线人数超过 N”的规则和提词屏用（RD-0027） */
  const screenOnline = createScreenOnline({ onChange: (count) => engine.reportScreenOnline(count) })
  const screenNetworkDiag = createScreenNetworkDiagTracker({
    onChange: (diag) => productMetrics.setNetworkDiagnostic(diag)
  })
  productMetrics.setConfig(config.get().prompterProductRank)
  /** 提词屏当主播副屏：OBS 画面、下单提示、商品资料，只显示 */
  const prompterScreen = installPrompterScreen({
    ipcMain,
    getObs: () => media?.obs,
    // 弹商品信息（RD-0103）：只查内存，不碰页面，和暂停、只读、开没开播都没关系
    pickCard: () => {
      const { currentExplain: explain, cart, cartPartial } = engine.getState()
      return pickProductCard({ explain, cart, cartPartial, products: config.get().products, ...(catalog ? { catalog } : {}), now: Date.now() })
    },
    log: (e) => logStore.append(e)
  })
  prompterScreen.setConfig(config.get().prompterScreen)
  const activeScreenTabs = new Set<Electron.WebContents>()
  const activeScreenTabIds = new Set<number>()
  /** 现在的浏览副本是哪个标签：反馈里按页面写内存用 */
  let browseCopyId: number | undefined
  /** 每个大屏标签现在看的是哪一版、哪一场：变了要让下单提示重新取基准（只在内存里比较，不记日志） */
  const screenRoomKeys = new WeakMap<Electron.WebContents, string>()
  const screenDiagCleanups = new Map<Electron.Session, () => void>()
  const screenSampleListeners = new WeakMap<Electron.WebContents, (event: Electron.IpcMainEvent, sample: unknown) => void>()
  // RD-0082：开播并读到场次号后，自动在后台打开直播大屏，没连上换个走法重试；运营手动关掉的这一场不再开
  let onLiveConsole = false
  let liveRoom: LiveRoomWatch | undefined
  /** 要大屏的四样分开记：任意一样从关变开，都忘掉“运营手动关过”，重新连 */
  const screenWants = (c: SessionConfig) => ({
    auto: c.prompterProductRank?.autoConnect !== false,
    rank: c.prompterProductRank?.enabled !== false,
    orders: (c.prompterScreen ?? DEFAULT_PROMPTER_SCREEN).orderAlert.enabled,
    online: c.timeline.some((rule) => rule.enabled && rule.trigger.type === 'onlineAbove')
  })
  let lastScreenWants = screenWants(config.get())
  const autoScreen = createAutoScreen()
  /** 收在后台时要轮着看哪几屏。在线人数和成交数都在“数据”那一屏，而且要停得够久 */
  const screenNeeds = (): { products: boolean; orders: boolean; overview: boolean } => {
    const w = screenWants(config.get())
    return { products: w.rank, orders: w.orders || w.online, overview: w.rank && config.get().prompterProductRank?.collectFields?.overview !== false }
  }
  const sections = createScreenSections({ needs: screenNeeds, goto: (section) => main?.gotoScreenSection?.(section) ?? false })
  /** 大屏最近一帧真的读到了什么（清洗后、没拿旧数顶过的），给自动连接判断页面是不是活的 */
  let screenRead: AutoScreenInput['data'] & { at?: number; rows?: number } = {}
  const screenData = (): AutoScreenInput['data'] & { rows?: number } => {
    const { at, blocked, productsLocked, ...read } = screenRead
    // 页面不报了，“被挡住”就不能一直算数
    const recent = at !== undefined && Date.now() - at < 15_000
    return { ...read, ...(recent && blocked ? { blocked } : {}), ...(recent && productsLocked ? { productsLocked } : {}) }
  }
  let screenAlert: string | undefined
  /** 每秒走一步。定时器里抛错会触发一键接管，所以就地接住 */
  const stepScreen = (): void => {
    try {
      const info = main?.getLiveScreenInfo?.()
      if (!main?.openLiveScreen || !info) return
      const live = engine.getState().liveStartedAt !== undefined
      // 假页面没有真的请求可以旁观，开播就当读到了
      const roomId = useMock ? (live ? 'mock' : undefined) : liveRoom?.getRoomId()
      main.setLiveRoom?.(roomId)
      const wants = screenWants(config.get())
      const needs = screenNeeds()
      // 开着的是哪一版就按哪一版管：运营点“切商家罗盘”不改配置，只看配置会把刚登录好的商家罗盘换掉
      const variant = currentScreenVariant(productMetrics.getState(), config.get().prompterProductRank?.sourceVariant)
      // 旧的假大屏不认场次，当成本场的
      const screenNow = useMock && process.env['WZK_MOCK_SCREEN'] !== 'real' && info.open ? { ...info, roomId: info.roomId ?? 'mock' } : info
      const action = autoScreen.step({
        now: Date.now(),
        wanted: wants.auto && (needs.products || needs.orders),
        overviewWanted: needs.orders || needs.overview,
        variant,
        onConsole: onLiveConsole,
        live,
        ...(roomId ? { roomId } : {}),
        screen: screenNow,
        data: screenData()
      })
      if (action.type === 'open') {
        main.openLiveScreen(variant, { background: true, via: action.via, force: true })
        // 上一页的“要登录”“需验证”不能算到新的一页头上
        screenRead = { ...screenRead, blocked: undefined, productsLocked: undefined }
      }
      sections.tick(main.getLiveScreenInfo?.() ?? info, live)
      productMetrics.setAuto(autoScreen.state())
      const alert = autoScreen.alert()
      if (alert !== screenAlert) {
        screenAlert = alert
        if (alert) engine.raiseAlert({ code: 'screenDown', message: alert })
        else engine.clearAlert('screenDown')
      }
    } catch (err) {
      console.error('[screen] 自动连大屏出错:', err)
    }
  }
  /** 大屏全断开了 */
  const screenGone = (): void => {
    screenRead = {}
    sections.reset()
    screenNetworkDiag.reset()
    productMetrics.setConnected(false)
    prompterScreen.setScreenConnected(false)
    screenOnline.reset()
  }

  // 开播自检：只读页面，不点。找不到元素的功能会被关掉（档位变成 off），重新检查找到了再恢复
  /** 切到其他业务页后仍监测百应渲染。 */
  let renderWatch: RenderWatch | undefined
  let stallGuard: StallGuard | undefined
  /** 不显示窗口的自动化测试里页面本来就一帧都不出，不算停 */
  const watchStall = !(useMock && windowMode === 'hidden')
  const pageStalled = (): boolean => watchStall && renderWatch?.getStatus() === 'stalled'
  /** 读全部商品（页面适配层的 cartSweep）：窗口建好以后才有 */
  let cartSweeper: CartSweeper | undefined
  /** 后台工作页与同场核验只读诊断句柄（窗口建好以后才有） */
  let backgroundInfo: PageAdapterBackground | undefined
  const sweepWhyNot = () => {
    if (!pageInBackground()) return '仅显示已读部分，切到其他业务页后自动补读'
    if (renderWatch?.getStatus() !== 'ok') return '等待百应页面恢复刷新'
    const state = engine.getState()
    if (state.mode === 'paused' && state.pausedAt !== undefined && Date.now() - state.pausedAt < 60_000) return '刚接管，稍后自动补读'
    return undefined
  }
  const pageWindowState = (): PageWindowState => ({
    separate: false,
    summoned: !pageInBackground(),
    hidden: originalPageHidden(),
    rendering: renderWatch?.getStatus() ?? 'unknown',
    background: summarizeBackgroundState({
      bgState: backgroundInfo?.getState(),
      tabState: main?.getBrowseState?.()
    })
  })
  const pageInBackground = (): boolean => panelState().top !== null
  const originalPageHidden = (): boolean => pageInBackground() || (main?.getBrowseState?.().active ?? 0) !== 0
  const summonOriginalPage = (): void => {
    if (main?.showOriginalPage) main.showOriginalPage()
    else showLive()
  }
  /**
   * 藏在面板或别的标签后面的原页出了软件处理不了的情况（登录失效、跳到别处、被弹窗挡住；停止刷新见 stallGuard）：
   * 先暂停，再把页面调出来给运营看；之后只能由运营手动恢复。页面本来就显示着时什么都不做。
   */
  const summonForOperator = (): boolean => {
    if (!originalPageHidden()) return false
    engine.takeover('pageSummoned')
    summonOriginalPage()
    return true
  }

  const selfCheck = createSelfCheck({
    engine,
    logStore,
    getConfig: () => config.get(),
    getSnapshot: () => (bridge ? bridge.getSnapshot() : Promise.reject(new Error('中控台页面还没准备好'))),
    getAsrStatus: () => asrStatusFromEnv(process.env, voice !== null),
    getHotkeyStatus: () => hotkeySelfCheck(hotkeys.getState()),
    getRuleKeys: () => Object.keys(pageRules().rules),
    getPageWindow: () => pageWindowState(),
    getSessionProducts: () => sessionProductsView(sessionProducts(), catalog?.getStatus() ?? { count: 0 }),
    getCartRead: () => cartSweeper?.getStatus(),
    onReport: (report) => broadcast(IPC.selfCheckChanged, report)
  })

  const registerIpc = () => {
    registerSelfCheckIpc(ipcMain, selfCheck)
    ipcMain.handle(IPC.getState, () => engine.getState())
    ipcMain.handle(IPC.takeover, () => engine.takeover('button'))
    ipcMain.handle(IPC.resume, () => engine.resume())
    ipcMain.handle(IPC.confirm, (_e, id: string) => engine.confirm(id))
    ipcMain.handle(IPC.cancel, (_e, id: string) => engine.cancel(id))
    ipcMain.handle(IPC.skipUpcoming, (_e, id: string) => engine.skipUpcoming(id))
    ipcMain.handle(IPC.stopKeepExplain, () => engine.stopKeepExplain())
    // 手动校正开播时间。页面适配层接上之后才有 setLiveElapsed；没接上、没在直播时不起作用
    ipcMain.handle(IPC.setLiveElapsed, (_e, minutes: unknown) => {
      if (typeof minutes !== 'number' || !Number.isFinite(minutes) || minutes < 0 || minutes > 1440) return
      setLiveElapsed?.(minutes)
    })
    // AI 模型的接口设置：运营自己填地址、模型名和密钥。密钥加密保存在本机，只写不读
    // 存储到用的时候才读写，所以 safeStorage 只会在 app ready 之后被调用
    const meter = usageMeter(app.getPath('userData'))
    ipcMain.handle(IPC.getModelUsage, meter.recent)
    usage = meter
    const modelApi = createModelApiStore({
      onUsage: meter.add,
      onCall: (call) => modelHealth?.note(call),
      dir: () => app.getPath('userData'),
      safeStorage,
      env: process.env,
      isPackaged: app.isPackaged,
      // 先看界面里存的：刚填好的语音密钥不用重开软件就能借用；没存过再看环境变量
      getAsrKey: () => appSettings.getAsrKey() ?? process.env['DASHSCOPE_API_KEY']
    })
    const modelProbe = createModelProbe({ store: modelApi })
    // 判断口令、判断播素材的模型没答上来：写清原因告警，不暂停；换了设置、关了开关、好了就收掉
    const health = createModelHealth({
      current: (use) => modelApi.getEffective(use === 'reply' ? 'reply' : 'intent'),
      enabled: (use) => config.get().voiceIntentModel?.[use === 'explain' ? 'enabled' : 'media'] === true,
      onAlert: (use, message) => {
        const media = use === 'media' ? { key: 'media' } : {}
        if (message === null) engine.clearAlert('voiceJudgeDown', media.key)
        else engine.raiseAlert({ code: 'voiceJudgeDown', feature: media.key ? 'F5' : 'F2', ...media, message })
      }
    })
    modelHealth = health
    modelApi.subscribe(health.sync)
    config.subscribe(health.sync)
    registerModelApiIpc({
      ipcMain,
      store: modelApi,
      test: async (purpose) => {
        const r = await modelProbe.test(purpose)
        health.tested(purpose, r)
        return r
      },
      list: modelProbe.list,
      health: health.get
    })
    getModelApi = (purpose) => modelApi.getEffective(purpose)
    getModelSecrets = () => modelApi.getSecrets()
    const buildLiveDiagnostics = (): LiveDiagnosticsWire => {
      const st = engine.getState()
      const pw = pageWindowState()
      const cartStatus = cartSweeper?.getStatus()
      const v = voice?.getStatus()
      const mic = voice?.getMicDiagnostics()
      const bgLines = formatBackgroundFeedbackLines({
        bgState: backgroundInfo?.getState(),
        tabState: main?.getBrowseState?.(),
        diagnostics: backgroundInfo?.diagnostics() ?? []
      })
      const recentLine = bgLines.find((l) => l.startsWith('后台近5次诊断：'))
      const recentDiag = recentLine ? recentLine.slice('后台近5次诊断：'.length).split(' | ').filter(Boolean).slice(-5) : []
      return {
        collectedAt: Date.now(),
        liveElapsedMin: st.liveStartedAt !== undefined ? Math.max(0, Math.floor((Date.now() - st.liveStartedAt) / 60_000)) : null,
        readOnly: !useMock && !allowRealClicks,
        pageRendering: pw.rendering ?? 'unknown',
        ...(pw.background
          ? {
              background: {
                phase: pw.background.phase,
                canEnterBrowse: pw.background.canEnterBrowse,
                hasBrowseCopy: pw.background.hasBrowseCopy,
                ...(pw.background.probeStage ? { probeStage: pw.background.probeStage } : {}),
                ...(pw.background.reason ? { reason: pw.background.reason } : {}),
                ...(pw.background.missingFields ? { missingFields: pw.background.missingFields } : {})
              }
            }
          : {}),
        cart: {
          known: cartStatus?.known ?? (st.cart?.length ?? 0),
          total: cartStatus?.total ?? null,
          ...(cartStatus ? { complete: cartStatus.complete } : {})
        },
        voice: {
          code: v?.code ?? 'off',
          ...(mic ? { mic: [mic.state, mic.trackState, mic.audioContext, mic.muted ? 'muted' : ''].filter(Boolean).join('/') } : {})
        },
        recentDiag
      }
    }
    const device = createDevice({
      dir: app.getPath('userData'), version: app.getVersion(), config, modelApi, storage: safeStorage,
      state: () => engine.getState(), editing: configWindowOpen, secrets: extraSecrets, usage: meter.read,
      feedback: () => feedback,
      acceptance: () => feedback,
      products: () => feishuSync,
      media: () => media?.sync,
      diagnostics: buildLiveDiagnostics
    })
    ipcMain.handle(IPC.adminPair, (_e, code?: string) => device.manage(code))
    app.once('before-quit', () => {
      device.stop()
      meter.flush()
    })
    // 模型保存后单独切换识别连接，页面开关和密钥仍在重开后生效
    ipcMain.handle(IPC.getAppSettings, () => ({ ...appSettings.getStatus(), takeoverHotkey: hotkeys.getState() }))
    ipcMain.handle(IPC.setAppSettings, (_e, input: unknown) => {
      const raw = (input && typeof input === 'object' ? input : {}) as Record<string, unknown>
      const before = appSettings.getStatus()
      if (raw['asrModel'] !== undefined && typeof raw['asrModel'] !== 'string') throw new Error('语音识别模型格式不对')
      const status = appSettings.set({
        asrModel: raw['asrModel'],
        ...(typeof raw['allowPageActions'] === 'boolean' ? { allowPageActions: raw['allowPageActions'] } : {}),
        ...(typeof raw['asrKey'] === 'string' ? { asrKey: raw['asrKey'] } : {})
      })
      if (status.asrModel && status.asrModel !== before.asrModel) voice?.setAsrModel(status.asrModel)
      // 开关改了要留痕（可追溯）；密钥的改动不记内容
      if (status.allowPageActions !== before.allowPageActions) {
        engine.raiseAlert({ code: 'other', key: 'pageActions', message: status.allowPageActions ? '已设为“允许软件在百应页面上操作”，重开软件后生效' : '已设为“不允许软件在百应页面上操作”，重开软件后生效' })
      }
      return { ...status, takeoverHotkey: hotkeys.getState() }
    })
    ipcMain.handle(IPC.getPageWindowState, () => pageWindowState())
    ipcMain.handle(IPC.explainNow, (_e, cartIndex: unknown) => {
      if (typeof cartIndex !== 'number' || !Number.isInteger(cartIndex) || cartIndex < 1) return { ok: false, message: '商品序号不对' }
      if (!engine.explainByOperator) return { ok: false, message: '这个版本还不能在操作台上点讲解' }
      return engine.explainByOperator(cartIndex)
    })
    ipcMain.handle(IPC.getCartRead, () => cartSweeper?.getStatus() ?? null)
    ipcMain.handle(IPC.readAllCart, async () => {
      const sweeper = cartSweeper
      if (!sweeper) return { ok: false, message: '百应页面还没接上，稍等一下再点', status: null }
      try {
        const result = await sweeper.readAll()
        const status = sweeper.getStatus()
        if (result.complete) return { ok: true, message: `读全了，一共 ${result.known} 个商品`, status }
        return { ok: false, message: `读到 ${result.known} 个${result.total !== undefined ? `（页面上约 ${result.total} 个）` : ''}，没读全${result.reason ? `：${result.reason}` : ''}`, status }
      } catch (e) {
        return { ok: false, message: `没读成：${e instanceof Error ? e.message : String(e)}`, status: sweeper.getStatus() }
      }
    })
    ipcMain.handle(IPC.dismissAlert, (_e, id: unknown) => {
      if (typeof id !== 'string' || !id) return { ok: false, message: '告警编号不对' }
      if (!engine.dismissAlert) return { ok: false, message: '这个版本还不能关掉告警' }
      engine.dismissAlert(id)
      return { ok: true }
    })
    // 只是调到前面看，不暂停：原页在前面时软件本来就不点。收回去用标签栏或“后台运行”
    ipcMain.handle(IPC.setPageSummoned, (_e, summoned: unknown) => {
      if (summoned !== true) return { ok: false, message: '百应已在主窗口中，请使用顶部导航切换', state: pageWindowState() }
      summonOriginalPage()
      return { ok: true, state: pageWindowState() }
    })
    ipcMain.handle(IPC.enterBackgroundBrowse, () => {
      const result = main?.enterBrowse ? main.enterBrowse() : { ok: false, message: '百应页面尚未就绪' }
      return { ...result, state: pageWindowState() }
    })
    ipcMain.handle(IPC.closeBackgroundBrowse, async () => {
      const result = main?.closeBrowse ? await main.closeBrowse() : { ok: false, message: '百应页面尚未就绪' }
      return { ...result, state: pageWindowState() }
    })
    ipcMain.handle(IPC.exportPageProbe, async (_e, rawOpts?: unknown): Promise<PageProbeExportResult> => {
      if (!bridge) return { ok: false, message: '百应页面尚未就绪，请等页面加载完成后再试' }
      const opts = (rawOpts && typeof rawOpts === 'object' ? rawOpts : {}) as { upload?: boolean; openFolder?: boolean }
      try {
        const exported = await exportPageInventoryDetailed(bridge, {
          dir: app.getPath('userData'),
          isPackaged: app.isPackaged,
          allowPackaged: true
        })
        let uploaded: PageProbeExportResult['uploaded'] = 'skipped'
        if (opts.upload) {
          const receipt = await device.probeRelay({
            appVersion: app.getVersion(),
            exportedAt: Date.now(),
            filename: exported.filename,
            payload: exported.content as unknown as Record<string, unknown>
          })
          if (receipt.status === 'saved') uploaded = 'sent'
          else if (receipt.status === 'offline') uploaded = 'offline'
          else uploaded = 'failed'
        }
        if (opts.openFolder !== false && windowMode === 'normal') {
          try {
            shell.showItemInFolder(exported.file)
          } catch {
            // 打开文件夹失败不影响导出结果
          }
        }
        const uploadNote =
          uploaded === 'sent'
            ? '，已加密发送到 Mac 管理后台'
            : uploaded === 'offline'
              ? '（Mac 管理后台未配对或离线，已保留在本机）'
              : uploaded === 'failed'
                ? '（加密直传 Mac 管理后台失败，已保留在本机）'
                : ''
        return {
          ok: true,
          file: exported.file,
          uploaded,
          summary: exported.summary,
          message: `已导出脱敏结构探针${uploadNote}`
        }
      } catch (error) {
        return {
          ok: false,
          message: `导出失败：${error instanceof Error ? error.message : String(error)}`
        }
      }
    })
    ipcMain.handle(IPC.relaunchApp, () => {
      const st = engine.getState()
      if (actionBusy()) return { ok: false, message: '还有卡片在等确认或正在执行，处理完再重开' }
      if (!app.isPackaged) return { ok: false, message: '开发版不会自己重开，请手动关掉再启动' }
      stability.markCleanExit()
      app.relaunch()
      // 先回复界面，再退出。窗口直接销毁：不让“有没保存的改动”之类的拦截把退出卡在半路
      // （卡在半路时软件没有窗口、又占着“只能开一个”的位置，表现就是重开后一直不出来）
      setTimeout(() => {
        for (const w of [...BrowserWindow.getAllWindows(), ...BaseWindow.getAllWindows()]) {
          try {
            if (!w.isDestroyed()) w.destroy()
          } catch {
            // 已经在关了
          }
        }
        app.quit()
      }, 150)
      // 兜底：收尾超过 4 秒还没退掉，直接退出（重开已经安排好了，退出后会自己启动）
      setTimeout(() => app.exit(0), 4000).unref()
      return { ok: true }
    })
    // 版本号和在线升级：升级模块（M 路）启动后把句柄放进 updater；没有句柄就是“不能在线升级”
    ipcMain.handle(IPC.getUpdateInfo, (): UpdateInfo => ({
      currentVersion: app.getVersion(),
      ...(updater?.getInfo() ?? { phase: 'disabled' as const, disabledReason: app.isPackaged ? '在线升级还没启动' : '开发版不在线升级', blockedByLive: false })
    }))
    ipcMain.handle(IPC.checkForUpdate, async () => (updater ? updater.checkNow() : { ok: false, message: app.isPackaged ? '在线升级还没启动' : '开发版不在线升级' }))
    ipcMain.handle(IPC.installUpdate, () => {
      if (!updater) return { ok: false, message: app.isPackaged ? '在线升级还没启动' : '开发版不在线升级' }
      const st = engine.getState()
      if (actionBusy()) return { ok: false, message: '还有卡片在等确认或正在执行，处理完再安装' }
      return updater.installNow()
    })
    // 规则与界面签名热更新（RD-0065）：Ed25519 公钥验签、本地缓存兜底、白屏自动熔断、直播中严禁热切
    ipcMain.handle(IPC.getHotfixStatus, () => {
      if (!hotfix) {
        return {
          enabled: false,
          channel: 'stable',
          sourceConfigured: false,
          rules: { activeSource: 'builtin' as const, activeVersion: BAIYING_RULES_DRAFT.version },
          ui: { activeSource: 'builtin' as const, activeVersion: app.isPackaged ? app.getVersion() : '开发版', blacklistedCount: 0 },
          liveNow: engine.getState().liveStartedAt !== undefined
        }
      }
      return hotfix.getStatus()
    })
    ipcMain.handle(IPC.checkHotfix, async () => (hotfix ? hotfix.check(true) : { ok: false, message: '热更新模块尚未就绪' }))
    ipcMain.handle(IPC.applyHotfix, (_e, target?: unknown) => {
      if (!hotfix) return { ok: false, message: '热更新模块尚未就绪' }
      if (actionBusy()) {
        return { ok: false, message: '还有卡片在等确认或正在执行，处理完再应用热更新', status: hotfix.getStatus() }
      }
      return hotfix.apply((target === 'rules' || target === 'ui' || target === 'all' ? target : 'all') as HotfixTarget)
    })
    ipcMain.handle(IPC.rollbackHotfix, (_e, target?: unknown) =>
      hotfix
        ? hotfix.rollback((target === 'rules' || target === 'ui' || target === 'all' ? target : 'all') as HotfixTarget)
        : { ok: false, message: '热更新模块尚未就绪' }
    )
    ipcMain.handle(IPC.setHotfixChannel, (_e, nextChannel: unknown) =>
      hotfix
        ? hotfix.setChannel(typeof nextChannel === 'string' ? nextChannel : '')
        : { ok: false, message: '热更新模块尚未就绪' }
    )
    // 话术记录：每场直播一个文件，只存在本机用户数据目录的 transcripts 文件夹
    ipcMain.handle(IPC.openTranscriptFolder, async () => {
      const dir = join(app.getPath('userData'), 'transcripts')
      try {
        mkdirSync(dir, { recursive: true })
        const err = await shell.openPath(dir)
        return err ? { ok: false, message: `打不开文件夹：${err}` } : { ok: true }
      } catch {
        return { ok: false, message: '打不开话术记录文件夹' }
      }
    })
    ipcMain.handle(IPC.getConfig, () => config.get())
    ipcMain.handle(IPC.setConfig, (_e, next: SessionConfig) => config.set(next))
    ipcMain.handle(IPC.importProducts, () => config.importProducts())
    ipcMain.handle(IPC.recentLogs, (_e, limit: number) => logStore.recent(Math.min(Math.max(Number(limit) || 20, 1), 500)))
    // 复盘只汇总评论条数，原文仅在评论回看中显示。
    ipcMain.handle(IPC.listRecaps, () => recap.list())
    registerReportImports(recap, join(app.getPath('userData'), 'transcripts'), { business: parseBusinessFiles, spend: parseSpendFiles })
    ipcMain.handle(IPC.getRecap, (_e, id: unknown) => (typeof id === 'string' ? recap.get(id) : null))
    ipcMain.handle(IPC.getCommentHistory, async (_e, file: unknown) => {
      await recorder?.flush()
      return readCommentHistory(join(app.getPath('userData'), 'comments'), file)
    })
    ipcMain.handle(IPC.openWindow, (_e, name: WindowName, section: unknown, focus: unknown) => {
      openWindow(name, CONFIG_SECTIONS.includes(section as ConfigSection) ? (section as ConfigSection) : undefined, focus === 'intentModel' ? focus : undefined)
    })
    ipcMain.handle(IPC.closeWindow, (_e, name: unknown) => {
      if (name === 'config' || name === 'prompter' || name === 'recap' || name === 'feedback') closeWindow(name)
    })
    ipcMain.handle(IPC.getPanels, () => panelState())
    ipcMain.handle(IPC.takeConfigSection, () => takeConfigSection())
    ipcMain.handle(IPC.takeConfigFocus, () => takeConfigFocus())
    const productTable = () => {
      if (!feishuSync) throw new Error('产品信息表还没准备好，稍等一下')
      return feishuSync
    }
    ipcMain.handle(IPC.getProductTable, () => productTable().view())
    ipcMain.handle(IPC.syncProductTable, () => {
      productTable().requestSync()
      return productTable().view()
    })
    ipcMain.handle(IPC.useProductTable, (_e, origin: unknown) => {
      if (origin !== 'file' && origin !== 'feishu') throw new Error('选用的产品信息表不对')
      catalog?.use(origin)
      return productTable().view()
    })
    ipcMain.handle(IPC.getSessionProducts, () => ({
      ...sessionProductsView(sessionProducts(), catalog?.getStatus() ?? { count: 0 }, catalog),
      replyBook: device.replyBookStatus()
    }))
    ipcMain.handle(IPC.productMetricsGetState, () => productMetrics.getState())
    ipcMain.handle(IPC.openLiveScreen, (_e, rawVariant?: unknown, rawOptions?: unknown) => {
      const variant = rawVariant === 'shop' || rawVariant === 'talent' ? rawVariant : undefined
      let options: OpenLiveScreenOptions | undefined
      if (rawOptions && typeof rawOptions === 'object' && !Array.isArray(rawOptions)) {
        const obj = rawOptions as Record<string, unknown>
        const parsed: OpenLiveScreenOptions = {}
        if (typeof obj['background'] === 'boolean') parsed.background = obj['background']
        if (typeof obj['hide'] === 'boolean') parsed.hide = obj['hide']
        if (parsed.background !== undefined || parsed.hide !== undefined) options = parsed
      }
      if (options?.hide === true) return main?.openLiveScreen ? main.openLiveScreen(variant, options) : { ok: false, message: '主窗口尚未就绪' }
      // 点“重新连大屏”（带着是哪一版）：标签可能还开着、就是没数据，同一场也要重新载入。“查看大屏”不带，免得冲掉登录页
      const force = variant !== undefined && autoScreen.state().step === 'gaveUp'
      autoScreen.manualOpened()
      return main?.openLiveScreen ? main.openLiveScreen(variant, force ? { ...options, force } : options) : { ok: false, message: '主窗口尚未就绪' }
    })
    return device
  }

  const installPage = (mainWindow: MainWindow, getReplyBook: ReturnType<typeof createDevice>['getReplyBook']): void => {
    const webContents = mainWindow.page.webContents
    const ensureSessionDiag = (ses: Electron.Session): void => {
      if (useMock || screenDiagCleanups.has(ses)) return
      const detach = attachSessionScreenNetworkDiag(
        ses.webRequest,
        (webContentsId) => webContentsId !== undefined && activeScreenTabIds.has(webContentsId),
        screenNetworkDiag
      )
      screenDiagCleanups.set(ses, detach)
    }
    const onScreenPage = (
      screenWc: Electron.WebContents,
      attached: boolean,
      navUrl?: string,
      meta?: ScreenPageEventMeta
    ): void => {
      if (attached) {
        if (screenWc.isDestroyed()) return
        const resolvedVariant = detectLiveScreenVariant(navUrl || screenWc.getURL())
        const isolated = meta?.isolatedShopSession === true
        productMetrics.setIsolatedShopSession(isolated)
        productMetrics.setScreenVariant(resolvedVariant ?? (isolated ? 'shop' : undefined))
        productMetrics.setBackground(meta?.background === true)
        const roomKey = liveScreenRoomKey(navUrl || screenWc.getURL())
        const roomChanged = screenRoomKeys.has(screenWc) && screenRoomKeys.get(screenWc) !== roomKey
        // 整页重新载入（同一场也算）：数字会从 0 再滚一遍，下单提示要重新取基准。切“数据 / 商品”只改锚点，不走这里
        if (!screenRoomKeys.has(screenWc)) {
          screenWc.on('did-navigate', () => {
            if (!activeScreenTabs.has(screenWc)) return
            sections.reset()
            prompterScreen.setScreenConnected(false)
            prompterScreen.setScreenConnected(true)
          })
        }
        screenRoomKeys.set(screenWc, roomKey)
        if (activeScreenTabs.has(screenWc)) {
          if (roomChanged) {
            prompterScreen.screenRoomChanged()
            sections.reset()
            prompterScreen.setScreenConnected(false)
            prompterScreen.setScreenConnected(true)
            screenOnline.reset()
          }
          return
        }
        const sourceId = screenWc.id
        // 新大屏标签接入时重置被动网络诊断，避免旧会话历史错误串入新会话
        screenNetworkDiag.reset()
        activeScreenTabIds.add(sourceId)
        ensureSessionDiag(screenWc.session)
        const handler = (event: Electron.IpcMainEvent, sample: unknown): void => {
          if (screenWc.isDestroyed() || event.senderFrame !== screenWc.mainFrame) return
          if (!screenSampleArbiter.accept(sourceId, sample)) return
          try {
            const at = Date.now()
            const clean = sanitizeScreenSample(sample, at)
            if (!clean) return
            const section = screenSectionOf(screenWc.getURL())
            // 不带场次号的页面（商家版、旧假页面）两屏一起更新；带场次的只有当前这一屏是新的，另一屏留着旧数
            const both = main?.getLiveScreenInfo?.().roomId === undefined
            screenRead = {
              ...screenRead,
              at,
              blocked: clean.blocked ? clean.blockedReason : undefined,
              productsLocked: clean.productsLocked === true,
              // 被挡住的那一帧，底下留着的旧数字不算新数
              ...(clean.blocked
                ? {}
                : {
                    ...(clean.overview && (both || section === 'data') ? { overviewAt: at } : {}),
                    ...(clean.rows.length > 0 && (both || section === 'product') ? { rowsAt: at, rows: clean.rows.length } : {}),
                    ...(clean.explicitlyEmpty ? { emptyAt: at } : {})
                  })
            }
            const fed = sections.observe(clean, section)
            productMetrics.ingestSample(fed.metrics)
            if (fed.orders) prompterScreen.ingestScreenSample(sample, sourceId, { ...fed.orders, rowsStale: !both })
            // 每一帧都喂原始的：停在“商品”、没读到数也要让它知道
            screenOnline.ingest(sample, sourceId, section)
          } catch (err) {
            console.error('[screen] 大屏快照处理出错:', err)
          }
        }
        screenSampleListeners.set(screenWc, handler)
        screenWc.ipc.on(PRODUCT_METRICS_IPC.screenSample, handler)
        activeScreenTabs.add(screenWc)
        productMetrics.setConnected(true)
        prompterScreen.setScreenConnected(true)
        screenWc.once('destroyed', () => {
          // 点“×”、崩溃时前面已经收过尾
          if (!activeScreenTabs.delete(screenWc)) return
          activeScreenTabIds.delete(sourceId)
          screenSampleArbiter.remove(sourceId)
          autoScreen.closed('other')
          if (activeScreenTabs.size === 0) screenGone()
        })
        return
      }
      const prev = screenSampleListeners.get(screenWc)
      if (prev && !screenWc.isDestroyed()) screenWc.ipc.removeListener(PRODUCT_METRICS_IPC.screenSample, prev)
      screenSampleListeners.delete(screenWc)
      activeScreenTabs.delete(screenWc)
      activeScreenTabIds.delete(screenWc.id)
      screenSampleArbiter.remove(screenWc.id)
      // 不看它在不在 activeScreenTabs 里：还在中转就被关掉的、先跳到登录页再被关掉的都不在
      autoScreen.closed(meta?.closedBy ?? 'other')
      if (activeScreenTabs.size === 0) screenGone()
    }
    const pageEvents: NodeJS.EventEmitter = webContents
    pageEvents.on('wzk-screen-page', onScreenPage)
    pageEvents.on('wzk-browse-page', (wc: Electron.WebContents | null) => (browseCopyId = wc?.id))
    const roi = installConsoleRoi(mainWindow, app.getPath('userData'), () => engine.getState().liveStartedAt, after => liveRoom?.getRoomId(after))
    liveRoom = attachLiveRoomWatch(webContents.session.webRequest,
      (id) => id === undefined || (!webContents.isDestroyed() && id === webContents.id),
      room => {
        if (!useMock) main?.setLiveRoom?.(room)
        roi.step()
      })
    const screenTimer = setInterval(() => {
      stepScreen()
      roi.step()
    }, 1_000)
    webContents.once('destroyed', () => {
      pageEvents.off('wzk-screen-page', onScreenPage)
      clearInterval(screenTimer)
      roi.setLivePage(false)
      liveRoom?.dispose()
      liveRoom = undefined
      for (const wc of activeScreenTabs) {
        const prev = screenSampleListeners.get(wc)
        if (prev && !wc.isDestroyed()) wc.ipc.removeListener(PRODUCT_METRICS_IPC.screenSample, prev)
      }
      for (const detach of screenDiagCleanups.values()) detach()
      screenDiagCleanups.clear()
      activeScreenTabs.clear()
      activeScreenTabIds.clear()
      screenSampleArbiter.clear()
      screenGone()
    })
    const onSummonOriginal = (): void => {
      if (originalPageHidden()) summonOriginalPage()
    }
    const onSummonNeeded = (signal: SummonSignal): void => {
      if (signal.reason === 'idleModal') {
        // 百应弹出“检测到您长时间未操作”保护框：运行中已先尝试自动点击“恢复”（RD-0072）；
        // 仅在只读模式、点击失败、冷却期内重现或无法定位唯一“恢复”按钮时回退到这里：立刻暂停并切回原百应页让运营处理。
        // 专用 pageBlocked 告警已由保护弹窗控制器或 connectPageToEngine 发出，不重复发 other 告警。
        if (engine.getState().mode === 'running') engine.takeover('pageSummoned')
        onSummonOriginal()
        return
      }
      if (signal.reason === 'covered') {
        // 一暂停，后台讲解那边就按“被叫停”收尾、不再告警，所以原因要在这里说
        if (summonForOperator()) {
          engine.raiseAlert({ code: 'other', key: 'summon', message: `${signal.message}。软件已暂停，并把百应页面调到了前面，好了再点“恢复”` })
        }
        return
      }
      const before = engine.getState()
      if (!summonForOperator()) return
      // 登录失效引擎自己会告警；后台讲解那边已经暂停并告警过的不重复发。其余在这里说明为什么把页面调出来了
      const told = before.pausedBy === 'pageSummoned'
      if (signal.reason !== 'loginExpired' && !told) engine.raiseAlert({ code: 'other', key: 'summon', message: `${signal.message}。软件已暂停，并把百应页面调到了前面，好了再点“恢复”` })
    }
    const rules = pageRules()
    const overrideManualWhileRunning = (): boolean => config.get().overrideManualWhileRunning !== false
    if (useMock || allowRealClicks) {
      const adapter = installPageAdapter({
        webContents,
        engine,
        log: (entry) => logStore.append(entry),
        onSummonNeeded,
        onSummonOriginal,
        overrideManualWhileRunning,
        isStalled: pageStalled,
        sweep: { whyNotAllowed: sweepWhyNot },
        rules,
        // 改价前核对：页面上这个序号的商品标题，要和本场商品表里的是同一个（排品对不上就不改）
        executor: { expectedTitle: (record) => config.get().products.find((p) => (record.productId !== undefined ? p.id === record.productId : p.cartIndex === record.cartIndex))?.title }
      })
      bridge = adapter.bridge
      cartSweeper = adapter.sweeper
      backgroundInfo = adapter.background
      setLiveElapsed = (minutes) => void adapter.setLiveElapsedMinutes(minutes)
    } else {
      // 真实页面：只接“读”的一半（当前讲解、在线人数、登录是否失效），不接执行器，所以不可能点击
      const readOnly = createPageBridge(webContents, { rules })
      const connection = connectPageToEngine(readOnly, engine, { onSummonNeeded })
      const background = installBackgroundExplain(webContents, readOnly, rules, engine, connection.catalog, true, onSummonOriginal, overrideManualWhileRunning, pageStalled)
      const manual = attachCartSweeper({ bridge: readOnly, connection })
      const reader = background ? automaticCart(readOnly, background, connection, manual, () => false) : manual
      cartSweeper = reader
      backgroundInfo = background ? { getState: background.getState, diagnostics: background.diagnostics, describeGuard: background.describeGuard, whyNotAct: background.whyNotAct } : undefined
      webContents.once('destroyed', () => { reader.stop(); connection.dispose(); readOnly.dispose() })
      setLiveElapsed = (minutes) => void connection.setLiveElapsedMinutes(minutes)
      void readOnly.setRules(rules).catch(() => undefined)
      bridge = readOnly
    }
    // 评论助手：只读评论（归类、高频问题、建议回复），不往页面上做任何操作，所以真实页面的只读模式也接。
    // 大模型没接（默认不发任何请求），建议回复只来自标准答案库。
    // 每场评论记成 CSV，本机用户数据目录的 comments 文件夹保留 90 天。
    const pageBridge = bridge
    pageBridge.onSnapshot((snap) => {
      roi.setLivePage(snap.page === 'liveConsole' && snap.loggedIn && snap.live && !snap.offline, snap.liveIdentity ?? snap.observedIdentity)
      const canReadSales = snap.page === 'liveConsole' && snap.loggedIn && snap.live && !snap.offline && !snap.cartRestricted
      prompterScreen.noteCart(canReadSales ? snap.cart : undefined, snap)
      transcript?.observeTalk(snap)
      hotfix?.notePage(snap.page === 'liveConsole' && snap.loggedIn && !snap.live)
      if (snap.page === 'liveConsole' && snap.loggedIn) {
        onLiveConsole = true
      } else if (snap.page === 'login' || !snap.loggedIn) {
        onLiveConsole = false
        autoScreen.reset()
      }
    })
    webContents.on('did-start-loading', () => transcript?.observeTalk())
    webContents.on('did-start-navigation', (event) => {
      if (event.isMainFrame && !event.isSameDocument) roi.setLivePage(false)
    })
    webContents.on('render-process-gone', () => {
      roi.setLivePage(false)
      transcript?.observeTalk()
    })
    // 帧心跳：藏着的原页不刷新了，先告警；一直不恢复才暂停并调到前面（见 executor/stallGuard）
    const watch = (renderWatch = createRenderWatch({
      webContents,
      bridge: pageBridge,
      onStalled: () => {
        if (watchStall) transcript?.observeTalk()
      },
      onChange: () => stallGuard?.check()
    }))
    if (watchStall) {
      const guard = (stallGuard = createStallGuard({
        watch,
        engine,
        isHidden: originalPageHidden,
        wake: () => main?.wakeOriginalPage?.(),
        summon: summonOriginalPage,
        hasBrowse: () => main?.getBrowseState?.().hasBrowse === true,
        log: (entry) => logStore.append(entry),
        windowState: () => (main && !main.window.isDestroyed() && main.window.isMinimized() ? '主窗口最小化着' : '主窗口没有最小化')
      }))
      webContents.once('destroyed', guard.dispose)
    }
    const rec = createCommentRecorder({
      dir: join(app.getPath('userData'), 'comments'),
      onAlert: (message, key) => engine.raiseAlert({ code: 'other', feature: 'F4', key, message }),
      onRecovered: () => engine.clearAlert('other', 'commentRecord'),
      onChange: () => comments?.refresh()
    })
    recorder = rec
    // 匹配到标准答案时向引擎提“建议回复”；发不发、什么档位由引擎按配置和运营确认决定
    const replier = createReplyProposer({
      engine,
      getReplyBook,
      getConfig: () => config.get().commentReply,
      // 模型接口由运营在开播配置里填；没配好就一个请求都不发
      getModelApi: () => getModelApi?.('reply'),
      modelLimits: {
        onAlert: (message) => engine.raiseAlert({ code: 'other', feature: 'F4', key: 'replyModel', message }),
        onRecovered: () => engine.clearAlert('other', 'replyModel')
      },
      // 给模型的只有知识库、商品表和产品信息表里能公开的几列（连同评论文字），不带昵称、账号、店铺 ID
      getContext: () => ({
        knowledge: config.get().comments?.knowledge?.text,
        manualProducts: config.get().products,
        products: sessionProducts(),
        productsComplete: cartSweeper?.getStatus().complete === true
      }),
      whyNotAct: () => backgroundInfo?.whyNotAct()
    })
    comments = createCommentAssistant({
      onComment: (listener) => pageBridge.onComment(listener),
      getAnswers: () => getReplyBook() ? [] : config.get().comments?.answers,
      getRules: () => config.get().comments?.rules,
      recorder: rec,
      replier
    })
    wireCommentIpc({ assistant: comments, ipcMain, broadcast })
    // 评论原话和昵称只给控制台（RD-0026）
    const consoleWc = mainWindow.console.webContents
    wireConsoleComments({ assistant: comments, ipcMain, isConsole: (sender) => sender === consoleWc, send: (channel, rows) => !consoleWc.isDestroyed() && consoleWc.send(channel, rows) })
  }

  void app
    .whenReady()
    .then(async () => {
      // 仅将 Electron 默认 UA 中由中文 productName（无人中控台）带入的非 ASCII 字符规范为合法 ASCII 包名（wuren-zhongkong），
      // 完整保留 Electron/Chrome 真实标识且不改动 app.getName() / userData 目录（RD-0075）。
      if (app.userAgentFallback) {
        app.userAgentFallback = sanitizeAppUserAgent(app.userAgentFallback, app.getName(), 'wuren-zhongkong')
      }
      if (app.isPackaged && await blockForImportantUpdate()) return
      const { imageRelay, acceptanceRelay, getPeerIp: getAdminPeerIp, getMediaPeer, getReplyBook, manage } = registerIpc()
      logStore.prune()
      // 软件一打开就是暂停：留一条，复盘时算得清哪段时间没在自动工作
      logStore.append({ feature: 'F5', kind: 'appStart', summary: boot.crashed ? '软件重新打开（上次异常退出），已暂停' : '软件打开，已暂停' })
      engine.setConfig(config.get())
      engine.subscribe((state) => broadcast(IPC.stateChanged, state))
      // 运营点了“恢复”，就是已经处理好了：收掉“已把百应页面调到前面”那条
      let lastMode = engine.getState().mode
      engine.subscribe(({ mode }) => {
        if (mode === lastMode) return
        lastMode = mode
        if (mode === 'running') engine.clearAlert('other', 'summon')
      })
      config.subscribe((next) => {
        // 自检关掉的功能不能被配置里的档位重新打开
        engine.setConfig(selfCheck.withDisabled(next))
        broadcast(IPC.configChanged, next)
      })

      // 这台电脑上的设置在这里定下来，之后这次运行不再变：
      // 1. 允许在页面上操作 → 装页面时接执行器；否则真实页面只读
      // 2. 保存的语音密钥 → 交给语音识别、文字合成、开播自检（它们都从环境变量里读这一项）
      const saved = appSettings.getStatus()
      if (!useMock && saved.allowPageActions) allowRealClicks = true
      const savedAsrKey = appSettings.getAsrKey()
      if (savedAsrKey) process.env['DASHSCOPE_API_KEY'] = savedAsrKey
      appSettings.markStarted({
        pageActions: useMock || allowRealClicks,
        asrKey: savedAsrKey ? 'saved' : process.env['DASHSCOPE_API_KEY']?.trim() ? 'env' : 'none',
        pageWindow: false
      })
      if (!useMock && !allowRealClicks) {
        engine.raiseAlert({ code: 'other', key: 'pageActions', message: '现在是只读模式：软件不会在百应页面上点击、输入或发送，点“确认”也不会有动作。要让它操作，到“开播配置”里打开“允许软件在百应页面上操作”，然后重开软件' })
      }

      // 签名热更新必须在建主窗口前完成启动验签与暂存激活，便于首屏界面与百应规则按验签结果加载
      // 开发版 app.getVersion() 可能返回 Electron 自身版本号（如 45.7.0），只用真实包版本做兼容校验，界面展示“开发版”
      const rawAppVersion = app.getVersion()
      const hotfixAppVersion = app.isPackaged || rawAppVersion !== process.versions.electron ? rawAppVersion : '0.1.0'
      hotfix = createHotfixController({
        dir: app.getPath('userData'),
        appVersion: hotfixAppVersion,
        builtinUiVersion: app.isPackaged ? rawAppVersion : '开发版',
        isPackaged: app.isPackaged,
        builtinRules: mockHotfix ? MOCK_RULES : BAIYING_RULES_DRAFT,
        isLive: () => engine.getState().liveStartedAt !== undefined,
        isBusy: actionBusy,
        readAdminIp: getAdminPeerIp,
        onRulesApplied: (rules) => {
          // 换了一份规则，说上一份的那条告警作废。自动退回的，原因随后再提
          engine.clearAlert('other', 'hotfixRules')
          if (!useMock || mockHotfix) void bridge?.setRules(pageRules(rules)).catch(() => undefined)
        },
        onRulesNote: (summary) => logStore.append({ feature: 'F5', kind: 'alert', summary }),
        onUiReloadNeeded: scheduleUiReload,
        onAlert: (message, about) => engine.raiseAlert({ code: 'other', feature: 'F5', key: about === 'rules' ? 'hotfixRules' : 'hotfixUi', message })
      })
      hotfix.init()
      engine.subscribe(() => hotfix?.noteState())
      setUiHotfixProvider({
        resolveEntry: (name) => hotfix?.resolveUiEntry(name) ?? null,
        reportFailure: (version, reason) => {
          hotfix?.reportUiLoadFailure(version, reason)
        },
        markHealthy: (version) => hotfix?.markUiLoadHealthy(version)
      })

      main = createMainWindow()
      main.window.on('closed', () => app.quit())
      // Windows 关机 / 注销时不会走 will-quit，这次也算正常退出
      main.window.on('session-end', () => {
        usage?.flush()
        stability.markCleanExit()
      })
      const productCatalog = createProductCatalog(app.getPath('userData'), () => config.get().products)
      catalog = productCatalog
      productCatalog.subscribe(prompterScreen.refreshProduct)
      feishuSync = createFeishuSync(productCatalog, () => manage())
      installPage(main, getReplyBook)
      rulesWatch.start()
      if (probeEnabled && bridge) startProbe(bridge, main.page.webContents)
      timeline.start()
      media = installMediaCues({
        engine,
        mediaPeer: getMediaPeer(),
        catalog: productCatalog,
        logStore,
        onObsChanged: () => prompterScreen.obsChanged(),
        userDataDir: app.getPath('userData'),
        openSettings: () => void openWindow('config', 'media'),
        onTtsUsage: ({ characters, ...u }) => usage?.addSpeech({ ...u, feature: 'tts', amount: characters }),
        // 命中触发词后由模型判断是不是真要播（CLAUDE.md 第 28 条）：默认关
        intentJudge: { enabled: () => config.get().voiceIntentModel?.media === true, getModelApi: () => getModelApi?.('intent') }
      })
      // 话术记录：只记识别出来的文字，不落音频；场次跟着引擎的开播时间走
      const tr = createTranscriptRecorder({
        dir: join(app.getPath('userData'), 'transcripts'),
        onAlert: (message, key) => engine.raiseAlert({ code: 'other', feature: 'F2', key, message }),
        onRecovered: () => engine.clearAlert('other', 'transcriptRecord')
      })
      transcript = tr
      const syncTranscriptLive = (st: EngineState): void => {
        usage?.setLive(st.liveStartedAt, st.liveStartSource)
        productMetrics.setCurrentExplainIndex(st.currentExplain?.cartIndex)
        prompterScreen.setLive(st.liveStartedAt)
        prompterScreen.noteExplain(st)
        screenOnline.setLive(st.liveStartedAt)
        const comments = recorder?.setLive(st.liveStartedAt, st.liveStartSource)
        const ended = tr.setLive(st.liveStartedAt, st.liveStartSource)
        if (ended) void recap.finish(ended, comments).catch(() => {
          engine.raiseAlert({ code: 'other', key: 'recapReport', message: '本场下播报表未能保存，请检查本机磁盘空间。仍可在复盘中查看已有记录。' })
        })
      }
      syncTranscriptLive(engine.getState())
      engine.subscribe(syncTranscriptLive)
      voice = startVoiceForApp({
        engine,
        logStore,
        asrModel: saved.asrModel,
        // 没开播不连语音识别服务、不上传音频（CLAUDE.md 第 16 条）
        isLive: () => engine.getState().liveStartedAt !== undefined,
        onFinalSentence: (sentence) => tr.push(sentence),
        onUsage: ({ seconds, ...u }) => usage?.addSpeech({ ...u, feature: 'asr', amount: seconds }),
        getConfig: () => config.get(),
        // 素材正在播、以及刚播完的回声保护期内，麦克风收到的可能是素材自己的声音：不提交讲解口令（“停一下”照常生效）
        shouldIgnoreCommands: () => media?.isEchoWindow() ?? false,
        // 口令用模型复核（CLAUDE.md 第 25 条）：开关在开播配置里，默认关；接口和回复评论共用同一套设置。
        // 只有提到“N 号链接”的句子才问模型；没开播、暂停中不问；模型超时或出错按规则走
        intentJudge: {
          enabled: () => config.get().voiceIntentModel?.enabled === true,
          getModelApi: () => getModelApi?.('intent')
        },
        onEvent: (e) => {
          // 识别出来的文字送给素材模块匹配触发词；其余事件照旧只在开发时打日志
          if (e.type === 'result') media?.pushAsrResult(e.result)
          else if (!app.isPackaged) console.log('[voice]', JSON.stringify(e))
        }
      })
      // 云端备份：只在真实页面 + 正在直播时上传；假页面模式和自动化测试里不传、不连网
      cloud = installCloudBackup({
        engine,
        logStore,
        useMock,
        logDir: join(app.getPath('userData'), 'logs'),
        transcriptFile: () => transcript?.getInfo()?.path,
        commentFile: () => recorder?.getInfo()?.path,
        getConfig: () => config.get(),
        // 每分钟记一次的各模块状态
        getModules: () => ({
          readOnly: !useMock && !allowRealClicks,
          page: pageWindowState(),
          voice: voice ? voice.getStatus() : { code: 'off', text: '语音没启动' },
          takeoverHotkey: hotkeys.getState(),
          screen: screenAutoLine({ now: Date.now(), auto: autoScreen.state(), trail: autoScreen.trail(), last: autoScreen.last() }),
          update: updater?.getInfo().phase ?? 'disabled'
        }),
        // 别的模块的密钥：上传前从文字里抹掉
        extraSecrets,
        broadcast,
        raiseAlert: (message) => engine.raiseAlert({ code: 'backupFailed', feature: 'F5', message }),
        clearAlert: () => engine.clearAlert('backupFailed')
      })
      config.subscribe((next) => {
        productMetrics.setConfig(next.prompterProductRank)
        prompterScreen.setConfig(next.prompterScreen)
        const wants = screenWants(next)
        if ((Object.keys(wants) as (keyof typeof wants)[]).some((key) => wants[key] && !lastScreenWants[key])) autoScreen.reset()
        lastScreenWants = wants
        cloud?.backup.noteConfigChanged()
      })
      feedback = installFeedback({
        useMock,
        imageRelay,
        acceptanceRelay,
        readOnly: () => !useMock && !allowRealClicks,
        getState: () => engine.getState(),
        getConfig: () => config.get(),
        getExtra: () => {
          const page = pageWindowState()
          return [
            `语音：${voice ? voice.getStatus().text : '没启动'}`,
            // 麦克风排查线索（RD-0036）：设备名、采集状态、最后有声音的时间、重新接过几次
            micLine(voice?.getMicDiagnostics()),
            // 各用哪个模型、最近答上来几次、为什么没答上来（RD-0102）
            ...(modelHealth ? [modelHealth.feedbackLine()] : []),
            `百应页面：${page.separate ? `独立窗口，${page.summoned ? '显示着' : '收在后台'}` : '嵌在主窗口里'}，${{ ok: '在正常刷新', stalled: '没在刷新', unknown: '还没量到刷新状态' }[page.rendering ?? 'unknown']}`,
            ...(stallGuard ? [stallGuard.feedbackLine()] : []),
            (() => {
              const pm = productMetrics.getState()
              const pos = pm.background === true ? '后台，' : pm.background === false ? '前台，' : ''
              return `大屏商品榜：${pm.connected ? `已连接（${pos}${pm.tab}，${pm.ranking.length}/${pm.totalRows} 品，口径 ${pm.conversionRateKind}${pm.blocked ? '，遮挡' : ''}）` : '未连接'}`
            })(),
            // 没连上时一眼看出卡在哪一步；不写场次号、标题、金额（RD-0082）
            ...screenDiagLines({
              now: Date.now(),
              auto: autoScreen.state(),
              trail: autoScreen.trail(),
              last: autoScreen.last(),
              variant: productMetrics.getState().screenVariant,
              screen: main?.getLiveScreenInfo?.() ?? { open: false, background: true, failed: false },
              room: liveRoom?.getDiag() ?? { seen: [] },
              lastOk: screenNetworkDiag.getSnapshot()?.lastOk,
              data: screenData(),
              orderAlert: { off: '关着', noScreen: '没在盯', noData: '没在盯', ready: '在盯' }[prompterScreen.getState().orders.status]
            }),
            ...formatBackgroundFeedbackLines({
              bgState: backgroundInfo?.getState(),
              tabState: main?.getBrowseState?.(),
              diagnostics: backgroundInfo?.diagnostics() ?? []
            }),
            ...(hotfix
              ? (() => {
                  const hf = hotfix.getStatus()
                  return [
                    `签名热更新：规则 ${hf.rules.activeSource === 'hotfix' ? hf.rules.activeVersion : '内置'} / 界面 ${hf.ui.activeSource === 'hotfix' ? hf.ui.activeVersion : '内置'}（分组 ${hf.channel}）`
                  ]
                })()
              : []),
            pageIdSummary(engine.getState().cart, catalog),
            hotkeys.feedbackLine()
          ]
        },
        backupSettings: () => cloud?.settings,
        extraSecrets,
        broadcast,
        // 反馈里的内存按页面写明是谁占的；自己的界面返回 undefined，由反馈按窗口名叫
        pageLabel: (wc) =>
          activeScreenTabIds.has(wc.id) ? '直播大屏' : wc.id === browseCopyId ? '浏览副本' : wc.isOffscreen() ? '后台讲解页' : wc.id === main?.page.webContents.id ? '百应原页' : undefined
      })
      // 在线升级：只在安装版里、配了升级地址或已配对 Mac mini 局域网源才启动；直播中也能检查和安装，但不自己弹提示框（CLAUDE.md 第 12 条）
      updater = startUpdater({
        isLive: () => engine.getState().liveStartedAt !== undefined,
        parent: () => main?.window,
        readAdminIp: getAdminPeerIp
      })

      // 一键接管：全局快捷键，软件不在前台也生效。
      // 不抢前台的开发模式（WZK_WINDOW，自动化测试用）不注册：全局快捷键全系统只有一个程序能占，
      // 测试实例占了，用户正在直播用的那个实例就接管不了了
      if (windowMode === 'normal') hotkeys.start()
    })
    .catch((error: unknown) => {
      console.error('[main] 启动失败:', error)
      app.exit(1)
    })

  // 退出前把还没落盘的评论写完（只拦一次）
  let recorderFlushed = false
  let quitWatchdog: NodeJS.Timeout | undefined
  app.on('will-quit', (event) => {
    // 走到这里窗口已经全关了。收尾（写评论、话术记录）最多等 5 秒，超过就直接退出：
    // 否则软件会变成“没有窗口、但还占着位置”，再打开也出不来，只能去任务管理器结束
    if (!quitWatchdog) quitWatchdog = setTimeout(() => app.exit(0), 5000)
    quitWatchdog.unref()
    // 云端备份：把攒着的同步落到本机队列（不等上传），下次启动接着传
    try {
      cloud?.dispose()
    } catch {
      // 收尾失败不能挡住退出
    }
    cloud = undefined
    feedback?.dispose()
    if (uiReloadTimer) {
      clearTimeout(uiReloadTimer)
      uiReloadTimer = undefined
    }
    rulesWatch.stop()
    hotfix?.dispose()
    setUiHotfixProvider(undefined)
    if (recorder && !recorderFlushed) {
      recorderFlushed = true
      event.preventDefault()
      void Promise.allSettled([recorder.stop(), transcript?.dispose(), recap.pending()]).finally(() => app.quit())
      return
    }
    // 已经报上来的都写盘。识别断开时才报的最后不到 10 秒赶不上，界面“费用怎么算”里写明了
    usage?.flush()
    timeline.stop()
    prompterScreen.dispose()
    comments?.stop()
    void Promise.resolve(voice?.stop()).catch(() => undefined)
    void Promise.resolve(media?.stop()).catch(() => undefined)
    hotkeys.dispose()
    globalShortcut.unregisterAll()
  })
  app.on('window-all-closed', () => app.quit())
  // 再次点图标时，若正在退出就马上让位。正常运行时由单实例模块把主窗口带到前面。
  app.on('second-instance', () => {
    if (quitWatchdog) app.exit(0)
  })
}
