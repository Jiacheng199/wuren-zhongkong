/** 主窗口由常驻导航、百应、播中控制台及保留编辑状态的业务页组成。提词屏单独输出。 */
import { pathToFileURL } from 'node:url'
import { join } from 'node:path'
import { app, BaseWindow, BrowserWindow, WebContentsView, dialog, ipcMain, screen } from 'electron'
import { IPC, CONFIG_SECTIONS, WORKSPACES, type Workspace, type ConfigFocus, type ConfigSection, type PanelName, type PanelState, type WindowName } from '@shared/ipc'
import type { LiveScreenVariant, ScreenSection, ScreenTabInfo } from '@shared/productMetrics'
import { installWebTabs, liveUrl, trustedPage, type EnterBrowseResult, type OpenLiveScreenInternalOptions, type WebTabsBrowseState } from './webTabs'
import { PROMPTER_MIN_SIZE, keepPrompterWindow, loadPrompterWindow } from './prompter/window'

const CONSOLE_WIDTH = 420

// 只该开发时生效的开关（界面开发服务器、假页面、换网址），在安装版里一律不认
const packaged = app?.isPackaged ?? false
const devRendererUrl = packaged ? undefined : process.env['ELECTRON_RENDERER_URL']
const isDev = !!devRendererUrl
const useMock = !packaged && process.env['WZK_MOCK'] === '1'
/**
 * 只在开发版里认的开关：窗口不抢到前面（自动化测试、联调时用，用户可能正在同一台电脑上直播）。
 * WZK_WINDOW=hidden   窗口完全不显示（页面照常加载、照常能按坐标点击）
 * WZK_WINDOW=inactive 窗口显示出来，但不激活、不抢键盘焦点
 * 安装版里不认，窗口照常显示。
 */
const windowModeEnv = packaged ? undefined : process.env['WZK_WINDOW']
export const windowMode: 'normal' | 'hidden' | 'inactive' = windowModeEnv === 'hidden' || windowModeEnv === 'inactive' ? windowModeEnv : 'normal'
/** 不抢前台的模式下，窗口都先不显示；inactive 再用 showInactive 显示出来 */
const quietShow = (win: { showInactive(): void }): void => {
  if (windowMode === 'inactive') win.showInactive()
}

export function isAllowedUrl(raw: string): boolean {
  return trustedPage(raw, useMock)
}

const isPanel = (name: WindowName): name is PanelName => name === 'config' || name === 'recap' || name === 'feedback'
const UI_BACKGROUND = '#14161a'

export interface UiHotfixProvider {
  resolveEntry(name: string): { file: string; version: string } | null
  reportFailure(version: string, reason: string): void
  markHealthy(version: string): void
}

let uiHotfixProvider: UiHotfixProvider | undefined
export function setUiHotfixProvider(provider: UiHotfixProvider | undefined): void {
  uiHotfixProvider = provider
}

const DEFAULT_UI_WATCHDOG_MS = 5_000
const UI_WATCHDOG_POLL_MS = 250
const UI_WATCHDOG_DOM_CHECK = `(() => {
  const root = document.getElementById('root') || document.body;
  if (!root) return false;
  const text = (document.body?.innerText || '').trim();
  if (text.length > 0) return true;
  return root.querySelectorAll('button, input, nav, main, section, header, canvas, svg, [role]').length > 0;
})()`

function getUiWatchdogMs(): number {
  if (packaged) return DEFAULT_UI_WATCHDOG_MS
  const raw = Number(process.env['WZK_HOTFIX_WATCHDOG_MS'])
  return Number.isFinite(raw) && raw >= 500 && raw <= 30_000 ? raw : DEFAULT_UI_WATCHDOG_MS
}

function isAbortLoadError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false
  const e = error as { code?: unknown; errno?: unknown }
  return e.code === 'ERR_ABORTED' || e.errno === -3
}

const activeWatchdogs = new WeakMap<Electron.WebContents, () => void>()

function loadRenderer(
  target: Electron.WebContents | BrowserWindow,
  name: 'navigation' | 'webTabs' | 'console' | WindowName
): void {
  const wc = 'webContents' in target ? target.webContents : target
  if (wc.isDestroyed()) return

  // 清理同 WebContents 上一次挂接的白屏熔断监视器
  activeWatchdogs.get(wc)?.()
  activeWatchdogs.delete(wc)

  const devUrl = devRendererUrl
  // 主进程里漏掉的 Promise 错误会触发接管（稳定性模块），所以加载失败在这里接住
  const failed = (error: unknown): void => {
    if (!isAbortLoadError(error)) console.warn(`[ui] ${name} 加载失败:`, error)
  }
  if (devUrl) {
    void wc.loadURL(`${devUrl}/${name}/index.html`).catch(failed)
    return
  }

  const builtinFile = join(__dirname, `../renderer/${name}/index.html`)
  const hotfixEntry = uiHotfixProvider?.resolveEntry(name) ?? null
  if (!hotfixEntry) {
    void wc.loadFile(builtinFile).catch(failed)
    return
  }

  // 前端热更新加载启用 5 秒白屏熔断看门狗：加载失败、渲染进程崩溃或超时无有效内容即自动拉黑并回落内置版
  const version = hotfixEntry.version
  const provider = uiHotfixProvider
  let settled = false
  let pollTimer: NodeJS.Timeout | undefined

  const cleanup = (): void => {
    if (settled) return
    settled = true
    clearTimeout(deadlineTimer)
    if (pollTimer) clearTimeout(pollTimer)
    pollTimer = undefined
    if (!wc.isDestroyed()) {
      wc.off('did-finish-load', onFinishLoad)
      wc.off('did-fail-load', onFailLoad)
      wc.off('render-process-gone', onRenderGone)
      wc.off('destroyed', cleanup)
    }
    if (activeWatchdogs.get(wc) === cleanup) activeWatchdogs.delete(wc)
  }

  const tripWatchdog = (reason: string): void => {
    if (settled) return
    cleanup()
    console.warn(`[ui-hotfix] ${name} (${version}) 触发白屏熔断：${reason}，立即回落内置界面`)
    try {
      provider?.reportFailure(version, `${name}: ${reason}`)
    } catch {
      // 熔断状态写入失败也不应阻断立即回落内置界面
    }
    if (!wc.isDestroyed()) {
      void wc.loadFile(builtinFile).catch(failed)
    }
  }

  const probeDomHealth = (): void => {
    if (settled || wc.isDestroyed()) return
    void wc.mainFrame
      .executeJavaScript(UI_WATCHDOG_DOM_CHECK, true)
      .then((healthy) => {
        if (settled) return
        if (healthy === true) {
          cleanup()
          try {
            provider?.markHealthy(version)
          } catch {
            // 忽略健康打点失败
          }
          return
        }
        pollTimer = setTimeout(probeDomHealth, UI_WATCHDOG_POLL_MS)
        pollTimer.unref()
      })
      .catch(() => {
        if (settled) return
        pollTimer = setTimeout(probeDomHealth, UI_WATCHDOG_POLL_MS)
        pollTimer.unref()
      })
  }

  const onFinishLoad = (): void => {
    if (settled) return
    if (pollTimer) clearTimeout(pollTimer)
    pollTimer = setTimeout(probeDomHealth, 120)
    pollTimer.unref()
  }

  const onFailLoad = (_event: Electron.Event, code: number, desc: string, _url: string, isMainFrame: boolean): void => {
    if (!isMainFrame || code === -3) return
    tripWatchdog(`页面加载失败 (${code} ${desc})`)
  }

  const onRenderGone = (_event: Electron.Event, details: Electron.RenderProcessGoneDetails): void => {
    tripWatchdog(`渲染进程异常退出 (${details.reason})`)
  }

  const deadlineTimer = setTimeout(() => {
    tripWatchdog(`${Math.round(getUiWatchdogMs() / 1000)} 秒内未渲染有效内容（白屏超时）`)
  }, getUiWatchdogMs())
  deadlineTimer.unref()

  wc.on('did-finish-load', onFinishLoad)
  wc.on('did-fail-load', onFailLoad)
  wc.on('render-process-gone', onRenderGone)
  wc.once('destroyed', cleanup)
  activeWatchdogs.set(wc, cleanup)

  void wc.loadFile(hotfixEntry.file).catch((error: unknown) => {
    if (settled || isAbortLoadError(error)) return
    tripWatchdog(`加载热更新文件失败 (${error instanceof Error ? error.message : String(error)})`)
  })
}

const uiPrefs = { preload: join(__dirname, '../preload/console.js'), contextIsolation: true, sandbox: true }

export interface MainWindow {
  window: BaseWindow
  page: WebContentsView
  console: WebContentsView
  navigation: WebContentsView
  /** 一键开启“后台运行”或切回已打开的浏览页（复用 webTabs 通道，不跳过同场确认） */
  enterBrowse?: () => EnterBrowseResult
  /** 一键关闭当前直播浏览页并返回原百应页（复用 webTabs 通道，不跳过安全护栏） */
  closeBrowse?: () => Promise<EnterBrowseResult>
  /** 读取脱敏的 webTabs 后台运行入口状态 */
  getBrowseState?: () => WebTabsBrowseState
  /** 一键切回原百应工作页（若有遮挡面板先切回 live，再切回 active = 0，不销毁其他业务标签页，也不跳转） */
  showOriginalPage?: () => void
  /** 藏着的原页停止刷新时，试着让它重新画 */
  wakeOriginalPage?: () => void
  /** 一键在内置浏览器打开（或切到）抖音罗盘直播大屏标签，只读不点（支持 shop/talent 切换、后台静默打开或收至后台） */
  openLiveScreen?: (variant?: LiveScreenVariant, options?: OpenLiveScreenInternalOptions) => EnterBrowseResult
  /** 当前是否已打开直播大屏标签 */
  hasLiveScreen?: () => boolean
  /** 本场的场次号（从百应页面自己的请求里旁观到的），打开大屏时带上 */
  setLiveRoom?: (roomId: string | undefined) => void
  getLiveScreenInfo?: () => ScreenTabInfo
  /** 大屏收在后台时用网址锚点切“数据 / 商品”，不点击；切不了返回 false */
  gotoScreenSection?: (section: ScreenSection) => boolean
  /** 是不是直播大屏标签（中转中、跳到登录页的也算），崩溃时用来判断要不要暂停 */
  isScreenPage?: (id: number) => boolean
  /** 应用或回滚纯静态 UI 热更新后重新加载所有界面视图（不触碰百应页面） */
  reloadUi?: () => void
}

interface Rect {
  x: number
  y: number
  width: number
  height: number
}

/** 工作区变化时保持百应原有尺寸。Windows 下完全遮住百应会使滚轮失效，保留一条分隔线供合成器绘制。 */
export function workspaceLayout({ width, height }: Electron.Size, current: Workspace) {
  const bar = Math.min(height, height < 680 ? 52 : 62)
  const body = height - bar
  const dock = Math.min(width, width < 1200 ? 368 : CONSOLE_WIDTH)
  const showConsole = current === 'live' || (current !== 'baiying' && width >= 1320)
  const pageWidth = current === 'baiying' ? width : width - dock
  return {
    navigation: { x: 0, y: 0, width, height: bar },
    page: { x: 0, y: bar, width: pageWidth, height: body },
    console: { x: width - dock, y: bar, width: dock, height: body },
    showConsole,
    workspace: { x: 0, y: bar, width: width - (showConsole ? dock : 0), height: Math.max(0, body - 1) }
  }
}

interface PanelHost {
  open(name: PanelName, section?: ConfigSection): void
  close(name: PanelName): void
  get(name: PanelName): Electron.WebContents | undefined
  state(): PanelState
  all(): Electron.WebContents[]
  navigate(page: Workspace): void
}
let panelHost: PanelHost | undefined

export function createMainWindow(shopId = 'default'): MainWindow {
  const area = screen.getPrimaryDisplay().workArea
  const minimum = (workArea: Rect) => ({
    minWidth: Math.min(960, workArea.width),
    minHeight: Math.min(640, workArea.height)
  })
  const window = new BaseWindow({
    width: Math.min(1560, area.width),
    height: Math.min(940, area.height),
    ...minimum(area),
    title: '无人中控台',
    show: windowMode === 'normal'
  })
  quietShow(window)

  // 调整显示缩放后工作区可能比原窗口还矮。只收回越界部分，不重新排列其他窗口。
  const fitConsole = (_event?: Electron.Event, changed?: Electron.Display): void => {
    if (window.isDestroyed() || window.isMinimized() || window.isMaximized() || window.isFullScreen()) return
    const current = window.getBounds()
    const display = screen.getDisplayMatching(current)
    if (changed && changed.id !== display.id) return
    const work = (changed ?? display).workArea
    const { minWidth, minHeight } = minimum(work)
    window.setMinimumSize(minWidth, minHeight)
    const width = Math.max(minWidth, Math.min(current.width, work.width))
    const height = Math.max(minHeight, Math.min(current.height, work.height))
    const x = Math.max(work.x, Math.min(current.x, work.x + work.width - width))
    const y = Math.max(work.y, Math.min(current.y, work.y + work.height - height))
    if (current.x !== x || current.y !== y || current.width !== width || current.height !== height) {
      window.setBounds({ x, y, width, height })
    }
  }
  screen.on('display-metrics-changed', fitConsole)
  window.on('restore', fitConsole)
  window.once('closed', () => screen.off('display-metrics-changed', fitConsole))

  const pagePrefs: Electron.WebPreferences = {
    // 每个店铺一个独立会话，登录状态互不串用；只保留浏览器自己的登录状态，不接触账号密码
    partition: `persist:shop-${shopId}`,
    preload: join(__dirname, '../preload/page.js'),
    additionalArguments: ['--wzk-web-tabs'],
    contextIsolation: true,
    sandbox: true,
    // 窗口被直播伴侣挡住或最小化时，浏览器内核会把页面当成“后台页面”，定时器降到一分钟才跑一次：
    // 页面上的开播时长、在线人数不再刷新，软件读到的就是旧数据（开播时间会被算错，直播脚本会重复触发）。
    // 中控台页面必须一直按前台的节奏跑。
    backgroundThrottling: false
  }
  const page = new WebContentsView({ webPreferences: pagePrefs })
  const wc = page.webContents
  const navigation = new WebContentsView({ webPreferences: uiPrefs })
  const consoleView = new WebContentsView({ webPreferences: uiPrefs })
  const panels = new Map<PanelName, WebContentsView>()
  const root = window.contentView
  root.addChildView(page)
  root.addChildView(consoleView)
  root.addChildView(navigation)
  navigation.setBackgroundColor(UI_BACKGROUND)
  const customUrl = packaged ? undefined : process.env['WZK_PAGE_URL']
  const pageUrl = customUrl && isAllowedUrl(customUrl) ? customUrl : liveUrl
  const tabs = installWebTabs(
    window,
    page,
    useMock ? pathToFileURL(join(__dirname, '../../mock/zhongkong/index.html')).href : pageUrl,
    useMock,
    { shopScreenPartition: `persist:compass-shop-${shopId}` }
  )
  loadRenderer(tabs.ui, 'webTabs')
  let current: Workspace = 'live'
  let settings: ConfigSection = 'explain'
  const selected = (): PanelName | null => {
    if (current === 'live' || current === 'baiying') return null
    return current === 'media' || current === 'products' ? 'config' : current
  }
  const state = (): PanelState => ({ current, top: selected(), open: [...panels.keys()] })
  const layout = (): void => {
    if (window.isDestroyed()) return
    const placed = workspaceLayout(root.getBounds(), current)
    navigation.setBounds(placed.navigation)
    tabs.layout(placed.page, selected() === null)
    consoleView.setBounds(placed.console)
    consoleView.setVisible(placed.showConsole)
    for (const [name, view] of panels) {
      const active = name === selected()
      if (active) view.setBounds(placed.workspace)
      view.setVisible(active)
    }
  }
  root.on('bounds-changed', layout)
  layout()
  const changed = (): void => {
    layout()
    for (const view of [navigation, consoleView]) {
      if (!view.webContents.isDestroyed()) view.webContents.send(IPC.panelsChanged, state())
    }
  }
  const show = (next: Workspace): void => {
    current = next
    changed()
    const active = selected()
    const target = active ? panels.get(active) : next === 'live' ? consoleView : tabs.current()
    if (windowMode === 'normal' && target?.getVisible()) target.webContents.focus()
  }
  const closePanel = (name: PanelName): void => {
    const view = panels.get(name)
    if (!view || window.isDestroyed()) return
    panels.delete(name)
    root.removeChildView(view)
    if (name === 'config') configSection = configFocus = null
    if (!view.webContents.isDestroyed()) view.webContents.close()
    if (selected() === name) show('live')
    else changed()
  }
  const route = (section: ConfigSection): Workspace => {
    if (section === 'products' || section === 'media') return section
    settings = section
    return 'config'
  }
  const openPanel = (name: PanelName, section?: ConfigSection): void => {
    const existing = panels.get(name)
    const target = name === 'config' ? section ?? settings : undefined
    if (target) {
      // 以页面取走初始目标作为就绪信号，首次加载时连点导航只保留最后一页。
      if (existing && configSection === null) existing.webContents.send(IPC.gotoConfigSection, target)
      else configSection = target
    }
    if (!existing) {
      const view = new WebContentsView({ webPreferences: uiPrefs })
      view.setBackgroundColor(UI_BACKGROUND)
      panels.set(name, view)
      root.addChildView(view)
      view.webContents.once('destroyed', () => {
        if (panels.get(name) === view) closePanel(name)
      })
      loadRenderer(view.webContents, name)
    }
    show(target ? route(target) : name)
  }
  const navigate = (next: Workspace): void => {
    if (next === 'live' || next === 'baiying') show(next)
    else if (next === 'products' || next === 'media') openPanel('config', next)
    else openPanel(next)
  }
  panelHost = {
    open: openPanel, close: closePanel, navigate, state,
    get: (name) => panels.get(name)?.webContents,
    all: () => [...panels.values()].map((v) => v.webContents).filter((w) => !w.isDestroyed())
  }
  ipcMain.handle(IPC.navigate, (event, next: Workspace) => {
    if (event.sender === navigation.webContents && WORKSPACES.includes(next)) navigate(next)
  })
  ipcMain.on(IPC.configSectionChanged, (event, section: ConfigSection) => {
    if (event.sender !== panels.get('config')?.webContents || !CONFIG_SECTIONS.includes(section)) return
    if (selected() === 'config') {
      current = route(section)
      changed()
    }
  })
  loadRenderer(navigation.webContents, 'navigation')
  let quitting = false
  app.on('before-quit', () => { quitting = true })

  // 运营点主窗口的关闭：开播配置里有没保存的修改就先问一句（软件自己退出、重开、装新版时不问）
  const waiting = new Map<number, (message: string | null) => void>()
  let askSeq = 0
  ipcMain.on(IPC.unsavedAnswer, (_e, id: unknown, message: unknown) => {
    const resolve = typeof id === 'number' ? waiting.get(id) : undefined
    if (!resolve) return
    waiting.delete(id as number)
    resolve(typeof message === 'string' && message ? message : null)
  })
  const askUnsaved = (target: Electron.WebContents): Promise<string | null> =>
    new Promise((resolve) => {
      const id = ++askSeq
      waiting.set(id, resolve)
      target.send(IPC.unsavedAsk, id)
      // 界面没回话（还没加载好、卡住了）就不拦
      setTimeout(() => {
        if (waiting.delete(id)) resolve(null)
      }, 800)
    })
  let closeConfirmed = false
  window.on('close', (event) => {
    if (quitting || closeConfirmed) return
    const configPanel = panels.get('config')?.webContents
    if (!configPanel || configPanel.isDestroyed()) return
    event.preventDefault()
    void askUnsaved(configPanel)
      .then(async (message) => {
        if (window.isDestroyed()) return
        if (message) {
          openPanel('config')
          const choice = await dialog.showMessageBox(window, {
            type: 'warning',
            title: '无人中控台',
            message: '开播配置还有没保存的修改',
            detail: message,
            buttons: ['回去保存', '不保存，直接退出'],
            defaultId: 0,
            cancelId: 0,
            noLink: true
          })
          if (choice.response !== 1 || window.isDestroyed()) return
        }
        closeConfirmed = true
        window.close()
      })
      .catch(() => undefined)
  })

  if (isDev) {
    wc.on('did-navigate', (_e, url) => console.log('[page] 打开:', url))
    wc.on('did-finish-load', () => console.log('[page] 加载完成:', wc.getTitle(), '|', wc.getURL()))
    wc.on('did-fail-load', (_e, code, desc, url, isMainFrame) => {
      if (isMainFrame) console.log('[page] 加载失败:', code, desc, url)
    })
  }

  // 加载被中途跳转打断时 loadURL 会报错（没登录时百应会跳到登录页），属于正常情况
  const pageFailed = (error: unknown): void => console.warn('[page] 加载被打断或失败:', error instanceof Error ? error.message : error)
  if (useMock) void wc.loadFile(join(__dirname, '../../mock/zhongkong/index.html')).catch(pageFailed)
  else void wc.loadURL(pageUrl).catch(pageFailed)

  loadRenderer(consoleView.webContents, 'console')
  const enterBrowse = (): EnterBrowseResult => {
    if (selected() !== null) show('live')
    return tabs.enterBrowse()
  }
  const closeBrowse = (): Promise<EnterBrowseResult> => tabs.closeBrowse()
  const showOriginalPage = (): void => {
    if (window.isDestroyed()) return
    if (selected() !== null) show('live')
    tabs.showHome()
  }
  const openLiveScreen = (variant?: LiveScreenVariant, options?: OpenLiveScreenInternalOptions): EnterBrowseResult => {
    if (window.isDestroyed()) return { ok: false, message: '主窗口尚未就绪' }
    if (!options?.background && !options?.hide && selected() !== null) show('live')
    return tabs.openLiveScreen(variant, options)
  }
  const reloadUi = (): void => {
    if (window.isDestroyed()) return
    loadRenderer(navigation.webContents, 'navigation')
    loadRenderer(tabs.ui, 'webTabs')
    loadRenderer(consoleView.webContents, 'console')
    for (const [name, view] of panels) {
      if (view.webContents.isDestroyed()) continue
      if (name === 'config') configSection = settings
      loadRenderer(view.webContents, name)
    }
    for (const [name, win] of extraWindows) {
      if (!win.isDestroyed()) loadRenderer(win, name)
    }
  }
  return { window, page, console: consoleView, navigation, enterBrowse, closeBrowse, getBrowseState: tabs.getBrowseState, showOriginalPage, wakeOriginalPage: tabs.wakeHome, openLiveScreen, hasLiveScreen: tabs.hasLiveScreen, setLiveRoom: tabs.setLiveRoom, getLiveScreenInfo: tabs.getLiveScreenInfo, gotoScreenSection: tabs.gotoScreenSection, isScreenPage: tabs.isScreenPage, reloadUi }
}

export const showLive = (): void => panelHost?.navigate('live')

const extraWindows = new Map<WindowName, BrowserWindow>()

export const configWindowOpen = (): boolean => panelHost?.get('config') !== undefined
export const isRecapPanel = (sender: Electron.WebContents): boolean => panelHost?.get('recap') === sender

export const panelState = (): PanelState => panelHost?.state() ?? { open: [], top: null }

const WINDOW_LOOK = { prompter: { width: 720, height: 900, title: '提词屏' } }

let configSection: ConfigSection | null = null
/** 换到那一页以后要指给运营看哪一格 */
let configFocus: ConfigFocus | null = null
/** 开播配置一加载就来取：该停在哪一页。取完就清 */
export function takeConfigSection(): ConfigSection | null {
  const s = configSection
  configSection = null
  return s
}

export function takeConfigFocus(): ConfigFocus | null {
  const f = configFocus
  configFocus = null
  return f
}

export function openWindow(name: WindowName, section?: ConfigSection, focus?: ConfigFocus): void {
  if (isPanel(name)) {
    if (name === 'config') configFocus = focus ?? null
    panelHost?.open(name, section)
    return
  }
  if (name !== 'prompter') return
  const existing = extraWindows.get(name)
  if (existing && !existing.isDestroyed()) {
    if (windowMode === 'normal') existing.focus()
    return
  }
  const statePath = join(app.getPath('userData'), 'prompter-window.json')
  const saved = loadPrompterWindow(statePath, screen.getAllDisplays().map((d) => d.workArea))
  const win = new BrowserWindow({
    ...WINDOW_LOOK[name],
    ...saved.bounds,
    minWidth: PROMPTER_MIN_SIZE.width,
    minHeight: PROMPTER_MIN_SIZE.height,
    backgroundColor: '#0b0c0f',
    show: windowMode === 'normal',
    webPreferences: uiPrefs
  })
  keepPrompterWindow(win, statePath, saved, windowMode !== 'normal')
  quietShow(win)
  loadRenderer(win, name)
  extraWindows.set(name, win)
  win.on('closed', () => extraWindows.delete(name))
}

/** 关掉一个界面。有没有没保存的修改由界面自己先问，这里不再问 */
export function closeWindow(name: WindowName): void {
  if (isPanel(name)) panelHost?.close(name)
  else {
    const win = extraWindows.get(name)
    if (win && !win.isDestroyed()) win.close()
  }
}

export function allUiWebContents(main: MainWindow): Electron.WebContents[] {
  const extras = [...extraWindows.values()].filter((w) => !w.isDestroyed()).map((w) => w.webContents)
  return [main.navigation.webContents, main.console.webContents, ...(panelHost?.all() ?? []), ...extras]
}
