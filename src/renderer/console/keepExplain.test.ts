import { describe, expect, it, vi } from 'vitest'
import type { WzkApi } from '@shared/ipc'
import { formatCountdown, keepExplainView } from './keepExplain'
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
