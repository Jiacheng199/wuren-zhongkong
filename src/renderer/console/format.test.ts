import { describe, expect, it } from 'vitest'
import type { ActionRecord, UpcomingItem } from '@shared/types'
import {
  actionStatusLabel,
  formatAgo,
  formatClock,
  formatDuration,
  formatLiveElapsed,
  formatUntil,
  headline,
  levelLabel,
  micLabel,
  pausedByLabel,
  reasonLabel,
  remainingRatio,
  remainingSec,
  resumeClick,
  sortPending,
  upcomingWithin
} from './format'

const T = 1_765_000_000_000

describe('时间格式化', () => {
  it('剩余秒数向上取整、不小于 0', () => {
    expect(remainingSec(T + 2100, T)).toBe(3)
    expect(remainingSec(T + 3000, T)).toBe(3)
    expect(remainingSec(T + 1, T)).toBe(1)
    expect(remainingSec(T, T)).toBe(0)
    expect(remainingSec(T - 5000, T)).toBe(0)
    expect(remainingSec(undefined, T)).toBe(0)
  })

  it('时长', () => {
    expect(formatDuration(9_000)).toBe('9 秒')
    expect(formatDuration(65_000)).toBe('1 分 05 秒')
    expect(formatDuration(3_700_000)).toBe('1 小时 01 分')
    expect(formatDuration(-1)).toBe('0 秒')
  })

  it('还有多久', () => {
    expect(formatUntil(T + 130_000, T)).toBe('2 分 10 秒后')
    expect(formatUntil(T + 500, T)).toBe('马上')
    expect(formatUntil(T - 10_000, T)).toBe('马上')
  })

  it('多久以前', () => {
    expect(formatAgo(T - 1000, T)).toBe('刚刚')
    expect(formatAgo(T - 12_000, T)).toBe('12 秒前')
    expect(formatAgo(T - 180_000, T)).toBe('3 分钟前')
    expect(formatAgo(T - 7_200_000, T)).toBe('2 小时前')
  })

  it('钟点和开播时长', () => {
    const d = new Date(2026, 11, 13, 9, 5, 7).getTime()
    expect(formatClock(d)).toBe('09:05:07')
    expect(formatLiveElapsed(T, T + 5_025_000)).toBe('01:23:45')
    expect(formatLiveElapsed(T, T - 10)).toBe('00:00:00')
  })
})

describe('状态文案', () => {
  it('暂停来源', () => {
    expect(pausedByLabel('hotkey')).toBe('快捷键 F12')
    expect(pausedByLabel('voice')).toBe('口令“停一下”')
    expect(pausedByLabel('offline')).toBe('断网')
    expect(pausedByLabel('startup')).toBe('刚启动')
    expect(pausedByLabel(undefined)).toBe('未知原因')
  })

  it('档位', () => {
    expect(levelLabel('hint').text).toBe('提示')
    expect(levelLabel('confirm').text).toBe('确认')
    expect(levelLabel('auto')).toEqual({ text: '自动', tone: 'warn' })
    expect(levelLabel('off')).toEqual({ text: '已关闭', tone: 'muted' })
  })

  it('动作结果', () => {
    expect(actionStatusLabel('hinted').text).toBe('已提示')
    expect(actionStatusLabel('succeeded')).toEqual({ text: '成功', tone: 'ok' })
    expect(actionStatusLabel('failed').tone).toBe('danger')
    expect(actionStatusLabel('cancelled').text).toBe('已取消')
    expect(actionStatusLabel('expired').text).toBe('过期')
    expect(actionStatusLabel('blocked')).toEqual({ text: '被拦下', tone: 'danger' })
  })

  it('触发原因', () => {
    expect(reasonLabel({ type: 'voice', text: '讲解 3 号链接', verb: '讲解', cartIndex: 3 })).toBe('口令“讲解 3 号链接”')
    expect(reasonLabel({ type: 'timeline', ruleId: 'r1', ruleName: '每 10 分钟发福袋' })).toBe('脚本：每 10 分钟发福袋')
    expect(reasonLabel({ type: 'timeline', ruleId: 'r1' })).toBe('脚本：r1')
    expect(reasonLabel({ type: 'manual', by: 'operator' })).toBe('运营手动')
  })

  it('麦克风', () => {
    expect(micLabel({ ok: false, level: 0, speaking: false }).tone).toBe('danger')
    expect(micLabel({ ok: true, level: 0.6, speaking: true }).text).toBe('主播在说话')
    expect(micLabel({ ok: true, level: 0.01, speaking: false }).tone).toBe('muted')
  })

  it('顶部大状态：暂停 > 告警 > 运行', () => {
    const alert = { id: 'a', code: 'micSilent' as const, message: 'x', at: T }
    expect(headline({ mode: 'paused', pausedBy: 'voice', alerts: [] })).toMatchObject({ text: '已暂停', tone: 'warn' })
    expect(headline({ mode: 'paused', pausedBy: 'voice', alerts: [] }).detail).toContain('口令“停一下”')
    expect(headline({ mode: 'paused', pausedBy: 'startup', alerts: [alert] }).detail).toContain('1 条告警')
    expect(headline({ mode: 'running', alerts: [alert] })).toMatchObject({ text: '有告警', tone: 'danger' })
    expect(headline({ mode: 'running', alerts: [] })).toMatchObject({ text: '运行中', tone: 'ok' })
  })
})

describe('列表', () => {
  const u = (id: string, dueAt: number): UpcomingItem => ({ id, ruleId: id, dueAt, summary: id, skipped: false })

  it('即将执行只留未来 5 分钟，按时间排序', () => {
    const list = upcomingWithin([u('c', T + 200_000), u('far', T + 400_000), u('a', T + 10_000), u('old', T - 60_000), u('now', T - 5_000)], T)
    expect(list.map((x) => x.id)).toEqual(['now', 'a', 'c'])
  })

  it('待确认按到期时间排序', () => {
    const r = (id: string, deadlineAt?: number) => ({ id, deadlineAt }) as ActionRecord
    expect(sortPending([r('x'), r('b', T + 5000), r('a', T + 1000)]).map((x) => x.id)).toEqual(['a', 'b', 'x'])
  })

  it('倒数进度', () => {
    expect(remainingRatio({ statusAt: T, deadlineAt: T + 10_000 }, T + 2_500)).toBeCloseTo(0.75)
    expect(remainingRatio({ statusAt: T, deadlineAt: T + 10_000 }, T + 20_000)).toBe(0)
    expect(remainingRatio({ statusAt: T, deadlineAt: undefined }, T)).toBe(0)
  })
})

describe('恢复要点两下', () => {
  it('第一下只是准备，3 秒内再点才恢复', () => {
    expect(resumeClick(null, T)).toBe('arm')
    expect(resumeClick(T, T + 1000)).toBe('resume')
    expect(resumeClick(T, T + 4000)).toBe('arm')
  })

  it('手抖连点（300 毫秒内）不算第二下', () => {
    expect(resumeClick(T, T + 100)).toBe('arm')
  })
})
