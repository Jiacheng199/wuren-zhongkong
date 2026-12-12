/**
 * 提词屏上的建议回复（没命中标准答案的高频问题）也用同一个回复模型：
 * 和起草评论回复共用一个限流包装（createLimitedModel），额度一起算。模型给的一律标“需人工核对”（由评论助手标）。
 */
import type { Product } from '@shared/types'
import type { LimitedModel } from './model'
import { validateModelReply } from './replies'
import type { ReplySuggester, StandardAnswer } from './types'

export function createModelSuggester(options: {
  model: LimitedModel
  getContext?: () => { knowledge?: string; products?: readonly Product[] } | undefined
  getAnswers?: () => readonly StandardAnswer[] | undefined
}): ReplySuggester {
  return {
    configured: options.model.configured,
    async suggest(request) {
      let ctx: { knowledge?: string; products?: readonly Product[] } = {}
      let answers: readonly StandardAnswer[] = []
      try {
        ctx = options.getContext?.() ?? {}
        answers = options.getAnswers?.() ?? []
      } catch {
        // 读不到资料就按空的问
      }
      // 只给问题原话（评论助手传进来的就不带昵称）
      const out = await options.model.draft({
        comment: request.questions.slice(0, 3).join(' / '),
        knowledge: typeof ctx.knowledge === 'string' ? ctx.knowledge : '',
        answers: answers.filter((a) => a.enabled !== false && a.answer.trim() !== '').map((a) => ({ answer: a.answer.trim() })),
        products: (ctx.products ?? []).map((p) => ({ cartIndex: p.cartIndex, title: p.shortName || p.title, ...(p.price !== undefined ? { price: p.price } : {}) }))
      })
      if (!out?.reply) return null
      return validateModelReply(out.text) ?? null
    }
  }
}
