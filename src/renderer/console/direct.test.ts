import { describe, expect, it } from 'vitest'
import type { ActionRecord } from '@shared/types'
import { cardMode, directExplainLines, directExplainResult, isDirectExplain } from './direct'
import { recentLines, replyCardView } from './reply'
import { createDemo } from './demo'

const T = 1_765_000_000_000

const rec = (patch: Partial<ActionRecord>): ActionRecord => ({
  id: 'x',
  kind: 'explain',
  feature: 'F2',
  level: 'auto',
  cartIndex: 5,
  summary: '讲解 5 号 羊毛围巾',
  reason: { type: 'voice', text: '我现在给大家介绍一下 5 号链接', verb: '介绍', cartIndex: 5 },
  createdAt: T,
  statusAt: T,
  status: 'succeeded',
  ...patch
})

describe('直接讲解（语音触发、auto 档的讲解）', () => {
  it('只认 语音 + auto + 讲解', () => {
    expect(isDirectExplain(rec({}))).toBe(true)
    expect(isDirectExplain(rec({ level: 'confirm' }))).toBe(false)
    expect(isDirectExplain(rec({ reason: { type: 'manual', by: 'operator' } }))).toBe(false)
    expect(isDirectExplain(rec({ kind: 'explainPop' }))).toBe(false)
  })

  it('最近操作里标“直接执行”，写明哪句口令', () => {
    expect(directExplainLines(rec({}))).toEqual({ text: '讲解 5 号 羊毛围巾', sub: '直接执行 · 口令“我现在给大家介绍一下 5 号链接”' })
    expect(recentLines(rec({}))).toEqual(directExplainLines(rec({})))
  })

  it('结果：成功、没对上（带原因）、没执行、执行中', () => {
    expect(directExplainResult(rec({ status: 'succeeded' }))).toBe('已讲解，页面上核对过了')
    expect(directExplainResult(rec({ status: 'failed', detail: '没看到讲解中标记' }))).toBe('没对上：没看到讲解中标记')
    expect(directExplainResult(rec({ status: 'failed' }))).toBe('没对上')
    expect(directExplainResult(rec({ status: 'blocked', detail: '运营 10 秒内手动点过讲解' }))).toBe('没执行：运营 10 秒内手动点过讲解')
    expect(directExplainResult(rec({ status: 'executing' }))).toBe('正在点讲解…')
  })

  it('待处理里“执行中”的卡片不给确认按钮', () => {
    expect(cardMode(rec({ status: 'executing' }))).toBe('executing')
    expect(cardMode(rec({ status: 'countdown' }))).toBe('countdown')
    expect(cardMode(rec({ status: 'pendingConfirm' }))).toBe('confirm')
  })
})

describe('回复评论的自动发送', () => {
  const reply = (patch: Partial<ActionRecord>): ActionRecord =>
    rec({ kind: 'replyComment', feature: 'F4', replyText: '@小鹿 48 小时内发货哦', reason: { type: 'comment', text: '什么时候发货', nickname: '小鹿', byModel: true }, ...patch })

  it('倒数中：显示秒数和“取消自动发送”', () => {
    const v = replyCardView(reply({ status: 'countdown', deadlineAt: T + 2_200 }), T)
    expect(v).toMatchObject({ auto: true, deadline: '3 秒后自动发送', cancelLabel: '取消自动发送' })
    expect(cardMode(reply({ status: 'countdown' }))).toBe('countdown')
  })

  it('最近操作里自动发出去的标“自动发送”，确认后发的不标', () => {
    expect(recentLines(reply({ level: 'auto' })).sub).toBe('自动发送 · 模型起草 · 回复 小鹿：“什么时候发货”')
    expect(recentLines(reply({ level: 'confirm' })).sub).toBe('模型起草 · 回复 小鹿：“什么时候发货”')
  })
})

describe('演示数据', () => {
  it('最近操作里有直接讲解的成功和没对上；运行中会出现“执行中”的直接讲解，随后进最近操作', () => {
    const demo = createDemo(T)
    const direct = demo.getState().recent.filter(isDirectExplain)
    expect(direct.map((r) => r.status).sort()).toEqual(['failed', 'succeeded'])
    let sawExecuting = false
    for (let now = T; now < T + 12_000; now += 250) {
      demo.tick(now)
      if (demo.getState().pending.some((p) => isDirectExplain(p) && p.status === 'executing')) sawExecuting = true
    }
    expect(sawExecuting).toBe(true)
    expect(demo.getState().pending.some((p) => isDirectExplain(p))).toBe(false)
    expect(demo.getState().recent.filter(isDirectExplain).length).toBe(3)
  })
})
