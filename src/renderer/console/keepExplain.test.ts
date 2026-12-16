import { describe, expect, it, vi } from 'vitest'
import type { ActionRecord, ActionStatus } from '@shared/types'
import type { WzkApi } from '@shared/ipc'
import { formatClock } from './format'
import { foldRecent, formatCountdown, keepExplainView } from './keepExplain'
import { createLiveActions } from './source'

const T = 1_765_000_000_000

describe('持续讲解状态条', () => {
  const ke = { cartIndex: 3, title: '小白鞋', since: T - 300_000, count: 4, lastPopAt: T - 18_000, nextPopAt: T + 42_000 }

  it('没在持续讲解时不显示', () => {
    expect(keepExplainView(undefined, T)).toBeNull()
  })

  it('显示商品、续弹次数和下一次倒计时', () => {
    expect(keepExplainView(ke, T)).toEqual({
      title: '正在持续讲解 3 号 小白鞋',
      count: '已再弹 4 次',
      next: '下一次 00:42 后',
      line: '正在持续讲解 3 号 小白鞋 · 已再弹 4 次 · 下一次 00:42 后'
    })
  })

  it('倒计时每秒走，向上取整，到点显示“马上再弹”', () => {
    expect(keepExplainView(ke, T + 1_000)?.next).toBe('下一次 00:41 后')
    expect(keepExplainView(ke, T + 1_500)?.next).toBe('下一次 00:41 后')
    expect(keepExplainView(ke, T + 41_100)?.next).toBe('下一次 00:01 后')
    expect(keepExplainView(ke, T + 42_000)?.next).toBe('马上再弹')
    expect(keepExplainView(ke, T + 60_000)?.next).toBe('马上再弹')
  })

  it('没有商品名、没有下一次时间时省掉这两段', () => {
    expect(keepExplainView({ cartIndex: 8, since: T, count: 0 }, T)?.line).toBe('正在持续讲解 8 号 · 已再弹 0 次')
  })

  it('倒计时格式', () => {
    expect(formatCountdown(5)).toBe('00:05')
    expect(formatCountdown(125)).toBe('02:05')
    expect(formatCountdown(3725)).toBe('1:02:05')
    expect(formatCountdown(-3)).toBe('00:00')
  })
})

describe('停止按钮', () => {
  it('调用 window.wzk.stopKeepExplain', () => {
    const api = { stopKeepExplain: vi.fn().mockResolvedValue(undefined) } as unknown as WzkApi
    createLiveActions(() => api).stopKeepExplain()
    expect(api.stopKeepExplain).toHaveBeenCalledTimes(1)
  })
})

describe('最近操作折叠续弹记录', () => {
  let seq = 0
  const rec = (kind: ActionRecord['kind'], cartIndex: number | undefined, at: number, status: ActionStatus = 'succeeded'): ActionRecord => ({
    id: `r${++seq}`,
    kind,
    feature: 'F2',
    level: 'confirm',
    cartIndex,
    summary: `${kind} ${cartIndex}`,
    reason: { type: 'keepExplain', cartIndex: cartIndex ?? 0, round: seq },
    createdAt: at,
    statusAt: at,
    status
  })
  const pop = (cartIndex: number, at: number, status?: ActionStatus) => rec('explainPop', cartIndex, at, status)

  it('同一商品相邻的成功续弹折叠成一行，写次数和最近一次的时间', () => {
    const rows = foldRecent([pop(3, T), pop(3, T - 60_000), pop(3, T - 120_000), rec('explain', 3, T - 130_000)])
    expect(rows).toHaveLength(2)
    expect(rows[0]).toMatchObject({ type: 'popGroup', cartIndex: 3, text: `再弹讲解卡 3 号 ×3，最近一次 ${formatClock(T)}` })
    expect(rows[0]?.type === 'popGroup' && rows[0].records).toHaveLength(3)
    expect(rows[1]).toMatchObject({ type: 'single', record: { kind: 'explain' } })
  })

  it('失败的续弹不折叠，并把前后分成两组', () => {
    const rows = foldRecent([pop(3, T), pop(3, T - 60_000), pop(3, T - 120_000, 'failed'), pop(3, T - 180_000), pop(3, T - 240_000)])
    expect(rows.map((r) => (r.type === 'popGroup' ? `组×${r.records.length}` : r.record.status))).toEqual(['组×2', 'failed', '组×2'])
  })

  it('不同商品分开折叠', () => {
    const rows = foldRecent([pop(5, T), pop(5, T - 60_000), pop(3, T - 120_000), pop(3, T - 180_000)])
    expect(rows.map((r) => r.type === 'popGroup' && r.cartIndex)).toEqual([5, 3])
  })

  it('只有 1 条的不折叠；中间隔了别的记录就不跨过去合并', () => {
    const rows = foldRecent([pop(3, T), rec('explain', 8, T - 30_000), pop(3, T - 60_000)])
    expect(rows.map((r) => r.type)).toEqual(['single', 'single', 'single'])
  })

  it('没有续弹记录时原样返回', () => {
    const list = [rec('explain', 1, T), rec('grantCoupon', undefined, T - 1000, 'blocked')]
    expect(foldRecent(list).map((r) => r.type === 'single' && r.record.id)).toEqual(list.map((r) => r.id))
  })
})
