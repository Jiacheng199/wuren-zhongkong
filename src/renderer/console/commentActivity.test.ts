import { describe, expect, it } from 'vitest'
import { commentSummary } from './CommentActivity'

const live = { live: true, paused: false, stalled: false }
const state = { record: { path: '私有路径', count: 0, failing: false }, replyModel: 'unused' as const }

describe('最近操作的评论摘要', () => {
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
