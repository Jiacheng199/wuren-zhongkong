/**
 * 播放窗口的显示 / 隐藏和鼠标穿透（electron 用假的）。守住：任何状态下，窗口看不见（隐藏、或透明且没在调整）时
 * 不接收鼠标，不会让后面的控制台点不了。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { IdleLook, PlayCommand, PlayerReport } from './types'

type Listener = (...args: any[]) => void

const h = vi.hoisted(() => {
  const ipc = new Map<string, Set<(...args: any[]) => void>>()
  const windows: any[] = []
  class FakeWebContents {
    sent: any[] = []
    send(_channel: string, msg: unknown) {
      this.sent.push(msg)
    }
    on() {
      return this
    }
    setWindowOpenHandler() {}
    setAudioMuted() {}
  }
  class FakeBrowserWindow {
    opts: any
    visible = false
    destroyed = false
    ignore = false
    forward = false
    /** 每次 showInactive 时鼠标是不是已经穿透（透明窗口出现前就要设好） */
    ignoreAtShow: boolean[] = []
    focusCalls = 0
    alwaysOnTop: boolean
    webContents = new FakeWebContents()
    events = new Map<string, ((...a: any[]) => void)[]>()
    constructor(opts: any) {
      this.opts = opts
      this.alwaysOnTop = !!opts.alwaysOnTop
      windows.push(this)
    }
    on(ev: string, fn: (...a: any[]) => void) {
      this.events.set(ev, [...(this.events.get(ev) ?? []), fn])
      return this
    }
    setMenuBarVisibility() {}
    loadURL() {
      return Promise.resolve()
    }
    loadFile(_f: string, o?: { query?: unknown }) {
      this.loadedQuery = o?.query
      return Promise.resolve()
    }
    showInactive() {
      this.ignoreAtShow.push(this.ignore)
      this.visible = true
    }
    show() {
      this.visible = true
      this.focusCalls++
    }
    focus() {
      this.focusCalls++
    }
    hide() {
      this.visible = false
    }
    isVisible() {
      return this.visible
    }
    isDestroyed() {
      return this.destroyed
    }
    destroy() {
      this.destroyed = true
      this.visible = false
      for (const fn of this.events.get('closed') ?? []) fn()
    }
    setIgnoreMouseEvents(ignore: boolean, o?: { forward?: boolean }) {
      this.ignore = ignore
      this.forward = !!o?.forward
    }
    bgCalls: string[] = []
    setBackgroundColor(c: string) {
      this.bgCalls.push(c)
    }
    loadedQuery: unknown

    isAlwaysOnTop() {
      return this.alwaysOnTop
    }
    setAlwaysOnTop(v: boolean) {
      this.alwaysOnTop = v
    }
    getBounds() {
      return { x: 0, y: 0, width: 540, height: 960 }
    }
    isMinimized() {
      return false
    }
    isMaximized() {
      return false
    }
    isFullScreen() {
      return false
    }
    setContentSize() {}
  }
  return { ipc, windows, FakeBrowserWindow }
})

vi.mock('electron', () => ({
  app: { isPackaged: false },
  BrowserWindow: h.FakeBrowserWindow,
  ipcMain: {
    on: (ch: string, fn: any) => {
      if (!h.ipc.has(ch)) h.ipc.set(ch, new Set())
      h.ipc.get(ch)!.add(fn)
    },
    removeListener: (ch: string, fn: any) => h.ipc.get(ch)?.delete(fn)
  },
  Menu: { buildFromTemplate: () => ({ popup() {} }) },
  screen: { getAllDisplays: () => [{ workArea: { x: 0, y: 0, width: 1920, height: 1080 } }] },
  session: { fromPartition: () => ({ setPermissionRequestHandler() {}, setPermissionCheckHandler() {} }) }
}))
vi.mock('../windows', () => ({ windowMode: 'normal' }))

const { createPlayerWindow } = await import('./mediaWindows')
const { MEDIA_IPC } = await import('./types')

const emit = (ch: string, sender: unknown, ...args: unknown[]) => {
  for (const fn of h.ipc.get(ch) ?? []) (fn as Listener)({ sender }, ...args)
}

let look: IdleLook = 'black'
let obsEnabled = false
let player: ReturnType<typeof createPlayerWindow>
const reports: PlayerReport[] = []
const latest = () => h.windows.at(-1)
const cmd = (kind: 'audio' | 'video', playId = `p${Math.random()}`): PlayCommand => ({ playId, cueId: 'c', name: 'n', kind, url: 'u', volume: 1, output: {}, loop: false })

function setup(l: IdleLook, obs = false) {
  look = l
  obsEnabled = obs
  player = createPlayerWindow({
    statePath: '/nonexistent/media-player-window.json',
    onReport: (r) => reports.push(r),
    onClosed: () => undefined,
    onOpenChanged: () => undefined,
    openSettings: () => undefined,
    stop: () => undefined,
    getLook: () => look,
    obsEnabled: () => obsEnabled
  })
  player.open()
  emit(MEDIA_IPC.playerReady, latest().webContents)
}
const started = (playId: string) => emit(MEDIA_IPC.playerReport, latest().webContents, { type: 'started', playId, durationMs: 1000 })
const ended = (playId: string) => emit(MEDIA_IPC.playerReport, latest().webContents, { type: 'ended', playId })

/** 守住的那条：看不见的窗口不接收鼠标 */
function assertNoInvisibleClickCatcher() {
  const w = latest()
  if (w.destroyed) return
  const invisible = !w.visible || (look === 'transparent' && !player.isAdjusting())
  if (invisible && w.visible) expect(w.ignore, '透明且没在调整的窗口必须鼠标穿透').toBe(true)
  if (w.ignore) expect(w.forward).toBe(true)
}

beforeEach(() => {
  vi.useFakeTimers()
  h.windows.length = 0
  h.ipc.clear()
  reports.length = 0
})
afterEach(() => {
  player?.destroy()
  vi.useRealTimers()
})

describe('透明模式：鼠标穿透', () => {
  it('窗口出现之前就设好穿透（forward: true），空闲时一直穿透', () => {
    setup('transparent')
    const w = latest()
    expect(w.opts.transparent).toBe(true)
    expect(w.visible).toBe(true)
    expect(w.ignoreAtShow).toEqual([true])
    expect(w.ignore).toBe(true)
    expect(w.forward).toBe(true)
    expect(player.isMouseThrough()).toBe(true)
  })
  it('放视频、放音频、播完都穿透', () => {
    setup('transparent')
    const v = cmd('video')
    player.play(v)
    started(v.playId)
    expect(latest().ignore).toBe(true)
    ended(v.playId)
    expect(latest().ignore).toBe(true)
    const a = cmd('audio')
    player.play(a)
    expect(latest().ignore).toBe(true)
    player.stop(a.playId)
    expect(latest().ignore).toBe(true)
  })
  it('调整时能点，锁定后穿透；开始播放自动锁；3 分钟没锁自动锁', () => {
    setup('transparent')
    player.setAdjusting(true)
    expect(latest().ignore).toBe(false)
    expect(latest().webContents.sent).toContainEqual({ type: 'adjust', on: true })
    player.setAdjusting(false)
    expect(latest().ignore).toBe(true)
    player.setAdjusting(true)
    player.play(cmd('video'))
    expect(player.isAdjusting()).toBe(false)
    expect(latest().ignore).toBe(true)
    player.setAdjusting(true)
    player.stop()
    expect(player.isAdjusting()).toBe(true)
    vi.advanceTimersByTime(3 * 60_000)
    expect(player.isAdjusting()).toBe(false)
    expect(latest().ignore).toBe(true)
  })
  it('透明窗口：建窗口时就是 transparent + 无边框、不能最大化；页面地址带 look=transparent；从不调 setBackgroundColor', () => {
    setup('transparent')
    const w = latest()
    expect(w.opts).toMatchObject({ transparent: true, frame: false, backgroundColor: '#00000000', maximizable: false, fullscreenable: false, resizable: false })
    expect(w.loadedQuery).toEqual({ look: 'transparent' })
    player.setAdjusting(true)
    player.setAdjusting(false)
    player.play(cmd('video'))
    expect(w.bgCalls).toEqual([])
  })
  it('黑屏和绿幕之间换（不重建）会换底色；换成透明是重建，旧窗口销毁、不留不透明的窗口', () => {
    setup('black')
    const first = latest()
    look = 'greenscreen'
    player.applyLook()
    expect(first.bgCalls).toEqual(['#00FF00'])
    look = 'transparent'
    player.applyLook()
    expect(first.destroyed).toBe(true)
    expect(h.windows.filter((w: any) => !w.destroyed)).toHaveLength(1)
    expect(latest().opts.transparent).toBe(true)
    expect(latest().bgCalls).toEqual([])
  })
  it('从黑屏换成透明：重建的窗口出现前就穿透', () => {
    setup('black')
    expect(latest().ignore).toBe(false)
    const first = latest()
    look = 'transparent'
    player.applyLook()
    expect(first.destroyed).toBe(true)
    expect(latest()).not.toBe(first)
    expect(latest().ignoreAtShow).toEqual([true])
    expect(latest().ignore).toBe(true)
  })
})

describe('换样子', () => {
  it('从隐藏（窗口藏着）换成透明：重建后的窗口显示出来，并且出现前就穿透', () => {
    setup('hidden')
    expect(latest().visible).toBe(false)
    look = 'transparent'
    player.applyLook()
    expect(latest().opts.transparent).toBe(true)
    expect(latest().visible).toBe(true)
    expect(latest().ignoreAtShow).toEqual([true])
  })
  it('从透明换成隐藏：重建后不显示', () => {
    setup('transparent')
    look = 'hidden'
    player.applyLook()
    expect(latest().opts.transparent).toBe(false)
    expect(latest().visible).toBe(false)
    expect(latest().ignore).toBe(true)
  })
  it('从隐藏换成黑屏 / 绿幕（不重建）：显示出来，能点', () => {
    setup('hidden')
    look = 'greenscreen'
    player.applyLook()
    expect(latest().visible).toBe(true)
    expect(latest().ignore).toBe(false)
  })
})

describe('OBS 下的本地素材', () => {
  it('黑屏设置也不弹窗，关窗后列设备和播放声音都不显示，仍能打开、调整和锁定', async () => {
    setup('black', true)
    expect(latest().ignoreAtShow).toEqual([])
    latest().destroy()
    const outputs = player.listOutputs()
    const w = latest()
    emit(MEDIA_IPC.playerReady, w.webContents)
    emit(MEDIA_IPC.playerOutputs, w.webContents, w.webContents.sent.at(-1).reqId, [])
    await outputs
    player.play(cmd('audio', 'a'))
    started('a')
    expect(w.ignoreAtShow).toEqual([])
    player.open(true)
    expect(w.visible).toBe(true)
    player.setAdjusting(true)
    player.setAdjusting(false)
    expect(w.visible).toBe(false)
    w.destroy()
    player.setAdjusting(true)
    expect(latest().visible).toBe(true)
    player.setAdjusting(false)
    expect(latest().visible).toBe(false)
  })
  it.each(['ended', 'error', 'stop'])('本地视频只从本次 started 显示到 %s，忽略迟到的报告', (end) => {
    setup('black', true)
    latest().destroy()
    player.play(cmd('video', 'v'))
    const w = latest()
    emit(MEDIA_IPC.playerReady, w.webContents)
    started('old')
    player.applyLook()
    expect(w.ignoreAtShow).toEqual([])
    started('v')
    expect(w.ignoreAtShow).toEqual([true])
    player.setAdjusting(true)
    ended('old')
    player.stop('old')
    expect(player.isAdjusting()).toBe(true)
    expect(w.visible).toBe(true)
    if (end === 'stop') player.stop('v')
    else emit(MEDIA_IPC.playerReport, w.webContents, { type: end, playId: 'v', message: '播放失败' })
    started('v')
    expect(w.visible).toBe(false)
    expect.soft(player.isAdjusting()).toBe(false)
    player.applyLook()
    expect.soft(w.visible).toBe(false)
    player.open(true)
    vi.advanceTimersByTime(3 * 60_000)
    expect(w.visible).toBe(true)
  })
  it.each(['greenscreen', 'transparent'] as const)('开关 OBS 时沿用 %s 窗口，声音不停止', (style) => {
    setup(style)
    const w = latest()
    player.play(cmd('audio', 'a'))
    started('a')
    obsEnabled = true
    player.applyLook()
    expect(w.visible).toBe(false)
    obsEnabled = false
    player.applyLook()
    expect(w.visible).toBe(true)
    expect(w.webContents.sent).not.toContainEqual(expect.objectContaining({ type: 'stop' }))
    expect(w.destroyed).toBe(false)
  })
  it('本地视频还没出画面时切到 OBS 立刻隐藏，关窗后切回仍用原来的绿幕', () => {
    setup('greenscreen')
    player.play(cmd('video', 'v'))
    obsEnabled = true
    player.applyLook()
    expect(latest().visible).toBe(false)
    started('v')
    expect(latest().visible).toBe(true)
    latest().destroy()
    obsEnabled = false
    player.applyLook()
    expect(latest().visible).toBe(true)
    expect(latest().opts.backgroundColor).toBe('#00FF00')
  })
})

describe('隐藏模式', () => {
  it('空闲时真的 hide；放视频时 showInactive（不抢焦点）并且穿透；播完再 hide', () => {
    setup('hidden')
    const w = latest()
    expect(w.visible).toBe(false)
    const v = cmd('video')
    player.play(v)
    expect(w.visible).toBe(false)
    started(v.playId)
    expect(w.visible).toBe(true)
    expect(w.focusCalls).toBe(0)
    expect(w.ignore).toBe(true)
    ended(v.playId)
    expect(w.visible).toBe(false)
  })
  it('放音频不显示；停止后不显示', () => {
    setup('hidden')
    const a = cmd('audio')
    player.play(a)
    started(a.playId)
    expect(latest().visible).toBe(false)
    player.stop()
    expect(latest().visible).toBe(false)
  })
  it('运营点“打开播放窗口”：显示出来、能点；开始播放后改成穿透', () => {
    setup('hidden')
    player.open(true)
    expect(latest().visible).toBe(true)
    expect(latest().ignore).toBe(false)
    const v = cmd('video')
    player.play(v)
    started(v.playId)
    expect(latest().ignore).toBe(true)
    ended(v.playId)
    expect(latest().visible).toBe(false)
  })
  it('调整：显示出来能点；锁定后藏起来', () => {
    setup('hidden')
    player.setAdjusting(true)
    expect(latest().visible).toBe(true)
    expect(latest().ignore).toBe(false)
    player.setAdjusting(false)
    expect(latest().visible).toBe(false)
  })
})

describe('黑屏、绿幕', () => {
  it('窗口一直看得见，照常能点', () => {
    for (const l of ['black', 'greenscreen'] as const) {
      setup(l)
      expect(latest().visible).toBe(true)
      expect(latest().ignore).toBe(false)
      const v = cmd('video')
      player.play(v)
      started(v.playId)
      expect(latest().ignore).toBe(false)
      player.destroy()
    }
  })
})

describe('四种样子之间来回切、播放、停止、调整：任何时候看不见的窗口都不接收鼠标', () => {
  it('随机走 400 步', () => {
    setup('black')
    const looks: IdleLook[] = ['black', 'transparent', 'hidden', 'greenscreen']
    let seed = 7
    const rnd = (n: number) => {
      seed = (seed * 1103515245 + 12345) % 2147483648
      return seed % n
    }
    let playing: string | undefined
    for (let i = 0; i < 400; i++) {
      switch (rnd(8)) {
        case 0:
          look = looks[rnd(4)]!
          player.applyLook()
          emit(MEDIA_IPC.playerReady, latest().webContents)
          playing = undefined
          break
        case 1: {
          const c = cmd(rnd(2) ? 'video' : 'audio')
          player.play(c)
          playing = c.playId
          break
        }
        case 2:
          if (playing) started(playing)
          break
        case 3:
          if (playing) ended(playing)
          playing = undefined
          break
        case 4:
          player.stop()
          playing = undefined
          break
        case 5:
          player.setAdjusting(rnd(2) === 0)
          break
        case 6:
          player.open(rnd(2) === 0)
          break
        case 7:
          vi.advanceTimersByTime(rnd(200_000))
          break
      }
      assertNoInvisibleClickCatcher()
    }
  })
})
