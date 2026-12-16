/**
 * 流式语音识别的接口。回放实现（replay.ts）和真实服务实现（paraformer.ts）都按这个来，
 * 上层（createVoice）不关心是哪一家。
 *
 * 约定：
 * - 音频：16k 采样、单声道、16 位整数 PCM，每次几十到一百毫秒。只用于实时识别，任何实现都不许写盘。
 * - 同一句话的中间结果和最终结果用同一个 sentenceId；最终结果之后换新的 id。
 * - 断线由实现自己重连（退避重试），重连期间 state 为 'reconnecting'，音频直接丢弃，不缓存。
 * - fatal 的错误（密钥不对、欠费）不重连，state 变为 'closed'。
 */
import type { AsrResult } from '../stream'

export type { AsrResult }

export type AsrState = 'idle' | 'connecting' | 'open' | 'reconnecting' | 'closed'

export interface AsrError {
  code: string
  message: string
  /** true：不会自动恢复，需要人处理（密钥、余额、参数） */
  fatal: boolean
}

export interface AsrListeners {
  onResult(result: AsrResult): void
  onError(error: AsrError): void
  onState(state: AsrState): void
}

export interface StreamingAsr {
  readonly name: string
  /** 要不要喂真实音频。回放实现不需要，组装时就不开麦克风 */
  readonly needsAudio: boolean
  start(listeners: AsrListeners, model?: string): Promise<void>
  sendAudio(pcm: Int16Array): void
  stop(): Promise<void>
}

/** 可替换的定时器，测试里用假时钟 */
export interface Timers {
  now(): number
  setTimeout(fn: () => void, ms: number): unknown
  clearTimeout(handle: unknown): void
}

export const realTimers: Timers = {
  now: () => Date.now(),
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (h) => clearTimeout(h as ReturnType<typeof setTimeout>)
}
