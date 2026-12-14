/**
 * “没在播时播放窗口的样子”对窗口的要求（纯函数，单测用）。
 *
 * - black / hidden：普通有边框窗口，黑底。hidden 没在播时把窗口藏起来，只有播视频时才显示（不抢焦点），播完再藏；
 *   播音频时不显示（没有画面要给直播看）。
 * - transparent：无边框透明窗口（Electron 的透明窗口只能在建窗口时定，所以切换要重建窗口）。
 *   Electron 文档写明透明窗口不能可靠地拖边改大小，所以 resizable 关掉，改大小用右键菜单里的几个常用尺寸。
 * - greenscreen：普通有边框窗口，底色 #00FF00。
 * 播音频时那行“正在播放：xxx”只在黑屏下显示（其他几种会进直播画面）。
 */
import type { IdleLook } from './types'

export const GREEN = '#00FF00'

export interface LookWindowOptions {
  transparent: boolean
  frame: boolean
  backgroundColor: string
  resizable: boolean
  hasShadow: boolean
}

export function windowOptionsFor(look: IdleLook): LookWindowOptions {
  if (look === 'transparent') return { transparent: true, frame: false, backgroundColor: '#00000000', resizable: false, hasShadow: false }
  return { transparent: false, frame: true, backgroundColor: look === 'greenscreen' ? GREEN : '#000000', resizable: true, hasShadow: true }
}

/** 换样子时要不要重建窗口：透明、边框这些建好后改不了 */
export function needsRebuild(prev: IdleLook, next: IdleLook): boolean {
  const a = windowOptionsFor(prev)
  const b = windowOptionsFor(next)
  return a.transparent !== b.transparent || a.frame !== b.frame
}

/** 播音频时显不显示“正在播放：xxx” */
export function showsCaption(look: IdleLook): boolean {
  return look === 'black'
}

export type PlayerPhase = 'idle' | 'video' | 'audio'

/**
 * hidden 模式下窗口该不该显示。其他样子返回 undefined（不管，窗口一直开着）。
 * forced：运营点了“打开播放窗口”（摆位置、在直播伴侣里选窗口用），显示到下一次播完为止。
 */
export function hiddenModeVisible(look: IdleLook, phase: PlayerPhase, forced: boolean): boolean | undefined {
  if (look !== 'hidden') return undefined
  return phase === 'video' || forced
}

/** 右键菜单里的常用尺寸 */
export const SIZE_PRESETS: ReadonlyArray<{ label: string; width: number; height: number }> = [
  { label: '竖屏 540×960', width: 540, height: 960 },
  { label: '竖屏 720×1280', width: 720, height: 1280 },
  { label: '横屏 960×540', width: 960, height: 540 },
  { label: '横屏 1280×720', width: 1280, height: 720 }
]
