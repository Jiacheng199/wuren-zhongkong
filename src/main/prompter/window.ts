/**
 * 提词屏窗口（主播副屏）：记住放在哪、多大、是不是全屏，存在用户数据目录的 prompter-window.json。
 * F11 或双击切换全屏，Esc 退出全屏。副屏拔掉以后不用存的位置，免得开到看不见的地方。
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import type { BrowserWindow, Rectangle } from 'electron'
import { parseWindowState, visibleOn } from '../media/windowState'

export interface PrompterWindowState {
  bounds?: Rectangle
  fullScreen: boolean
}

export const PROMPTER_MIN_SIZE = { width: 360, height: 360 } as const

/** 读存下的样子；位置不在任何一块屏幕上就连全屏一起作废 */
export function loadPrompterWindow(path: string, workAreas: readonly Rectangle[]): PrompterWindowState {
  try {
    if (!existsSync(path)) return { fullScreen: false }
    const raw: unknown = JSON.parse(readFileSync(path, 'utf8'))
    const { bounds } = parseWindowState(raw)
    if (!bounds || !visibleOn(bounds, workAreas)) return { fullScreen: false }
    return { bounds, fullScreen: (raw as { fullScreen?: unknown }).fullScreen === true }
  } catch {
    return { fullScreen: false }
  }
}

/** 接上记位置和全屏快捷键。quiet：自动化测试里不真的全屏 */
export function keepPrompterWindow(win: BrowserWindow, path: string, state: PrompterWindowState, quiet: boolean): void {
  // 主播副屏上不要菜单栏；F11 由下面自己处理（去掉菜单以后菜单里的快捷键也没了）
  win.removeMenu()
  if (state.bounds) {
    // Windows 上两块屏幕缩放不一样时，建窗口时给的大小会按主屏算，建好后再摆一次才准
    win.setBounds(state.bounds)
  }
  if (state.fullScreen && !quiet) win.setFullScreen(true)

  let timer: NodeJS.Timeout | undefined
  const save = (): void => {
    clearTimeout(timer)
    if (win.isDestroyed() || win.isMinimized()) return
    try {
      mkdirSync(dirname(path), { recursive: true })
      writeFileSync(path, JSON.stringify({ bounds: win.getNormalBounds(), fullScreen: win.isFullScreen() }), 'utf8')
    } catch (e) {
      console.warn('[prompter] 窗口位置存不了:', e instanceof Error ? e.message : e)
    }
  }
  const later = (): void => {
    clearTimeout(timer)
    timer = setTimeout(save, 500)
  }
  win.on('move', later)
  win.on('resize', later)
  win.on('enter-full-screen', later)
  win.on('leave-full-screen', later)
  win.on('close', save)
  win.on('closed', () => clearTimeout(timer))
  win.webContents.on('before-input-event', (e, input) => {
    if (input.type !== 'keyDown' || input.isAutoRepeat) return
    if (input.key === 'F11') win.setFullScreen(!win.isFullScreen())
    else if (input.key === 'Escape' && win.isFullScreen()) win.setFullScreen(false)
    else return
    e.preventDefault()
  })
}
