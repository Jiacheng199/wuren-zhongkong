/**
 * 货号素材的按句跟踪，规则和素材触发词（../trigger.ts）一样：
 * 一句话说完的结果命中就交出；中间结果在同一句里连续 stableInterims 次命中同一类也提前交出（没说哪一类的不提前交，要等这句话说完）；
 * 同一句话最多交出一次；这句话里有任何结果是在回声保护期里收到的，整句作废。
 * 同一句话已经触发了别的素材（或停止口令），调 taint 作废，免得一句话播两样。
 */
import type { CueAsrResult } from '../trigger'
import type { ProductIntent } from './intent'

interface SentenceState {
  done: boolean
  tainted: boolean
  lastKey?: string
  stable: number
}

const MAX_TRACKED = 50

export interface ProductTrigger {
  push(result: CueAsrResult, match: (text: string) => ProductIntent | null, options: { guarded: boolean; stableInterims: number }): (ProductIntent & { early: boolean }) | null
  taint(sentenceId: string): void
  reset(): void
}

export function createProductTrigger(): ProductTrigger {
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
    push(result, match, { guarded, stableInterims }) {
      const s = stateOf(result.sentenceId)
      if (guarded) s.tainted = true
      if (s.done || s.tainted) return null
      const m = match(result.text)
      if (!m) {
        s.stable = 0
        s.lastKey = undefined
        return null
      }
      if (result.isFinal) {
        s.done = true
        return { ...m, early: false }
      }
      // 只说了动作词、还没说哪一类的中间结果不提前交：主播常常是“给大家看一下……这双鞋的上脚效果”，类型在后面
      if (!m.type) {
        s.stable = 0
        s.lastKey = undefined
        return null
      }
      const key = m.type.id
      s.stable = s.lastKey === key ? s.stable + 1 : 1
      s.lastKey = key
      if (stableInterims > 0 && s.stable >= stableInterims) {
        s.done = true
        return { ...m, early: true }
      }
      return null
    },
    taint(sentenceId) {
      stateOf(sentenceId).tainted = true
    },
    reset() {
      sentences.clear()
    }
  }
}
