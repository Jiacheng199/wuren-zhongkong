import { describe, expect, it } from 'vitest'
import { createDemo } from './demo'

const T = 1_765_000_000_000

describe('演示模式的假状态', () => {
  it('开场每一块都有内容', () => {
    const s = createDemo(T).getState()
    expect(s.pending.some((p) => p.status === 'pendingConfirm')).toBe(true)
    expect(s.pending.some((p) => p.status === 'countdown')).toBe(true)
    expect(s.upcoming.length).toBeGreaterThan(0)
    expect(s.alerts.length).toBeGreaterThan(0)
    const statuses = new Set(s.recent.map((r) => r.status))
    for (const st of ['succeeded', 'hinted', 'cancelled', 'expired', 'blocked', 'failed']) expect(statuses.has(st as never)).toBe(true)
  })

  it('倒数到点执行，等确认到点作废', () => {
    const demo = createDemo(T)
    demo.tick(T + 6_000)
    expect(demo.getState().pending.some((p) => p.status === 'countdown')).toBe(false)
    demo.tick(T + 11_000)
    // 开场的讲解确认 10 秒作废；回复评论那张 14 秒才到期
    expect(demo.getState().pending.some((p) => p.status === 'pendingConfirm' && p.kind !== 'replyComment')).toBe(false)
    expect(demo.getState().recent[0]?.status).toBe('expired')
    demo.tick(T + 15_000)
    expect(demo.getState().pending.some((p) => p.kind === 'replyComment')).toBe(false)
  })

  it('确认、取消、跳过', () => {
    const demo = createDemo(T)
    const act = demo.actions(() => T + 1000)
    const pending = demo.getState().pending
    const confirmItem = pending.find((p) => p.status === 'pendingConfirm' && p.kind !== 'replyComment')
    const countdownItem = pending.find((p) => p.status === 'countdown')
    const replyItem = pending.find((p) => p.kind === 'replyComment')
    act.confirm(confirmItem!.id)
    act.cancel(countdownItem!.id)
    act.confirm(replyItem!.id)
    expect(demo.getState().pending).toHaveLength(0)
    expect(demo.getState().recent.slice(0, 3).map((r) => `${r.kind}:${r.status}`)).toEqual(['replyComment:succeeded', 'grantLuckyBag:cancelled', 'explain:succeeded'])
    const up = demo.getState().upcoming[0]!
    act.skipUpcoming(up.id)
    expect(demo.getState().upcoming[0]?.skipped).toBe(true)
  })

  it('接管后清空待确认、不再生成新的，恢复后继续', () => {
    const demo = createDemo(T)
    let now = T
    const act = demo.actions(() => now)
    act.takeover()
    expect(demo.getState()).toMatchObject({ mode: 'paused', pausedBy: 'button', pending: [] })
    for (now = T; now < T + 60_000; now += 500) demo.tick(now)
    expect(demo.getState().pending).toHaveLength(0)
    act.resume()
    for (const end = now + 5_000; now < end; now += 500) demo.tick(now)
    expect(demo.getState().pending.length).toBeGreaterThan(0)
  })

  it('最近操作最多 20 条', () => {
    const demo = createDemo(T)
    for (let now = T; now < T + 30 * 60_000; now += 1000) demo.tick(now)
    expect(demo.getState().recent.length).toBeLessThanOrEqual(20)
  })

  it('校正开播时间：从 seen 变成 manual，按填的分钟数倒推', () => {
    const demo = createDemo(T)
    expect(demo.getState().liveStartSource).toBe('seen')
    demo.actions(() => T + 1000).setLiveElapsedMinutes(90)
    expect(demo.getState()).toMatchObject({ liveStartSource: 'manual', liveStartedAt: T + 1000 - 90 * 60_000 })
  })

  it('换品后手动再弹和自动续弹异常都对应新商品', async () => {
    const demo = createDemo(T)
    await demo.actions(() => T).explainNow(5)
    demo.tick(T + 1000)
    await demo.actions(() => T + 2000).explainNow(5)
    expect(demo.getState().recent[0]).toMatchObject({ kind: 'explainPop', cartIndex: 5, reason: { type: 'manual' } })
    for (let i = 0; i < 5; i++) demo.tick(demo.getState().keepExplain!.nextPopAt!)
    expect(demo.getState().recent[0]).toMatchObject({ status: 'failed', cartIndex: 5, reason: { type: 'keepExplain', cartIndex: 5 } })
  })

  it('持续讲解：到点续弹一次、次数加一，停止和接管都会清掉', () => {
    const demo = createDemo(T)
    const ke = demo.getState().keepExplain!
    expect(ke).toMatchObject({ cartIndex: 3, count: 3 })
    demo.tick(ke.nextPopAt!)
    expect(demo.getState().keepExplain).toMatchObject({ count: 4, lastPopAt: ke.nextPopAt })
    expect(demo.getState().recent.some(r => r.kind === 'explainPop' && r.status === 'succeeded')).toBe(false)
    for (let i = 2; i <= 5; i++) demo.tick(demo.getState().keepExplain!.nextPopAt!)
    expect(demo.getState().keepExplain?.count).toBe(7)
    expect(demo.getState().recent[0]).toMatchObject({ kind: 'explainPop', status: 'failed' })
    demo.tick(demo.getState().keepExplain!.nextPopAt!)
    expect(demo.getState().keepExplain?.count).toBe(8)
    demo.actions(() => T + 180_000).stopKeepExplain()
    expect(demo.getState().keepExplain).toBeUndefined()

    const other = createDemo(T)
    other.actions(() => T).takeover()
    expect(other.getState().keepExplain).toBeUndefined()
  })

  it('回复评论：开场有一张待确认，之后轮流出现，自动发送档是倒数', () => {
    const demo = createDemo(T)
    expect(demo.getState().pending.some((p) => p.kind === 'replyComment' && p.status === 'pendingConfirm' && p.replyText)).toBe(true)
    expect(demo.getState().recent.some((r) => r.kind === 'replyComment' && r.status === 'failed')).toBe(true)
    const seen = new Set<string>()
    for (let now = T; now < T + 120_000; now += 500) {
      demo.tick(now)
      for (const p of demo.getState().pending) if (p.kind === 'replyComment') seen.add(p.status)
    }
    expect(seen).toEqual(new Set(['pendingConfirm', 'countdown']))
  })
})
