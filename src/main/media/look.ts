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
  maximizable: boolean
  fullscreenable: boolean
}

/**
 * Electron 文档写明的透明窗口限制（Windows 上会变黑或失去透明）：不能改大小（拖边）、不能最大化、不能全屏，
 * 开着开发者工具时也不透明。所以透明窗口三样都关掉；改大小走右键菜单的 setContentSize。
 */
export function windowOptionsFor(look: IdleLook): LookWindowOptions {
  if (look === 'transparent') return { transparent: true, frame: false, backgroundColor: '#00000000', resizable: false, hasShadow: false, maximizable: false, fullscreenable: false }
  return { transparent: false, frame: true, backgroundColor: look === 'greenscreen' ? GREEN : '#000000', resizable: true, hasShadow: true, maximizable: true, fullscreenable: true }
}

/**
 * 透明窗口在这台电脑上能不能真的透明。Chromium 在 Windows 上靠显卡合成画透明窗口；显卡加速被关、
 * 显卡被列入黑名单、远程桌面这类情况会退回软件合成，透明窗口就是黑的。
 * gpuCompositing 是 app.getGPUFeatureStatus().gpu_compositing（'enabled'、'enabled_on'、'disabled_software'、'unavailable_software' 等）。
 */
export function transparencyProblem(gpuCompositing: string | undefined): string | undefined {
  if (!gpuCompositing) return undefined
  if (gpuCompositing.startsWith('enabled')) return undefined
  return `这台电脑没有用显卡合成画面（${gpuCompositing}），透明窗口很可能显示成黑的。请改用“绿幕”或“隐藏窗口”`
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

/**
 * 播放窗口这会儿要不要鼠标穿透（setIgnoreMouseEvents(true, { forward: true })）。
 * 原则：窗口看不见、或者运营不需要点它的时候，一律穿透，绝不挡后面窗口（控制台、百应页面）的点击。
 * - 透明：一直穿透（空闲时看不见；播放时画面给直播伴侣采集，运营不用点它）。只有运营在素材设置里
 *   点了“调整播放窗口”（adjusting）时才能拖动、右键，调好点“锁定”或开始播放、3 分钟后自动锁回去。
 * - 隐藏：空闲时窗口是真的 hide 了；播放时显示出来也穿透（就算勾了置顶盖在控制台上，点击也会落到控制台）。
 *   运营点“打开播放窗口”或“调整播放窗口”时可以操作。
 * - 黑屏、绿幕：窗口一直看得见（黑的、绿的），照常可以点、拖、右键。
 */
export function mouseThrough(look: IdleLook, state: { phase: PlayerPhase; forced: boolean; adjusting: boolean }): boolean {
  if (state.adjusting) return false
  if (look === 'transparent') return true
  if (look === 'hidden') return !state.forced
  return false
}

/** 调整模式多久没锁就自动锁回去 */
export const ADJUST_AUTO_LOCK_MS = 3 * 60_000

/** 右键菜单里的常用尺寸 */
export const SIZE_PRESETS: ReadonlyArray<{ label: string; width: number; height: number }> = [
  { label: '竖屏 540×960', width: 540, height: 960 },
  { label: '竖屏 720×1280', width: 720, height: 1280 },
  { label: '横屏 960×540', width: 960, height: 540 },
  { label: '横屏 1280×720', width: 1280, height: 720 }
]
