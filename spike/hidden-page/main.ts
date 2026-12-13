/**
 * “后台操作页”验证：主进程。只打开本仓库里的假页面（spike/hidden-page/pages/probe.html、mock/zhongkong/index.html），
 * 所有网络请求一律拦掉；用单独的临时用户数据目录（WZK_SPIKE_USERDATA，必须是 run.mjs 建的 wzk-spike-* 临时目录）。
 * 不碰用户的登录状态，不打开任何真实网站。
 *
 * 由 spike/hidden-page/run.mjs 构建并启动，不要直接跑。结果写到 WZK_SPIKE_OUT（JSON）。
 *
 * 几组实验（WZK_SPIKE_SUITES 逗号分隔，默认全跑）：
 *   clicks    问题 1：几种“看不见的页面”做法 × 主窗口几种状态：页面还在不在正常跑、200 次点击成功率和耗时、滚轮、键盘、自己滚动找行
 *   viewport  问题 2：超高视口能开多高、虚拟列表是不是全画出来、坐标对不对、内存
 *   cost      问题 3：两份页面并存的内存和 CPU、对用户看得见的页面的影响
 *   faults    问题 4：后台页崩溃、卡死、加载失败、跳走、登录失效、被弹窗挡住怎么发现
 *   executor  问题 5：现有的页面桥 + 执行器（src/main/executor）原样接到后台页上，讲解、滚动找行、回复评论能不能用
 */
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { performance } from 'node:perf_hooks'
import { app, BaseWindow, BrowserWindow, screen, session, WebContentsView, type Session, type WebContents } from 'electron'
import type { ActionKind, ActionRecord } from '@shared/types'
import { BAIYING_RULES, createExecutor, createPageBridge, MOCK_RULES, type PageBridgeEx } from '../../src/main/executor'

// 假中控台的“贴近真实结构”（variant=real）用真实页面的规则读、假页面的网址规则认页面，和现有冒烟测试一样
const REAL_RULES = { ...BAIYING_RULES, urlPatterns: MOCK_RULES.urlPatterns }

const ROOT = process.env['WZK_SPIKE_ROOT'] ?? ''
const OUT = process.env['WZK_SPIKE_OUT'] ?? ''
const USER_DATA = process.env['WZK_SPIKE_USERDATA'] ?? ''
const SUITES = new Set((process.env['WZK_SPIKE_SUITES'] || 'clicks,viewport,toggle,cost,faults,executor').split(',').map((s) => s.trim()))
const CLICKS = Math.max(1, Number(process.env['WZK_SPIKE_CLICKS']) || 200)
const START_HIDDEN = process.env['WZK_SPIKE_START_HIDDEN'] === '1'
const ONLY_MODES = (process.env['WZK_SPIKE_MODES'] || '').split(',').filter(Boolean)
const ONLY_STATES = (process.env['WZK_SPIKE_STATES'] || '').split(',').filter(Boolean)
const SCALE = process.env['WZK_SPIKE_SCALE']
/** watch 组：一共看多少分钟（人在中间锁屏 / 让显示器休眠） */
const WATCH_MINUTES = Math.max(1, Number(process.env['WZK_SPIKE_MINUTES']) || 6)
const TALL = Math.max(1000, Number(process.env['WZK_SPIKE_TALL']) || 6000)
const VIEWPORT_HEIGHTS = (process.env['WZK_SPIKE_HEIGHTS'] || '6000,12000,16384,24000,32768,45000').split(',').map(Number).filter((n) => n > 0)
if (SCALE) app.commandLine.appendSwitch('force-device-scale-factor', SCALE)

const PROBE = join(ROOT, 'spike', 'hidden-page', 'pages', 'probe.html')
const MOCK = join(ROOT, 'mock', 'zhongkong', 'index.html')
const PRELOAD = join(__dirname, '..', 'preload', 'page.js')
const PARTITION = 'persist:shop-spike'

// ---------- 安全 ----------
if (!ROOT || !OUT || !/wzk-spike-/.test(USER_DATA)) {
  console.error('[spike] 缺少 WZK_SPIKE_ROOT / WZK_SPIKE_OUT，或 WZK_SPIKE_USERDATA 不是 run.mjs 建的临时目录，拒绝启动')
  app.exit(3)
} else {
  app.setPath('userData', USER_DATA)
  app.setPath('sessionData', USER_DATA)
}
const blocked: string[] = []
const allowedUrl = (url: string): boolean => url.startsWith('file:') || url.startsWith('data:') || url.startsWith('devtools:') || url.startsWith('blob:')
function guard(ses: Session): void {
  ses.webRequest.onBeforeRequest((details, callback) => {
    const ok = allowedUrl(details.url)
    if (!ok) blocked.push(details.url)
    callback({ cancel: !ok })
  })
}
app.on('session-created', guard)
app.on('web-contents-created', (_e, wc) => {
  wc.on('will-navigate', (event, url) => {
    if (!allowedUrl(url)) event.preventDefault()
  })
  wc.setWindowOpenHandler(() => ({ action: 'deny' }))
})
// 各组实验之间会把窗口全关掉再重开，不能因此退出
app.on('window-all-closed', () => undefined)
// macOS：不在程序坞出现、不抢前台（用户可能正开着自己的软件）
app.dock?.hide()

// ---------- 小工具 ----------
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))
const now = (): number => performance.now()
const round = (n: number, d = 1): number => Math.round(n * 10 ** d) / 10 ** d
function withTimeout<T>(p: Promise<T>, ms: number, what: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(`超时 ${ms}ms：${what}`)), ms)
    p.then(
      (v) => {
        clearTimeout(t)
        resolve(v)
      },
      (e: unknown) => {
        clearTimeout(t)
        reject(e instanceof Error ? e : new Error(String(e)))
      }
    )
  })
}
const js = <T>(wc: WebContents, code: string, ms = 4000): Promise<T> => withTimeout(wc.executeJavaScript(code) as Promise<T>, ms, code.slice(0, 60))
function pct(values: number[], p: number): number {
  if (!values.length) return NaN
  const s = [...values].sort((a, b) => a - b)
  return round(s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))]!, 1)
}
function errText(e: unknown): string {
  return e instanceof Error ? e.message : String(e)
}
function log(...args: unknown[]): void {
  console.log('[spike]', ...args)
}

// ---------- 看不见的页面：几种做法 ----------
type ModeId = 'A-offwin' | 'A-under' | 'A-setVisibleFalse' | 'B-hiddenWindow' | 'B2-hiddenWindow-noPaint' | 'C-offscreen' | 'C2-offscreen-5fps' | 'D-hiddenBaseWindow' | 'D2-hiddenBaseWindow-kick' | 'E-transparentWindow'
const ALL_MODES: ModeId[] = ['A-offwin', 'A-under', 'A-setVisibleFalse', 'B-hiddenWindow', 'B2-hiddenWindow-noPaint', 'C-offscreen', 'C2-offscreen-5fps', 'D-hiddenBaseWindow', 'D2-hiddenBaseWindow-kick', 'E-transparentWindow']
const MODE_NOTES: Record<ModeId, string> = {
  'A-offwin': 'WebContentsView 加在主窗口里，放在窗口可见区域右边之外',
  'A-under': 'WebContentsView 加在主窗口最底层，被用户看的页面完全盖住',
  'A-setVisibleFalse': 'WebContentsView 加在主窗口里，setVisible(false)',
  'B-hiddenWindow': '单独的 BrowserWindow，show:false（paintWhenInitiallyHidden 默认 true）',
  'B2-hiddenWindow-noPaint': '单独的 BrowserWindow，show:false，paintWhenInitiallyHidden:false',
  'C-offscreen': '离屏渲染 offscreen:true，默认 60 帧',
  'C2-offscreen-5fps': '离屏渲染 offscreen:true，setFrameRate(5)',
  'D-hiddenBaseWindow': '单独的 BaseWindow（show:false，400×300）里放一个超大的 WebContentsView',
  'D2-hiddenBaseWindow-kick': '同 D，建好后再调一次 webContents.setBackgroundThrottling(false)（Electron 源码里这会让隐藏的页面按 kHiddenButPainting 出帧）',
  'E-transparentWindow': '显示出来但完全透明、不拦鼠标、不抢焦点、不进任务栏的 BrowserWindow（现有冒烟测试滚动那组的做法）'
}

interface MainWin {
  window: BaseWindow
  user: WebContentsView
  cover: BrowserWindow
}

interface Target {
  mode: ModeId
  wc: WebContents
  info(): Record<string, unknown>
  dispose(): void
  paints: () => number
}

function webPrefs(withPreload: boolean, extra: Electron.WebPreferences = {}): Electron.WebPreferences {
  return { partition: PARTITION, contextIsolation: true, sandbox: true, backgroundThrottling: false, ...(withPreload ? { preload: PRELOAD } : {}), ...extra }
}

function createTarget(mode: ModeId, main: MainWin, size: { width: number; height: number }, withPreload = false): Target {
  const { width, height } = size
  let paints = 0
  const content = main.window.getContentBounds()
  switch (mode) {
    case 'A-offwin':
    case 'A-under':
    case 'A-setVisibleFalse': {
      const view = new WebContentsView({ webPreferences: webPrefs(withPreload) })
      if (mode === 'A-under') {
        main.window.contentView.addChildView(view, 0)
        view.setBounds({ x: 0, y: 0, width, height })
      } else {
        main.window.contentView.addChildView(view)
        view.setBounds({ x: content.width + 20, y: 0, width, height })
        if (mode === 'A-setVisibleFalse') view.setVisible(false)
      }
      return {
        mode,
        wc: view.webContents,
        paints: () => paints,
        info: () => ({ bounds: view.getBounds(), visible: view.getVisible() }),
        dispose: () => {
          main.window.contentView.removeChildView(view)
          view.webContents.close()
        }
      }
    }
    case 'B-hiddenWindow':
    case 'B2-hiddenWindow-noPaint':
    case 'C-offscreen':
    case 'C2-offscreen-5fps':
    case 'E-transparentWindow': {
      const offscreen = mode.startsWith('C')
      const transparent = mode === 'E-transparentWindow'
      const win = new BrowserWindow({
        show: false,
        width,
        height,
        useContentSize: true,
        enableLargerThanScreen: true,
        ...(mode === 'B2-hiddenWindow-noPaint' ? { paintWhenInitiallyHidden: false } : {}),
        ...(transparent ? { focusable: false, skipTaskbar: true, frame: false, x: 0, y: 0 } : {}),
        webPreferences: webPrefs(withPreload, offscreen ? { offscreen: true } : {})
      })
      if (offscreen) {
        win.webContents.on('paint', () => void paints++)
        if (mode === 'C2-offscreen-5fps') win.webContents.setFrameRate(5)
      }
      if (transparent) {
        win.setOpacity(0)
        win.setIgnoreMouseEvents(true)
        win.showInactive()
      }
      return {
        mode,
        wc: win.webContents,
        paints: () => paints,
        info: () => ({ windowVisible: win.isVisible(), contentSize: win.getContentSize(), offscreen: win.webContents.isOffscreen(), frameRate: offscreen ? win.webContents.getFrameRate() : undefined }),
        dispose: () => win.destroy()
      }
    }
    case 'D-hiddenBaseWindow':
    case 'D2-hiddenBaseWindow-kick': {
      const win = new BaseWindow({ show: false, width: 400, height: 300 })
      const view = new WebContentsView({ webPreferences: webPrefs(withPreload) })
      win.contentView.addChildView(view)
      view.setBounds({ x: 0, y: 0, width, height })
      if (mode === 'D2-hiddenBaseWindow-kick') view.webContents.setBackgroundThrottling(false)
      return {
        mode,
        wc: view.webContents,
        paints: () => paints,
        info: () => ({ windowVisible: win.isVisible(), bounds: view.getBounds() }),
        dispose: () => {
          view.webContents.close()
          win.destroy()
        }
      }
    }
  }
}

// ---------- 主窗口和它的几种状态 ----------
type StateId = 'fg' | 'covered' | 'minimized' | 'hidden' | 'neverShown'
const STATE_NOTES: Record<StateId, string> = {
  fg: '主窗口在屏幕上、没被挡（showInactive，不抢焦点）',
  covered: '主窗口被另一个不透明窗口完全挡住',
  minimized: '主窗口最小化',
  hidden: '主窗口 hide()',
  neverShown: '主窗口从启动起就没显示过（WZK_WINDOW=hidden 那种）'
}

function createMain(userUrl: { file: string; search: string }, withPreload = false): MainWin {
  const area = screen.getPrimaryDisplay().workArea
  const width = 900
  const height = 600
  const x = area.x + area.width - width - 20
  const y = area.y + area.height - height - 20
  const window = new BaseWindow({ width, height, x, y, show: false, title: '验证：主窗口' })
  const user = new WebContentsView({ webPreferences: webPrefs(withPreload) })
  window.contentView.addChildView(user)
  const layout = (): void => {
    const b = window.getContentBounds()
    user.setBounds({ x: 0, y: 0, width: b.width, height: b.height })
  }
  layout()
  window.on('resize', layout)
  void user.webContents.loadFile(userUrl.file, { search: userUrl.search }).catch(() => undefined)
  const cover = new BrowserWindow({ show: false, width: width + 40, height: height + 80, x: x - 20, y: y - 40, frame: false, focusable: false, skipTaskbar: true, backgroundColor: '#333333', webPreferences: { partition: 'spike-cover' } })
  void cover.loadURL('data:text/html,<body style="background:%23333"></body>').catch(() => undefined)
  return { window, user, cover }
}

async function applyState(main: MainWin, state: StateId): Promise<Record<string, unknown>> {
  const w = main.window
  if (state === 'neverShown') {
    // 什么都不做
  } else if (state === 'fg') {
    main.cover.hide()
    if (w.isMinimized()) w.restore()
    w.showInactive()
  } else if (state === 'covered') {
    if (w.isMinimized()) w.restore()
    w.showInactive()
    const b = w.getBounds()
    main.cover.setBounds({ x: b.x - 20, y: b.y - 40, width: b.width + 40, height: b.height + 80 })
    main.cover.setAlwaysOnTop(true)
    main.cover.showInactive()
    main.cover.moveTop()
  } else if (state === 'minimized') {
    main.cover.hide()
    w.showInactive()
    await sleep(300)
    w.minimize()
  } else if (state === 'hidden') {
    main.cover.hide()
    // restore() 在 macOS 上有动画：紧接着 hide() 会被动画结束时的“显示”盖掉，所以先等它恢复完
    if (w.isMinimized()) {
      w.restore()
      await sleep(1200)
    }
    w.hide()
    await sleep(500)
    if (w.isVisible()) w.hide()
  }
  // 系统和 Chromium 判断“被挡住 / 最小化”有延迟（Windows 的遮挡检测大约 1 秒内）
  await sleep(2500)
  return { visible: w.isVisible(), minimized: w.isMinimized(), coverVisible: main.cover.isVisible() }
}

// ---------- 读页面状态 ----------
interface Health {
  ok: boolean
  error?: string
  intervalPerSec?: number
  rafPerSec?: number
  ioPerSec?: number
  paintsPerSec?: number
  env?: Record<string, unknown>
}
async function health(wc: WebContents, ms = 1500, paints?: () => number): Promise<Health> {
  try {
    const a = await js<Record<string, number>>(wc, '__probe.snapshotCounters()')
    const p0 = paints?.() ?? 0
    await sleep(ms)
    const b = await js<Record<string, number>>(wc, '__probe.snapshotCounters()')
    const p1 = paints?.() ?? 0
    const dt = Math.max(1, b['t']! - a['t']!) / 1000
    const env = await js<Record<string, unknown>>(wc, '__probe.env()')
    return {
      ok: true,
      intervalPerSec: round((b['interval']! - a['interval']!) / dt),
      rafPerSec: round((b['raf']! - a['raf']!) / dt),
      ioPerSec: round((b['io']! - a['io']!) / dt),
      ...(paints ? { paintsPerSec: round((p1 - p0) / dt) } : {}),
      env
    }
  } catch (e) {
    return { ok: false, error: errText(e) }
  }
}

function sendClick(wc: WebContents, cssX: number, cssY: number): void {
  const zoom = wc.getZoomFactor() || 1
  const x = Math.round(cssX * zoom)
  const y = Math.round(cssY * zoom)
  wc.sendInputEvent({ type: 'mouseMove', x, y })
  wc.sendInputEvent({ type: 'mouseDown', x, y, button: 'left', clickCount: 1 })
  wc.sendInputEvent({ type: 'mouseUp', x, y, button: 'left', clickCount: 1 })
}
function sendWheel(wc: WebContents, cssX: number, cssY: number, deltaYCss: number): void {
  const zoom = wc.getZoomFactor() || 1
  wc.sendInputEvent({ type: 'mouseWheel', x: Math.round(cssX * zoom), y: Math.round(cssY * zoom), deltaX: 0, deltaY: -Math.round(deltaYCss * zoom), canScroll: true, hasPreciseScrollingDeltas: true })
}

interface ClickRun {
  attempts: number
  ok: number
  notTrusted: number
  wrongTarget: number
  offBy: number
  timeouts: number
  maxCoordErrPx: number
  latencyMs: { p50: number; p95: number; max: number }
  totalMs: number
  firstError?: string
}
/** 连续点 n 次：每次随机挑一个能点到的“讲解”按钮，按坐标发鼠标事件，等页面记下这次点击 */
async function clickRun(wc: WebContents, n: number, pick?: number[]): Promise<ClickRun> {
  const run: ClickRun = { attempts: 0, ok: 0, notTrusted: 0, wrongTarget: 0, offBy: 0, timeouts: 0, maxCoordErrPx: 0, latencyMs: { p50: NaN, p95: NaN, max: NaN }, totalMs: 0 }
  const lat: number[] = []
  const t0 = now()
  let candidates: number[]
  try {
    candidates = pick ?? (await js<{ idx: number }[]>(wc, '__probe.clickableRects()')).map((r) => r.idx)
  } catch (e) {
    run.firstError = errText(e)
    return run
  }
  if (!candidates.length) {
    run.firstError = '页面上没有能点到的按钮'
    return run
  }
  for (let i = 0; i < n; i++) {
    run.attempts++
    const idx = candidates[Math.floor(Math.random() * candidates.length)]!
    try {
      const r = await js<{ x: number; y: number; w: number; h: number } | null>(wc, `__probe.rectOf(${idx})`)
      if (!r) throw new Error(`${idx} 号按钮不在页面上`)
      const before = await js<number>(wc, '__probe.clicks.length')
      const cx = r.x + r.w / 2
      const cy = r.y + r.h / 2
      const sent = now()
      sendClick(wc, cx, cy)
      let got: { idx: number; isTrusted: boolean; x: number; y: number } | undefined
      while (now() - sent < 1500) {
        const len = await js<number>(wc, '__probe.clicks.length')
        if (len > before) {
          got = await js(wc, '__probe.clicks[__probe.clicks.length - 1]')
          break
        }
        await sleep(2)
      }
      if (!got) {
        run.timeouts++
        run.firstError ??= `${idx} 号：1.5 秒内页面没收到点击`
        continue
      }
      lat.push(now() - sent)
      const err = Math.max(Math.abs(got.x - cx), Math.abs(got.y - cy))
      run.maxCoordErrPx = Math.max(run.maxCoordErrPx, round(err, 2))
      if (!got.isTrusted) run.notTrusted++
      else if (got.idx !== idx) run.wrongTarget++
      else if (err > 1.5) run.offBy++
      else run.ok++
    } catch (e) {
      run.firstError ??= errText(e)
    }
  }
  run.totalMs = round(now() - t0, 0)
  run.latencyMs = { p50: pct(lat, 50), p95: pct(lat, 95), max: lat.length ? round(Math.max(...lat), 1) : NaN }
  return run
}

/** 滚轮：往一个小滚动框上发一次滚轮，看它滚没滚、页面有没有收到 scroll 事件；再看页面自己改 scrollTop 时 scroll 事件来不来 */
async function wheelTest(wc: WebContents): Promise<Record<string, unknown>> {
  try {
    await js(wc, '__probe.resetWheelBox()')
    await sleep(200)
    const r = await js<{ x: number; y: number; w: number; h: number }>(wc, '__probe.wheelBoxRect()')
    sendWheel(wc, r.x + r.w / 2, r.y + r.h / 2, 300)
    await sleep(700)
    const after = await js<{ scrollTop: number }>(wc, '__probe.wheelBoxRect()')
    const wheelEvents = await js<number>(wc, '__probe.counters.wheelBoxScroll')
    await js(wc, '__probe.resetWheelBox()')
    await sleep(100)
    const before2 = await js<number>(wc, '__probe.counters.wheelBoxScroll')
    await js(wc, '__probe.scriptScrollWheelBox(500)')
    await sleep(500)
    const scriptEvents = (await js<number>(wc, '__probe.counters.wheelBoxScroll')) - before2
    await js(wc, '__probe.resetWheelBox()')
    return { wheelScrolledPx: after.scrollTop, wheelScrollEvents: wheelEvents, scriptScrollEvents: scriptEvents }
  } catch (e) {
    return { error: errText(e) }
  }
}

/** 键盘：点输入框、insertText 送一段中文、按回车，看页面收到的是不是真实输入 */
async function keyboardTest(wc: WebContents): Promise<Record<string, unknown>> {
  try {
    const r = await js<{ x: number; y: number; w: number; h: number }>(wc, '__probe.kbRect()')
    sendClick(wc, r.x + r.w / 2, r.y + r.h / 2)
    await sleep(150)
    const focused = (await js<{ focused: boolean }>(wc, '__probe.kbRect()')).focused
    const text = `测试abc${Math.floor(Math.random() * 1000)}`
    await wc.insertText(text)
    await sleep(150)
    const value = (await js<{ value: string }>(wc, '__probe.kbRect()')).value
    wc.sendInputEvent({ type: 'keyDown', keyCode: 'Enter' })
    wc.sendInputEvent({ type: 'char', keyCode: '\r' })
    wc.sendInputEvent({ type: 'keyUp', keyCode: 'Enter' })
    await sleep(300)
    const sends = await js<{ text: string; isTrusted: boolean }[]>(wc, '__probe.sends')
    const last = sends[sends.length - 1]
    const inputTrusted = await js<boolean>(wc, '__probe.keys.filter((k) => k.type === "input").every((k) => k.isTrusted)')
    return { focused, typedOk: value === text, enterSent: last?.text === text, enterTrusted: last?.isTrusted ?? false, inputTrusted }
  } catch (e) {
    return { error: errText(e) }
  }
}

/** 后台页自己滚动找行：固定高的虚拟列表里，从顶上滚到第 target 行、点它 */
async function seekTest(wc: WebContents, target = 150): Promise<Record<string, unknown>> {
  const t0 = now()
  try {
    await js(wc, '__probe.resetSeek()')
    await sleep(300)
    let steps = 0
    let stuck = 0
    for (; steps < 60; steps++) {
      const rect = await js<{ x: number; y: number; w: number; h: number } | null>(wc, `__probe.seekRect(${target})`)
      if (rect) {
        const before = await js<number>(wc, '__probe.seekClicks.length')
        sendClick(wc, rect.x + rect.w / 2, rect.y + rect.h / 2)
        const sent = now()
        while (now() - sent < 1500) {
          const clicks = await js<{ idx: number; isTrusted: boolean }[]>(wc, '__probe.seekClicks')
          if (clicks.length > before) {
            const c = clicks[clicks.length - 1]!
            return { ok: c.idx === target && c.isTrusted, steps, ms: round(now() - t0, 0) }
          }
          await sleep(5)
        }
        return { ok: false, steps, ms: round(now() - t0, 0), why: '找到了，但点击 1.5 秒内没被收到' }
      }
      const env = await js<{ scrollTop: number; x: number; y: number; w: number; h: number; clientHeight: number; rowH: number; to: number }>(wc, '__probe.seekEnv()')
      sendWheel(wc, env.x + env.w / 2, env.y + env.h / 2, env.clientHeight - env.rowH)
      // 等页面把新的行画出来，而且滚动停稳（Windows 上滚轮带平滑滚动动画，没停稳就读会一路滚过头）
      let moved = false
      const sent = now()
      let last = env.scrollTop
      let stableSince = now()
      while (now() - sent < 1500) {
        await sleep(30)
        const e2 = await js<{ scrollTop: number; to: number }>(wc, '__probe.seekEnv()')
        if (e2.scrollTop !== last) {
          last = e2.scrollTop
          stableSince = now()
        }
        if (e2.scrollTop !== env.scrollTop && e2.to !== env.to && now() - stableSince >= 150) {
          moved = true
          break
        }
      }
      if (!moved) {
        stuck++
        if (stuck >= 3) {
          const e3 = await js<{ scrollTop: number; to: number; scroll: number }>(wc, '__probe.seekEnv()')
          return { ok: false, steps, ms: round(now() - t0, 0), why: `滚轮没有反应（scrollTop=${e3.scrollTop}，画到 ${e3.to} 行，scroll 事件 ${e3.scroll} 次）` }
        }
      }
    }
    return { ok: false, steps, ms: round(now() - t0, 0), why: '60 步还没找到' }
  } catch (e) {
    return { ok: false, ms: round(now() - t0, 0), why: errText(e) }
  }
}

async function loadAndWait(wc: WebContents, file: string, search: string, ready: string, ms = 8000): Promise<void> {
  await withTimeout(wc.loadFile(file, { search }), ms, `加载 ${search}`)
  const t0 = now()
  while (now() - t0 < ms) {
    if (await js<boolean>(wc, ready, 2000).catch(() => false)) return
    await sleep(50)
  }
  throw new Error(`页面 ${ms}ms 内没准备好：${search}`)
}

function procMetrics(): Map<number, Electron.ProcessMetric> {
  return new Map(app.getAppMetrics().map((m) => [m.pid, m]))
}
const mb = (kb: number | undefined): number => round((kb ?? 0) / 1024, 0)

const modes = (list: ModeId[]): ModeId[] => list.filter((m) => !ONLY_MODES.length || ONLY_MODES.includes(m))
const states = (list: StateId[]): StateId[] => list.filter((s) => !ONLY_STATES.length || ONLY_STATES.includes(s))

// ---------- 问题 1：几种做法 × 几种状态 ----------
async function suiteClicks(): Promise<unknown> {
  const main = createMain({ file: PROBE, search: '?vl=none&n=10&role=user' })
  const results: unknown[] = []
  const stateList = START_HIDDEN ? states(['neverShown']) : states(['fg', 'covered', 'minimized', 'hidden'])
  if (!START_HIDDEN) await applyState(main, 'fg')
  const targets = new Map<ModeId, Target>()
  for (const mode of modes(ALL_MODES)) {
    const t = createTarget(mode, main, { width: 1400, height: TALL })
    try {
      await loadAndWait(t.wc, PROBE, `?vl=container&n=50&rowH=96&top=120`, '!!window.__probe')
      if (mode === 'D2-hiddenBaseWindow-kick') t.wc.setBackgroundThrottling(false)
    } catch (e) {
      log(mode, '加载失败', errText(e))
    }
    targets.set(mode, t)
  }
  await sleep(1500)
  for (const state of stateList) {
    const win = await applyState(main, state)
    log('状态', state, JSON.stringify(win))
    const userHealth = await health(main.user.webContents)
    for (const [mode, t] of targets) {
      const h = await health(t.wc, 1500, t.paints)
      const clicks = await clickRun(t.wc, CLICKS)
      const wheel = await wheelTest(t.wc)
      const keyboard = await keyboardTest(t.wc)
      const seek = await seekTest(t.wc)
      const r = { state, mode, window: win, target: t.info(), health: h, clicks, wheel, keyboard, seek }
      log(state, mode, `点击 ${clicks.ok}/${clicks.attempts}`, `rAF ${h.rafPerSec}/s`, `vis=${String(h.env?.['visibilityState'])}`, `滚动找行 ${String(seek['ok'])}`, clicks.firstError ?? '')
      results.push(r)
    }
    results.push({ state, user: true, window: win, health: userHealth })
  }
  for (const t of targets.values()) t.dispose()
  main.cover.destroy()
  main.window.destroy()
  return { states: stateList.map((s) => ({ id: s, note: STATE_NOTES[s] })), modes: [...targets.keys()].map((m) => ({ id: m, note: MODE_NOTES[m] })), clicksPerRun: CLICKS, tallViewport: { width: 1400, height: TALL }, results }
}

// ---------- 问题 2：超高视口 ----------
async function suiteViewport(): Promise<unknown> {
  const main = createMain({ file: PROBE, search: '?vl=none&n=10&role=user' })
  if (!START_HIDDEN) await applyState(main, 'fg')
  const results: unknown[] = []
  for (const mode of modes(['B-hiddenWindow', 'D-hiddenBaseWindow', 'A-offwin', 'C2-offscreen-5fps'])) {
    for (const height of VIEWPORT_HEIGHTS) {
      const t = createTarget(mode, main, { width: 1400, height })
      const row: Record<string, unknown> = { mode, requested: { width: 1400, height } }
      try {
        // 200 个商品，每行 208（真实中控台窄窗口时的行高），列表区域高 = 视口高 - 140
        await loadAndWait(t.wc, PROBE, `?vl=container&n=200&rowH=208&top=120`, '!!window.__probe', 15000)
        await sleep(800)
        const env = await js<Record<string, unknown>>(t.wc, '__probe.env()')
        row['env'] = env
        const clickable = (await js<{ idx: number }[]>(t.wc, '__probe.clickableRects()')).map((r) => r.idx)
        const pick = [1, 50, 100, 150, 200].filter((i) => clickable.includes(i))
        row['clicks'] = pick.length ? await clickRun(t.wc, 10, pick) : { attempts: 0, ok: 0, firstError: '1/50/100/150/200 号都点不到' }
        row['farthestClickable'] = clickable.length ? Math.max(...clickable) : 0
        await sleep(300)
        const m = procMetrics()
        const pid = t.wc.getOSProcessId()
        const gpu = [...m.values()].find((x) => x.type === 'GPU')
        row['memMB'] = { renderer: mb(m.get(pid)?.memory.workingSetSize), rendererPrivate: mb(m.get(pid)?.memory.privateBytes), gpu: mb(gpu?.memory.workingSetSize) }
        row['target'] = t.info()
        row['paints'] = t.paints()
      } catch (e) {
        row['error'] = errText(e)
      }
      log('视口', mode, height, JSON.stringify({ env: row['env'] ? { ih: (row['env'] as Record<string, unknown>)['innerHeight'], clickable: (row['env'] as Record<string, unknown>)['clickable'] } : undefined, err: row['error'] }))
      results.push(row)
      t.dispose()
      await sleep(300)
    }
  }
  // 几种虚拟列表的写法在超高视口下画不画全
  const styles: unknown[] = []
  for (const mode of modes(['B-hiddenWindow', 'D-hiddenBaseWindow'])) {
    for (const height of [6000, 45000]) {
      for (const vl of ['container', 'window', 'io', 'fixed']) {
        for (const [n, rowH] of [
          [50, 96],
          [200, 208]
        ] as const) {
          const t = createTarget(mode, main, { width: 1400, height })
          const row: Record<string, unknown> = { mode, height, vl, n, rowH }
          try {
            await loadAndWait(t.wc, PROBE, `?vl=${vl}&n=${n}&rowH=${rowH}&top=120`, '!!window.__probe', 15000)
            await sleep(600)
            const env = await js<Record<string, unknown>>(t.wc, '__probe.env()')
            row['rendered'] = env['rendered']
            row['clickable'] = env['clickable']
            row['innerHeight'] = env['innerHeight']
            row['allClickable'] = env['clickable'] === n
          } catch (e) {
            row['error'] = errText(e)
          }
          styles.push(row)
          t.dispose()
        }
      }
    }
  }
  // 坐标：页面缩放（运营按了 Ctrl+加号）时，按“CSS 坐标 × 缩放”发点击
  const zoom: unknown[] = []
  for (const mode of modes(['B-hiddenWindow', 'D-hiddenBaseWindow', 'C2-offscreen-5fps'])) {
    for (const z of [1, 1.25, 1.5, 0.8]) {
      const t = createTarget(mode, main, { width: 1400, height: TALL })
      try {
        await loadAndWait(t.wc, PROBE, `?vl=container&n=50&rowH=96&top=120`, '!!window.__probe')
        t.wc.setZoomFactor(z)
        await sleep(600)
        const env = await js<Record<string, unknown>>(t.wc, '__probe.env()')
        const clicks = await clickRun(t.wc, 30)
        zoom.push({ mode, zoom: z, dpr: env['dpr'], innerHeight: env['innerHeight'], clickable: env['clickable'], clicks })
      } catch (e) {
        zoom.push({ mode, zoom: z, error: errText(e) })
      }
      t.dispose()
    }
  }
  main.cover.destroy()
  main.window.destroy()
  return { results, styles, zoom }
}

// ---------- 问题 3：两份页面并存的代价 ----------
async function suiteCost(): Promise<unknown> {
  const mockLive = '?variant=real&live=1&count=50&rowHeight=208'
  const main = createMain({ file: MOCK, search: mockLive }, true)
  if (!START_HIDDEN) await applyState(main, 'fg')
  const userBridge = createPageBridge(main.user.webContents, { rules: REAL_RULES })
  await sleep(3000)
  const sample = async (label: string, seconds: number, during?: () => Promise<void>): Promise<Record<string, unknown>> => {
    // 用户页面的帧间隔：看后台页会不会拖慢用户眼前的页面
    await js(main.user.webContents, `window.__spikeFrames = []; (function loop(t){ window.__spikeFrames.push(t); if (window.__spikeFrames.length < 100000) requestAnimationFrame(loop) })(performance.now()); true`).catch(() => undefined)
    procMetrics() // 第一次调用只是把 CPU 计数清零
    const stop = { v: false }
    const loop = during
      ? (async () => {
          while (!stop.v) {
            await during().catch(() => undefined)
            await sleep(2000)
          }
        })()
      : Promise.resolve()
    await sleep(seconds * 1000)
    stop.v = true
    await loop
    const m = [...app.getAppMetrics()]
    const frames = await js<number[]>(main.user.webContents, 'window.__spikeFrames.slice(-400)').catch(() => [] as number[])
    const gaps = frames.slice(1).map((t, i) => t - frames[i]!)
    const byType: Record<string, { cpu: number; memMB: number; n: number }> = {}
    for (const x of m) {
      const k = x.type
      byType[k] ??= { cpu: 0, memMB: 0, n: 0 }
      byType[k].cpu = round(byType[k].cpu + x.cpu.percentCPUUsage)
      byType[k].memMB += mb(x.memory.workingSetSize)
      byType[k].n++
    }
    return {
      label,
      seconds,
      totalCpuPct: round(m.reduce((s, x) => s + x.cpu.percentCPUUsage, 0)),
      totalMemMB: m.reduce((s, x) => s + mb(x.memory.workingSetSize), 0),
      byType,
      userFrameGapMs: { p50: pct(gaps, 50), p95: pct(gaps, 95), max: gaps.length ? round(Math.max(...gaps)) : NaN, frames: gaps.length }
    }
  }
  const results: unknown[] = []
  results.push(await sample('只有用户看的页面', 15, async () => void (await userBridge.getSnapshot())))
  for (const mode of modes(['B-hiddenWindow', 'D-hiddenBaseWindow', 'A-offwin', 'C2-offscreen-5fps', 'C-offscreen'])) {
    for (const height of [TALL, 1000]) {
      const t = createTarget(mode, main, { width: 1400, height }, true)
      const bridge = createPageBridge(t.wc, { rules: REAL_RULES })
      try {
        await loadAndWait(t.wc, MOCK, mockLive, '!!window.__mock')
        await sleep(3000)
        const pid = t.wc.getOSProcessId()
        const idle = await sample(`${mode} ${height} 高，后台页空闲`, 15, async () => void (await userBridge.getSnapshot()))
        let reads = 0
        let readMs: number[] = []
        const busy = await sample(`${mode} ${height} 高，后台页每 2 秒读一次`, 15, async () => {
          await userBridge.getSnapshot()
          const t0 = now()
          await bridge.getSnapshot()
          readMs.push(now() - t0)
          reads++
        })
        const m = procMetrics()
        results.push({ mode, height, idle, busy, reads, readMs: { p50: pct(readMs, 50), max: readMs.length ? round(Math.max(...readMs)) : NaN }, targetRendererMB: mb(m.get(pid)?.memory.workingSetSize) })
        readMs = []
      } catch (e) {
        results.push({ mode, height, error: errText(e) })
      }
      log('代价', mode, height, '完成')
      bridge.dispose()
      t.dispose()
      await sleep(1500)
    }
  }
  userBridge.dispose()
  main.cover.destroy()
  main.window.destroy()
  return { results }
}

// ---------- 问题 4：后台页出状况怎么发现 ----------
async function suiteFaults(): Promise<unknown> {
  const main = createMain({ file: PROBE, search: '?vl=none&n=10&role=user' })
  if (!START_HIDDEN) await applyState(main, 'fg')
  const results: unknown[] = []
  for (const mode of modes(['B-hiddenWindow', 'D-hiddenBaseWindow', 'C2-offscreen-5fps'])) {
    const t = createTarget(mode, main, { width: 1400, height: TALL }, true)
    const wc = t.wc
    const bridge = createPageBridge(wc, { rules: REAL_RULES, requestTimeoutMs: 3000 })
    const executor = createExecutor({ bridge })
    const events: { at: number; what: string }[] = []
    const t0 = now()
    const ev = (what: string): void => void events.push({ at: round(now() - t0, 0), what })
    wc.on('render-process-gone', (_e, d) => ev(`render-process-gone:${d.reason}`))
    wc.on('unresponsive', () => ev('unresponsive'))
    wc.on('responsive', () => ev('responsive'))
    wc.on('did-fail-load', (_e, code, desc, url, isMain) => isMain && ev(`did-fail-load:${code}:${desc}:${url.split('/').slice(-2).join('/')}`))
    wc.on('did-navigate', (_e, url) => ev(`did-navigate:${url.split('/').slice(-2).join('/')}`))
    const readyOnce = (): Promise<number> =>
      new Promise((resolve) => {
        const s = now()
        const off = bridge.onReady(() => {
          off()
          resolve(round(now() - s, 0))
        })
      })
    const snap = async (): Promise<Record<string, unknown>> => {
      try {
        const s = await bridge.getSnapshot()
        return { page: s.page, loggedIn: s.loggedIn, cart: s.cart.length, missing: s.missing }
      } catch (e) {
        return { error: errText(e) }
      }
    }
    const base = '?variant=real&live=1&count=20&static=1'
    const row: Record<string, unknown> = { mode }
    try {
      await loadAndWait(wc, MOCK, base, '!!window.__mock')
      await sleep(500)
      row['normal'] = await snap()
      // 崩溃
      {
        const s = now()
        const gone = new Promise<number>((resolve) => wc.once('render-process-gone', () => resolve(round(now() - s, 0))))
        wc.forcefullyCrashRenderer()
        const detectMs = await withTimeout(gone, 5000, '崩溃事件')
        const afterCrash = await snap()
        const ready = readyOnce()
        const rs = now()
        wc.reload()
        const readyMs = await withTimeout(ready, 10000, '重载后 ready')
        row['crash'] = { detectMs, snapshotAfterCrash: afterCrash, reloadToReadyMs: readyMs, reloadTotalMs: round(now() - rs, 0), afterReload: await snap() }
      }
      // 卡死：页面主线程忙 6 秒
      {
        void wc.executeJavaScript('setTimeout(() => { const t = Date.now(); while (Date.now() - t < 6000) {} }, 0); true').catch(() => undefined)
        await sleep(100)
        const s = now()
        const during = await snap()
        row['hang'] = { snapshotDuringHang: during, failedAfterMs: round(now() - s, 0) }
        await sleep(6500)
        row['hang'] = { ...(row['hang'] as object), afterHang: await snap() }
      }
      // 加载失败
      {
        const s = now()
        await wc.loadFile(join(ROOT, 'spike', 'hidden-page', 'pages', 'no-such-page.html')).catch(() => undefined)
        row['loadFail'] = { ms: round(now() - s, 0), url: wc.getURL().split('/').slice(-1)[0], snapshot: await snap() }
      }
      // 跳到别的页面（模拟被重定向到登录页 / 首页）
      {
        await loadAndWait(wc, PROBE, '?vl=none&n=3', '!!window.__probe')
        await sleep(800)
        row['redirect'] = { url: wc.getURL().split('/').slice(-1)[0], snapshot: await snap() }
      }
      // 白屏
      {
        await wc.loadURL('data:text/html,<html><body></body></html>').catch(() => undefined)
        await sleep(800)
        row['blank'] = { snapshot: await snap() }
      }
      // 登录失效
      {
        await loadAndWait(wc, MOCK, base + '&fault=login', '!!window.__mock')
        await sleep(800)
        row['login'] = { snapshot: await snap() }
      }
      // 弹窗挡住
      {
        await loadAndWait(wc, MOCK, base + '&fault=covered', '!!window.__mock')
        await sleep(800)
        const before = await js<number>(wc, 'window.__mock.state.clicks')
        const result = await executor.execute(record('explain', { cartIndex: 3 }), new AbortController().signal)
        row['overlay'] = { result, pageClicks: (await js<number>(wc, 'window.__mock.state.clicks')) - before }
      }
    } catch (e) {
      row['error'] = errText(e)
    }
    row['events'] = events
    results.push(row)
    log('故障', mode, '完成')
    bridge.dispose()
    t.dispose()
  }
  main.cover.destroy()
  main.window.destroy()
  return { results }
}

// ---------- 问题 5：现有的页面桥 + 执行器原样接到后台页上 ----------
let seq = 0
function record(kind: ActionKind, extra: Partial<ActionRecord>): ActionRecord {
  return { id: `spike-${++seq}`, kind, feature: 'F2', level: 'confirm', reason: { type: 'manual', by: 'operator' }, summary: '后台操作页验证', createdAt: Date.now(), status: 'executing', statusAt: Date.now(), ...extra }
}

async function suiteExecutor(): Promise<unknown> {
  const main = createMain({ file: PROBE, search: '?vl=none&n=10&role=user' })
  const stateList = START_HIDDEN ? states(['neverShown']) : states(['fg', 'minimized', 'hidden', 'covered'])
  if (!START_HIDDEN) await applyState(main, 'fg')
  const H = 11200
  // 50 个商品、每行 208：列表区域高 = H - 400 - 120，全部排得下
  const tallSearch = `?variant=real&live=1&count=50&rowHeight=208&listTop=400&listHeight=${50 * 208}&static=1`
  // 列表区域固定 856 高（真实页面探查里看到的最大露出高度），只露出 4 行：要滚动才找得到
  const fixedSearch = `?variant=real&live=1&count=50&rowHeight=208&listTop=400&listHeight=856&static=1`
  const results: unknown[] = []
  const targets = new Map<ModeId, { t: Target; bridge: PageBridgeEx }>()
  for (const mode of modes(['A-offwin', 'A-under', 'B-hiddenWindow', 'C2-offscreen-5fps', 'D-hiddenBaseWindow', 'D2-hiddenBaseWindow-kick', 'E-transparentWindow'])) {
    const t = createTarget(mode, main, { width: 1400, height: H }, true)
    const bridge = createPageBridge(t.wc, { rules: REAL_RULES })
    targets.set(mode, { t, bridge })
    await loadAndWait(t.wc, MOCK, tallSearch, '!!window.__mock').catch((e: unknown) => log(mode, errText(e)))
    if (mode === 'D2-hiddenBaseWindow-kick') t.wc.setBackgroundThrottling(false)
  }
  await sleep(1500)
  for (const state of stateList) {
    const win = await applyState(main, state)
    for (const [mode, { t, bridge }] of targets) {
      const wc = t.wc
      const steps: string[] = []
      const executor = createExecutor({ bridge, onStep: (s) => void (s.step === 'scroll' && steps.push(s.detail)) })
      const row: Record<string, unknown> = { state, mode, window: win }
      try {
        await loadAndWait(wc, MOCK, tallSearch, '!!window.__mock')
        await sleep(500)
        const explains: unknown[] = []
        for (const idx of [7, 23, 41, 50, 2]) {
          const s = now()
          const r = await executor.execute(record('explain', { cartIndex: idx }), new AbortController().signal)
          const explaining = await js<number>(wc, 'window.__mock.state.explaining')
          explains.push({ idx, ok: r.ok && r.verified && explaining === idx, ms: round(now() - s, 0), detail: r.detail })
        }
        row['tall'] = { ok: explains.filter((e) => (e as { ok: boolean }).ok).length, of: explains.length, explains }
        // 固定高的列表：执行器自己用滚轮滚过去找（./seek）
        await loadAndWait(wc, MOCK, fixedSearch, '!!window.__mock')
        await sleep(500)
        const seeks: unknown[] = []
        for (const idx of [19, 45]) {
          steps.length = 0
          const s = now()
          const r = await executor.execute(record('explain', { cartIndex: idx }), new AbortController().signal)
          const explaining = await js<number>(wc, 'window.__mock.state.explaining')
          seeks.push({ idx, ok: r.ok && r.verified && explaining === idx, ms: round(now() - s, 0), scrollSteps: steps.length, detail: r.detail?.slice(0, 300) })
        }
        row['fixed'] = { ok: seeks.filter((e) => (e as { ok: boolean }).ok).length, of: seeks.length, seeks }
        // 回复评论：点回复框、insertText、回车、回读评论列表
        {
          const s = now()
          const text = `亲，有货的${Math.floor(Math.random() * 100)}`
          const r = await executor.execute(record('replyComment', { feature: 'F4', replyText: text, reason: { type: 'comment', text: '有货吗' } }), new AbortController().signal)
          const replies = await js<string[]>(wc, 'window.__mock.state.replies')
          row['reply'] = { ok: r.ok && r.verified && replies.includes(text), ms: round(now() - s, 0), detail: r.detail?.slice(0, 200) }
        }
      } catch (e) {
        row['error'] = errText(e)
      }
      log('执行器', state, mode, JSON.stringify({ tall: (row['tall'] as { ok?: number })?.ok, fixed: (row['fixed'] as { ok?: number })?.ok, reply: (row['reply'] as { ok?: boolean })?.ok, err: row['error'] }))
      results.push(row)
    }
  }
  for (const { t, bridge } of targets.values()) {
    bridge.dispose()
    t.dispose()
  }
  main.cover.destroy()
  main.window.destroy()
  return { viewport: { width: 1400, height: H }, results }
}


// ---------- 锁屏 / 显示器休眠：持续观察，人在中间锁屏 ----------
async function suiteWatch(): Promise<unknown> {
  const main = createMain({ file: PROBE, search: '?vl=none&n=10&role=user' })
  if (!START_HIDDEN) await applyState(main, 'fg')
  const targets = new Map<ModeId, Target>()
  for (const mode of modes(['A-under', 'B-hiddenWindow', 'C2-offscreen-5fps', 'E-transparentWindow'])) {
    const t = createTarget(mode, main, { width: 1400, height: TALL })
    await loadAndWait(t.wc, PROBE, `?vl=container&n=50&rowH=96&top=120`, '!!window.__probe').catch((e: unknown) => log(mode, errText(e)))
    targets.set(mode, t)
  }
  const { powerMonitor } = await import('electron')
  const events: { at: string; what: string }[] = []
  const ev = (what: string) => (): void => {
    events.push({ at: new Date().toISOString(), what })
    log('系统事件', what)
  }
  for (const name of ['lock-screen', 'unlock-screen', 'suspend', 'resume', 'user-did-become-active', 'user-did-resign-active'] as const) powerMonitor.on(name as 'lock-screen', ev(name))
  const samples: unknown[] = []
  const until = Date.now() + WATCH_MINUTES * 60_000
  log(`开始观察 ${WATCH_MINUTES} 分钟：现在可以锁屏（Win+L）或等显示器休眠，记得在结束前解锁`)
  while (Date.now() < until) {
    const at = new Date().toISOString()
    for (const [mode, t] of targets) {
      const h = await health(t.wc, 1000, t.paints)
      const clicks = await clickRun(t.wc, 10)
      const seek = await seekTest(t.wc, 60)
      samples.push({ at, mode, idleSec: powerMonitor.getSystemIdleTime(), locked: events.filter((e) => e.what === 'lock-screen').length > events.filter((e) => e.what === 'unlock-screen').length, raf: h.rafPerSec, interval: h.intervalPerSec, vis: h.env?.['visibilityState'], clicksOk: clicks.ok, clicksOf: clicks.attempts, seekOk: seek['ok'], seekWhy: seek['why'] })
    }
    log('观察', at, JSON.stringify(samples.slice(-targets.size).map((x) => { const r = x as Record<string, unknown>; return `${String(r['mode'])} rAF=${String(r['raf'])} 点击=${String(r['clicksOk'])}/${String(r['clicksOf'])} 滚动=${String(r['seekOk'])} 锁屏=${String(r['locked'])}` })))
    await sleep(5000)
  }
  for (const t of targets.values()) t.dispose()
  main.cover.destroy()
  main.window.destroy()
  return { minutes: WATCH_MINUTES, events, samples }
}

// ---------- 单页方案：同一个百应页面在“后台（超高视口）/ 调出给运营看 / 再收回”之间来回切 ----------
interface Toggler {
  mode: string
  wc: WebContents
  show(): Promise<void>
  hide(): Promise<void>
  dispose(): void
}
function createToggler(kind: 'A-under' | 'B-hiddenWindow' | 'D2-reparent' | 'E-transparentWindow', main: MainWin): Toggler {
  const tallBounds = { x: 0, y: 0, width: 1400, height: TALL }
  const content = (): { x: number; y: number; width: number; height: number } => {
    const b = main.window.getContentBounds()
    return { x: 0, y: 0, width: b.width, height: b.height }
  }
  if (kind === 'A-under') {
    const view = new WebContentsView({ webPreferences: webPrefs(false) })
    main.window.contentView.addChildView(view, 0)
    view.setBounds(tallBounds)
    return {
      mode: kind,
      wc: view.webContents,
      // 调出：挪到最上层、尺寸改成窗口大小；收回：挪回最底层、尺寸改回超高
      show: async () => {
        main.window.contentView.addChildView(view)
        view.setBounds(content())
      },
      hide: async () => {
        main.window.contentView.addChildView(view, 0)
        view.setBounds(tallBounds)
      },
      dispose: () => {
        main.window.contentView.removeChildView(view)
        view.webContents.close()
      }
    }
  }
  if (kind === 'B-hiddenWindow') {
    const win = new BrowserWindow({ show: false, width: 1400, height: TALL, useContentSize: true, enableLargerThanScreen: true, webPreferences: webPrefs(false) })
    return {
      mode: kind,
      wc: win.webContents,
      // 调出：改成屏幕放得下的大小、显示（不抢焦点）；收回：hide()、尺寸改回超高
      show: async () => {
        const b = main.window.getBounds()
        win.setContentSize(1200, 760)
        win.setPosition(Math.max(0, b.x - 300), Math.max(0, b.y - 160))
        win.showInactive()
      },
      hide: async () => {
        win.hide()
        win.setContentSize(1400, TALL)
      },
      dispose: () => win.destroy()
    }
  }
  if (kind === 'E-transparentWindow') {
    const win = new BrowserWindow({ show: false, width: 1400, height: TALL, x: 0, y: 0, useContentSize: true, enableLargerThanScreen: true, focusable: false, skipTaskbar: true, frame: false, webPreferences: webPrefs(false) })
    win.setOpacity(0)
    win.setIgnoreMouseEvents(true)
    win.showInactive()
    return {
      mode: kind,
      wc: win.webContents,
      // 调出：不透明、接鼠标、改成屏幕放得下的大小；收回：透明、不接鼠标、尺寸改回超高。窗口始终是“显示着”的
      show: async () => {
        const b = main.window.getBounds()
        win.setContentSize(1200, 760)
        win.setPosition(Math.max(0, b.x - 300), Math.max(0, b.y - 160))
        win.setIgnoreMouseEvents(false)
        win.setOpacity(1)
      },
      hide: async () => {
        win.setOpacity(0)
        win.setIgnoreMouseEvents(true)
        win.setPosition(0, 0)
        win.setContentSize(1400, TALL)
      },
      dispose: () => win.destroy()
    }
  }
  // D2-reparent：平时放在一个不显示的 BaseWindow 里；调出时把同一个 view 挪进主窗口最上层，收回时挪回去
  const holder = new BaseWindow({ show: false, width: 400, height: 300 })
  const view = new WebContentsView({ webPreferences: webPrefs(false) })
  holder.contentView.addChildView(view)
  view.setBounds(tallBounds)
  view.webContents.setBackgroundThrottling(false)
  return {
    mode: kind,
    wc: view.webContents,
    show: async () => {
      holder.contentView.removeChildView(view)
      main.window.contentView.addChildView(view)
      view.setBounds(content())
    },
    hide: async () => {
      main.window.contentView.removeChildView(view)
      holder.contentView.addChildView(view)
      view.setBounds(tallBounds)
      view.webContents.setBackgroundThrottling(false)
    },
    dispose: () => {
      view.webContents.close()
      holder.destroy()
    }
  }
}

/** 切换之后多久：视口变成目标高度、目标按钮都能点到。返回毫秒；超时返回 -1 */
async function waitLayout(wc: WebContents, height: number, minClickable: number, ms = 4000): Promise<number> {
  const t0 = now()
  while (now() - t0 < ms) {
    const env = await js<{ innerHeight: number; clickable: number }>(wc, '__probe.env()').catch(() => undefined)
    if (env && env.innerHeight === height && env.clickable >= minClickable) return round(now() - t0, 0)
    await sleep(10)
  }
  return -1
}

async function suiteToggle(): Promise<unknown> {
  const main = createMain({ file: PROBE, search: '?vl=none&n=10&role=user' })
  const stateList = START_HIDDEN ? states(['neverShown']) : states(['fg', 'minimized'])
  if (!START_HIDDEN) await applyState(main, 'fg')
  const results: unknown[] = []
  const cycles = 8
  for (const kind of ['A-under', 'B-hiddenWindow', 'D2-reparent', 'E-transparentWindow'] as const) {
    if (ONLY_MODES.length && !ONLY_MODES.includes(kind)) continue
    for (const state of stateList) {
      if (!START_HIDDEN) await applyState(main, state === 'minimized' ? 'fg' : state)
      const tg = createToggler(kind, main)
      const row: Record<string, unknown> = { mode: kind, state }
      try {
        await loadAndWait(tg.wc, PROBE, `?vl=container&n=50&rowH=96&top=120`, '!!window.__probe')
        await sleep(500)
        // “主窗口最小化”这一格：收回之后再把主窗口最小化，看收回后的页面在最小化时还能不能用
        const cyclesOut: unknown[] = []
        for (let i = 0; i < cycles; i++) {
          if (!START_HIDDEN && state === 'minimized' && main.window.isMinimized()) {
            main.window.restore()
            await sleep(1200)
          }
          // 调出
          await tg.show()
          const shownH = await js<number>(tg.wc, 'window.innerHeight').catch(() => -1)
          const s0 = now()
          let shownLayoutMs = -1
          while (now() - s0 < 4000) {
            const h = await js<number>(tg.wc, 'window.innerHeight').catch(() => -1)
            if (h > 0 && h < TALL) {
              shownLayoutMs = round(now() - s0, 0)
              break
            }
            await sleep(10)
          }
          const shownEnv: Record<string, unknown> = await js<Record<string, unknown>>(tg.wc, '__probe.env()').catch(() => ({}))
          const shownClicks = await clickRun(tg.wc, 5)
          await sleep(300)
          // 收回
          const h0 = now()
          await tg.hide()
          // 收回后马上（不等）点一次：看会不会点偏或点空
          let immediate: Record<string, unknown> = {}
          try {
            const r = await js<{ x: number; y: number; w: number; h: number } | null>(tg.wc, '__probe.rectOf(45)')
            const before = await js<number>(tg.wc, '__probe.clicks.length')
            if (r) {
              sendClick(tg.wc, r.x + r.w / 2, r.y + r.h / 2)
              await sleep(300)
              const clicks = await js<{ idx: number; isTrusted: boolean }[]>(tg.wc, '__probe.clicks')
              const got = clicks.length > before ? clicks[clicks.length - 1] : undefined
              immediate = { rectAt: round(r.y, 0), got: got ? got.idx : null, ok: got?.idx === 45 }
            } else immediate = { rectAt: null, got: null, ok: false, why: '收回瞬间 45 号还没画出来' }
          } catch (e) {
            immediate = { error: errText(e) }
          }
          const hideLayoutMs = await waitLayout(tg.wc, TALL, 50)
          const sinceHide = round(now() - h0, 0)
          if (!START_HIDDEN && state === 'minimized') {
            main.window.minimize()
            await sleep(1500)
          }
          // 单数次：收回后（主窗口最小化那一格里是最小化之后）页面重新加载一次——崩溃恢复、跳转登录页回来都会这样
          const reloaded = i % 2 === 1
          if (reloaded) {
            await loadAndWait(tg.wc, PROBE, `?vl=container&n=50&rowH=96&top=120`, '!!window.__probe').catch(() => undefined)
            await sleep(500)
          }
          const h = await health(tg.wc, 800)
          const clicks = await clickRun(tg.wc, 20)
          const seek = await seekTest(tg.wc, 120)
          cyclesOut.push({ reloaded, shownH, shownLayoutMs, shownInnerHeight: shownEnv['innerHeight'], shownClicks: `${shownClicks.ok}/${shownClicks.attempts}`, immediate, hideLayoutMs, sinceHide, innerHeight: h.env?.['innerHeight'], raf: h.rafPerSec, vis: h.env?.['visibilityState'], clicksOk: clicks.ok, clicksOf: clicks.attempts, maxCoordErrPx: clicks.maxCoordErrPx, seek })
        }
        row['cycles'] = cyclesOut
      } catch (e) {
        row['error'] = errText(e)
      }
      log('切换', kind, state, JSON.stringify((row['cycles'] as Record<string, unknown>[] | undefined)?.map((c) => `${String(c['hideLayoutMs'])}ms rAF=${String(c['raf'])} 点击=${String(c['clicksOk'])}/${String(c['clicksOf'])} 立即点=${String((c['immediate'] as Record<string, unknown>)['ok'])}`) ?? row['error']))
      results.push(row)
      tg.dispose()
      if (main.window.isMinimized()) {
        main.window.restore()
        await sleep(1200)
      }
    }
  }
  main.cover.destroy()
  main.window.destroy()
  return { tall: { width: 1400, height: TALL }, cycles, results }
}

async function main(): Promise<void> {
  await app.whenReady()
  guard(session.defaultSession)
  const display = screen.getPrimaryDisplay()
  const out: Record<string, unknown> = {
    meta: {
      platform: process.platform,
      arch: process.arch,
      osRelease: process.getSystemVersion(),
      electron: process.versions.electron,
      chrome: process.versions.chrome,
      display: { size: display.size, workArea: display.workArea, scaleFactor: display.scaleFactor },
      forcedScale: SCALE ?? null,
      startHidden: START_HIDDEN,
      clicks: CLICKS,
      startedAt: new Date().toISOString()
    },
    suites: {}
  }
  const suites = out['suites'] as Record<string, unknown>
  const save = (): void => writeFileSync(OUT, JSON.stringify({ ...out, blocked }, null, 1), 'utf8')
  for (const [name, fn] of [
    ['clicks', suiteClicks],
    ['viewport', suiteViewport],
    ['cost', suiteCost],
    ['faults', suiteFaults],
    ['executor', suiteExecutor],
    ['watch', suiteWatch],
    ['toggle', suiteToggle]
  ] as const) {
    if (!SUITES.has(name)) continue
    const s = now()
    log('开始', name)
    try {
      suites[name] = await fn()
    } catch (e) {
      suites[name] = { error: errText(e), stack: e instanceof Error ? e.stack : undefined }
    }
    log('结束', name, `${round((now() - s) / 1000, 0)} 秒`)
    save()
  }
  ;(out['meta'] as Record<string, unknown>)['finishedAt'] = new Date().toISOString()
  save()
}

if (ROOT && OUT && /wzk-spike-/.test(USER_DATA)) {
  main()
    .catch((e: unknown) => {
      writeFileSync(OUT, JSON.stringify({ error: errText(e) }), 'utf8')
    })
    .finally(() => app.exit(0))
}
