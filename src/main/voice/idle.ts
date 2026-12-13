/**
 * 空闲时断开语音识别（2026-12-13）：识别按音频时长收费，没人用的时候不能一直连着。
 *
 * 满足任一条件就断开识别、停止上传音频（麦克风照常采集，只在本机算音量，不上传、不落盘）：
 * 1. 引擎“已暂停”持续超过 pausedMs（默认 3 分钟）；
 * 2. 连续 silentMs（默认 5 分钟）音量都在 loudDb（默认 -40 dBFS）以下。
 * 恢复：运营点“恢复”（引擎回到运行中），或本地检测到音量连续 loudMinMs（默认 200 毫秒）超过 loudDb。
 * 暂停超过 3 分钟后，只有点“恢复”才重连：暂停时语音本来就不触发任何东西，有人说话也不连。
 *
 * 重连期间的音频先放在内存缓冲里，连上后补发：断开时一直留着最近 prerollMs（默认 1.5 秒），
 * 连接中最多攒 connectBufferMs（默认 5 秒），免得丢掉开头半句。
 */
export interface IdleOptions {
  /** 已暂停多久断开，默认 3 分钟 */
  pausedMs: number
  /** 连续多久没声音断开，默认 5 分钟 */
  silentMs: number
  /** 算“有声音”的音量，默认 -40 dBFS（正常说话一般在 -30 dBFS 以上，安静房间的底噪在 -50 dBFS 以下） */
  loudDb: number
  /** 声音要连续多久才算，默认 200 毫秒（敲一下桌子不算） */
  loudMinMs: number
  /** 断开时留着最近多少音频，默认 1500 毫秒 */
  prerollMs: number
  /** 连接中最多攒多少音频，默认 5000 毫秒 */
  connectBufferMs: number
  /** 多久检查一次，默认 1000 毫秒 */
  checkMs: number
}

export const DEFAULT_IDLE: IdleOptions = {
  pausedMs: 3 * 60_000,
  silentMs: 5 * 60_000,
  loudDb: -40,
  loudMinMs: 200,
  prerollMs: 1500,
  connectBufferMs: 5000,
  checkMs: 1000
}

/** 按时长截断的音频缓冲（16k 单声道） */
export function createAudioBuffer(sampleRate = 16000) {
  let frames: Int16Array[] = []
  let samples = 0
  return {
    push(pcm: Int16Array, maxMs: number): void {
      frames.push(pcm)
      samples += pcm.length
      const max = Math.round((maxMs / 1000) * sampleRate)
      while (samples > max && frames.length > 1) samples -= frames.shift()!.length
    },
    /** 取出全部并清空 */
    drain(): Int16Array[] {
      const out = frames
      frames = []
      samples = 0
      return out
    },
    trim(maxMs: number): void {
      const max = Math.round((maxMs / 1000) * sampleRate)
      while (samples > max && frames.length > 1) samples -= frames.shift()!.length
    },
    get ms(): number {
      return (samples / sampleRate) * 1000
    }
  }
}
