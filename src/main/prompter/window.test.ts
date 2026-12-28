import { EventEmitter } from 'node:events'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { BrowserWindow, Rectangle } from 'electron'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

interface FakeDisplay { id: number; bounds: Rectangle; workArea: Rectangle }
type FakeScreen = EventEmitter & { displays: FakeDisplay[]; getAllDisplays(): FakeDisplay[]; getDisplayMatching(r: Rectangle): FakeDisplay }

const { screen, focus } = vi.hoisted(() => ({ screen: {} as FakeScreen, focus: { window: null as unknown, page: null as unknown } }))
vi.mock('electron', () => ({
  screen,
  BaseWindow: { getFocusedWindow: () => focus.window },
  webContents: { getFocusedWebContents: () => focus.page }
}))

import { keepPrompterWindow, loadPrompterWindow, placeOn } from './window'

const MAIN = { x: 0, y: 0, width: 1920, height: 1040 }
const SIDE = { x: 1920, y: 0, width: 1080, height: 1920 }
const AT_SIDE = { x: 1930, y: 20, width: 1000, height: 1800 }
const ON_MAIN = { x: 600, y: 70, width: 720, height: 900 }
const mainDisplay: FakeDisplay = { id: 1, bounds: { ...MAIN, height: 1080 }, workArea: MAIN }
const sideDisplay: FakeDisplay = { id: 2, bounds: SIDE, workArea: SIDE }

const shared = (a: Rectangle, b: Rectangle): number =>
  Math.max(0, Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x)) * Math.max(0, Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y))
Object.assign(screen, EventEmitter.prototype, {
  getAllDisplays: () => screen.displays,
  getDisplayMatching: (r: Rectangle) => [...screen.displays].sort((a, b) => shared(r, b.bounds) - shared(r, a.bounds))[0]
})

let dir: string
let file: string
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'wzk-prompter-'))
  file = join(dir, 'prompter-window.json')
  screen.removeAllListeners()
  screen.displays = [mainDisplay, sideDisplay]
  focus.window = focus.page = null
})
afterEach(() => {
  vi.useRealTimers()
  rmSync(dir, { recursive: true, force: true })
})

const areas = (): Rectangle[] => screen.displays.map((d) => d.workArea)
const saved = (): unknown => JSON.parse(readFileSync(file, 'utf8'))
const unplug = (): void => {
  screen.displays = [mainDisplay]
  screen.emit('display-removed', {}, sideDisplay)
}
const plugIn = (): void => {
  screen.displays = [mainDisplay, sideDisplay]
  screen.emit('display-added', {}, sideDisplay)
}

/** normal 是没铺满时的位置；铺满时窗口占满它所在的那块屏 */
function fakeWindow() {
  let look: 'normal' | 'full' | 'max' = 'normal'
  let filled: FakeDisplay | undefined
  const become = (next: typeof look): void => {
    look = next
    filled = next === 'normal' ? undefined : screen.getDisplayMatching(win.normal)
    win.emit('resize')
  }
  const win = Object.assign(new EventEmitter(), {
    normal: ON_MAIN as Rectangle,
    removeMenu: vi.fn(),
    getBounds: () => (filled ? (look === 'full' ? filled.bounds : filled.workArea) : win.normal),
    getNormalBounds: () => win.normal,
    setBounds: vi.fn((b: Rectangle) => { win.normal = b }),
    isDestroyed: () => false,
    isMinimized: () => false,
    isFullScreen: () => look === 'full',
    isMaximized: () => look === 'max',
    // Windows 上最大化、还原会激活窗口
    maximize: vi.fn(() => { focus.window = win; become('max') }),
    unmaximize: vi.fn(() => { focus.window = win; become('normal') }),
    isFocused: () => focus.window === win,
    blur: vi.fn(() => { focus.window = null }),
    setFullScreen: vi.fn((on: boolean) => become(on ? 'full' : 'normal')),
    webContents: new EventEmitter()
  })
  const press = (key: string): boolean => {
    let stopped = false
    win.webContents.emit('before-input-event', { preventDefault: () => { stopped = true } }, { type: 'keyDown', key, isAutoRepeat: false })
    return stopped
  }
  /** 运营拖动，或系统把窗口搬走：铺满的窗口搬过去还是铺满，“原来的位置”不跟着变 */
  const moveTo = (to: Rectangle | FakeDisplay): void => {
    if ('id' in to) filled = to
    else win.normal = to
    win.emit('move')
  }
  return { win, press, moveTo, as: win as unknown as BrowserWindow }
}

/** 照文件打开一次提词屏 */
function open(quiet = false) {
  const t = fakeWindow()
  keepPrompterWindow(t.as, file, loadPrompterWindow(file, areas()), quiet)
  const close = (): void => {
    t.win.emit('close')
    t.win.emit('closed')
  }
  return { ...t, close }
}

describe('按现在的屏幕决定怎么摆', () => {
  it('没存过、文件坏了：用默认大小，不全屏', () => {
    expect(loadPrompterWindow(file, [MAIN])).toEqual({ fullScreen: false })
    writeFileSync(file, '{坏的')
    expect(loadPrompterWindow(file, [MAIN])).toEqual({ fullScreen: false })
  })

  it('旧版本的文件：副屏在就照旧全屏；副屏不在就回默认，记下的样子留着', () => {
    const old = { bounds: AT_SIDE, fullScreen: true }
    writeFileSync(file, JSON.stringify(old))
    expect(loadPrompterWindow(file, [MAIN, SIDE])).toEqual(old)
    expect(loadPrompterWindow(file, [MAIN])).toEqual({ fullScreen: false, kept: old })
  })

  it('屏幕没变：伸出屏幕外一截也照原样，不挪', () => {
    const record = { bounds: { x: 1500, y: 700, width: 720, height: 900 }, fullScreen: false, areas: [MAIN, SIDE] }
    expect(placeOn(record, [SIDE, MAIN])).toEqual({ bounds: record.bounds, fullScreen: false })
  })

  it('副屏没了，窗口还有一条边搭在主屏上：不当成还在，不在主屏上全屏', () => {
    const record = { bounds: { x: 1800, y: 20, width: 1000, height: 1000 }, fullScreen: true }
    expect(placeOn(record, [MAIN, SIDE]).fullScreen).toBe(true)
    expect(placeOn(record, [MAIN])).toEqual({ fullScreen: false, kept: record })
  })

  it('原来的主屏没了，剩下的屏坐标变成从 0 算：铺满的不恢复，普通窗口照旧', () => {
    const normal = { bounds: ON_MAIN, fullScreen: false, areas: [MAIN, { ...MAIN, x: 1920 }] }
    expect(placeOn({ ...normal, fullScreen: true }, [MAIN])).toMatchObject({ fullScreen: false, kept: { fullScreen: true } })
    expect(placeOn({ ...normal, maximized: true }, [MAIN])).not.toHaveProperty('maximized')
    expect(placeOn(normal, [MAIN])).toEqual({ bounds: ON_MAIN, fullScreen: false })
  })

  const side = (x: number, y = 0): Rectangle => ({ x, y, width: 1080, height: 1920 })
  const small = { ...MAIN, width: 1280, height: 680 }
  const twin = { ...MAIN, x: 1920 }
  const at = (x: number, y: number): Rectangle => ({ x, y, width: 720, height: 900 })
  it.each<[string, Rectangle[], Rectangle, Rectangle[], Rectangle]>([
    ['主屏换成更宽的，副屏右移', [MAIN, SIDE], at(1980, 60), [{ ...MAIN, width: 2560, height: 1400 }, side(2560)], at(2620, 60)],
    ['主屏缩放 150% 改成 100%', [small, side(1280)], at(1290, 20), [MAIN, SIDE], at(1930, 20)],
    ['主屏缩放 125% 改成 100%，窗口贴着副屏左边', [{ ...MAIN, width: 1536, height: 824 }, side(1536)], at(1536, 0), [MAIN, SIDE], at(1920, 0)],
    ['主屏缩放 100% 改成 150%，副屏左移', [MAIN, SIDE], at(2100, 60), [small, side(1280)], at(1460, 60)],
    ['存的时候只剩副屏，任务栏也在上面', [{ ...side(0), height: 1872 }], at(10, 20), [MAIN, SIDE], at(1930, 20)],
    ['副屏缩放改成 150%，窗口原来在下半截', [MAIN, SIDE], at(2100, 900), [MAIN, { x: 1920, y: 0, width: 720, height: 1280 }], at(1920, 380)],
    ['副屏竖的转成横的', [MAIN, SIDE], at(2100, 900), [MAIN, { ...twin, height: 1080 }], at(2100, 180)],
    ['两块屏一样大，主屏改了缩放', [MAIN, twin], at(1930, 20), [small, { ...twin, x: 1280 }], at(1290, 20)],
    ['副屏改成了主屏', [MAIN, SIDE], at(1930, 20), [side(0), { ...MAIN, x: -1920 }], at(10, 20)],
    ['多接了一块和副屏一样大的', [MAIN, SIDE], at(1930, 20), [MAIN, SIDE, side(3000)], at(1930, 20)]
  ])('屏幕排布变了，还在原来那块屏上铺满：%s', (_name, areas, bounds, now, want) => {
    expect(placeOn({ bounds, fullScreen: true, areas }, now)).toMatchObject({ bounds: want, fullScreen: true })
    expect(placeOn({ bounds, fullScreen: false, maximized: true, areas }, [...now].reverse())).toMatchObject({ bounds: want, maximized: true })
  })

  it.each<[string, Rectangle[], Rectangle, Rectangle[]]>([
    ['存的时候只有一块，现在两块一样大', [MAIN], at(10, 20), [MAIN, twin]],
    ['一直只有一块，但换了大小', [side(0)], at(10, 20), [MAIN]],
    ['三块屏，窗口那块改了缩放', [MAIN, SIDE, side(3000)], at(1930, 20), [MAIN, { ...small, x: 1920 }, side(3200)]]
  ])('认不准是哪块屏就不铺满：%s', (_name, areas, bounds, now) => {
    const record = { bounds, fullScreen: true, areas }
    expect(placeOn(record, now)).toEqual({ fullScreen: false, kept: record })
  })

  it('副屏没了、主屏又变宽到盖过原来的坐标：普通窗口也不当成还在', () => {
    const record = { bounds: at(1980, 60), fullScreen: false, areas: [MAIN, SIDE] }
    expect(placeOn(record, [{ ...MAIN, width: 3840 }])).toEqual({ fullScreen: false, kept: record })
  })

  it('副屏变得比窗口小：缩进去', () => {
    const record = { bounds: AT_SIDE, fullScreen: true, areas: [MAIN, SIDE] }
    const tiny = { x: 1920, y: 0, width: 540, height: 960 }
    expect(placeOn(record, [MAIN, tiny])).toEqual({ bounds: tiny, fullScreen: true, kept: record })
  })

  it('副屏在左边、在上面（负坐标），任务栏在左边、在上面：标题栏不会留在屏幕外', () => {
    const left = { x: -1080, y: -400, width: 1080, height: 1920 }
    const at = { x: -1070, y: -390, width: 1000, height: 1800 }
    expect(placeOn({ bounds: at, fullScreen: true, areas: [MAIN, left] }, [MAIN, left])).toEqual({ bounds: at, fullScreen: true })
    const lower = { ...left, y: -200 }
    expect(placeOn({ bounds: at, fullScreen: false, areas: [MAIN, left] }, [MAIN, lower]).bounds).toEqual({ ...at, y: -190 })
    const taskbar = { x: 60, y: 48, width: 1860, height: 1032 }
    expect(placeOn({ bounds: { x: 0, y: 0, width: 720, height: 900 }, fullScreen: false, areas: [MAIN] }, [taskbar]).bounds)
      .toEqual({ x: 60, y: 48, width: 720, height: 900 })
  })
})

describe('提词屏窗口的位置和全屏', () => {
  it('拖动停下来才存；关窗口时马上存；全屏时存的是全屏前的位置', () => {
    vi.useFakeTimers()
    const t = open()
    t.moveTo(AT_SIDE)
    vi.advanceTimersByTime(400)
    t.moveTo(AT_SIDE)
    vi.advanceTimersByTime(400)
    expect(saved).toThrow()
    vi.advanceTimersByTime(100)
    expect(saved()).toEqual({ bounds: AT_SIDE, fullScreen: false, areas: areas() })
    t.press('F11')
    t.close()
    expect(saved()).toEqual({ bounds: AT_SIDE, fullScreen: true, areas: areas() })
  })

  it('F11 来回切，Esc 只在全屏时退出，别的键不拦', () => {
    const t = open()
    expect(t.press('Escape')).toBe(false)
    expect(t.press('F11')).toBe(true)
    expect(t.win.isFullScreen()).toBe(true)
    expect(t.press('Escape')).toBe(true)
    expect(t.win.isFullScreen()).toBe(false)
    expect(t.press('a')).toBe(false)
    t.win.emit('closed')
  })

  it('最大化也记住，先摆到副屏再最大化；退出最大化后不再记', () => {
    const first = open()
    first.moveTo(AT_SIDE)
    first.win.maximize()
    first.close()
    expect(saved()).toEqual({ bounds: AT_SIDE, fullScreen: false, maximized: true, areas: areas() })

    const second = open()
    expect(second.win.maximize).toHaveBeenCalledTimes(1)
    expect(second.win.getBounds()).toEqual(SIDE)
    second.win.unmaximize()
    second.close()
    expect(saved()).toEqual({ bounds: AT_SIDE, fullScreen: false, areas: areas() })
  })

  it.each([{ fullScreen: true }, { fullScreen: false, maximized: true }])('自动化测试里不恢复铺满 %j', (look) => {
    writeFileSync(file, JSON.stringify({ bounds: AT_SIDE, ...look }))
    const t = open(true)
    expect(t.win.setFullScreen).not.toHaveBeenCalled()
    expect(t.win.maximize).not.toHaveBeenCalled()
    expect(t.win.normal).toEqual(AT_SIDE)
  })

  it('铺满在副屏上、系统给的原位置还在主屏：存成副屏里的位置，下次在副屏上铺满', () => {
    const t = open()
    t.press('F11')
    t.moveTo(sideDisplay)
    t.close()
    expect(saved()).toMatchObject({ bounds: { x: 1920, y: 70, width: 720, height: 900 }, fullScreen: true })
    expect(open().win.getBounds()).toEqual(SIDE)
  })

  it('两块屏缩放不同，第一次摆的大小不对：再摆一次', () => {
    writeFileSync(file, JSON.stringify({ bounds: AT_SIDE, fullScreen: false }))
    const t = fakeWindow()
    t.win.setBounds.mockImplementationOnce((b) => { t.win.normal = { ...b, width: 1500, height: 2700 } })
    keepPrompterWindow(t.as, file, loadPrompterWindow(file, areas()), false)
    expect(t.win.normal).toEqual(AT_SIDE)
  })
})

describe('副屏没亮、断开、又亮了', () => {
  const record = { bounds: AT_SIDE, fullScreen: true, areas: [MAIN, SIDE] }
  beforeEach(() => {
    vi.useFakeTimers()
    writeFileSync(file, JSON.stringify(record))
  })

  it('副屏没亮时打开又关掉：文件不变，副屏亮了再开还是副屏全屏', () => {
    screen.displays = [mainDisplay]
    const t = open()
    expect(t.win.isFullScreen()).toBe(false)
    expect(t.win.normal).toEqual(ON_MAIN)
    t.win.emit('move')
    vi.advanceTimersByTime(500)
    t.close()
    expect(saved()).toEqual(record)
    screen.displays = [mainDisplay, sideDisplay]
    expect(open().win.getBounds()).toEqual(SIDE)
  })

  it('副屏没亮时运营挪过、最大化过：以新的为准，副屏亮了也不动它', () => {
    screen.displays = [mainDisplay]
    const t = open()
    t.moveTo({ ...ON_MAIN, x: 100 })
    vi.advanceTimersByTime(500)
    expect(saved()).toEqual({ bounds: { ...ON_MAIN, x: 100 }, fullScreen: false, areas: [MAIN] })
    plugIn()
    vi.advanceTimersByTime(500)
    expect(t.win.normal).toEqual({ ...ON_MAIN, x: 100 })
    t.close()

    screen.displays = [mainDisplay]
    writeFileSync(file, JSON.stringify(record))
    const again = open()
    again.win.maximize()
    again.close()
    expect(saved()).toEqual({ bounds: ON_MAIN, fullScreen: false, maximized: true, areas: [MAIN] })
  })

  it('开着时副屏断开，系统把全屏的窗口搬到主屏：退出全屏、收进主屏，不改记录；副屏回来自己回去', () => {
    const t = open()
    t.moveTo(mainDisplay)
    unplug()
    vi.advanceTimersByTime(500)
    expect(t.win.isFullScreen()).toBe(false)
    expect(t.win.getBounds()).toEqual({ x: 920, y: 0, width: 1000, height: 1040 })
    vi.advanceTimersByTime(5000)
    expect(saved()).toEqual(record)

    plugIn()
    // Windows 11 会自己把窗口搬回去，但不会恢复全屏
    t.moveTo(AT_SIDE)
    vi.advanceTimersByTime(500)
    expect(t.win.getBounds()).toEqual(SIDE)
    expect(t.win.isFullScreen()).toBe(true)
    vi.advanceTimersByTime(5000)
    t.close()
    expect(saved()).toEqual(record)
  })

  it('副屏断开后马上关窗口、断一下又接上：记录都不变', () => {
    const t = open()
    t.moveTo(mainDisplay)
    unplug()
    t.close()
    expect(saved()).toEqual(record)

    screen.displays = [mainDisplay, sideDisplay]
    const again = open()
    again.moveTo(mainDisplay)
    unplug()
    vi.advanceTimersByTime(200)
    plugIn()
    vi.advanceTimersByTime(500)
    expect(again.win.getBounds()).toEqual(SIDE)
    again.close()
    expect(saved()).toEqual(record)
  })

  it('没铺满的窗口，副屏断一下又接上，系统搬回来时缩小了：摆回原来的大小', () => {
    writeFileSync(file, JSON.stringify({ ...record, fullScreen: false }))
    const t = open()
    unplug()
    vi.advanceTimersByTime(200)
    plugIn()
    t.moveTo({ ...AT_SIDE, height: 1040 })
    vi.advanceTimersByTime(500)
    expect(t.win.normal).toEqual(AT_SIDE)
    t.close()
  })

  /** 主屏断开，副屏变成主屏、坐标从 0 算起，系统带着窗口一起挪 */
  const unplugMain = (t: ReturnType<typeof open>): void => {
    const alone = { x: 0, y: 0, width: 1080, height: 1920 }
    screen.displays = [{ ...sideDisplay, bounds: alone, workArea: alone }]
    screen.emit('display-removed', {}, mainDisplay)
    t.win.normal = { ...AT_SIDE, x: 10 }
    t.moveTo(screen.displays[0]!)
  }

  it('主屏先断开：副屏上的窗口不动，也不改记录；下次两块都亮还在副屏', () => {
    const t = open()
    unplugMain(t)
    vi.advanceTimersByTime(5000)
    expect(t.win.setFullScreen).toHaveBeenCalledTimes(1)
    t.close()
    expect(saved()).toEqual(record)
  })

  it('主屏先断开、副屏后断开，再都回来：回到副屏全屏，不盖住主屏', () => {
    const t = open()
    unplugMain(t)
    vi.advanceTimersByTime(5000)
    unplug()
    t.moveTo(mainDisplay)
    vi.advanceTimersByTime(5000)
    expect(t.win.isFullScreen()).toBe(false)
    plugIn()
    vi.advanceTimersByTime(5000)
    expect(t.win.getBounds()).toEqual(SIDE)
    t.close()
    expect(saved()).toEqual(record)
  })

  it('先放在主屏时主屏改了分辨率，系统把窗口挪动、缩小：不算运营动过；之后真挪了才存', () => {
    screen.displays = [mainDisplay]
    const t = open()
    const low = { ...MAIN, width: 1280, height: 680 }
    screen.displays = [{ ...mainDisplay, bounds: { ...low, height: 720 }, workArea: low }]
    screen.emit('display-metrics-changed', {}, screen.displays[0], ['workArea'])
    t.moveTo({ x: 400, y: 0, width: 720, height: 680 })
    vi.advanceTimersByTime(5000)
    expect(saved()).toEqual(record)
    plugIn()
    vi.advanceTimersByTime(5000)
    expect(t.win.getBounds()).toEqual(SIDE)

    unplug()
    vi.advanceTimersByTime(500)
    t.moveTo(ON_MAIN)
    vi.advanceTimersByTime(500)
    expect(saved()).toEqual({ bounds: ON_MAIN, fullScreen: false, areas: [MAIN] })
    t.close()
  })

  it('开着时主屏变宽，窗口坐标没跟着副屏走、落进了主屏：摆回副屏', () => {
    const t = open()
    const wide = { ...MAIN, width: 2560 }
    const shifted = { ...SIDE, x: 2560 }
    screen.displays = [{ ...mainDisplay, bounds: wide, workArea: wide }, { ...sideDisplay, bounds: shifted, workArea: shifted }]
    screen.emit('display-metrics-changed', {}, screen.displays[0], ['bounds'])
    t.moveTo(screen.displays[0]!)
    vi.advanceTimersByTime(500)
    expect(t.win.getBounds()).toEqual(shifted)
    t.close()
    expect(saved()).toEqual(record)
  })

  it('自己收回来、再铺满时不抢焦点：运营在控制台打字接着打，在别的软件里就让回去', () => {
    writeFileSync(file, JSON.stringify({ ...record, fullScreen: false, maximized: true }))
    const t = open()
    const page = { focus: vi.fn() }
    const main = { isDestroyed: () => false, focus: vi.fn(() => { focus.window = main }) }
    focus.window = main
    focus.page = page
    t.moveTo(mainDisplay)
    unplug()
    vi.advanceTimersByTime(500)
    expect(t.win.isMaximized()).toBe(false)
    expect(focus.window).toBe(main)
    expect(page.focus).toHaveBeenCalledTimes(1)

    focus.window = focus.page = null
    plugIn()
    vi.advanceTimersByTime(500)
    expect(t.win.getBounds()).toEqual(SIDE)
    expect(t.win.blur).toHaveBeenCalledTimes(1)
    expect(focus.window).toBeNull()
    t.close()
  })

  it('断开的是别的屏：不动窗口', () => {
    writeFileSync(file, JSON.stringify({ bounds: ON_MAIN, fullScreen: true, areas: [MAIN, SIDE] }))
    const t = open()
    unplug()
    vi.advanceTimersByTime(500)
    expect(t.win.setFullScreen).toHaveBeenCalledTimes(1)
    expect(t.win.isFullScreen()).toBe(true)
    t.close()
  })

  it('摆窗口时出错不往外抛；关掉以后不再听屏幕变化', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const t = open()
    t.win.setBounds.mockImplementationOnce(() => { throw new Error('窗口没了') })
    unplug()
    expect(() => vi.advanceTimersByTime(500)).not.toThrow()
    expect(warn).toHaveBeenCalledTimes(1)
    warn.mockRestore()
    t.close()
    expect(screen.eventNames()).toEqual([])
  })
})
