/**
 * “麦克风有没有声音”的判断，电平监测（mic.ts）和麦克风看门狗（micWatchdog.ts）共用这一份，免得两边结论对不上。
 *
 * - 有信号：这一帧高于 noSignalDb（默认 -75 dBFS，比安静房间的底噪还低很多；更低的是数字静音）。
 * - 声音回来了（good）：最近 windowMs（默认 4 秒）里累计有 recoverMs（默认 2 秒）的帧有信号。
 *   不能凭一帧：12-13 实测安静房间里大部分帧是数字静音、偶尔蹦一帧过阈值；
 *   也不要求连续：降噪会在字和字之间压出静音帧。
 */
/** 每帧算 RMS → dBFS；-60 dB 以下电平算 0，0 dB 算 1 */
export interface FrameLevel {
  dbfs: number
  /** 0–1 */
  level: number
}

const MIN_DB = -60

export function analyzeFrame(pcm: Int16Array): FrameLevel {
  if (pcm.length === 0) return { dbfs: -Infinity, level: 0 }
  let sum = 0
  for (let i = 0; i < pcm.length; i++) {
    const v = pcm[i]! / 32768
    sum += v * v
  }
  const rms = Math.sqrt(sum / pcm.length)
  const dbfs = rms > 0 ? 20 * Math.log10(rms) : -Infinity
  const level = dbfs <= MIN_DB ? 0 : Math.min(1, (dbfs - MIN_DB) / -MIN_DB)
  return { dbfs, level: Math.round(level * 100) / 100 }
}

export interface SignalTrackerOptions {
  noSignalDb?: number
  recoverMs?: number
  windowMs?: number
}

export interface SignalSample {
  /** 这一帧有信号 */
  hasSignal: boolean
  /** 最近几秒累计的信号够了，算声音回来了 */
  good: boolean
}

export interface SignalTracker {
  push(now: number, pcm: Int16Array): SignalSample
  reset(): void
}

export const SIGNAL_DEFAULTS = { noSignalDb: -75, recoverMs: 2000, windowMs: 4000 } as const

export function createSignalTracker(options: SignalTrackerOptions = {}): SignalTracker {
  const noSignalDb = options.noSignalDb ?? SIGNAL_DEFAULTS.noSignalDb
  const recoverMs = options.recoverMs ?? SIGNAL_DEFAULTS.recoverMs
  const windowMs = options.windowMs ?? SIGNAL_DEFAULTS.windowMs
  /** 最近几秒里有信号的帧：[时间, 时长] */
  let recent: Array<[number, number]> = []
  let total = 0
  return {
    push(now, pcm) {
      const hasSignal = analyzeFrame(pcm).dbfs > noSignalDb
      if (hasSignal) {
        const ms = pcm.length / 16
        recent.push([now, ms])
        total += ms
      }
      while (recent.length > 0 && now - recent[0]![0] >= windowMs) total -= recent.shift()![1]
      return { hasSignal, good: total >= recoverMs }
    },
    reset() {
      recent = []
      total = 0
    }
  }
}
