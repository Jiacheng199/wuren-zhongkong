/**
 * 提词屏上的建议回复（没命中标准答案的高频问题）也用同一个回复模型：
 * 和起草评论回复共用一个限流包装（createLimitedModel），额度一起算；资料也按同样的规则挑（knowledge.ts）。
 * 模型给的一律标“需人工核对”（由评论助手标）。
 */
import type { Product } from '@shared/types'
import { buildModelInput } from './knowledge'
import type { LimitedModel } from './model'
import { validateModelReply } from './replies'
import type { ReplySuggester, StandardAnswer } from './types'

export function createModelSuggester(options: {
  model: LimitedModel
  getContext?: () => { knowledge?: string; products?: readonly Product[] } | undefined
  getAnswers?: () => readonly StandardAnswer[] | undefined
  /** 当前讲解的商品（engine.getState().currentExplain） */
  getCurrentExplain?: () => { cartIndex: number; title?: string } | undefined
}): ReplySuggester {
  return {
    get configured() {
      return options.model.configured
    },
    async suggest(request) {
      let ctx: { knowledge?: string; products?: readonly Product[] } = {}
      let answers: readonly StandardAnswer[] = []
      let explain: { cartIndex: number; title?: string } | undefined
      try {
        ctx = options.getContext?.() ?? {}
        answers = options.getAnswers?.() ?? []
        explain = options.getCurrentExplain?.()
      } catch {
        // 读不到资料就按空的问
      }
      // 只给问题原话（评论助手传进来的就不带昵称）；问的是某个号时带上号，挑资料用
      const question = request.questions.slice(0, 3).join(' / ')
      const comment = request.cartIndex !== undefined && !question.includes('号') ? `${request.cartIndex} 号：${question}` : question
      const built = buildModelInput(comment, answers, ctx, explain)
      const out = await options.model.draft(built.input)
      if (!out?.reply) return null
      return validateModelReply(out.text, built.avoid) ?? null
    }
  }
}
