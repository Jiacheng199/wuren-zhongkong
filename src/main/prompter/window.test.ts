import { EventEmitter } from 'node:events'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { BrowserWindow } from 'electron'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { keepPrompterWindow, loadPrompterWindow } from './window'

const MAIN = { x: 0, y: 0, width: 1920, height: 1040 }
const SIDE = { x: 1920, y: 0, width: 1080, height: 1920 }
const AT_SIDE = { x: 1930, y: 20, width: 1000, height: 1800 }

let dir: string
let file: string
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'wzk-prompter-'))
  file = join(dir, 'prompter-window.json')
})
afterEach(() => {
  vi.useRealTimers()
  rmSync(dir, { recursive: true, force: true })
})

function fakeWindow() {
  let full = false
  const win = Object.assign(new EventEmitter(), {
    bounds: { x: 0, y: 0, width: 720, height: 900 },
    removeMenu: vi.fn(),
    setBounds: vi.fn((b: typeof AT_SIDE) => { win.bounds = b }),
    getNormalBounds: () => win.bounds,
    isDestroyed: () => false,
    isMinimized: () => false,
    isFullScreen: () => full,
    setFullScreen: vi.fn((on: boolean) => { full = on; win.emit(on ? 'enter-full-screen' : 'leave-full-screen') }),
    webContents: new EventEmitter()
  })
  const press = (key: string): boolean => {
    let stopped = false
    win.webContents.emit('before-input-event', { preventDefault: () => { stopped = true } }, { type: 'keyDown', key, isAutoRepeat: false })
    return stopped
  }
  return { win, press, as: win as unknown as BrowserWindow }
}

describe('提词屏窗口的位置和全屏', () => {
  it('没存过、文件坏了：用默认大小，不全屏', () => {
    expect(loadPrompterWindow(file, [MAIN])).toEqual({ fullScreen: false })
    writeFileSync(file, '{坏的')
    expect(loadPrompterWindow(file, [MAIN])).toEqual({ fullScreen: false })
  })

  it('上次放在副屏上全屏：下次照旧；副屏拔掉了就回默认，不在主屏上突然全屏', () => {
    writeFileSync(file, JSON.stringify({ bounds: AT_SIDE, fullScreen: true }))
    expect(loadPrompterWindow(file, [MAIN, SIDE])).toEqual({ bounds: AT_SIDE, fullScreen: true })
    expect(loadPrompterWindow(file, [MAIN])).toEqual({ fullScreen: false })
  })

  it('拖动停下来才存；关窗口时马上存；全屏时存的是全屏前的位置', () => {
    vi.useFakeTimers()
    const t = fakeWindow()
    keepPrompterWindow(t.as, file, { bounds: AT_SIDE, fullScreen: false }, false)
    expect(t.win.bounds).toEqual(AT_SIDE)
    t.win.emit('move')
    vi.advanceTimersByTime(400)
    t.win.emit('move')
    vi.advanceTimersByTime(400)
    expect(() => readFileSync(file)).toThrow()
    vi.advanceTimersByTime(100)
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({ bounds: AT_SIDE, fullScreen: false })
    t.press('F11')
    t.win.emit('close')
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({ bounds: AT_SIDE, fullScreen: true })
  })

  it('F11 来回切，Esc 只在全屏时退出，别的键不拦', () => {
    const t = fakeWindow()
    keepPrompterWindow(t.as, file, { fullScreen: false }, false)
    expect(t.press('Escape')).toBe(false)
    expect(t.press('F11')).toBe(true)
    expect(t.win.isFullScreen()).toBe(true)
    expect(t.press('Escape')).toBe(true)
    expect(t.win.isFullScreen()).toBe(false)
    expect(t.press('a')).toBe(false)
    t.win.emit('closed')
  })

  it('自动化测试里不恢复全屏', () => {
    const t = fakeWindow()
    keepPrompterWindow(t.as, file, { bounds: AT_SIDE, fullScreen: true }, true)
    expect(t.win.setFullScreen).not.toHaveBeenCalled()
  })
})
