/**
 * 素材倒计时（RD-0037、RD-0094）：提词屏整段显示还剩多久，最后几秒放大数数（默认 3 秒，可设）；控制台素材条上显示还剩几秒（不跟着提词屏的开关走）。
 * 只是显示，不改播放、触发、冷却、防回声。
 *
 * 结束时间（endsAt，主进程时钟的毫秒时间戳）由调度在播放中算出来放进状态；拿不准就不给，界面就不显示倒计时：
 * - 循环播放：到“循环最长时长”调度会停，结束时间是确定的。
 * - 不循环、知道时长：开始时间 + 时长；播放中播放窗口会报当前位置、OBS 会隔几秒读一次真实位置，按位置重算。
 * - 不循环、不知道时长、但设了“读不到时长时最多播多久”（货号素材）：到那个时间调度会停，算确定的。
 * - 其余（读不到时长、只有 10 分钟兜底）：不显示。
 * 界面拿到 endsAt 后自己按本机时钟每 100–250 毫秒刷新；主进程和界面在同一台电脑上，用的是同一个时钟。
 */
import type { MediaCue } from './types'

/** 最后几秒开始放大数数：没设过时的默认值 */
export const COUNTDOWN_SEC = 3
/** 设置里可选的几档；存的值夹在 1–COUNTDOWN_MAX_SEC */
export const COUNTDOWN_CHOICES = [3, 5, 10, 15, 30] as const
export const COUNTDOWN_MAX_SEC = 30

/** 提词屏上要显示的数字（3、2、1）；不在最后 3 秒、或者已经过点了，返回 undefined */
export function countdownNumber(endsAt: number | undefined, now: number, fromSec = COUNTDOWN_SEC): number | undefined {
  if (endsAt === undefined || !Number.isFinite(endsAt)) return undefined
  const left = endsAt - now
  if (left <= 0 || left > fromSec * 1000) return undefined
  return Math.ceil(left / 1000)
}

/** 控制台素材条上的“还剩几秒”（向上取整）；过点了返回 undefined */
export function secondsLeft(endsAt: number | undefined, now: number): number | undefined {
  if (endsAt === undefined || !Number.isFinite(endsAt)) return undefined
  const left = endsAt - now
  return left > 0 ? Math.ceil(left / 1000) : undefined
}

/** 这条素材在画面上是视频（OBS 切场景算视频，除非货号素材在 OBS 里放的是音频文件） */
export function isVideoCue(cue: MediaCue): boolean {
  if (cue.playMode === 'obs') return !(cue.obs?.localFile && cue.source.type === 'audio')
  return cue.source.type === 'video'
}

/** 倒计时设置：默认只给视频；音频能单独打开。lastSec 是最后几秒放大数数，没有就按 COUNTDOWN_SEC */
export interface CountdownSettings {
  video: boolean
  audio: boolean
  lastSec?: number
}
export const DEFAULT_COUNTDOWN: CountdownSettings = { video: true, audio: false }

/**
 * 这条素材最后几秒放大数数；undefined = 提词屏上不显示这条的倒计时。
 * 素材自己设过就按它的（0 = 不显示），没设过按统一设置。
 */
export function cueCountdownSec(cue: MediaCue, settings: CountdownSettings = DEFAULT_COUNTDOWN): number | undefined {
  if (cue.countdownSec !== undefined) return cue.countdownSec > 0 ? cue.countdownSec : undefined
  return (isVideoCue(cue) ? settings.video : settings.audio) ? (settings.lastSec ?? COUNTDOWN_SEC) : undefined
}

/** 读到的时长能不能用：没有、不是正数、长得离谱（超过一天，多半是读错了）都当没读到 */
export function readableDuration(ms: unknown): number | undefined {
  return typeof ms === 'number' && ms > 0 && ms < 86_400_000 ? ms : undefined
}

/** 提词屏上的“还剩多久”：0:12、4:05、1:02:03 */
export function formatRemain(sec: number): string {
  const two = (n: number): string => String(n).padStart(2, '0')
  const m = Math.floor(sec / 60) % 60
  const h = Math.floor(sec / 3600)
  return h > 0 ? `${h}:${two(m)}:${two(sec % 60)}` : `${m}:${two(sec % 60)}`
}
