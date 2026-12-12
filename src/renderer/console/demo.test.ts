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
    expect(demo.getState().pending.some((p) => p.status === 'pendingConfirm')).toBe(false)
    expect(demo.getState().recent[0]?.status).toBe('expired')
  })

  it('确认、取消、跳过', () => {
    const demo = createDemo(T)
    const act = demo.actions(() => T + 1000)
    const [confirmItem, countdownItem] = demo.getState().pending
    act.confirm(confirmItem!.id)
    act.cancel(countdownItem!.id)
    expect(demo.getState().pending).toHaveLength(0)
    expect(demo.getState().recent.slice(0, 2).map((r) => r.status)).toEqual(['cancelled', 'succeeded'])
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

  it('持续讲解：到点续弹一次、次数加一，停止和接管都会清掉', () => {
    const demo = createDemo(T)
    const ke = demo.getState().keepExplain!
    expect(ke).toMatchObject({ cartIndex: 3, count: 3 })
    demo.tick(ke.nextPopAt!)
    expect(demo.getState().keepExplain).toMatchObject({ count: 4, lastPopAt: ke.nextPopAt })
    expect(demo.getState().recent[0]).toMatchObject({ kind: 'explainPop', status: 'succeeded', cartIndex: 3 })
    demo.actions(() => T + 25_000).stopKeepExplain()
    expect(demo.getState().keepExplain).toBeUndefined()

    const other = createDemo(T)
    other.actions(() => T).takeover()
    expect(other.getState().keepExplain).toBeUndefined()
  })
})
