/**
 * 窗口布局：
 * - 主窗口左侧：内置浏览器（百应中控台 / 抖店后台），运营可以直接在里面手动操作
 * - 主窗口右侧：播中控制台（F5）
 * - 开播配置、下播复盘、反馈：在主窗口里打开，贴着控制台左边（CLAUDE.md 第 31 条），不另开窗口
 * - 提词屏：独立窗口，要拖到主播面前的显示器上
 */
import { join } from 'node:path'
import { app, BaseWindow, BrowserWindow, View, WebContentsView, dialog, ipcMain, screen, shell } from 'electron'
import { IPC, type ConfigSection, type PanelName, type PanelState, type WindowName } from '@shared/ipc'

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

/** 在主窗口里打开的面板，和各自想要的宽度 */
const PANEL_WIDTH: Record<PanelName, number> = { config: 1100, recap: 960, feedback: 820 }
const isPanel = (name: WindowName): name is PanelName => name in PANEL_WIDTH
/**
 * 面板盖在百应页面上时，页面左边至少留这么宽不盖。
 * Windows 上页面被整个盖住时基本不再画（docs/后台操作页-验证报告.md 的 A-under），软件就滚不动商品列表。
 */
export const PAGE_STRIP = 72
/** 百应页面在独立窗口里时，控制台窗口为放面板往左加宽这么多；窄于 MIN 就不再给百应页面窗口留边 */
const WIDE_PANEL_WIDTH = 1000
const MIN_PANEL_WIDTH = 480
const UI_BACKGROUND = '#14161a'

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

/**
 * 百应页面嵌在主窗口里时三块的位置：百应页面在左、控制台在右，大小都不因为面板变。
 * 面板贴着控制台左边、盖在百应页面靠右的部分上面，左边留 PAGE_STRIP。
 */
export function layoutEmbedded(content: { width: number; height: number }, panelWant?: number): { page: Rect; console: Rect; panel?: Rect } {
  const { width, height } = content
  const pageWidth = Math.max(width - CONSOLE_WIDTH, 0)
  const page = { x: 0, y: 0, width: pageWidth, height }
  const consoleRect = { x: pageWidth, y: 0, width: width - pageWidth, height }
  if (panelWant === undefined) return { page, console: consoleRect }
  const w = Math.max(Math.min(panelWant, pageWidth - PAGE_STRIP), 0)
  return { page, console: consoleRect, panel: { x: pageWidth - w, y: 0, width: w, height } }
}

/**
 * 百应页面在独立窗口里时，控制台窗口为了放面板要变成多大、放在哪：往左加宽，控制台留在右边原地。
 * 左边放不下就整个往右挪；不盖住百应页面窗口左边的 PAGE_STRIP，除非那样面板就窄得没法用。
 * 返回的宽度减去原来的宽度就是面板的宽度。
 */
export function expandForPanel(area: Rect, win: Rect, want: number, pageWin?: Rect): Rect {
  const areaRight = area.x + area.width
  const leftLimit = pageWin ? Math.max(area.x, Math.min(pageWin.x + PAGE_STRIP, areaRight)) : area.x
  let right = Math.min(win.x + win.width, areaRight)
  const need = leftLimit + win.width + want
  if (right < need) right = Math.min(areaRight, need)
  let grow = Math.min(want, right - win.width - leftLimit)
  if (grow < MIN_PANEL_WIDTH) {
    right = areaRight
    grow = Math.max(0, Math.min(want, right - win.width - area.x))
  }
  return { x: right - win.width - grow, y: win.y, width: win.width + grow, height: win.height }
}

interface PanelHost {
  open(name: PanelName): Electron.WebContents
  close(name: PanelName): void
  get(name: PanelName): Electron.WebContents | undefined
  state(): PanelState
  all(): Electron.WebContents[]
}
let panelHost: PanelHost | undefined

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
  /** 百应页面在独立窗口里时的那个窗口 */
  let pageWinRef: BrowserWindow | undefined
  let quitting = false
  app.on('before-quit', () => {
    quitting = true
  })

  // 面板：按打开的先后排，最后一个显示在最上面，其余的留着（写了一半的不丢）只是不显示
  const panels = new Map<PanelName, WebContentsView>()
  const topPanel = (): PanelName | null => [...panels.keys()].at(-1) ?? null
  const panelState = (): PanelState => ({ open: [...panels.keys()], top: topPanel() })
  /** 百应页面在独立窗口里、有面板开着时：主窗口的内容换成这个容器（面板在左、控制台在右） */
  let wide: { container: View; consoleWidth: number; outerWidth: number; resized: boolean } | undefined
  let relayout = (): void => undefined

  if (!separate) {
    const page = new WebContentsView({ webPreferences: pagePrefs })
    window.contentView.addChildView(page)
    window.contentView.addChildView(consoleView)
    relayout = (): void => {
      if (window.isDestroyed()) return
      const top = topPanel()
      const placed = layoutEmbedded(window.contentView.getBounds(), top ? PANEL_WIDTH[top] : undefined)
      page.setBounds(placed.page)
      consoleView.setBounds(placed.console)
      for (const [name, view] of panels) {
        view.setVisible(name === top)
        if (name === top && placed.panel) view.setBounds(placed.panel)
      }
    }
    window.contentView.on('bounds-changed', relayout)
    relayout()
    wc = page.webContents
  } else {
    // 独立控制台占满原生内容区，让 Electron 在启动和缩放时直接确定视口大小。
    window.setContentView(consoleView)

    // 百应页面：独立窗口。启动时是调出状态（看得见，和以前一样能直接操作）
    const pageWin = new BrowserWindow({ ...PAGE_WINDOW_SIZE, title: '百应中控台', show: windowMode === 'normal', webPreferences: pagePrefs })
    pageWinRef = pageWin
    quietShow(pageWin)
    relayout = (): void => {
      if (window.isDestroyed() || !wide) return
      const { width, height } = wide.container.getBounds()
      const consoleWidth = Math.min(wide.consoleWidth, width)
      const top = topPanel()
      consoleView.setBounds({ x: width - consoleWidth, y: 0, width: consoleWidth, height })
      for (const [name, view] of panels) {
        view.setVisible(name === top)
        if (name === top) view.setBounds({ x: 0, y: 0, width: width - consoleWidth, height })
      }
    }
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

  /** 独立控制台窗口：往左加宽，内容换成“面板 + 控制台”的容器 */
  const enterWide = (): void => {
    const outer = window.getBounds()
    const container = new View()
    const fixed = window.isMaximized() || window.isFullScreen()
    wide = { container, consoleWidth: fixed ? Math.min(window.getContentBounds().width, 460) : window.getContentBounds().width, outerWidth: outer.width, resized: !fixed }
    window.setContentView(container)
    container.addChildView(consoleView)
    container.on('bounds-changed', relayout)
    if (!fixed) {
      const area = screen.getDisplayMatching(outer).workArea
      const pageBounds = pageWinRef && !pageWinRef.isDestroyed() ? pageWinRef.getBounds() : undefined
      window.setBounds(expandForPanel(area, outer, WIDE_PANEL_WIDTH, pageBounds))
    }
  }
  /** 面板都关了：内容换回只有控制台，窗口收回原来的宽度，右边不动 */
  const leaveWide = (): void => {
    if (!wide) return
    const { container, outerWidth, resized } = wide
    wide = undefined
    container.off('bounds-changed', relayout)
    container.removeChildView(consoleView)
    window.setContentView(consoleView)
    if (resized && !window.isMaximized() && !window.isFullScreen()) {
      const cur = window.getBounds()
      window.setBounds({ x: cur.x + cur.width - outerWidth, y: cur.y, width: outerWidth, height: cur.height })
    }
  }
  const panelsChanged = (): void => {
    relayout()
    if (!consoleView.webContents.isDestroyed()) consoleView.webContents.send(IPC.panelsChanged, panelState())
  }
  const closePanel = (name: PanelName): void => {
    const view = panels.get(name)
    if (!view || window.isDestroyed()) return
    panels.delete(name)
    ;(wide ? wide.container : window.contentView).removeChildView(view)
    if (!view.webContents.isDestroyed()) view.webContents.close()
    if (separate && panels.size === 0) leaveWide()
    panelsChanged()
    if (windowMode === 'normal') {
      const top = topPanel()
      ;(top ? panels.get(top)! : consoleView).webContents.focus()
    }
  }
  const openPanel = (name: PanelName): Electron.WebContents => {
    let view = panels.get(name)
    if (view) {
      // 已经开着：提到最上面
      panels.delete(name)
      panels.set(name, view)
    } else {
      if (separate && panels.size === 0) enterWide()
      const created = new WebContentsView({ webPreferences: uiPrefs })
      view = created
      created.setBackgroundColor(UI_BACKGROUND)
      panels.set(name, created)
      ;(wide ? wide.container : window.contentView).addChildView(created)
      loadRenderer(created.webContents, name)
      // 界面自己没了（渲染进程崩了）：按关掉处理，免得留一块空白盖着百应页面
      created.webContents.once('destroyed', () => {
        if (panels.get(name) === created) closePanel(name)
      })
    }
    panelsChanged()
    if (windowMode === 'normal') view.webContents.focus()
    return view.webContents
  }
  panelHost = {
    open: openPanel,
    close: closePanel,
    get: (name) => panels.get(name)?.webContents,
    state: panelState,
    all: () => [...panels.values()].map((v) => v.webContents).filter((w) => !w.isDestroyed())
  }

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
  return pageWindow ? { window, page: { webContents: wc }, console: consoleView, pageWindow } : { window, page: { webContents: wc }, console: consoleView }
}

/** 独立窗口：现在只有提词屏 */
const extraWindows = new Map<WindowName, BrowserWindow>()

export const configWindowOpen = (): boolean => panelHost?.get('config') !== undefined

export const panelState = (): PanelState => panelHost?.state() ?? { open: [], top: null }

const WINDOW_LOOK = { prompter: { width: 720, height: 900, title: '提词屏' } }

let configSection: ConfigSection | null = null
/** 开播配置一加载就来取：该停在哪一页。取完就清 */
export function takeConfigSection(): ConfigSection | null {
  const s = configSection
  configSection = null
  return s
}

/** 打开一个界面：开播配置、复盘、反馈在主窗口里打开（已经开着就提到最上面）；提词屏是独立窗口 */
export function openWindow(name: WindowName, section?: ConfigSection): void {
  if (isPanel(name)) {
    if (!panelHost) return
    if (name === 'config' && section) {
      // 界面还没加载好时由它自己来取；已经加载好的推过去
      const existing = panelHost.get('config')
      if (existing && !existing.isDestroyed() && !existing.isLoading()) existing.send(IPC.gotoConfigSection, section)
      else configSection = section
    }
    panelHost.open(name)
    return
  }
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
  return [main.console.webContents, ...(panelHost?.all() ?? []), ...extras]
}
