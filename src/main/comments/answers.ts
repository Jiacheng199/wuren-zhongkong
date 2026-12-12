/** 标准答案库匹配，以及大模型接口的默认空实现。 */
import { normalizeText } from './rules'
import type { CommentCategory, ReplySuggester, StandardAnswer } from './types'

export interface AnswerQuery {
  category: CommentCategory
  cartIndex?: number
  /** 同一类问题最近的原话，新的在前 */
  texts: string[]
}

/** 只看关键词：评论里出现了某条标准答案的关键词，返回那条（归不了类的评论靠它也能分组） */
export function matchAnswerByKeyword(text: string, answers: readonly StandardAnswer[], cartIndex?: number): StandardAnswer | undefined {
  const norm = normalizeText(text)
  return answers.find(
    (a) =>
      a.enabled !== false &&
      a.answer.trim() !== '' &&
      (a.cartIndex === undefined || a.cartIndex === cartIndex) &&
      (a.keywords ?? []).some((k) => k.trim() !== '' && k.trim() !== '*' && norm.includes(normalizeText(k)))
  )
}

/**
 * 给一类问题找标准答案。打分：关键词命中 +4，链接号对上 +2，类别对上 +1。
 * 写了关键词的条目必须关键词命中；写了链接号的必须号对上；写了类别的必须类别对上。
 * 同分取答案库里靠前的。没有命中返回 undefined。
 */
export function findStandardAnswer(query: AnswerQuery, answers: readonly StandardAnswer[]): StandardAnswer | undefined {
  const norms = query.texts.map(normalizeText)
  let best: { answer: StandardAnswer; score: number } | undefined
  for (const a of answers) {
    if (a.enabled === false || a.answer.trim() === '') continue
    if (a.cartIndex !== undefined && a.cartIndex !== query.cartIndex) continue
    if (a.category !== undefined && a.category !== query.category) continue
    // "*"（任何评论都命中）只给建议回复用，这里不认
    const keywords = (a.keywords ?? []).map(normalizeText).filter((k) => k !== '' && k !== '*')
    let score = 0
    if (keywords.length > 0) {
      if (!keywords.some((k) => norms.some((t) => t.includes(k)))) continue
      score += 4
    } else if (a.category === undefined) {
      // 既没关键词又没类别的条目不知道该答什么，跳过
      continue
    }
    if (a.cartIndex !== undefined) score += 2
    if (a.category !== undefined) score += 1
    if (!best || score > best.score) best = { answer: a, score }
  }
  return best?.answer
}

/** 默认：没有配置大模型。不发任何网络请求，永远不给建议 */
export const notConfiguredSuggester: ReplySuggester = {
  configured: false,
  suggest: () => Promise.resolve(null)
}
