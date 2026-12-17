/**
 * 窗口布局：
 * - 主窗口左侧：内置浏览器（百应中控台 / 抖店后台），运营可以直接在里面手动操作
 * - 主窗口右侧：播中控制台（F5）
 * - 提词屏、配置页：各自一个独立窗口
 */
import { join } from 'node:path'
import { app, BaseWindow, BrowserWindow, WebContentsView, screen, shell } from 'electron'
import { IPC, type ConfigSection, type WindowName } from '@shared/ipc'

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

function loadRenderer(target: { loadURL(url: string): Promise<void>; loadFile(path: string): Promise<void> }, name: 'console' | WindowName): void {
  const devUrl = devRendererUrl
  // 主进程里漏掉的 Promise 错误会触发接管（稳定性模块），所以加载失败在这里接住
  const failed = (error: unknown): void => console.warn(`[ui] ${name} 加载失败:`, error)
  if (devUrl) void target.loadURL(`${devUrl}/${name}/index.html`).catch(failed)
  else void target.loadFile(join(__dirname, `../renderer/${name}/index.html`)).catch(failed)
}

const uiPrefs = { preload: join(__dirname, '../preload/console.js'), contextIsolation: true, sandbox: true }

/**
 * 百应页面放在独立窗口里时的控制（后台操作页第 0 步，见 docs/后台操作页-验证报告.md 的做法 E）。
 * 收到后台 = 窗口照常“显示着”，但完全透明、不拦鼠标、不抢焦点、不进任务栏：页面照常渲染，软件照常读和点。
 * 调出 = 变回普通窗口。窗口大小在两种状态下不变，所以页面不会重新排版。
 */
export interface PageWindowControl {
  isSummoned(): boolean
  /** 调出到屏幕上给运营看和操作 */
  summon(): void
  /** 收到后台 */
  dismiss(): void
  onChange(listener: (summoned: boolean) => void): void
  /** 把两个窗口摆回屏幕里（缩放比例大、屏幕小的时候可能有一部分在屏幕外） */
  ensureOnScreen(): void
}

export interface MainWindow {
  window: BaseWindow
  /** 内置浏览器：百应中控台 / 抖店后台（嵌在主窗口里，或在独立窗口里） */
  page: { webContents: Electron.WebContents }
  /** 播中控制台 */
  console: WebContentsView
  /** 百应页面在独立窗口里时才有 */
  pageWindow?: PageWindowControl
}

export interface MainWindowOptions {
  /** 试验（默认 false）：百应页面放进独立窗口，可以收到后台 */
  separatePage?: boolean
}

const PAGE_WINDOW_SIZE = { width: 1500, height: 900 }

export interface Rect {
  x: number
  y: number
  width: number
  height: number
}

/**
 * 把百应页面窗口和控制台窗口摆进屏幕的可用区域：能并排就并排居中；
 * 放不下时两个窗口各自缩到不超过屏幕，百应页面靠左、控制台贴右边（会盖住百应页面的右侧一部分）。
 * 任何情况下两个窗口都整个在屏幕里。
 */
export function placeSideBySide(area: Rect, page: Rect, consoleWin: Rect): { page: Rect; console: Rect } {
  const cw = Math.min(consoleWin.width, area.width)
  const ch = Math.min(consoleWin.height, area.height)
  const pw = Math.min(page.width, area.width)
  const ph = Math.min(page.height, area.height)
  const total = pw + cw
  const left = total <= area.width ? area.x + Math.floor((area.width - total) / 2) : area.x
  const top = (h: number): number => area.y + Math.floor((area.height - h) / 2)
  return {
    page: { x: left, y: top(ph), width: pw, height: ph },
    console: { x: total <= area.width ? left + pw : area.x + area.width - cw, y: top(ch), width: cw, height: ch }
  }
}

export function createMainWindow(shopId = 'default', options: MainWindowOptions = {}): MainWindow {
  const separate = options.separatePage === true
  const area = screen.getPrimaryDisplay().workArea
  const minimum = (workArea: Rect) => ({
    minWidth: Math.min(separate ? 380 : 1100, workArea.width),
    minHeight: Math.min(640, workArea.height)
  })
  const window = new BaseWindow({
    width: Math.min(separate ? 460 : 1560, area.width),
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
  const consoleView = new WebContentsView({ webPreferences: uiPrefs })
  let wc: Electron.WebContents
  let pageWindow: PageWindowControl | undefined

  if (!separate) {
    const page = new WebContentsView({ webPreferences: pagePrefs })
    window.contentView.addChildView(page)
    window.contentView.addChildView(consoleView)
    const layout = (): void => {
      const { width, height } = window.contentView.getBounds()
      const pageWidth = Math.max(width - CONSOLE_WIDTH, 0)
      page.setBounds({ x: 0, y: 0, width: pageWidth, height })
      consoleView.setBounds({ x: pageWidth, y: 0, width: width - pageWidth, height })
    }
    window.contentView.on('bounds-changed', layout)
    layout()
    wc = page.webContents
  } else {
    // 独立控制台占满原生内容区，让 Electron 在启动和缩放时直接确定视口大小。
    window.setContentView(consoleView)

    // 百应页面：独立窗口。启动时是调出状态（看得见，和以前一样能直接操作）
    const pageWin = new BrowserWindow({ ...PAGE_WINDOW_SIZE, title: '百应中控台', show: windowMode === 'normal', webPreferences: pagePrefs })
    quietShow(pageWin)
    wc = pageWin.webContents
    // 两个窗口并排：百应页面在左，控制台在右；都必须整个在屏幕里
    // （显示缩放 125% / 150% 时屏幕放不下 1500 + 460，就让控制台贴着屏幕右边、盖在百应页面上面一点）
    const arrange = (): void => {
      try {
        if (pageWin.isDestroyed() || window.isDestroyed()) return
        const area = screen.getPrimaryDisplay().workArea
        const placed = placeSideBySide(area, pageWin.getBounds(), window.getBounds())
        pageWin.setBounds(placed.page)
        window.setBounds(placed.console)
      } catch {
        // 摆不了就算了，用系统给的位置
      }
    }
    arrange()
    let summoned = true
    let quitting = false
    const listeners = new Set<(summoned: boolean) => void>()
    const apply = (next: boolean): void => {
      if (pageWin.isDestroyed()) return
      if (next) {
        pageWin.setOpacity(1)
        pageWin.setIgnoreMouseEvents(false)
        pageWin.setSkipTaskbar(false)
        pageWin.setFocusable(true)
        if (windowMode === 'normal') {
          if (pageWin.isMinimized()) pageWin.restore()
          pageWin.show()
        }
      } else {
        // 最小化的窗口不渲染：先恢复，再变透明
        if (pageWin.isMinimized()) pageWin.restore()
        pageWin.setOpacity(0)
        pageWin.setIgnoreMouseEvents(true)
        pageWin.setSkipTaskbar(true)
        pageWin.setFocusable(false)
        if (windowMode !== 'hidden') pageWin.showInactive()
        pageWin.blur()
      }
      if (summoned !== next) {
        summoned = next
        listeners.forEach((l) => l(summoned))
      }
    }
    // 运营点窗口的关闭：不关页面（关了软件就读不到、点不了），改成收到后台
    pageWin.on('close', (event) => {
      if (quitting) return
      event.preventDefault()
      apply(false)
    })
    // 最小化的窗口不渲染，软件会滚不动列表：收到后台的状态下不让它停在最小化
    pageWin.on('minimize', () => {
      if (!summoned) pageWin.restore()
    })
    app.on('before-quit', () => {
      quitting = true
    })
    window.on('closed', () => {
      quitting = true
      if (!pageWin.isDestroyed()) pageWin.destroy()
    })
    pageWindow = {
      isSummoned: () => summoned,
      summon: () => apply(true),
      dismiss: () => apply(false),
      onChange: (l) => void listeners.add(l),
      ensureOnScreen: () => {
        arrange()
        if (summoned && windowMode === 'normal' && !pageWin.isDestroyed()) pageWin.show()
      }
    }
  }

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
  return pageWindow ? { window, page: { webContents: wc }, console: consoleView, pageWindow } : { window, page: { webContents: wc }, console: consoleView }
}

const extraWindows = new Map<WindowName, BrowserWindow>()

export const configWindowOpen = () => extraWindows.has('config')

const WINDOW_LOOK: Record<WindowName, { width: number; height: number; title: string }> = {
  config: { width: 1100, height: 800, title: '开播配置' },
  prompter: { width: 720, height: 900, title: '提词屏' },
  recap: { width: 960, height: 860, title: '下播复盘' },
  feedback: { width: 820, height: 860, title: '反馈' }
}

let configSection: ConfigSection | null = null
/** 开播配置一加载就来取：该停在哪一页。取完就清 */
export function takeConfigSection(): ConfigSection | null {
  const s = configSection
  configSection = null
  return s
}

export function openWindow(name: WindowName, section?: ConfigSection): BrowserWindow {
  const existing = extraWindows.get(name)
  if (name === 'config' && section) {
    // 界面还没加载好时由它自己来取；已经加载好的推过去
    if (existing && !existing.isDestroyed() && !existing.webContents.isLoading()) existing.webContents.send(IPC.gotoConfigSection, section)
    else configSection = section
  }
  if (existing && !existing.isDestroyed()) {
    if (windowMode === 'normal') existing.focus()
    return existing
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
  return win
}

export function allUiWebContents(main: MainWindow): Electron.WebContents[] {
  const extras = [...extraWindows.values()].filter((w) => !w.isDestroyed()).map((w) => w.webContents)
  return [main.console.webContents, ...extras]
}
