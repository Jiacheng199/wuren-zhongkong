/**
 * 货号素材的按句跟踪，规则和素材触发词（../trigger.ts）一样：
 * 一句话说完的结果命中就交出；明确的动作词在同一句里连续 stableInterims 次命中同一类也提前交出；
 * 没说哪一类的，要等这句话说完，或者动作词后面又说了 20 个字还没说到类型（主播一口气说一分钟不停顿时，等说完就晚了）；
 * 同一句话最多交出一次；这句话里有任何结果是在回声保护期里收到的，整句作废。
 * 同一句话已经触发了别的素材（或停止口令），调 taint 作废，免得一句话播两样。
 */
import type { CueAsrResult } from '../trigger'
import { isDisplayAction, type ProductIntent } from './intent'

interface SentenceState {
  done: boolean
  tainted: boolean
  lastKey?: string
  stable: number
  /** 第一次听到动作词、还没说哪一类时，这句话有多长 */
  untypedFrom?: number
}

const MAX_TRACKED = 50
/** 动作词后面再说这么多字还没说到类型，就当没说哪一类 */
const UNTYPED_CHARS = 20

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
      // “看一下细节，视频先不用放”的逗号和否定可能到说完才补上。
      if (!m || (!result.isFinal && isDisplayAction(m.actionWord))) {
        s.stable = 0
        s.lastKey = undefined
        return null
      }
      if (result.isFinal) {
        s.done = true
        return { ...m, early: false }
      }
      // 只说了动作词、还没说哪一类的中间结果不提前交：主播常常是“播一下……这双鞋的上脚效果视频”，类型在后面
      if (!m.type) {
        s.stable = 0
        s.lastKey = undefined
        s.untypedFrom ??= result.text.length
        if (stableInterims <= 0 || result.text.length - s.untypedFrom < UNTYPED_CHARS) return null
        s.done = true
        return { ...m, early: true }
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
