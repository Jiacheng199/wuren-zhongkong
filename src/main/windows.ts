/** 主窗口由常驻导航、百应、播中控制台及保留编辑状态的业务页组成。提词屏单独输出。 */
import { join } from 'node:path'
import { app, BaseWindow, BrowserWindow, WebContentsView, dialog, ipcMain, screen, shell } from 'electron'
import { IPC, CONFIG_SECTIONS, WORKSPACES, type Workspace, type ConfigSection, type PanelName, type PanelState, type WindowName } from '@shared/ipc'

const CONSOLE_WIDTH = 420
const DEFAULT_PAGE_URL = 'https://buyin.jinritemai.com/dashboard/live/control'
/**
 * 内置浏览器只允许打开巨量百应、抖店和抖音登录的网址，其他链接交给系统默认浏览器。
 * douyinec.com 是抖音电商官网：没登录时百应会跳到这里，登录入口也在这里。
 */
const ALLOWED_HOST_SUFFIXES = ['jinritemai.com', 'douyin.com', 'douyinec.com']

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
  try {
    const url = new URL(raw)
    if (url.protocol === 'file:') return useMock
    if (url.protocol !== 'https:') return false
    return ALLOWED_HOST_SUFFIXES.some((s) => url.hostname === s || url.hostname.endsWith(`.${s}`))
  } catch {
    return false
  }
}

const isPanel = (name: WindowName): name is PanelName => name === 'config' || name === 'recap' || name === 'feedback'
const UI_BACKGROUND = '#14161a'

function loadRenderer(target: { loadURL(url: string): Promise<void>; loadFile(path: string): Promise<void> }, name: 'navigation' | 'console' | WindowName): void {
  const devUrl = devRendererUrl
  // 主进程里漏掉的 Promise 错误会触发接管（稳定性模块），所以加载失败在这里接住
  const failed = (error: unknown): void => console.warn(`[ui] ${name} 加载失败:`, error)
  if (devUrl) void target.loadURL(`${devUrl}/${name}/index.html`).catch(failed)
  else void target.loadFile(join(__dirname, `../renderer/${name}/index.html`)).catch(failed)
}

const uiPrefs = { preload: join(__dirname, '../preload/console.js'), contextIsolation: true, sandbox: true }

export interface MainWindow {
  window: BaseWindow
  page: { webContents: Electron.WebContents }
  console: WebContentsView
  navigation: WebContentsView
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
    page.setBounds(placed.page)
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
    if (windowMode === 'normal') (active ? panels.get(active) : next === 'live' ? consoleView : page)?.webContents.focus()
  }
  const closePanel = (name: PanelName): void => {
    const view = panels.get(name)
    if (!view || window.isDestroyed()) return
    panels.delete(name)
    root.removeChildView(view)
    if (name === 'config') configSection = null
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

  const guard = (event: Electron.Event, url: string): void => {
    if (isAllowedUrl(url)) return
    event.preventDefault()
    console.log('[page] 拦下并交给系统浏览器:', url)
    void shell.openExternal(url).catch(() => undefined)
  }
  wc.on('will-navigate', guard)
  wc.on('will-redirect', guard)
  wc.setWindowOpenHandler(({ url }) => {
    // 中控台里“新标签页打开”的链接：允许的就在本页打开，其余交给系统浏览器
    if (isAllowedUrl(url)) void wc.loadURL(url).catch(() => undefined)
    else void shell.openExternal(url).catch(() => undefined)
    return { action: 'deny' }
  })
  if (isDev) {
    wc.on('did-navigate', (_e, url) => console.log('[page] 打开:', url))
    wc.on('did-finish-load', () => console.log('[page] 加载完成:', wc.getTitle(), '|', wc.getURL()))
    wc.on('did-fail-load', (_e, code, desc, url, isMainFrame) => {
      if (isMainFrame) console.log('[page] 加载失败:', code, desc, url)
    })
  }

  // 换网址只在开发版里认，而且必须在白名单里
  const customUrl = packaged ? undefined : process.env['WZK_PAGE_URL']
  const pageUrl = customUrl && isAllowedUrl(customUrl) ? customUrl : DEFAULT_PAGE_URL
  // 加载被中途跳转打断时 loadURL 会报错（没登录时百应会跳到登录页），属于正常情况
  const pageFailed = (error: unknown): void => console.warn('[page] 加载被打断或失败:', error instanceof Error ? error.message : error)
  if (useMock) void wc.loadFile(join(__dirname, '../../mock/zhongkong/index.html')).catch(pageFailed)
  else void wc.loadURL(pageUrl).catch(pageFailed)

  loadRenderer(consoleView.webContents, 'console')
  return { window, page: { webContents: wc }, console: consoleView, navigation }
}

export const showLive = (): void => panelHost?.navigate('live')

const extraWindows = new Map<WindowName, BrowserWindow>()

export const configWindowOpen = (): boolean => panelHost?.get('config') !== undefined
export const isRecapPanel = (sender: Electron.WebContents): boolean => panelHost?.get('recap') === sender

export const panelState = (): PanelState => panelHost?.state() ?? { open: [], top: null }

const WINDOW_LOOK = { prompter: { width: 720, height: 900, title: '提词屏' } }

let configSection: ConfigSection | null = null
/** 开播配置一加载就来取：该停在哪一页。取完就清 */
export function takeConfigSection(): ConfigSection | null {
  const s = configSection
  configSection = null
  return s
}

export function openWindow(name: WindowName, section?: ConfigSection): void {
  if (isPanel(name)) {
    panelHost?.open(name, section)
    return
  }
  if (name !== 'prompter') return
  const existing = extraWindows.get(name)
  if (existing && !existing.isDestroyed()) {
    if (windowMode === 'normal') existing.focus()
    return
  }
  const win = new BrowserWindow({
    ...WINDOW_LOOK[name],
    show: windowMode === 'normal',
    webPreferences: uiPrefs
  })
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
