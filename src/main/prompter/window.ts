/**
 * 提词屏窗口（主播副屏）：记住放在哪、多大、是不是全屏或最大化，存在用户数据目录的 prompter-window.json。
 * F11 或双击切换全屏，Esc 退出全屏。副屏没亮时先开在主屏上，不改记下的副屏位置；副屏亮了自己回去。
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { BaseWindow, screen, webContents, type BrowserWindow, type Rectangle } from 'electron'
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

const mostOn = (r: Rectangle, areas: readonly Rectangle[]): Rectangle | undefined => {
  const [best] = [...areas].sort((a, b) => overlap(r, b) - overlap(r, a))
  return best && overlap(r, best) > 0 ? best : undefined
}

/** 主屏的左上角总在 (0, 0)，任务栏只会让工作区偏开一点 */
const primary = (areas: readonly Rectangle[]): Rectangle => areas.reduce((m, a) => (Math.hypot(a.x, a.y) < Math.hypot(m.x, m.y) ? a : m))

/** 大小一样；主屏换了以后任务栏会跟着搬，差一条任务栏也算 */
const alike = (a: Rectangle, b: Rectangle): boolean => Math.abs(a.width - b.width) <= 64 && Math.abs(a.height - b.height) <= 64

/** 存的时候窗口在 from 这块屏上，它是现在的哪一块；认不准就不给 */
function sameScreen(from: Rectangle, before: readonly Rectangle[], now: readonly Rectangle[]): Rectangle | undefined {
  const main = primary(before)
  // 只是别的屏接上了或断开了
  if (before.length > 1 && [from, main].every((a) => now.some((b) => same(a, b)))) return from
  const [twin, ...twins] = now.filter((a) => alike(a, from))
  if (twin && twins.length === 0 && before.filter((a) => alike(a, from)).length === 1) return twin
  // 大小认不出来（改了缩放、几块屏一样大）：块数没变就主屏对主屏，剩下的只有一块才算
  if (before.length !== now.length || now.length === 1) return undefined
  const nowMain = primary(now)
  if (from === main) return nowMain
  const others = now.filter((a) => a !== nowMain)
  return others.length === 1 ? others[0] : undefined
}

/** 按现在接着的屏幕，决定记下的样子怎么摆 */
export function placeOn(record: PrompterRecord, workAreas: readonly Rectangle[]): PrompterWindowState {
  const { areas = [], ...look } = record
  const { bounds } = look
  if (areas.length === workAreas.length && areas.every((a) => workAreas.some((b) => same(a, b))) && visibleOn(bounds, workAreas)) return look

  const filled = look.fullScreen || look.maximized
  const gone: PrompterWindowState = { fullScreen: false, kept: record }
  const at = (to: Rectangle, moved = bounds): PrompterWindowState => {
    const fitted = fit(moved, to)
    return same(fitted, bounds) ? look : { ...look, bounds: fitted, kept: record }
  }
  // 只剩一块屏时控制台也在这块上，铺满会盖住它
  if (filled && areas.length > 1 && workAreas.length === 1) return gone
  // 主屏一改分辨率、缩放，副屏的坐标就跟着变，所以先认是哪块屏，再按窗口在那块屏里的位置摆
  const from = mostOn(bounds, areas)
  const to = from && sameScreen(from, areas, workAreas)
  if (from && to) return at(to, { ...bounds, x: bounds.x - from.x + to.x, y: bounds.y - from.y + to.y })
  if (from && (filled || areas.length > workAreas.length)) return gone

  // 旧版本的文件没有 areas，没铺满的放错屏也不碍事，都只看坐标。
  // 只搭着一条边的不是原来那块屏；窗口可能比屏幕还大，所以按两个里小的那个算一半
  const best = mostOn(bounds, workAreas)
  if (!best || overlap(bounds, best) * 2 < Math.min(bounds.width * bounds.height, best.width * best.height)) return gone
  return at(best)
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

  /** 窗口照记下的样子摆在哪块屏上；先放在主屏上、那块屏断开过就没有 */
  let home: number | undefined
  /** 最近一次软件或系统摆成的样子：还是这样就是运营没动过，不改文件 */
  let untouched: string | undefined
  /** 屏幕变过，还没处理 */
  let shifted = false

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
    home = plan.bounds && here().id
    untouched = JSON.stringify(look())
  }
  put(state)
  // 照记下的样子摆好的也要存一次：旧版本的文件里没有 areas
  if (!state.kept) untouched = undefined
  let kept: PrompterRecord = state.kept ?? { ...look(), fullScreen: state.fullScreen, ...(state.maximized ? { maximized: true } : {}), areas: workAreas() }

  /** 屏幕变了：窗口还好好地在原来那块屏上就不动它，不然重新摆。系统挪的、缩的不算运营动过 */
  const resettle = (): void => {
    const now = look()
    const stays = here().id === home && now.fullScreen === kept.fullScreen && now.maximized === kept.maximized && visibleOn(win.getBounds(), workAreas())
    if (stays) untouched = JSON.stringify(now)
    else {
      const focused = BaseWindow.getFocusedWindow()
      const page = webContents.getFocusedWebContents()
      put(placeOn(kept, workAreas()))
      // Windows 上最大化、还原会激活窗口，运营正在控制台里打字的话要还给他
      if (focused !== win && win.isFocused()) {
        if (focused) {
          focused.focus()
          page?.focus()
        } else win.blur()
      }
    }
    shifted = false
  }

  let timer: NodeJS.Timeout | undefined
  const save = (closing = false): void => {
    clearTimeout(timer)
    if (win.isDestroyed() || win.isMinimized()) return
    try {
      if (shifted) {
        if (!closing) resettle()
        return
      }
      const now = look()
      if (JSON.stringify(now) === untouched) return
      kept = { ...now, areas: workAreas() }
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
  const onScreens = (): void => {
    shifted = true
    later()
  }
  const onRemoved = (_e: Electron.Event, display: Electron.Display): void => {
    if (display.id === home) home = undefined
    onScreens()
  }
  screen.on('display-removed', onRemoved)
  screen.on('display-added', onScreens)
  screen.on('display-metrics-changed', onScreens)
  win.on('move', later)
  win.on('resize', later)
  win.on('restore', later)
  win.on('enter-full-screen', later)
  win.on('leave-full-screen', later)
  win.on('close', () => save(true))
  win.on('closed', () => {
    clearTimeout(timer)
    screen.off('display-removed', onRemoved)
    screen.off('display-added', onScreens)
    screen.off('display-metrics-changed', onScreens)
  })
  win.webContents.on('before-input-event', (e, input) => {
    if (input.type !== 'keyDown' || input.isAutoRepeat) return
    if (input.key === 'F11') win.setFullScreen(!win.isFullScreen())
    else if (input.key === 'Escape' && win.isFullScreen()) win.setFullScreen(false)
    else return
    e.preventDefault()
  })
}
