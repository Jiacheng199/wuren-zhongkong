/**
 * 播放窗口的位置、大小、置顶，存在用户数据目录的 media-player-window.json。
 * 读出来的位置要落在某块屏幕上（运营拔了副屏以后，窗口不能开到看不见的地方）。
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'

export interface Rect {
  x: number
  y: number
  width: number
  height: number
}

export interface PlayerWindowState {
  bounds?: Rect
  alwaysOnTop: boolean
}

export const DEFAULT_PLAYER_SIZE = { width: 540, height: 960 } as const
export const MIN_PLAYER_SIZE = { width: 160, height: 90 } as const

const num = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) ? Math.round(v) : undefined)

export function parseWindowState(raw: unknown): PlayerWindowState {
  const r = typeof raw === 'object' && raw !== null ? (raw as Record<string, unknown>) : {}
  const b = typeof r['bounds'] === 'object' && r['bounds'] !== null ? (r['bounds'] as Record<string, unknown>) : undefined
  const x = num(b?.['x'])
  const y = num(b?.['y'])
  const width = num(b?.['width'])
  const height = num(b?.['height'])
  const bounds =
    x !== undefined && y !== undefined && width !== undefined && height !== undefined && width >= MIN_PLAYER_SIZE.width && height >= MIN_PLAYER_SIZE.height && width <= 10000 && height <= 10000
      ? { x, y, width, height }
      : undefined
  return { alwaysOnTop: r['alwaysOnTop'] === true, ...(bounds ? { bounds } : {}) }
}

/** 窗口和某块屏幕的工作区至少重叠 80×40 像素才算看得见；看不见就不用存的位置 */
export function visibleOn(bounds: Rect, workAreas: readonly Rect[]): boolean {
  return workAreas.some((a) => {
    const w = Math.min(bounds.x + bounds.width, a.x + a.width) - Math.max(bounds.x, a.x)
    const h = Math.min(bounds.y + bounds.height, a.y + a.height) - Math.max(bounds.y, a.y)
    return w >= 80 && h >= 40
  })
}

export function loadWindowState(path: string): PlayerWindowState {
  try {
    if (!existsSync(path)) return { alwaysOnTop: false }
    return parseWindowState(JSON.parse(readFileSync(path, 'utf8')))
  } catch {
    return { alwaysOnTop: false }
  }
}

export function saveWindowState(path: string, state: PlayerWindowState): void {
  try {
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, JSON.stringify(state), 'utf8')
  } catch (e) {
    console.warn('[media] 播放窗口位置存不了:', e instanceof Error ? e.message : e)
  }
}
