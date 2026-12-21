import { describe, expect, it } from 'vitest'
import { createTalkTracker, validTalks } from './talks'

const snap = (at: number, index: number, visible = [1, 2]) => ({
  live: true, loggedIn: true, at, page: 'liveConsole' as const, missing: [],
  cart: visible.map((cartIndex) => ({ cartIndex, title: String(cartIndex), explaining: index === cartIndex }))
})

describe('讲解状态', () => {
  it('只计算回读确认的新讲解，持续讲解和续弹不重复，结束未确认不计时', () => {
    const t = createTalkTracker()
    expect(t.result()).toBeUndefined()
    t.observe(snap(100, 0))
    t.observe(snap(110, 1))
    t.observe(snap(110, 1))
    t.observe(snap(200, 1))
    t.observe(snap(210, 2))
    t.observe(snap(260, 0))
    t.observe(snap(270, 1))
    expect(t.history.starts).toEqual([{ cartIndex: 1, from: 110, to: 210 }, { cartIndex: 2, from: 210, to: 260 }, { cartIndex: 1, from: 270 }])
    expect(validTalks(t.result())).toBe(true)
  })

  it('初见已在讲、商品滚出视野、断线重连都不补算', () => {
    const t = createTalkTracker()
    t.observe(snap(1, 1))
    t.observe(snap(2, 0))
    t.observe(snap(3, 1))
    t.observe(snap(4, 0, [2]))
    t.observe(snap(5, 1))
    t.observe(snap(6, 2))
    t.observe()
    t.observe(snap(8, 2))
    t.observe(snap(9, 0))
    expect(t.result()).toEqual({ interrupted: true, starts: [{ cartIndex: 1, from: 3 }, { cartIndex: 2, from: 6 }] })
    expect(validTalks({ interrupted: false, starts: [{ cartIndex: 1, from: 50, to: 100 }, { cartIndex: 2, from: 90 }] })).toBe(false)
  })

  it('15 次连续续弹不重复计次，未确认商品不计入，仅确认起点时保留 1 次且不估算结束时间', () => {
    const t = createTalkTracker()
    // 未确认的新商品：首帧已在讲解中，不计入讲解次数
    t.observe(snap(10, 9, [9]))
    t.observe(snap(20, 0, [1, 9]))
    // 1 号确认开讲，随后 15 次续弹保持同一商品讲解中，结束未确认
    t.observe(snap(30, 1, [1, 9]))
    for (let i = 1; i <= 15; i++) t.observe(snap(30 + i * 10, 1, [1, 9]))
    expect(t.result()).toEqual({ interrupted: true, starts: [{ cartIndex: 1, from: 30 }] })
    expect(validTalks(t.result())).toBe(true)
  })
})
