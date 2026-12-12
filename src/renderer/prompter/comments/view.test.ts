import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { AudienceQuestions } from './AudienceQuestions'
import { demoCommentState } from './demo'
import type { CommentAssistantState } from './types'
import { commentsView } from './view'

const NOW = 1_000_000

const state: CommentAssistantState = {
  updatedAt: NOW,
  recentCount: 30,
  suggesterConfigured: false,
  record: null,
  replyModel: 'unused',
  hot: [
    {
      key: 'size',
      category: 'size',
      categoryLabel: '尺码',
      sample: '偏码吗',
      askers: 12,
      hotSince: NOW - 5000,
      lastAskedAt: NOW,
      reply: { text: '按平时码数拍', source: 'standard', answerId: 'a', needsReview: false }
    },
    {
      key: 'price#3',
      category: 'price',
      categoryLabel: '价格',
      cartIndex: 3,
      sample: '3号多少钱',
      askers: 4,
      hotSince: NOW - 60_000,
      lastAskedAt: NOW,
      reply: { text: '以小黄车为准', source: 'llm', needsReview: true }
    },
    { key: 'shipping', category: 'shipping', categoryLabel: '发货', sample: '几天到', askers: 3, hotSince: NOW - 60_000, lastAskedAt: NOW },
    { key: 'afterSale', category: 'afterSale', categoryLabel: '售后', sample: '能退吗', askers: 3, hotSince: NOW - 60_000, lastAskedAt: NOW }
  ],
  flagged: [
    { id: 'f1', at: NOW, user: '黑粉', text: '骗子', reasons: ['敏感词：骗子'] },
    { id: 'f2', at: NOW, user: 'b', text: '加vx', reasons: ['引流'] },
    { id: 'f3', at: NOW, user: 'c', text: 'sb', reasons: ['辱骂'] }
  ]
}

describe('提词屏评论视图', () => {
  it('最多 3 条问题、2 条标红', () => {
    const v = commentsView(state, NOW)
    expect(v.questions).toHaveLength(3)
    expect(v.flags).toHaveLength(2)
    expect(v.empty).toBe(false)
  })

  it('标签、人数、来源标记', () => {
    const [size, price, shipping] = commentsView(state, NOW).questions
    expect(size).toMatchObject({ tag: '尺码', count: '12 人问', fresh: true, reply: { badge: '标准答案', review: false } })
    expect(price).toMatchObject({ tag: '3 号 · 价格', fresh: false, reply: { badge: '需人工核对', review: true } })
    expect(shipping!.reply).toBeUndefined()
    expect(shipping!.noReply).toBe('没有标准答案，请运营补充')
  })

  it('没有状态时是空的', () => {
    expect(commentsView(null, NOW)).toEqual({ questions: [], flags: [], empty: true })
  })

  it('组件能渲染出问题、答案和标红', () => {
    const html = renderToStaticMarkup(createElement(AudienceQuestions, { state, now: NOW }))
    expect(html).toContain('观众在问什么')
    expect(html).toContain('偏码吗')
    expect(html).toContain('按平时码数拍')
    expect(html).toContain('需人工核对')
    expect(html).toContain('敏感词：骗子')
    // 只显示，不给任何可点的东西
    expect(html).not.toContain('<button')
    const empty = renderToStaticMarkup(createElement(AudienceQuestions, { state: null, now: NOW }))
    expect(empty).toContain('暂时没有集中的问题')
  })
})

describe('演示数据', () => {
  const start = 0
  it('前 20 秒为空，之后陆续出现，有标准答案、需核对、没答案三种', () => {
    expect(demoCommentState(start, 10_000).hot).toEqual([])
    const s = demoCommentState(start, 70_000)
    expect(s.hot.length).toBe(4)
    const sources = s.hot.map((q) => q.reply?.source ?? 'none')
    expect(sources).toEqual(expect.arrayContaining(['standard', 'llm', 'none']))
    expect(s.flagged).toHaveLength(1)
  })

  it('按人数从多到少', () => {
    const s = demoCommentState(start, 80_000)
    const counts = s.hot.map((q) => q.askers)
    expect([...counts].sort((a, b) => b - a)).toEqual(counts)
  })
})

describe('模型接口没配的提示', () => {
  it('replyModel 为 notConfigured 时提词屏有一行提示', () => {
    expect(commentsView({ ...state, replyModel: 'notConfigured' }, NOW).notice).toBe('回复模型的接口没配，不会起草回复')
    expect(commentsView(state, NOW).notice).toBeUndefined()
  })
})
