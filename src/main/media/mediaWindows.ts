/**
 * 两个窗口：
 * - 播放窗口（src/renderer/player）：播视频时显示画面。没在播时的样子由设置决定（黑屏 / 透明 / 隐藏 / 绿幕，见 look.ts），
 *   黑屏时播音频会显示一行“正在播放：xxx”。运营把它摆到直播伴侣能“窗口采集”的地方。位置、大小、置顶都记住。
 *   右键弹出菜单（素材设置、停止播放、置顶、常用尺寸），菜单是系统弹出的独立小窗口，窗口采集一般拍不到它（未在 Windows 的直播伴侣上实测）。
 *   换“没在播时的样子”时，透明和不透明之间要重建窗口（建好后改不了），直接重建，不用重开软件；正在播的会被停掉。
 * - 鼠标：透明模式一直鼠标穿透，隐藏模式播放时也穿透（见 look.ts 的 mouseThrough），绝不挡后面窗口的点击。
 *   要拖动、右键时，在素材设置里点“调整播放窗口”，调好点“锁定”；开始播放或 3 分钟没锁会自动锁回去。
 * - 素材设置窗口（src/renderer/media-config）：临时入口。集成会话把面板挂进开播配置以后，这个窗口可以不用了。
 *
 * 播放窗口用单独的会话分区 persist:media-player：只给它“选输出设备”需要的权限，自动播放不需要点一下；
 * 设备 ID 是按会话分区加盐的，分区要持久，重启后存的设备 ID 才对得上（另外还按设备名兜底）。
 *
 * 开发开关（安装版不认）：WZK_MEDIA_MUTE=1 播放窗口静音（自动化测试用，用户可能正在同一台电脑上直播）。
 */
import { join } from 'node:path'
import { app, BrowserWindow, ipcMain, Menu, screen, session, type IpcMainEvent } from 'electron'
import { windowMode } from '../windows'
import { ADJUST_AUTO_LOCK_MS, SIZE_PRESETS, hiddenModeVisible, mouseThrough, needsRebuild, windowOptionsFor, type PlayerPhase } from './look'
import { DEFAULT_PLAYER_SIZE, MIN_PLAYER_SIZE, loadWindowState, saveWindowState, visibleOn, type PlayerWindowState } from './windowState'
import { MEDIA_IPC, type IdleLook, type OutputDevice, type PlayCommand, type PlayerCommandMessage, type PlayerReport } from './types'

const PARTITION = 'persist:media-player'

function pageSource(name: 'player' | 'media-config'): { url: string } | { file: string } {
  const devUrl = app.isPackaged ? undefined : process.env['ELECTRON_RENDERER_URL']
  return devUrl ? { url: `${devUrl}/${name}/index.html` } : { file: join(__dirname, `../renderer/${name}/index.html`) }
}

function load(win: BrowserWindow, name: 'player' | 'media-config', query: Record<string, string> = {}): void {
  const src = pageSource(name)
  const qs = new URLSearchParams(query).toString()
  const p = 'url' in src ? win.loadURL(qs ? `${src.url}?${qs}` : src.url) : win.loadFile(src.file, { query })
  p.catch((e: unknown) => console.warn(`[media] ${name} 页面加载失败:`, e instanceof Error ? e.message : e))
}

const preload = (): string => join(__dirname, '../preload/player.js')

export interface PlayerWindowOptions {
  /** 窗口位置存哪 */
  statePath: string
  onReport(report: PlayerReport): void
  onClosed(): void
  onOpenChanged(): void
  /** 右键菜单里的“素材设置” */
  openSettings(): void
  /** 右键菜单里的“停止播放” */
  stop(): void
  /** 没在播时的样子（读设置） */
  getLook(): IdleLook
}

export interface PlayerWindow {
  open(show?: boolean): BrowserWindow
  isOpen(): boolean
  play(command: PlayCommand): void
  stop(playId?: string): void
  listOutputs(): Promise<OutputDevice[]>
  /** 设置里的“没在播时的样子”改了：需要的话重建窗口 */
  applyLook(): void
  /** 调整模式：可以拖动、右键；false 锁回去（透明、隐藏模式恢复鼠标穿透） */
  setAdjusting(on: boolean): void
  isAdjusting(): boolean
  /** 现在是不是鼠标穿透（测试、排查用） */
  isMouseThrough(): boolean
  webContents(): Electron.WebContents | undefined
  destroy(): void
}

export function createPlayerWindow(options: PlayerWindowOptions): PlayerWindow {
  let win: BrowserWindow | null = null
  let ready = false
  let queue: PlayerCommandMessage[] = []
  let state: PlayerWindowState = loadWindowState(options.statePath)
  let reqSeq = 0
  const pendingOutputs = new Map<number, (d: OutputDevice[]) => void>()
  const mute = !app.isPackaged && process.env['WZK_MEDIA_MUTE'] === '1'
  /** 当前窗口是按哪种样子建的 */
  let builtLook: IdleLook = options.getLook()
  /** 播放窗口里现在在放什么（hidden 模式决定显示 / 隐藏） */
  let phase: PlayerPhase = 'idle'
  let currentPlayId: string | undefined
  /** hidden 模式下运营点了“打开播放窗口”：显示到下一次播完 */
  let forcedVisible = false
  /** 调整模式（可以拖动、右键） */
  let adjusting = false
  let adjustTimer: ReturnType<typeof setTimeout> | undefined
  /** 最近一次设给窗口的鼠标穿透状态 */
  let through = false

  /** 按样子和状态设鼠标穿透。窗口一建好（显示之前）就调一次，之后状态一变就调 */
  const applyMouse = (): void => {
    if (!win || win.isDestroyed()) return
    through = mouseThrough(options.getLook(), { phase, forced: forcedVisible, adjusting })
    if (through) win.setIgnoreMouseEvents(true, { forward: true })
    else win.setIgnoreMouseEvents(false)
  }
  const setAdjusting = (on: boolean): void => {
    if (adjustTimer) clearTimeout(adjustTimer)
    adjustTimer = undefined
    adjusting = on
    if (on) adjustTimer = setTimeout(() => setAdjusting(false), ADJUST_AUTO_LOCK_MS)
    if (win && !win.isDestroyed()) {
      send({ type: 'adjust', on })
      // 隐藏模式下调整时要显示出来；锁回去时按播放状态藏起来
      if (options.getLook() === 'hidden') forcedVisible = on
      syncVisibility()
      if (on && !win.isVisible() && windowMode !== 'hidden') win.showInactive()
    }
    applyMouse()
    options.onOpenChanged()
  }

  /** hidden 模式：按现在在放什么显示或藏起窗口。显示一律 showInactive，不抢焦点 */
  const syncVisibility = (): void => {
    applyMouse()
    if (!win || win.isDestroyed() || windowMode === 'hidden') return
    const want = hiddenModeVisible(options.getLook(), phase, forcedVisible)
    if (want === undefined) return
    if (want && !win.isVisible()) win.showInactive()
    else if (!want && win.isVisible()) win.hide()
  }
  const toIdle = (): void => {
    phase = 'idle'
    currentPlayId = undefined
    forcedVisible = false
    syncVisibility()
  }

  const fromWin = (e: IpcMainEvent): boolean => !!win && !win.isDestroyed() && e.sender === win.webContents

  const send = (msg: PlayerCommandMessage): void => {
    if (win && !win.isDestroyed() && ready) win.webContents.send(MEDIA_IPC.playerCommand, msg)
    else queue.push(msg)
  }

  const onReady = (e: IpcMainEvent): void => {
    if (!fromWin(e)) return
    ready = true
    const q = queue
    queue = []
    for (const m of q) win?.webContents.send(MEDIA_IPC.playerCommand, m)
  }
  const onReport = (e: IpcMainEvent, report: PlayerReport): void => {
    if (!fromWin(e) || !report || typeof report !== 'object') return
    if (report.playId === currentPlayId) {
      // 视频真的开始放了（第一帧已经有了）才把藏着的窗口显示出来，免得先露出一下黑底
      if (report.type === 'started') syncVisibility()
      else if (report.type === 'ended' || report.type === 'error') toIdle()
    }
    options.onReport(report)
  }
  const onOutputs = (e: IpcMainEvent, reqId: number, devices: OutputDevice[]): void => {
    if (!fromWin(e)) return
    pendingOutputs.get(reqId)?.(Array.isArray(devices) ? devices.filter((d) => d && typeof d.deviceId === 'string' && typeof d.label === 'string') : [])
    pendingOutputs.delete(reqId)
  }
  const onMenu = (e: IpcMainEvent): void => {
    if (!fromWin(e) || !win) return
    const w = win
    Menu.buildFromTemplate([
      ...(adjusting ? [{ label: '调好了，锁定（鼠标穿透）', click: () => setAdjusting(false) }, { type: 'separator' as const }] : []),
      { label: '素材设置…', click: () => options.openSettings() },
      { label: '停止播放', click: () => options.stop() },
      { type: 'separator' },
      {
        label: '窗口置顶',
        type: 'checkbox',
        checked: w.isAlwaysOnTop(),
        click: (item) => {
          w.setAlwaysOnTop(item.checked)
          state = { ...state, alwaysOnTop: item.checked }
          saveWindowState(options.statePath, state)
        }
      },
      { type: 'separator' },
      ...SIZE_PRESETS.map((p) => ({ label: `大小：${p.label}`, click: () => w.setContentSize(p.width, p.height) }))
    ]).popup({ window: w })
  }
  ipcMain.on(MEDIA_IPC.playerReady, onReady)
  ipcMain.on(MEDIA_IPC.playerReport, onReport)
  ipcMain.on(MEDIA_IPC.playerOutputs, onOutputs)
  ipcMain.on(MEDIA_IPC.playerContextMenu, onMenu)

  const setupSession = (): void => {
    const ses = session.fromPartition(PARTITION)
    // 只给输出设备相关的权限：列出设备名要 media 的“检查”通过，但不许真的打开麦克风、摄像头
    ses.setPermissionRequestHandler((_wc, permission, callback) => callback(permission === 'speaker-selection'))
    ses.setPermissionCheckHandler((_wc, permission) => permission === 'media' || permission === 'speaker-selection')
  }

  const open = (show = true): BrowserWindow => {
    if (win && !win.isDestroyed()) {
      if (show && windowMode !== 'hidden') {
        if (options.getLook() === 'hidden') forcedVisible = true
        applyMouse()
        win.showInactive()
      }
      return win
    }
    setupSession()
    const workAreas = screen.getAllDisplays().map((d) => d.workArea)
    const bounds = state.bounds && visibleOn(state.bounds, workAreas) ? state.bounds : undefined
    ready = false
    builtLook = options.getLook()
    const look = windowOptionsFor(builtLook)
    const w = new BrowserWindow({
      ...(bounds ?? DEFAULT_PLAYER_SIZE),
      minWidth: MIN_PLAYER_SIZE.width,
      minHeight: MIN_PLAYER_SIZE.height,
      title: '素材播放',
      ...look,
      autoHideMenuBar: true,
      alwaysOnTop: state.alwaysOnTop,
      show: false,
      webPreferences: {
        partition: PARTITION,
        preload: preload(),
        contextIsolation: true,
        sandbox: true,
        autoplayPolicy: 'no-user-gesture-required',
        // 被直播伴侣挡住、最小化时照样按时播放和报“播完”
        backgroundThrottling: false
      }
    })
    win = w
    adjusting = false
    // 显示之前就把鼠标穿透设好：透明窗口一出现就不能挡点击
    applyMouse()
    w.setMenuBarVisibility(false)
    if (mute) w.webContents.setAudioMuted(true)
    // 标题固定为“素材播放”，直播伴侣按窗口标题找它
    w.on('page-title-updated', (e) => e.preventDefault())
    const remember = (): void => {
      if (w.isDestroyed() || w.isMinimized() || w.isMaximized() || w.isFullScreen()) return
      state = { ...state, bounds: w.getBounds() }
      saveWindowState(options.statePath, state)
    }
    let t: ReturnType<typeof setTimeout> | undefined
    const rememberSoon = (): void => {
      if (t) clearTimeout(t)
      t = setTimeout(remember, 500)
    }
    w.on('move', rememberSoon)
    w.on('resize', rememberSoon)
    w.on('close', remember)
    w.on('closed', () => {
      if (t) clearTimeout(t)
      if (win === w) {
        win = null
        ready = false
        phase = 'idle'
        currentPlayId = undefined
        forcedVisible = false
        adjusting = false
        if (adjustTimer) clearTimeout(adjustTimer)
        adjustTimer = undefined
        // 窗口关了，排着的指令作废（控制器会把正在播的记成“窗口被关掉”）
        queue = []
        for (const [, resolve] of pendingOutputs) resolve([])
        pendingOutputs.clear()
      }
      options.onClosed()
      options.onOpenChanged()
    })
    w.webContents.on('render-process-gone', () => {
      if (!w.isDestroyed()) w.destroy()
    })
    // 播放窗口不许跳到别的网址、不许开新窗口
    w.webContents.on('will-navigate', (e) => e.preventDefault())
    w.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
    // 地址里带上样子：页面第一次画就是对的，透明窗口不会先黑一下
    load(w, 'player', { look: builtLook })
    // 页面准备好后第一件事是告诉它样子（排在队首）
    queue.unshift({ type: 'look', look: builtLook })
    if (show && windowMode !== 'hidden') {
      if (builtLook === 'hidden') forcedVisible = true
      applyMouse()
      w.showInactive()
    }
    options.onOpenChanged()
    return w
  }

  return {
    open,
    isOpen: () => !!win && !win.isDestroyed(),
    play(command) {
      // hidden 模式下开窗口先不显示，等视频开始放了再显示
      if (!win || win.isDestroyed()) open(options.getLook() !== 'hidden')
      // 开始播放就锁回去：调整时的虚线边框不能进直播画面
      if (adjusting) setAdjusting(false)
      phase = command.kind === 'video' ? 'video' : 'audio'
      currentPlayId = command.playId
      // hidden 模式下运营点“打开播放窗口”显示出来的，开始播就交给播放状态管
      forcedVisible = false
      applyMouse()
      if (phase === 'audio') syncVisibility()
      send({ type: 'play', command })
    },
    stop(playId) {
      if (!playId || playId === currentPlayId) toIdle()
      // 停止不需要开窗口；窗口没准备好时把排着的播放指令一起扔掉
      if (!win || win.isDestroyed()) return
      if (!ready) {
        queue = queue.filter((m) => m.type !== 'play')
        return
      }
      win.webContents.send(MEDIA_IPC.playerCommand, { type: 'stop', ...(playId ? { playId } : {}) } satisfies PlayerCommandMessage)
    },
    listOutputs() {
      open(false)
      const reqId = ++reqSeq
      return new Promise<OutputDevice[]>((resolve) => {
        pendingOutputs.set(reqId, resolve)
        send({ type: 'listOutputs', reqId })
        setTimeout(() => {
          if (pendingOutputs.delete(reqId)) resolve([])
        }, 5000)
      })
    },
    applyLook() {
      const look = options.getLook()
      if (!win || win.isDestroyed()) {
        builtLook = look
        return
      }
      if (needsRebuild(builtLook, look)) {
        // 重建后除了“隐藏”都要显示出来（直播伴侣要采它），不管原来的窗口这会儿是不是藏着
        win.destroy()
        open(look !== 'hidden')
        return
      }
      builtLook = look
      // 只给不透明窗口换底色（黑 ↔ 绿）。透明窗口不调 setBackgroundColor：Windows 上可能把它变成不透明
      const bg = windowOptionsFor(look)
      if (!bg.transparent) win.setBackgroundColor(bg.backgroundColor)
      send({ type: 'look', look })
      applyMouse()
      if (look === 'hidden') syncVisibility()
      else if (!win.isVisible() && windowMode !== 'hidden') win.showInactive()
    },
    setAdjusting,
    isAdjusting: () => adjusting,
    isMouseThrough: () => through,
    webContents: () => (win && !win.isDestroyed() ? win.webContents : undefined),
    destroy() {
      if (adjustTimer) clearTimeout(adjustTimer)
      ipcMain.removeListener(MEDIA_IPC.playerReady, onReady)
      ipcMain.removeListener(MEDIA_IPC.playerReport, onReport)
      ipcMain.removeListener(MEDIA_IPC.playerOutputs, onOutputs)
      ipcMain.removeListener(MEDIA_IPC.playerContextMenu, onMenu)
      if (win && !win.isDestroyed()) win.destroy()
      win = null
    }
  }
}

/** 素材设置窗口（临时入口） */
export function createSettingsWindowOpener(): { open(): BrowserWindow; destroy(): void } {
  let win: BrowserWindow | null = null
  return {
    open() {
      if (win && !win.isDestroyed()) {
        if (windowMode === 'normal') win.focus()
        return win
      }
      const w = new BrowserWindow({
        width: 1000,
        height: 760,
        title: '语音播素材',
        show: windowMode === 'normal',
        autoHideMenuBar: true,
        webPreferences: { preload: preload(), contextIsolation: true, sandbox: true }
      })
      if (windowMode === 'inactive') w.showInactive()
      win = w
      w.webContents.on('will-navigate', (e) => e.preventDefault())
      w.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
      w.on('closed', () => {
        if (win === w) win = null
      })
      load(w, 'media-config')
      return w
    },
    destroy() {
      if (win && !win.isDestroyed()) win.destroy()
      win = null
    }
  }
}
