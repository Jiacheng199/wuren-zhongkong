// @vitest-environment jsdom
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { describe, expect, it, vi } from 'vitest'
import { CommentActivity, commentSummary } from './CommentActivity'
import { RecapApp } from '../recap/Recap'

const live = { live: true, paused: false, stalled: false }
const state = { record: { path: '私有路径', count: 0, failing: false }, replyModel: 'unused' as const }

describe('最近操作的评论摘要', () => {
  it('最近评论和点击复盘评论回看均显示具体原因', async () => {
    const status = '模型判断不回 · 问发货时间，资料没有说明'
    const host = document.createElement('div')
    const root = createRoot(host)
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    vi.stubGlobal('scrollTo', vi.fn())
    vi.stubGlobal('wzk', {
      getComments: async () => ({ ...state, activity: [{ at: Date.now(), status }] }),
      onComments: () => () => {}
    })
    try {
      await act(async () => root.render(createElement(CommentActivity, live)))
      expect(host.textContent).toContain(status)
      const source = {
        listRecaps: async () => [], getRecap: async () => null,
        chooseReport: async () => null, finishImport: async () => ({}),
        getCommentHistory: async () => ({
          files: ['评论-2026-12-20-1200.csv'], selected: '评论-2026-12-20-1200.csv',
          rows: [{ time: '12:00:00', minute: 1, text: '几时发货', status }]
        })
      }
      await act(async () => root.render(createElement(RecapApp, { source })))
      await act(async () => host.querySelector('button')!.click())
      expect(host.querySelector('li')?.textContent).toContain('几时发货' + status)
    } finally {
      act(() => root.unmount())
      vi.unstubAllGlobals()
    }
  })

  it('区分未开播、未连上、等待就绪、没读到新评论、页面停刷', () => {
    expect(commentSummary(null, { ...live, live: false })).toContain('未开播')
    expect(commentSummary(null, live)).toContain('暂未获取')
    expect(commentSummary({ ...state, record: null }, live)).toContain('等待本场')
    expect(commentSummary(state, live)).toContain('暂未收到')
    expect(commentSummary(state, { ...live, stalled: true })).toContain('停止刷新')
    expect(commentSummary(state, { ...live, paused: true })).toContain('回复已暂停')
  })

  it('采集成功与保存异常能同时看到，不显示本机路径', () => {
    const line = commentSummary({
      ...state, record: { ...state.record, failing: true }, activity: [{ at: Date.now(), status: '未到发送间隔' }]
    }, live)
    expect(line).toContain('收到')
    expect(line).toContain('未到发送间隔')
    expect(line).toContain('保存异常')
    expect(line).not.toContain('私有路径')
  })
})
