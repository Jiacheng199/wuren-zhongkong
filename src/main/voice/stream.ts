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
 * 7. 宽松命中（没有动作词）和拿不准的（uncertain，见 parse.ts 第 8 条）只认一句话说完的最终结果，不提前触发。
 * 8. 识别把一句话切成两句（“你问的是”｜“8 号链接吗”，“感谢张姐下单”｜“8 号链接”）：前一句的最终结果是
 *    没说完的感谢、提问引子（parse.ts 的 isRespondLeadIn），而且后一句在 leadInMs（默认 3 秒）内开始，
 *    后一句没有动作词的不算，有动作词的标成拿不准（uncertain: 'leadIn'）。前一句只能用来否决，不能用来凑出口令。
 *    时间用识别结果里的 at（识别那层用注入的时钟打的）。
 */
import type { VoiceCommand, VoiceCommandTemplate } from '@shared/types'
import { analyzeVoiceCommand, isRespondLeadIn, UNCERTAIN_CONFIDENCE, type BlockedMention, type ParsedVoiceCommand } from './parse'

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
  /** 前一句是引子时，后一句多久以内开始算接着说的。默认 3000 */
  leadInMs?: number
  onMismatch?: (fired: VoiceCommand, final: VoiceCommand | null, result: AsrResult) => void
}

export interface FiredCommand {
  command: ParsedVoiceCommand
  sentenceId: string
  /** 是不是由中间结果提前触发的 */
  early: boolean
  at: number
}

interface SentenceState {
  fired?: ParsedVoiceCommand
  lastKey?: string
  stable: number
  /** 这句话第一次出现的时间 */
  firstAt?: number
  /** 最近一次解析里没算口令的号码 */
  blocked: BlockedMention[]
  /** 最近一次解析里的候选号码（N 号 + 链接说法） */
  candidates: number[]
}

/** 一句话的结论：触发了什么、哪些号码没算以及原因（给日志、话术记录用） */
export interface SentenceVerdict {
  fired?: ParsedVoiceCommand
  blocked: BlockedMention[]
  candidates: number[]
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
  /** 这句话的结论；最终结果 push 之后再查 */
  verdictOf(sentenceId: string): SentenceVerdict | undefined
  reset(): void
}

export function createCommandStream(options: CommandStreamOptions): CommandStream {
  const minConfidence = options.minConfidence ?? 0.6
  const stableInterims = options.stableInterims ?? 2
  const dedupeMs = options.crossSentenceDedupeMs ?? 5000
  const leadInMs = options.leadInMs ?? 3000
  /** 上一句说完的话：是不是引子、什么时候说完的 */
  let lastFinal: { sentenceId: string; at: number; leadIn: boolean } | null = null
  const sentences = new Map<string, SentenceState>()
  const lastFiredAt = new Map<string, number>()

  const stateOf = (id: string): SentenceState => {
    let s = sentences.get(id)
    if (!s) {
      s = { stable: 0, blocked: [], candidates: [] }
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
      if (s.firstAt === undefined) s.firstAt = result.at
      const analysis = analyzeVoiceCommand(result.text, options.getTemplate())
      let parsed = analysis.command
      s.blocked = analysis.blocked
      s.candidates = analysis.candidates
      // 前一句是没说完的感谢、提问：这句的讲解口令没有动作词就不算，有动作词标成拿不准
      if (
        parsed?.type === 'explain' &&
        lastFinal?.leadIn &&
        lastFinal.sentenceId !== result.sentenceId &&
        s.firstAt - lastFinal.at <= leadInMs &&
        s.firstAt >= lastFinal.at
      ) {
        if (parsed.loose) {
          if (parsed.cartIndex !== undefined) s.blocked = [...s.blocked, { cartIndex: parsed.cartIndex, reason: 'leadIn' }]
          parsed = null
        } else if (!parsed.uncertain) {
          parsed = { ...parsed, uncertain: 'leadIn', confidence: Math.min(parsed.confidence, UNCERTAIN_CONFIDENCE) }
        }
      }
      if (result.isFinal) lastFinal = { sentenceId: result.sentenceId, at: result.at, leadIn: isRespondLeadIn(result.text) }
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
      // 宽松命中（没有动作词）和拿不准的只认一句话说完的结果：“3 号链接……卖完了”说到一半时不能先报
      if (!result.isFinal && (cmd.loose || cmd.uncertain)) {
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
    verdictOf(sentenceId) {
      const s = sentences.get(sentenceId)
      if (!s) return undefined
      return { fired: s.fired, blocked: s.fired ? s.blocked.filter((b) => b.cartIndex !== s.fired?.cartIndex) : s.blocked, candidates: s.candidates }
    },
    reset() {
      sentences.clear()
      lastFiredAt.clear()
      lastFinal = null
    }
  }
}
