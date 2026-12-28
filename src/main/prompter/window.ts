/**
 * 提词屏窗口（主播副屏）：记住放在哪、多大、是不是全屏或最大化，存在用户数据目录的 prompter-window.json。
 * F11 或双击切换全屏，Esc 退出全屏。副屏没亮时先开在主屏上，不改记下的副屏位置；副屏亮了自己回去。
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { screen, type BrowserWindow, type Rectangle } from 'electron'
import { parseWindowState, visibleOn } from '../media/windowState'

interface Look {
  bounds: Rectangle
  fullScreen: boolean
  maximized?: boolean
}

/** 文件里存的。areas：存的时候各块屏幕的工作区，旧版本的文件没有 */
interface PrompterRecord extends Look {
  areas?: Rectangle[]
}

export interface PrompterWindowState extends Partial<Look> {
  fullScreen: boolean
  /** 有这一项：现在的屏幕没法照记下的样子摆。运营没动过窗口就不能改文件 */
  kept?: PrompterRecord
}

export const PROMPTER_MIN_SIZE = { width: 360, height: 360 } as const

const same = (a: Rectangle, b: Rectangle): boolean => a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height

const overlap = (a: Rectangle, b: Rectangle): number =>
  Math.max(0, Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x)) * Math.max(0, Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y))

/** 收进这块工作区：太大就缩，出界就挪回来 */
function fit(r: Rectangle, area: Rectangle): Rectangle {
  const width = Math.min(r.width, area.width)
  const height = Math.min(r.height, area.height)
  return {
    x: Math.min(Math.max(r.x, area.x), area.x + area.width - width),
    y: Math.min(Math.max(r.y, area.y), area.y + area.height - height),
    width,
    height
  }
}

/** 按现在接着的屏幕，决定记下的样子怎么摆 */
export function placeOn(record: PrompterRecord, workAreas: readonly Rectangle[]): PrompterWindowState {
  const { areas, ...look } = record
  const { bounds } = look
  if (areas?.length === workAreas.length && areas.every((a) => workAreas.some((b) => same(a, b))) && visibleOn(bounds, workAreas)) return look

  const gone: PrompterWindowState = { fullScreen: false, kept: record }
  // 只剩一块屏时控制台也在这块上。剩下的屏会变成主屏、坐标从 0 算起，光看坐标会当成原来那块
  if ((look.fullScreen || look.maximized) && areas && areas.length > 1 && workAreas.length === 1) return gone
  const [best] = [...workAreas].sort((a, b) => overlap(bounds, b) - overlap(bounds, a))
  // 只搭着一条边的不是原来那块屏；缩放调大后窗口会比屏幕还大，所以按两个里小的那个算一半
  if (!best || overlap(bounds, best) * 2 < Math.min(bounds.width * bounds.height, best.width * best.height)) return gone
  const fitted = fit(bounds, best)
  return same(fitted, bounds) ? look : { ...look, bounds: fitted, kept: record }
}

function parseRecord(raw: unknown): PrompterRecord | undefined {
  const { bounds } = parseWindowState(raw)
  if (!bounds) return undefined
  const { fullScreen, maximized, areas } = raw as Record<string, unknown>
  return {
    bounds,
    fullScreen: fullScreen === true,
    ...(maximized === true ? { maximized } : {}),
    ...(Array.isArray(areas) ? { areas: areas.flatMap((a) => parseWindowState({ bounds: a }).bounds ?? []) } : {})
  }
}

/** 读存下的样子；没存过、文件坏了就用默认的 */
export function loadPrompterWindow(path: string, workAreas: readonly Rectangle[]): PrompterWindowState {
  try {
    const record = existsSync(path) ? parseRecord(JSON.parse(readFileSync(path, 'utf8'))) : undefined
    return record ? placeOn(record, workAreas) : { fullScreen: false }
  } catch {
    return { fullScreen: false }
  }
}

/** 接上记位置和全屏快捷键。quiet：自动化测试里不真的全屏、最大化（最大化会把隐藏的窗口显示出来） */
export function keepPrompterWindow(win: BrowserWindow, path: string, state: PrompterWindowState, quiet: boolean): void {
  // 主播副屏上不要菜单栏；F11 由下面自己处理（去掉菜单以后菜单里的快捷键也没了）
  win.removeMenu()

  const workAreas = (): Rectangle[] => screen.getAllDisplays().map((d) => d.workArea)
  const here = (): Electron.Display => screen.getDisplayMatching(win.getBounds())
  const look = (): Look => {
    const fullScreen = win.isFullScreen()
    const maximized = win.isMaximized()
    const normal = win.getNormalBounds()
    return {
      // 从主屏直接拖到副屏顶边最大化、全屏时用 Win+Shift+方向键换屏，系统给的“原来的位置”可能还在主屏上，
      // 照着恢复会在主屏上铺满
      bounds: fullScreen || maximized ? fit(normal, here().workArea) : normal,
      fullScreen,
      ...(maximized ? { maximized } : {})
    }
  }

  /** 窗口所在屏幕的编号；那块屏断开过就清掉 */
  let home: number | undefined
  let kept: PrompterRecord
  /** 没能照记下的样子摆时，刚摆好的样子 */
  let untouched: string | undefined
  let arranged = ''

  const put = (plan: PrompterWindowState): void => {
    // 副屏断开后，系统会把铺满的窗口原样搬到主屏，盖住控制台
    if (win.isFullScreen()) win.setFullScreen(false)
    if (win.isMaximized()) win.unmaximize()
    const bounds = plan.bounds ?? fit(win.getBounds(), here().workArea)
    win.setBounds(bounds)
    // Windows 上两块屏幕缩放不一样时，给的大小会按窗口原来那块屏算，挪过去以后再摆一次才准
    if (!same(win.getBounds(), bounds)) win.setBounds(bounds)
    if (plan.fullScreen && !quiet) win.setFullScreen(true)
    else if (plan.maximized && !quiet) win.maximize()
    home = here().id
    arranged = JSON.stringify(plan)
    untouched = plan.kept && JSON.stringify(look())
  }
  put(state)
  kept = state.kept ?? { ...look(), fullScreen: state.fullScreen, ...(state.maximized ? { maximized: true } : {}), areas: workAreas() }

  let timer: NodeJS.Timeout | undefined
  const save = (closing = false): void => {
    clearTimeout(timer)
    if (win.isDestroyed() || win.isMinimized()) return
    try {
      if (home === undefined || untouched !== undefined) {
        const plan = placeOn(kept, workAreas())
        if (home === undefined || JSON.stringify(plan) !== arranged) {
          if (!closing) put(plan)
          return
        }
        if (JSON.stringify(look()) === untouched) return
      }
      kept = { ...look(), areas: workAreas() }
      home = here().id
      untouched = undefined
      mkdirSync(dirname(path), { recursive: true })
      writeFileSync(path, JSON.stringify(kept), 'utf8')
    } catch (e) {
      console.warn('[prompter] 窗口位置存不了:', e instanceof Error ? e.message : e)
    }
  }
  const later = (): void => {
    clearTimeout(timer)
    timer = setTimeout(save, 500)
  }
  const onRemoved = (_e: Electron.Event, display: Electron.Display): void => {
    if (display.id === home) home = undefined
    later()
  }
  screen.on('display-removed', onRemoved)
  screen.on('display-added', later)
  screen.on('display-metrics-changed', later)
  win.on('move', later)
  win.on('resize', later)
  win.on('restore', later)
  win.on('enter-full-screen', later)
  win.on('leave-full-screen', later)
  win.on('close', () => save(true))
  win.on('closed', () => {
    clearTimeout(timer)
    screen.off('display-removed', onRemoved)
    screen.off('display-added', later)
    screen.off('display-metrics-changed', later)
  })
  win.webContents.on('before-input-event', (e, input) => {
    if (input.type !== 'keyDown' || input.isAutoRepeat) return
    if (input.key === 'F11') win.setFullScreen(!win.isFullScreen())
    else if (input.key === 'Escape' && win.isFullScreen()) win.setFullScreen(false)
    else return
    e.preventDefault()
  })
}
