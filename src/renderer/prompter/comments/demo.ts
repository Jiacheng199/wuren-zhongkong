/**
 * 演示数据：提词屏 ?demo=1 时用。前 20 秒为空（看空状态），之后高频问题逐个冒出来、人数慢慢涨，
 * 有标准答案的、需人工核对的、没有答案的各一种，再隔一会儿出一条标红评论。
 */
import type { CommentAssistantState, HotQuestion } from './types'

const SEC = 1000

interface DemoQuestion extends Omit<HotQuestion, 'hotSince' | 'lastAskedAt' | 'askers'> {
  /** 开始后第几秒冒出来 */
  appearAt: number
  baseAskers: number
  /** 每 10 秒多几个人 */
  growth: number
}

const QUESTIONS: DemoQuestion[] = [
  {
    key: 'size',
    category: 'size',
    categoryLabel: '尺码',
    sample: '小白鞋偏码吗？平时穿 38',
    appearAt: 20,
    baseAskers: 5,
    growth: 2,
    reply: { text: '不偏码，按平时的码拍；脚背高的拍大一码', source: 'standard', answerId: 'size', needsReview: false }
  },
  {
    key: 'shipping',
    category: 'shipping',
    categoryLabel: '发货',
    sample: '什么时候发货',
    appearAt: 32,
    baseAskers: 3,
    growth: 1,
    reply: { text: '今天拍，48 小时内发，默认中通', source: 'standard', answerId: 'ship', needsReview: false }
  },
  {
    key: 'price#3',
    category: 'price',
    categoryLabel: '价格',
    cartIndex: 3,
    sample: '3 号链接到手多少钱',
    appearAt: 45,
    baseAskers: 3,
    growth: 1,
    reply: { text: '3 号到手价以小黄车为准，叠券更便宜', source: 'llm', needsReview: true }
  },
  {
    key: 'afterSale',
    category: 'afterSale',
    categoryLabel: '售后',
    sample: '有运费险吗',
    appearAt: 60,
    baseAskers: 3,
    growth: 1
  }
]

export function demoCommentState(startedAt: number, now: number): CommentAssistantState {
  const elapsed = (now - startedAt) / SEC
  // 每 90 秒一轮，最早冒出来的问题先撤下，看撤下的效果
  const cycle = elapsed % 90
  const hot: HotQuestion[] = QUESTIONS.filter((q) => cycle >= q.appearAt)
    .map(({ appearAt, baseAskers, growth, ...q }) => {
      const since = now - (cycle - appearAt) * SEC
      return {
        ...q,
        askers: baseAskers + Math.floor((cycle - appearAt) / 10) * growth,
        hotSince: since,
        lastAskedAt: now - 2 * SEC
      }
    })
    .sort((a, b) => b.askers - a.askers)
  const flagged =
    cycle >= 50
      ? [{ id: 'demo-flag', at: now - (cycle - 50) * SEC, user: '路过的风', text: '是不是假货啊，别是骗子', reasons: ['敏感词：假货'] }]
      : []
  return { updatedAt: now, hot, flagged, recentCount: Math.round(elapsed * 2) % 400, suggesterConfigured: true, record: null, replyModel: 'unused' }
}
