import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import type { RecapReport } from '@shared/recap'
import { RecapApp } from './Recap'
import { headline, plainText, sections, sessionLabel, spanText } from './view'
import { analysis } from './analysis'

it('复盘首次渲染时先等场次就绪，避免评论回看翻页后又被重置', () => {
  const source = {
    listRecaps: async () => [],
    chooseReport: async () => null,
    finishImport: async () => ({}),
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
  it('同场经营、排名和讲解同期增量按区间展示，区分零值、缺失和未接入', () => {
    const meta = { sessionId: 'x', status: 'ok' as const, from: T0, to: base.session.endedAt, source: '离线样本', note: '支付口径' }
    const starts = [{ cartIndex: 1, from: T0, to: T0 + 1500 }, { cartIndex: 2, from: T0 + 1500, to: T0 + 2000 }, { cartIndex: 1, from: T0 + 4000 }]
    const saved = { session: base.session, source: 'page' as const, comments: 0, commentFile: null, replies: 0, explains: 2, products: 2, summary: '本场总结', talks: { starts, interrupted: false } }
    const products = [{ cartIndex: 1, units: 5, salesYuan: 30 }, { cartIndex: 2, units: 2, salesYuan: 50 }, { cartIndex: 3, units: 2 }]
    const events = [
      { at: T0, cartIndex: 1, clicks: 3, orders: 0, salesYuan: 0 },
      { at: T0 + 1500, cartIndex: 1, clicks: 99, orders: 99 },
      { at: T0 + 1500, cartIndex: 2, clicks: 1, orders: 1, salesYuan: 40 },
      { at: T0 + 4100, cartIndex: 1, orders: 99 }
    ]
    const business = { ...meta, gmvYuan: 80, clickRate: 0.125, products, events }
    const r = { ...base, saved, business, spend: { ...meta, spendYuan: 0, roi: 8 } }
    const [shop, host] = analysis(r)
    expect(shop!.rows.map((row) => [row[1], row[3]])).toEqual([['1', '2'], ['2', '1'], ['2', '—']])
    expect(host!.rows[0]).toEqual(['1 号', '2 次', '1.5 秒', '3 次', '0 单', '0.00 元'])
    expect(host!.rows[1]).toEqual(['2 号', '1 次', '0.5 秒', '1 次', '1 单', '40.00 元'])
    const text = plainText(r)
    expect(text).toMatch(/直播经营[\s\S]*主播表现[\s\S]*中控台运行复盘/)
    for (const term of ['支付口径', '12.50%', '零消耗，不计算', '订单数：暂无数据', '不代表主播带来的成交', '有效讲解时长：2 秒']) expect(text).toContain(term)
    expect(text).not.toContain('99 单')
    expect(plainText({ ...r, business: { ...business, events: [...events, events[0]!] } })).toContain('重复时间记录')
    expect(plainText(base)).toContain('GMV：未接入')
    expect(plainText({ ...base, products: [{ cartIndex: 8, count: 2 }] })).toContain('本场讲解：2 次（软件）')
    expect(plainText({ ...base, session: { ...base.session, state: 'cut' } })).not.toContain('直播经营')
  })

  it('仅确认起点时计 1 次、完整片段 0、时长与区间成交为暂无数据；缺归因不以整场 GMV 算 ROI', () => {
    const meta = { sessionId: 'x', status: 'ok' as const, from: T0, to: base.session.endedAt, source: '手动导入 · 测试', note: '核对口径' }
    const saved = {
      session: base.session, source: 'page' as const, comments: 0, commentFile: null, replies: 0, explains: 1, products: 1, summary: '本场总结',
      talks: { starts: [{ cartIndex: 5, from: T0 + 1000 }], interrupted: false }
    }
    const r: RecapReport = {
      ...base,
      saved,
      business: {
        ...meta,
        gmvYuan: 500,
        events: [{ at: T0 + 2000, cartIndex: 5, clicks: 9, orders: 2, salesYuan: 120 }]
      },
      spend: { ...meta, spendYuan: 100, roi: null }
    }
    const [shop, host] = analysis(r)
    expect(shop!.metrics).toContainEqual(['GMV', '500.00 元'])
    expect(shop!.metrics).toContainEqual(['千川消耗', '100.00 元'])
    expect(shop!.metrics).toContainEqual(['千川 ROI', '暂无数据'])
    expect(host!.metrics).toEqual([['本场讲解', '1 次'], ['有效讲解时长', '暂无数据'], ['完整片段', '0 段']])
    expect(host!.rows).toEqual([['5 号', '1 次', '暂无数据', '暂无数据', '暂无数据', '暂无数据']])
    const text = plainText(r)
    expect(text).toContain('千川消耗：100.00 元')
    expect(text).toContain('千川 ROI：暂无数据')
    expect(text).not.toContain('5.00 倍')
    expect(text).toContain('本场讲解：1 次')
    expect(text).toContain('有效讲解时长：暂无数据')
    expect(text).toContain('完整片段：0 段')
    expect(text).toContain('5 号\t1 次\t暂无数据\t暂无数据\t暂无数据\t暂无数据')
  })
  it('下播报表在文字版区分零值、缺失和估计时间，不虚报操作', () => {
    const saved = { session: base.session, source: 'seen' as const, comments: 0, commentFile: null, replies: null, explains: null, products: null, summary: '本场时长 01:05:00。' }
    const text = plainText({ ...base, saved, logsMissing: true })
    expect(text).toContain('时长可能偏短')
    expect(text).toContain(saved.summary)
    expect(text).toContain('可见观众评论：0 条')
    expect(text).toContain('成功讲解：暂无数据')
    expect(text).toContain('本场讲解：暂无数据')
    expect(text).toContain('软件已回复：暂无数据')
    const zero = plainText({ ...base, saved: { ...saved, explains: 0, replies: 0, products: 0 }, logsMissing: true })
    expect(zero).toContain('本场讲解：0 次（软件）')
    expect(zero).toContain('成功讲解：0 次')
    expect(zero).toContain('软件已回复：0 条')
    expect(zero).toContain('下播时保存的汇总')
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
    expect(keys).not.toContain('自己回复评论')
    const manual = sections({ ...base, manualReplies: { sent: 2, failed: 1 } }).flatMap((s) => s.rows)
    expect(manual).toContainEqual(['自己回复评论', '发出 2 条，没发成 1 条'])
    expect(manual.map(([k]) => k)).not.toContain('回复评论')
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
