/**
 * 主播的话 → 要不要播货号素材、播哪一类（纯函数）。
 *
 * - 话里（规范化、挖掉所有素材自己说的话之后）要有一个有效动作词，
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

// “不要给大家看一下”同时包含“给大家看”和“看一下”，两处都要判断否定。
const negated = /(?:不(?:要|用|需要|想)?|(?<![特区差分])别|甭)(?:再|先)?(?:给大家)?$/
const declined = /(?:不(?:要|用|需要|想)?|别|甭)再?(?:播|放(?!大|心))/

export const isDisplayAction = (word: string): boolean => /^(?:给大家看(?:一下)?|看一下|展示一下)$/.test(normalizeCueText(word))

function isAction(cleaned: string, word: string, types: ProductMediaType[]): boolean {
  const action = normalizeCueText(word)
  const media = /^(?:短?视频|音频|素材)/
  const parts = cleaned.split(action)
  return parts.some((rest, i) => {
    if (!i || negated.test(parts[i - 1]!) || declined.test(rest)) return false
    if (!isDisplayAction(action)) return true
    const subject = rest.replace(/^(?:一下)?(?:[这那一]?[段个条])?/, '')
    if (media.test(subject)) return true
    return types.some((t) => [t.name, ...t.words].some((w) => {
      const type = normalizeCueText(w)
      return subject.startsWith(type) && media.test(subject.slice(type.length).replace(/^的/, ''))
    }))
  })
}

export function matchProductIntent(text: string, settings: ProductMediaSettings, cues: readonly MediaCue[] = []): ProductIntent | null {
  if (!settings.enabled) return null
  const clauses = text.split(/[，,。.!！?？;；、：:…\n]+/).map(normalizeCueText)
  const cleaned = stripEchoes(clauses.join(''), cues)
  if (!cleaned.replace(/\|/g, '')) return null
  // 全句去回声后再核对分句，避免把“看一下细节，视频…”拼成口令。
  const separated = clauses.length > 1 ? stripEchoes(clauses.join('|'), cues) : cleaned
  const actions = settings.actionWords.filter((word) => {
    if (!isAction(cleaned, word, settings.types)) return false
    return separated === cleaned || !isDisplayAction(word) || isAction(separated, word, settings.types)
  })
  const actionWord = longest(cleaned, actions)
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
