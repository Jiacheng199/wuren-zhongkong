import { describe, expect, it } from 'vitest'
import type { ActionKind, ActionRecord, ActionStatus } from '@shared/types'
import { charCount, recentLines, replyCardView, replySource, sortPending } from './reply'
import { reasonLabel } from './format'

const T = 1_765_000_000_000

let seq = 0
const reply = (patch: Partial<ActionRecord> = {}): ActionRecord => ({
  id: `r${++seq}`,
  kind: 'replyComment',
  feature: 'F4',
  level: 'confirm',
  replyText: '亲，下单后 48 小时内发货，默认中通快递～',
  summary: '回复评论：什么时候发货',
  reason: { type: 'comment', text: '什么时候发货啊', nickname: '小鹿乱撞' },
  createdAt: T,
  statusAt: T,
  status: 'pendingConfirm',
  deadlineAt: T + 10_000,
  ...patch
})
const other = (kind: ActionKind, deadlineAt: number | undefined, status: ActionStatus = 'pendingConfirm'): ActionRecord => ({
  id: `o${++seq}`,
  kind,
  feature: 'F2',
  level: 'confirm',
  cartIndex: 3,
  summary: kind,
  reason: { type: 'voice', text: '讲解 3 号链接', verb: '讲解', cartIndex: 3 },
  createdAt: T,
  statusAt: T,
  status,
  deadlineAt
})

describe('回复评论的待确认卡片', () => {
  it('显示昵称、原话、要发的全文、字数和倒计时，按钮写“确认发送”', () => {
    expect(replyCardView(reply(), T + 1_500)).toEqual({
      source: { kind: 'answer', label: '标准答案' },
      nickname: '小鹿乱撞',
      question: '什么时候发货啊',
      replyText: '亲，下单后 48 小时内发货，默认中通快递～',
      length: '22 字',
      tooLong: false,
      auto: false,
      deadline: '9 秒后作废',
      confirmLabel: '确认发送',
      cancelLabel: '取消'
    })
  })

  it('100 字的回复全文保留、不截断', () => {
    const text = '好'.repeat(100)
    const v = replyCardView(reply({ replyText: text }), T)
    expect(v.replyText).toBe(text)
    expect(v).toMatchObject({ length: '100 字', tooLong: false })
  })

  it('超过 100 字照样全文显示，并标出来', () => {
    const v = replyCardView(reply({ replyText: '好'.repeat(101) }), T)
    expect(v.replyText).toHaveLength(101)
    expect(v.tooLong).toBe(true)
  })

  it('自动发送档倒数中：显示“N 秒后自动发送”', () => {
    const v = replyCardView(reply({ status: 'countdown', deadlineAt: T + 3_000 }), T)
    expect(v).toMatchObject({ auto: true, deadline: '3 秒后自动发送', cancelLabel: '取消自动发送' })
  })

  it('没有昵称写“观众”，没有原话也不出错', () => {
    expect(replyCardView(reply({ reason: { type: 'comment', text: '有优惠吗', nickname: '  ' } }), T).nickname).toBe('观众')
    expect(replyCardView(reply({ reason: { type: 'manual', by: 'operator' } }), T)).toMatchObject({ nickname: '观众', question: '（没有记下原话）' })
  })

  it('字数按字符数，表情算 1 个', () => {
    expect(charCount('好的👍')).toBe(3)
  })
})

describe('待处理排序', () => {
  it('讲解排在回复评论上面，即使回复更快到期', () => {
    const r = reply({ deadlineAt: T + 2_000 })
    const e = other('explain', T + 9_000)
    expect(sortPending([r, e]).map((x) => x.kind)).toEqual(['explain', 'replyComment'])
  })

  it('同一档里快到期的在前，没有到期时间的排最后', () => {
    const list = [other('explain', undefined), other('explain', T + 5_000), reply({ deadlineAt: T + 8_000 }), other('explainPop', T + 1_000), reply({ deadlineAt: T + 3_000 })]
    expect(sortPending(list).map((x) => `${x.kind}@${x.deadlineAt === undefined ? '-' : x.deadlineAt - T}`)).toEqual([
      'explainPop@1000',
      'explain@5000',
      'explain@-',
      'replyComment@3000',
      'replyComment@8000'
    ])
  })

  it('不改原数组', () => {
    const list = [reply(), other('explain', T)]
    sortPending(list)
    expect(list[0]?.kind).toBe('replyComment')
  })
})

describe('最近操作里的回复评论', () => {
  it('显示发出去的文字和回复的是哪条评论', () => {
    expect(recentLines(reply({ status: 'succeeded' }))).toEqual({
      text: '回复评论：亲，下单后 48 小时内发货，默认中通快递～',
      sub: '标准答案 · 回复 小鹿乱撞：“什么时候发货啊”'
    })
  })

  it('模型起草的回复带上来源', () => {
    const r = reply({ status: 'failed', replyText: '@小鹿乱撞 下单后 48 小时内发货哦', reason: { type: 'comment', text: '什么时候发货啊', nickname: '小鹿乱撞', byModel: true } })
    expect(recentLines(r)).toEqual({ text: '回复评论：@小鹿乱撞 下单后 48 小时内发货哦', sub: '模型起草 · 回复 小鹿乱撞：“什么时候发货啊”' })
  })

  it('运营手动回复的写明是运营手动', () => {
    const r = reply({ status: 'succeeded', replyText: '有的', reason: { type: 'comment', text: '有黑色吗', byOperator: true } })
    expect(recentLines(r)).toEqual({ text: '回复评论：有的', sub: '运营手动 · 回复 观众：“有黑色吗”' })
    expect(reasonLabel(r.reason)).toBe('评论“有黑色吗”（运营手动）')
  })

  it('其他动作照旧：summary + 触发原因', () => {
    expect(recentLines(other('explain', undefined, 'succeeded'))).toEqual({ text: 'explain', sub: '口令“讲解 3 号链接”' })
  })
})

describe('回复来源：模型起草 / 标准答案', () => {
  const model = { type: 'comment' as const, text: '这个能机洗吗', nickname: '橘子汽水', byModel: true }

  it('模型起草：标“模型起草”，提醒先看内容', () => {
    expect(replySource(model)).toEqual({ kind: 'model', label: '模型起草', hint: '模型按知识库起草的，先看一眼内容再点确认' })
  })

  it('标准答案原文、没写 byModel、byModel 为 false：标“标准答案”，不提醒', () => {
    expect(replySource({ ...model, byModel: false })).toEqual({ kind: 'answer', label: '标准答案' })
    expect(replySource({ type: 'comment', text: 'x' })).toEqual({ kind: 'answer', label: '标准答案' })
  })

  it('卡片上模型起草的全文（含“@昵称 ”）完整显示、不截断', () => {
    const text = '@橘子汽水 ' + '可'.repeat(94)
    const v = replyCardView(reply({ replyText: text, reason: model }), T)
    expect(v.source.kind).toBe('model')
    expect(v.replyText).toBe(text)
    expect(v.length).toBe('100 字')
  })

  it('reasonLabel 写上来源', () => {
    expect(reasonLabel(model)).toBe('评论“这个能机洗吗”（模型起草）')
    expect(reasonLabel({ type: 'comment', text: '有优惠吗' })).toBe('评论“有优惠吗”（标准答案）')
  })
})
