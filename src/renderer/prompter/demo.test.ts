import { describe, expect, it } from 'vitest'
import { DEMO_CONFIG, demoProductMetrics, demoQuestions, demoState } from './demo'
import { activeNotices, currentProduct, nextUpcoming, pendingViews } from './logic'

const start = 1_700_000_000_000

describe('演示模式的假状态', () => {
  it('同一时刻结果相同（只由时间决定）', () => {
    expect(demoState(start, start + 12_345)).toEqual(demoState(start, start + 12_345))
  })

  it('讲解商品会切换', () => {
    const a = demoState(start, start + 1000).currentExplain?.cartIndex
    const b = demoState(start, start + 41_000).currentExplain?.cartIndex
    expect(a).toBe(1)
    expect(b).toBe(2)
    expect(demoState(start, start + 36_000).currentExplain).toBeUndefined()
  })

  it('两分钟内每一块都出现过内容', () => {
    const seen = { current: false, upcoming: false, countdown: false, confirm: false, notice: false, switchHint: false, paused: false, online: false, questions: false }
    for (let t = 0; t <= 120_000; t += 1000) {
      const now = start + t
      const s = demoState(start, now)
      if (currentProduct(s, DEMO_CONFIG)) seen.current = true
      if (nextUpcoming(s.upcoming, now)) seen.upcoming = true
      for (const p of pendingViews(s.pending, now)) seen[p.phase] = true
      for (const n of activeNotices(s, DEMO_CONFIG, now)) seen[n.type === 'notice' ? 'notice' : 'switchHint'] = true
      if (s.mode === 'paused') seen.paused = true
      if (s.onlineCount !== undefined) seen.online = true
      if (demoQuestions(start, now).length > 0) seen.questions = true
    }
    expect(Object.entries(seen).filter(([, v]) => !v)).toEqual([])
  })

  it('暂停时没有倒数', () => {
    for (let t = 0; t <= 180_000; t += 1000) {
      const s = demoState(start, start + t)
      if (s.mode === 'paused') expect(s.pending).toEqual([])
    }
  })

  it('演示商品榜包含 5 个商品以及起量和点高转化低信号', () => {
    const m = demoProductMetrics(start, start + 5_000)
    expect(m.connected).toBe(true)
    expect(m.ranking).toHaveLength(5)
    expect(m.ranking.some((r) => r.signal?.kind === 'surging')).toBe(true)
    expect(m.ranking.some((r) => r.signal?.kind === 'highClickLowConvert')).toBe(true)
    expect(m.ranking.some((r) => r.explaining)).toBe(true)
    expect(demoProductMetrics(start, start + 5_000)).toEqual(m)
  })
})
