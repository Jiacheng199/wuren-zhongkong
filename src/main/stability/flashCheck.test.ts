import { describe, expect, it } from 'vitest'
import type { ActionStatus } from '@shared/types'
import { findUnrestoredFlash, formatUnrestoredFlash, type FlashLogEntry } from './flashCheck'

const NOW = new Date(2026, 11, 13, 21, 0, 0).getTime()
const MIN = 60_000
let seq = 0

function entry(kind: 'flashStart' | 'flashEnd', minutesAgo: number, status: ActionStatus | undefined, extra: Partial<FlashLogEntry> = {}): FlashLogEntry {
  return {
    id: `log-${seq++}`,
    at: NOW - minutesAgo * MIN,
    feature: 'F1',
    kind,
    summary: kind === 'flashStart' ? '2 号小白鞋 改价 199 → 99' : '2 号小白鞋 恢复原价 99 → 199',
    status,
    ...extra
  }
}
/** logStore.recent 是新的在前 */
const newestFirst = (list: FlashLogEntry[]): FlashLogEntry[] => [...list].sort((a, b) => b.at - a.at)

describe('改价未恢复的检查', () => {
  it('没有改价记录：没有问题', () => {
    expect(findUnrestoredFlash([], { now: NOW })).toEqual([])
  })

  it('改价成功、之后恢复成功：没有问题', () => {
    const logs = newestFirst([entry('flashStart', 30, 'executing'), entry('flashStart', 30, 'succeeded'), entry('flashEnd', 20, 'succeeded')])
    expect(findUnrestoredFlash(logs, { now: NOW })).toEqual([])
  })

  it('改价成功、之后没有恢复：找出来', () => {
    const logs = newestFirst([entry('flashStart', 30, 'pendingConfirm'), entry('flashStart', 30, 'succeeded')])
    const found = findUnrestoredFlash(logs, { now: NOW })
    expect(found).toHaveLength(1)
    expect(found[0]).toMatchObject({ at: NOW - 30 * MIN, summary: '2 号小白鞋 改价 199 → 99' })
  })

  it('恢复原价失败、被取消、过期都不算恢复', () => {
    for (const status of ['failed', 'cancelled', 'expired', 'blocked', 'executing'] as const) {
      const logs = newestFirst([entry('flashStart', 30, 'succeeded'), entry('flashEnd', 20, status)])
      expect(findUnrestoredFlash(logs, { now: NOW })).toHaveLength(1)
    }
  })

  it('改价没成功的不算', () => {
    const logs = newestFirst([entry('flashStart', 30, 'failed'), entry('flashStart', 25, 'cancelled')])
    expect(findUnrestoredFlash(logs, { now: NOW })).toEqual([])
  })

  it('运营在页面上手动点的恢复（没有 status）不拿来抵', () => {
    const logs = newestFirst([entry('flashStart', 30, 'succeeded'), entry('flashEnd', 20, undefined, { summary: '运营在页面上手动操作' })])
    expect(findUnrestoredFlash(logs, { now: NOW })).toHaveLength(1)
  })

  it('日志带商品信息：按商品配对', () => {
    const logs = newestFirst([
      entry('flashStart', 50, 'succeeded', { productId: 'p1', summary: '1 号改价' }),
      entry('flashStart', 40, 'succeeded', { productId: 'p2', summary: '2 号改价' }),
      entry('flashEnd', 30, 'succeeded', { productId: 'p1' }),
      entry('flashStart', 20, 'succeeded', { cartIndex: 3, summary: '3 号改价' }),
      entry('flashEnd', 10, 'succeeded', { cartIndex: 3 }),
      entry('flashStart', 5, 'succeeded', { cartIndex: 3, summary: '3 号又改价', toPrice: 9 })
    ])
    const found = findUnrestoredFlash(logs, { now: NOW })
    expect(found.map((f) => f.summary)).toEqual(['2 号改价', '3 号又改价'])
    expect(found[1]).toMatchObject({ cartIndex: 3, toPrice: 9 })
  })

  it('日志没带商品信息：按先后一对一抵掉', () => {
    const logs = newestFirst([
      entry('flashStart', 50, 'succeeded', { summary: '第一次改价' }),
      entry('flashStart', 40, 'succeeded', { summary: '第二次改价' }),
      entry('flashEnd', 30, 'succeeded')
    ])
    expect(findUnrestoredFlash(logs, { now: NOW }).map((f) => f.summary)).toEqual(['第二次改价'])
  })

  it('恢复在前、改价在后：恢复不能抵后面的改价', () => {
    const logs = newestFirst([entry('flashEnd', 30, 'succeeded'), entry('flashStart', 20, 'succeeded')])
    expect(findUnrestoredFlash(logs, { now: NOW })).toHaveLength(1)
  })

  it('只看 48 小时以内的改价；范围可以改', () => {
    const logs = newestFirst([entry('flashStart', 49 * 60, 'succeeded'), entry('flashStart', 47 * 60, 'succeeded', { summary: '昨天的改价' })])
    expect(findUnrestoredFlash(logs, { now: NOW }).map((f) => f.summary)).toEqual(['昨天的改价'])
    expect(findUnrestoredFlash(logs, { now: NOW, lookbackMs: 60 * MIN })).toEqual([])
  })

  it('提示文字：写明商品、时间，以及“不会自动改回”；超过 3 个只说数量', () => {
    const one = formatUnrestoredFlash([{ at: NOW - 30 * MIN, summary: '2 号小白鞋 改价 199 → 99' }], NOW)
    expect(one).toContain('“2 号小白鞋 改价 199 → 99”（20:30 改的）')
    expect(one).toContain('软件不会自动改回')

    const yesterday = formatUnrestoredFlash([{ at: NOW - 24 * 60 * MIN, summary: '改价' }], NOW)
    expect(yesterday).toContain('12 月 12 日 21:00')

    const many = formatUnrestoredFlash(
      [1, 2, 3, 4, 5].map((n) => ({ at: NOW - n * MIN, summary: `${n} 号改价` })),
      NOW
    )
    expect(many).toContain('等 5 条')
    expect(many).not.toContain('4 号改价')
  })
})
