import { describe, expect, it, vi } from 'vitest'
import { elapsedMinutes, formatLiveElapsed, liveClockView, parseElapsedMinutes, submitCorrection } from './liveClock'

const T = 1_765_000_000_000

describe('已开播时长', () => {
  it('不到 1 小时显示 mm:ss，超过 1 小时显示 h:mm:ss', () => {
    expect(formatLiveElapsed(T, T + 65_000)).toBe('01:05')
    expect(formatLiveElapsed(T, T + 3_599_000)).toBe('59:59')
    expect(formatLiveElapsed(T, T + 3_600_000)).toBe('1:00:00')
    expect(formatLiveElapsed(T, T + 5_025_000)).toBe('1:23:45')
    expect(formatLiveElapsed(T, T + 12 * 3_600_000 + 5_000)).toBe('12:00:05')
  })

  it('开播时间在未来（时钟误差）时显示 00:00', () => {
    expect(formatLiveElapsed(T, T - 10_000)).toBe('00:00')
  })

  it('默认分钟数向下取整，限制在 0–1440', () => {
    expect(elapsedMinutes(T, T + 35 * 60_000 + 59_000)).toBe(35)
    expect(elapsedMinutes(T, T - 5_000)).toBe(0)
    expect(elapsedMinutes(T, T + 2000 * 60_000)).toBe(1440)
  })
})

describe('三种来源的显示', () => {
  const now = T + 47 * 60_000 + 3_000

  it('没开播：只显示“未开播”，没有提示和校正按钮', () => {
    expect(liveClockView({ liveStartedAt: undefined, liveStartSource: undefined }, now)).toEqual({ text: '未开播', live: false, canCorrect: false })
    // 来源残留也不显示校正
    expect(liveClockView({ liveStartedAt: undefined, liveStartSource: 'seen' }, now).canCorrect).toBe(false)
  })

  it('seen：提醒可能偏晚，带校正按钮', () => {
    expect(liveClockView({ liveStartedAt: T, liveStartSource: 'seen' }, now)).toEqual({
      text: '已开播 47:03',
      live: true,
      note: '从打开软件时起算，可能偏晚',
      noteKind: 'warn',
      canCorrect: true
    })
  })

  it('manual：显示“已校正”，仍可再校正', () => {
    expect(liveClockView({ liveStartedAt: T, liveStartSource: 'manual' }, now)).toEqual({ text: '已开播 47:03', live: true, note: '已校正', noteKind: 'done', canCorrect: true })
  })

  it('page：不显示提示和按钮', () => {
    expect(liveClockView({ liveStartedAt: T, liveStartSource: 'page' }, now)).toEqual({ text: '已开播 47:03', live: true, canCorrect: false })
  })
})

describe('校正输入', () => {
  it('接受 0–1440 的整数，允许前后空格', () => {
    expect(parseElapsedMinutes('0')).toEqual({ ok: true, minutes: 0 })
    expect(parseElapsedMinutes(' 35 ')).toEqual({ ok: true, minutes: 35 })
    expect(parseElapsedMinutes('1440')).toEqual({ ok: true, minutes: 1440 })
    expect(parseElapsedMinutes('007')).toEqual({ ok: true, minutes: 7 })
  })

  it('拒绝空、小数、负数、超过 1440、非数字', () => {
    for (const bad of ['', '   ', '35.5', '-3', '1441', '99999', 'abc', '3 5', '1e3', '３５']) {
      expect(parseElapsedMinutes(bad).ok, bad).toBe(false)
    }
    expect(parseElapsedMinutes('1441')).toEqual({ ok: false, error: '不能超过 1440 分钟（24 小时）' })
  })

  it('校验通过才调用，参数是分钟数（数字）', () => {
    const set = vi.fn()
    expect(submitCorrection(' 52 ', set)).toBeNull()
    expect(set).toHaveBeenCalledTimes(1)
    expect(set).toHaveBeenCalledWith(52)
  })

  it('校验不通过不调用，返回错误文案', () => {
    const set = vi.fn()
    expect(submitCorrection('2000', set)).toContain('1440')
    expect(submitCorrection('', set)).toBe('请填已经播了多少分钟')
    expect(set).not.toHaveBeenCalled()
  })
})
