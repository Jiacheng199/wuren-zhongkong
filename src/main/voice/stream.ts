/**
 * 流式识别结果 → 口令。
 *
 * 语音识别对同一句话会不断给出“中间结果”，最后给一次“最终结果”。规则：
 * 1. 同一句话（sentenceId 相同）最多触发一次。触发后这句话后面的中间结果、最终结果都不再触发。
 * 2. 最终结果解析出口令（把握分够）就触发。
 * 3. 为了快，中间结果也可以提前触发：同一个口令（同动作、同号码）在连续 stableInterims 次中间结果里
 *    都解析出来，才算“说稳了”。号码后面必须已经出现“号”才会被认出（见 parse.ts），
 *    所以不会把“讲解一……”提前当成 1 号；连续两次一致再防一手识别中途改字。
 * 4. 提前触发后，最终结果如果解析出不同的口令（比如中途“3 号”变成了“13 号”），不再触发第二次，
 *    只回调 onMismatch 让上层告警，由运营看着处理。宁可少做，不要连做两次。
 * 5. 识别服务有时会把一句话切成两句，所以跨句也去重：同一个讲解口令 crossSentenceDedupeMs 内只触发一次。
 *    停止口令不去重（多停一次没有坏处）。
 * 6. 一句话里说了两个号码时取后一个，规则在 parse.ts。
 */
import type { VoiceCommand, VoiceCommandTemplate } from '@shared/types'
import { parseVoiceCommand } from './parse'

export interface AsrResult {
  /** 同一句话的中间结果和最终结果用同一个 id */
  sentenceId: string
  text: string
  isFinal: boolean
  /** 毫秒时间戳 */
  at: number
}

export interface CommandStreamOptions {
  getTemplate: () => VoiceCommandTemplate
  /** 把握分低于这个不触发，默认 0.6 */
  minConfidence?: number
  /** 中间结果连续几次一致才提前触发；0 表示只认最终结果。默认 2 */
  stableInterims?: number
  /** 默认 5000 */
  crossSentenceDedupeMs?: number
  onMismatch?: (fired: VoiceCommand, final: VoiceCommand | null, result: AsrResult) => void
}

export interface FiredCommand {
  command: VoiceCommand
  sentenceId: string
  /** 是不是由中间结果提前触发的 */
  early: boolean
  at: number
}

interface SentenceState {
  fired?: VoiceCommand
  lastKey?: string
  stable: number
}

const MAX_TRACKED_SENTENCES = 50

const keyOf = (cmd: VoiceCommand): string => `${cmd.type}:${cmd.cartIndex ?? ''}`

export interface PushOptions {
  /** 只认停止口令：讲解口令当作没听到（不算触发、不占跨句去重的时间） */
  onlyStop?: boolean
}

export interface CommandStream {
  /** 喂一条识别结果；要触发时返回口令，否则 null */
  push(result: AsrResult, opts?: PushOptions): FiredCommand | null
  reset(): void
}

export function createCommandStream(options: CommandStreamOptions): CommandStream {
  const minConfidence = options.minConfidence ?? 0.6
  const stableInterims = options.stableInterims ?? 2
  const dedupeMs = options.crossSentenceDedupeMs ?? 5000
  const sentences = new Map<string, SentenceState>()
  const lastFiredAt = new Map<string, number>()

  const stateOf = (id: string): SentenceState => {
    let s = sentences.get(id)
    if (!s) {
      s = { stable: 0 }
      sentences.set(id, s)
      if (sentences.size > MAX_TRACKED_SENTENCES) {
        const oldest = sentences.keys().next().value
        if (oldest !== undefined) sentences.delete(oldest)
      }
    }
    return s
  }

  return {
    push(result, opts) {
      const s = stateOf(result.sentenceId)
      const parsed = parseVoiceCommand(result.text, options.getTemplate())
      const confident = parsed && parsed.confidence >= minConfidence ? parsed : null

      if (s.fired) {
        if (result.isFinal && (!confident || keyOf(confident) !== keyOf(s.fired))) options.onMismatch?.(s.fired, confident, result)
        return null
      }
      const cmd = opts?.onlyStop && confident?.type !== 'stop' ? null : confident
      if (!cmd) {
        s.lastKey = undefined
        s.stable = 0
        return null
      }

      const key = keyOf(cmd)
      let early = false
      // 宽松命中（没有动作词）只认一句话说完的结果：“3 号链接……卖完了”说到一半时不能先报
      if (!result.isFinal && cmd.loose) {
        s.lastKey = undefined
        s.stable = 0
        return null
      }
      if (!result.isFinal) {
        s.stable = s.lastKey === key ? s.stable + 1 : 1
        s.lastKey = key
        if (stableInterims <= 0 || s.stable < stableInterims) return null
        early = true
      }

      s.fired = cmd
      if (cmd.type === 'explain') {
        const prev = lastFiredAt.get(key)
        if (prev !== undefined && result.at - prev < dedupeMs) return null
        lastFiredAt.set(key, result.at)
      }
      return { command: cmd, sentenceId: result.sentenceId, early, at: result.at }
    },
    reset() {
      sentences.clear()
      lastFiredAt.clear()
    }
  }
}
