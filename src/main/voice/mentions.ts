/**
 * 很长的一句话里，每个号码各自是什么时候说的、送去判断的是哪一段。
 *
 * 主播常常一口气说一分多钟不停顿，识别服务一直不给“这句说完了”，中间结果越来越长。所以：
 * - 按号码跟，不按句子跟：每个号码记下第一次听到的时间，识别回改（“七号”改成“十七号”、前面的字变多变少）时认得出还是那一个。
 * - 判断只看号码附近的一段（focusWindow），不看整句：一分钟前的“谢谢”“说错了”跟现在这个号没关系，也不用全送给模型。
 */
import type { NumberMention } from './parse'

export interface SeenMention extends NumberMention {
  /** 同一句里认这个号码用的编号，识别回改时不变 */
  id: number
  /** 第一次听到这个位置有号码的时间：口令的用时从这里算 */
  spokenAt: number
  /** 从什么时候起一直是现在这个数字（识别改了数字会重新算） */
  since: number
  /** 连续几次结果都是这个数字 */
  count: number
}

/** 前面的字被识别改过以后，同一个号码的位置最多会挪几个字 */
const MAX_SHIFT = 12
/** 识别偶尔有一两次把号码认没了再认回来：先留着 */
const MAX_MISSING = 3

export interface MentionTracker {
  /** 喂一次结果里找到的号码，返回带编号和时间的 */
  update(found: readonly NumberMention[], at: number): SeenMention[]
}

export function createMentionTracker(): MentionTracker {
  let seen: Array<SeenMention & { missing: number }> = []
  let nextId = 1
  return {
    update(found, at) {
      const left = new Set(seen)
      const near = (p: SeenMention, m: NumberMention): boolean => Math.abs(p.pos - m.pos) <= MAX_SHIFT
      const take = (m: NumberMention, ok: (p: SeenMention) => boolean): SeenMention | undefined => {
        const best = [...left].filter((p) => near(p, m) && ok(p)).sort((a, b) => Math.abs(a.pos - m.pos) - Math.abs(b.pos - m.pos))[0]
        if (best) left.delete(best)
        return best
      }
      // 先认数字没变的，剩下的再按“第几个号码”认：同一个位置换了数字，是识别改字，不是又说了一个
      const same = found.map((m) => take(m, (p) => p.cartIndex === m.cartIndex))
      const now = found.map((m, i) => {
        const prev = same[i] ?? take(m, (p) => p.ordinal === m.ordinal)
        if (!prev) return { ...m, id: nextId++, spokenAt: at, since: at, count: 1, missing: 0 }
        const kept = prev.cartIndex === m.cartIndex
        return { ...m, id: prev.id, spokenAt: prev.spokenAt, since: kept ? prev.since : at, count: kept ? prev.count + 1 : 1, missing: 0 }
      })
      const missing = [...left].filter((p) => p.missing < MAX_MISSING).map((p) => ({ ...p, missing: p.missing + 1 }))
      seen = [...now, ...missing]
      return now
    }
  }
}

/** 不超过这么多字的整句都看 */
const WHOLE_MAX = 90
/** 太长的只看号码前后各这么多字 */
const BEFORE = 40
const AFTER = 50
const BREAK = /[,，.。!！?？;；:：、…]/
/** 感谢、复述提问的引子。一口气念一长串名字才说到号码的，引子在更前面：从它那里截起，不然看不出是在感谢 */
const LEAD = /感谢|谢谢|多谢|恭喜|欢迎|有[^，,。]{0,4}(?:问|说|要)/
/** 引子最多往前找这么多字：一分钟前的“谢谢”跟现在这个号没关系 */
const LEAD_BEFORE = 90

/** 送去判断的一段：[开头, 结尾)，尽量从标点处断开，不会把别的号码切成两半 */
export function focusWindow(raw: string, focus: NumberMention, all: readonly NumberMention[]): [number, number] {
  if (raw.length <= WHOLE_MAX) return [0, raw.length]
  let from = Math.max(0, focus.start - BEFORE)
  let to = Math.min(raw.length, focus.end + AFTER)
  if (from > 0) {
    const cut = raw.slice(from, Math.max(from, focus.start - 15)).search(BREAK)
    if (cut >= 0) from += cut + 1
    // 只在前一个号码以后找：再往前的是在说那个号
    const least = Math.max(0, focus.start - LEAD_BEFORE, ...all.filter((m) => m.end <= focus.start).map((m) => m.end))
    const lead = raw.slice(least, focus.start).search(LEAD)
    if (lead >= 0) from = Math.min(from, least + lead)
  }
  if (to < raw.length) {
    for (let i = to; i > focus.end + 25; i--) {
      if (BREAK.test(raw[i - 1]!)) {
        to = i
        break
      }
    }
  }
  for (const m of all) {
    if (m.start < from && m.end > from) from = m.end
    if (m.start < to && m.end > to) to = m.start
  }
  return [from, to]
}

/** 前几句给模型当上下文：太长的只留最后一段 */
export function clipContext(text: string): string {
  return text.length <= 60 ? text : `…${text.slice(-50)}`
}
