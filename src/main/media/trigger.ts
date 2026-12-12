/**
 * 识别结果 → 该触发哪条素材（按句跟踪）。
 *
 * 触发时机（P 路定的）：一句话说完的结果命中就触发；中间结果也可以提前触发，但要同一句话里
 * 连续 stableInterims 次（默认 2 次）中间结果都命中同一条才算“说稳了”。
 * 理由：Paraformer 一句话说完要等约 0.8 秒静音才给最终结果，再加网络和开播放大约 1–1.3 秒，
 * 刚好压线 1.5 秒；主播说完触发词常常还会接着说别的，只等最终结果会更慢。中间结果提前触发能省下这段，
 * 连续两次一致是为了防识别中途改字（比如先认成“加急”又改成“家集”）。
 *
 * 规则：
 * 1. 同一句话（sentenceId 相同）最多交出一次命中；之后这句话的中间结果、最终结果都不再交。
 *    命中后被冷却、暂停拦下也算交过了，免得一句话记好几条日志。
 * 2. 回声防护（时间这一半）：只要一句话里有任何一个结果是在“正在播放 / 播完后的保护期”里收到的，
 *    整句作废——这句话很可能就是素材自己的声音，或者和素材的声音混在一起。
 */
import { matchCue, type CueMatch } from './match'
import type { MediaCue } from './types'

export interface CueAsrResult {
  sentenceId: string
  text: string
  isFinal: boolean
  at: number
}

interface SentenceState {
  done: boolean
  /** 回声保护期里收到过这句话的结果 */
  tainted: boolean
  lastCueId?: string
  stable: number
}

const MAX_TRACKED = 50

export interface CueTrigger {
  /** guarded：现在是不是在回声保护期（正在播放或刚播完） */
  push(result: CueAsrResult, cues: readonly MediaCue[], options: { guarded: boolean; stableInterims: number }): (CueMatch & { early: boolean }) | null
  reset(): void
}

export function createCueTrigger(): CueTrigger {
  const sentences = new Map<string, SentenceState>()
  const stateOf = (id: string): SentenceState => {
    let s = sentences.get(id)
    if (!s) {
      s = { done: false, tainted: false, stable: 0 }
      sentences.set(id, s)
      if (sentences.size > MAX_TRACKED) sentences.delete(sentences.keys().next().value as string)
    }
    return s
  }
  return {
    push(result, cues, { guarded, stableInterims }) {
      const s = stateOf(result.sentenceId)
      if (guarded) s.tainted = true
      if (s.done || s.tainted) return null
      const m = matchCue(result.text, cues)
      if (!m) {
        s.stable = 0
        s.lastCueId = undefined
        return null
      }
      if (result.isFinal) {
        s.done = true
        return { ...m, early: false }
      }
      s.stable = s.lastCueId === m.cue.id ? s.stable + 1 : 1
      s.lastCueId = m.cue.id
      if (stableInterims > 0 && s.stable >= stableInterims) {
        s.done = true
        return { ...m, early: true }
      }
      return null
    },
    reset() {
      sentences.clear()
    }
  }
}
