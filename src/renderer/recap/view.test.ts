import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import type { RecapReport } from '@shared/recap'
import { RecapApp } from './Recap'
import { headline, plainText, sections, sessionLabel, spanText } from './view'

it('复盘首次渲染时先等场次就绪，避免评论回看翻页后又被重置', () => {
  const source = {
    listRecaps: async () => [],
    getRecap: async () => null,
    getCommentHistory: async () => ({ files: [], selected: null, rows: [] })
  }
  const html = renderToStaticMarkup(createElement(RecapApp, { source }))
  expect(html).toMatch(/<button[^>]*disabled[^>]*>评论回看<\/button>/)
})

const T0 = new Date(2026, 11, 13, 20, 0, 0).getTime()
const base: RecapReport = {
  session: { id: 'x', startedAt: T0, endedAt: T0 + 65 * 60_000, state: 'ended' },
  durationMs: 65 * 60_000,
  pausedMs: 30_000,
  sentences: 12,
  voice: { total: 0, outcomes: {}, blockedReasons: [], ignoredMentions: 0 },
  suspects: { missed: [], wrong: [] },
  operator: { interventions: 0, confirms: 0, cancels: 0, takeovers: [], autoPauses: [], manualOnPage: 0, manualOnPanel: 0 },
  keepExplain: { succeeded: 0, failed: 0 },
  products: [],
  replies: { proposed: 0, sent: 0, expired: 0, cancelled: 0, blocked: 0, failed: 0 },
  media: { played: 0, blocked: 0, failed: 0 },
  failures: [],
  alerts: []
}

describe('复盘的文字', () => {
  it('下播报表在文字版区分零值、缺失和估计时间，不虚报操作', () => {
    const saved = { session: base.session, source: 'seen' as const, comments: 0, commentFile: null, replies: null, explains: null, products: null, summary: '本场时长 01:05:00。' }
    const text = plainText({ ...base, saved, logsMissing: true })
    expect(text).toContain('时长可能偏短')
    expect(text).toContain(saved.summary)
    expect(text).toContain('可见观众评论：0 条')
    expect(text).toContain('成功讲解：暂无数据')
    expect(text).not.toMatch(/人工干预|自动续弹|操作台 0 次/)
  })

  it('场次名写清楚是不是还在播、有没有记到下播', () => {
    expect(sessionLabel(base.session)).toBe('12 月 13 日 20:00 – 21:05')
    expect(sessionLabel({ ...base.session, state: 'live' })).toContain('正在播')
    expect(sessionLabel({ ...base.session, state: 'cut' })).toContain('没记到下播')
    expect([spanText(5000), spanText(59 * 60_000), spanText(65 * 60_000)]).toEqual(['不到 1 分', '59 分', '1 小时 05 分'])
  })

  it('什么都没发生也能显示：没有口令时延迟是“—”，没用到的功能不占行', () => {
    expect(headline(base)[0]).toMatchObject({ value: '—' })
    const keys = sections(base).flatMap((s) => s.rows.map(([k]) => k))
    expect(keys).not.toContain('回复评论')
    expect(keys).not.toContain('播放素材')
    expect(keys).not.toContain('讲过的商品')
  })

  it('目标 3 秒、5 次：达到是绿，没达到是黄；要等人确认的延迟不和 3 秒比', () => {
    const slow = { ...base, voice: { ...base.voice, latencyDirect: { count: 2, p50: 4200, p90: 5000, max: 5000 } }, operator: { ...base.operator, interventions: 5 } }
    expect(headline(slow).slice(0, 2).map((s) => s.tone)).toEqual(['warn', 'warn'])
    const confirmed = { ...base, voice: { ...base.voice, latencyConfirmed: { count: 2, p50: 8000, p90: 9000, max: 9000 } } }
    expect(headline(confirmed)[0]!.tone).toBeUndefined()
    expect(headline(confirmed)[0]!.note).toContain('包含等人点确认的时间')
  })

  it('文字版里有疑似的原话和原因', () => {
    const text = plainText({ ...base, suspects: { missed: [{ at: T0 + 61_000, elapsedMs: 61_000, cartIndex: 8, text: '看看8号链接', why: '原因' }], wrong: [] } })
    expect(text).toContain('【疑似漏触发】\n20:01:01（开播 0:01:01）8 号 “看看8号链接”——原因')
    expect(text).not.toContain('【告警】')
  })
})
