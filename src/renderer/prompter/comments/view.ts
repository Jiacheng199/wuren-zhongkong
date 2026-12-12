/** 把评论助手状态变成提词屏上要显示的几行字。纯函数，方便测试。 */
import type { CommentAssistantState, CommentCategory } from './types'

export interface QuestionView {
  key: string
  category: CommentCategory
  /** 左边的小标签：“尺码”“3 号 · 价格” */
  tag: string
  /** 观众原话 */
  text: string
  /** “12 人问” */
  count: string
  /** 刚冒出来的（10 秒内）有个高亮 */
  fresh: boolean
  reply?: {
    text: string
    /** 标准答案 / 需人工核对 */
    badge: string
    review: boolean
  }
  /** 没有建议回复时的一行灰字 */
  noReply?: string
}

export interface FlagView {
  id: string
  text: string
  reason: string
  user: string
}

export interface CommentsView {
  questions: QuestionView[]
  flags: FlagView[]
  empty: boolean
  /** 一行灰字提示，比如“回复模型的接口没配” */
  notice?: string
}

const FRESH_MS = 10_000

export function commentsView(state: CommentAssistantState | null, now: number, max = { questions: 3, flags: 2 }): CommentsView {
  if (!state) return { questions: [], flags: [], empty: true }
  const questions = state.hot.slice(0, max.questions).map((q): QuestionView => {
    const view: QuestionView = {
      key: q.key,
      category: q.category,
      tag: q.cartIndex !== undefined ? `${q.cartIndex} 号 · ${q.categoryLabel}` : q.categoryLabel,
      text: q.sample,
      count: `${q.askers} 人问`,
      fresh: now - q.hotSince < FRESH_MS
    }
    if (q.reply) {
      const review = q.reply.source === 'llm' || q.reply.needsReview
      view.reply = { text: q.reply.text, badge: review ? '需人工核对' : '标准答案', review }
    } else {
      view.noReply = state.suggesterConfigured ? '正在想怎么答…' : '没有标准答案，请运营补充'
    }
    return view
  })
  const flags = state.flagged.slice(0, max.flags).map((f) => ({ id: f.id, text: f.text, reason: f.reasons.join('、'), user: f.user }))
  return {
    questions,
    flags,
    empty: questions.length === 0 && flags.length === 0,
    ...(state.replyModel === 'notConfigured' ? { notice: '回复模型的接口没配，不会起草回复' } : {})
  }
}
