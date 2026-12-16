/**
 * 主播的话 → 要不要播货号素材、播哪一类（纯函数）。
 *
 * - 话里（规范化、挖掉所有素材自己说的话之后）要有一个动作词（看一下 / 给大家看 / 展示一下 / 播一下……），
 *   再看有没有某一类的名字或口令词：有就播这一类；几类都有时取命中的词最长的那类，一样长取靠前的。
 * - 只有动作词、没说哪一类：设置里开着“只说动作词也播”时算“不限类型”，否则不算。
 * - 词都至少 2 个字（太短的忽略）。
 */
import { normalizeCueText, stripEchoes } from '../match'
import type { MediaCue } from '../types'
import { PRODUCT_LIMITS, type ProductMediaSettings, type ProductMediaType } from './types'

export interface ProductIntent {
  actionWord: string
  /** 不填：没说哪一类 */
  type?: ProductMediaType
  typeWord?: string
}

const longest = (cleaned: string, words: readonly string[]): string | undefined => {
  let best: { w: string; len: number } | undefined
  for (const w of words) {
    const n = normalizeCueText(w)
    if (n.length < PRODUCT_LIMITS.minWordChars) continue
    if (cleaned.includes(n) && (!best || n.length > best.len)) best = { w, len: n.length }
  }
  return best?.w
}

export function matchProductIntent(text: string, settings: ProductMediaSettings, cues: readonly MediaCue[] = []): ProductIntent | null {
  if (!settings.enabled) return null
  const cleaned = stripEchoes(normalizeCueText(text), cues)
  if (!cleaned.replace(/\|/g, '')) return null
  const actionWord = longest(cleaned, settings.actionWords)
  if (!actionWord) return null
  let best: { type: ProductMediaType; word: string; len: number } | undefined
  for (const type of settings.types) {
    const word = longest(cleaned, [type.name, ...type.words])
    if (!word) continue
    const len = normalizeCueText(word).length
    if (!best || len > best.len) best = { type, word, len }
  }
  if (best) return { actionWord, type: best.type, typeWord: best.word }
  return settings.playWithoutType ? { actionWord } : null
}

/** 日志里写“命中了什么” */
export function intentLabel(i: ProductIntent): string {
  return i.type ? `“${i.actionWord}”+“${i.typeWord}”（${i.type.name}）` : `“${i.actionWord}”（没说哪一类）`
}
