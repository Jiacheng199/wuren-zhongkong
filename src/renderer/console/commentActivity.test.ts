// @vitest-environment jsdom
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { describe, expect, it, vi } from 'vitest'
import type { PageComment } from '@shared/adapter'
import type { ActionRecord, ActionRequest, EngineState } from '@shared/types'
import { createCommentAssistant } from '../../main/comments/assistant'
import { readCommentHistory } from '../../main/comments/history'
import { createLimitedModel, type ReplyModelOutput } from '../../main/comments/model'
import { createCommentRecorder } from '../../main/comments/recorder'
import { createReplyProposer } from '../../main/comments/replies'
import { createRecapService } from '../../main/recap'
import { createLogStore } from '../../main/store'
import { createTranscriptRecorder } from '../../main/voice/transcript'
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

  it('完整模拟场次：RD-0056 不回原因双端一致且无额外请求，计数/分页/归类状态与复制报表完全一致', async () => {
    const rootDir = await mkdtemp(join(tmpdir(), 'wzk-comments-full-'))
    const commentDir = join(rootDir, 'comments')
    const transcriptDir = join(rootDir, 'transcripts')
    const logDir = join(rootDir, 'logs')
    const host = document.createElement('div')
    const root = createRoot(host)
    let copied = ''
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    vi.stubGlobal('scrollTo', vi.fn())
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText: vi.fn(async (text: string) => { copied = text }) }
    })
    try {
      const start = new Date(2026, 11, 20, 14, 0, 0).getTime()
      let clock = start
      const logStore = createLogStore({ dir: logDir, now: () => clock })
      const engineState: Pick<EngineState, 'mode' | 'liveStartedAt' | 'pending' | 'recent'> = {
        mode: 'running', liveStartedAt: start, pending: [], recent: []
      }
      const listeners = new Set<(s: EngineState) => void>()
      let actionSeq = 0
      const fakeEngine = {
        getState: () => engineState,
        submit(req: ActionRequest): ActionRecord {
          const rec: ActionRecord = { ...req, id: `act-${actionSeq++}`, createdAt: clock, status: 'pendingConfirm', statusAt: clock }
          engineState.pending = [...engineState.pending, rec]
          logStore.append({ at: clock, feature: 'F4', kind: 'replyComment', actionId: rec.id, status: 'pendingConfirm', summary: req.summary })
          return rec
        },
        subscribe(fn: (s: EngineState) => void) {
          listeners.add(fn)
          return () => listeners.delete(fn)
        }
      }
      const settleAction = (id: string, status: 'succeeded' | 'cancelled') => {
        const rec = engineState.pending.find((r) => r.id === id)!
        engineState.pending = engineState.pending.filter((r) => r.id !== id)
        engineState.recent = [{ ...rec, status, statusAt: clock }, ...engineState.recent]
        logStore.append({ at: clock, feature: 'F4', kind: 'replyComment', actionId: rec.id, status, summary: rec.summary })
        for (const fn of listeners) fn(engineState as EngineState)
      }

      const draft = vi.fn(async (input: { comment: string }): Promise<ReplyModelOutput> => {
        if (input.comment.startsWith('应回')) return { reply: true, text: '下单后 48 小时内发货' }
        if (input.comment === '问鞋码') return { reply: false, text: '不可泄露草稿', why: '问了鞋码，知识库没有这款的尺码表' }
        if (input.comment === '问发货') return { reply: false, why: '问发货时间，资料没有说明' }
        return { reply: false, why: '只是打招呼，没有商品问题' }
      })
      const replier = createReplyProposer({
        now: () => clock,
        engine: fakeEngine,
        getConfig: () => ({ enabled: true, level: 'confirm', minIntervalSec: 1, maxPerSession: 60, source: 'model' }),
        model: createLimitedModel({ configured: true, draft }, { perMinute: 200 }),
        getContext: () => ({ knowledge: '下单后 48 小时内发货', products: [{ id: 'p1', cartIndex: 1, title: '小白鞋', aliases: [], price: 99 }] })
      })
      const recorder = createCommentRecorder({ dir: commentDir, now: () => clock, heartbeatMs: 0, flushMs: 60_000 })
      const classify = vi.fn(async (texts: string[]) => JSON.stringify(texts.map((_, id) => ({ id, category: '提问' }))))
      const transcript = createTranscriptRecorder({ dir: transcriptDir, now: () => clock, heartbeatMs: 0, flushMs: 60_000 })
      const recapService = createRecapService({ transcriptDir, logDir, liveFile: () => undefined, now: () => clock })

      let emitComment!: (c: PageComment) => void
      const assistant = createCommentAssistant({
        now: () => clock, tickMs: 0, initialBatchMs: 0, startupGraceMs: 0,
        recorder, replier: { ...replier, classifier: () => classify },
        onComment: (fn) => { emitComment = fn; return () => undefined }
      })
      recorder.setLive(start, 'page')
      transcript.setLive(start, 'page')
      await recorder.flush()
      transcript.push({ at: clock, text: '欢迎来到直播间' })

      // 3 条应回（2 条实发 + 1 条取消），2 条带具体不回原因，100 条普通留言；另含 2 条软件回复回显与重复重读。
      const sendAndSettle = async (idx: number, outcome: 'succeeded' | 'cancelled') => {
        clock += 2_000
        emitComment({ id: `r-${idx}`, messageId: `msg-r-${idx}`, at: clock, user: `买家${idx}`, text: `应回${idx}` })
        await new Promise((r) => setTimeout(r, 0))
        const pending = engineState.pending[0]!
        settleAction(pending.id, outcome)
        if (outcome === 'succeeded') {
          clock += 500
          emitComment({ id: `own-${idx}`, messageId: `msg-own-${idx}`, at: clock, user: '我的小店', text: '下单后 48 小时内发货' })
        }
      }
      await sendAndSettle(1, 'succeeded')
      await sendAndSettle(2, 'succeeded')
      await sendAndSettle(3, 'cancelled')

      clock += 2_000
      emitComment({ id: 'nr-1', messageId: 'msg-nr-1', at: clock, user: '观众A', text: '问鞋码' })
      // 同一条重放多次，不重复记录也不重复问模型
      emitComment({ id: 'nr-1-dup', messageId: 'msg-nr-1', at: clock, user: '观众A', text: '问鞋码', snapshotIndex: 0 })
      clock += 2_000
      emitComment({ id: 'nr-2', messageId: 'msg-nr-2', at: clock, user: '观众B', text: '问发货' })
      await new Promise((r) => setTimeout(r, 0))
      assistant.refresh()

      // 校验最近操作中的不回原因与草稿调用次数（3 应回 + 2 不回 = 5 次，无额外模型请求）
      expect(draft).toHaveBeenCalledTimes(5)
      const activityState = assistant.getState()
      vi.stubGlobal('wzk', {
        getComments: async () => activityState,
        onComments: () => () => {}
      })
      await act(async () => root.render(createElement(CommentActivity, live)))
      expect(host.textContent).toContain('模型判断不回 · 问发货时间，资料没有说明')
      expect(host.textContent).toContain('模型判断不回 · 问了鞋码，知识库没有这款的尺码表')
      expect(host.textContent).not.toContain('不可泄露草稿')

      // 暂停状态下再收 100 条观众评论，验证列表总数 > 100 的翻页与计数一致
      engineState.mode = 'paused'
      for (let i = 0; i < 100; i++) {
        clock += 100
        emitComment({ id: `p-${i}`, messageId: `msg-p-${i}`, at: clock, user: `路人${i}`, text: `普通留言${i}` })
      }
      expect(draft).toHaveBeenCalledTimes(5)

      // 下播收尾：生成下播报表 + 触发一次下播归类
      clock += 1000
      const endedTranscript = transcript.setLive(undefined)!
      const endedComments = recorder.setLive(undefined)
      await recapService.finish(endedTranscript, endedComments)
      await Promise.all([recorder.stop(), transcript.dispose()])
      assistant.stop()

      const sessions = await recapService.list()
      const report = (await recapService.get(sessions[0]!.id))!
      const history = await readCommentHistory(commentDir, report.saved!.commentFile)
      // 105 条观众可见评论（3 应回 + 2 不回 + 100 普通），2 条软件回复回显；列表共 107 条，统计计数完全一致
      expect(report.saved).toMatchObject({ comments: 105, replies: 2 })
      expect(report.replies).toMatchObject({ proposed: 3, sent: 2, cancelled: 1 })
      expect(history.rows).toHaveLength(107)
      expect(history.rows.filter((r) => r.type !== '软件回复')).toHaveLength(105)
      expect(history.rows.filter((r) => r.type === '软件回复')).toHaveLength(2)
      expect(history.classification).toBe('complete')
      expect(history.rows.find((r) => r.text === '问鞋码')?.status).toBe('模型判断不回 · 问了鞋码，知识库没有这款的尺码表')
      expect(history.rows.find((r) => r.text === '问发货')?.status).toBe('模型判断不回 · 问发货时间，资料没有说明')

      // 渲染 RecapApp：验证复制文字版报表 + 评论回看翻页（100 + 7）与具体不回原因一致
      const source = {
        listRecaps: async () => sessions,
        getRecap: async () => report,
        chooseReport: async () => null,
        finishImport: async () => ({}),
        getCommentHistory: async () => history
      }
      await act(async () => root.render(createElement(RecapApp, { source })))
      const copyBtn = [...host.querySelectorAll('button')].find((b) => b.textContent === '复制文字版')!
      await act(async () => copyBtn.click())
      expect(copied).toContain('可见观众评论：105 条')
      expect(copied).toContain('软件已回复：2 条')
      expect(copied).toContain('提出 3 条，发出 2')
      expect(copied).toContain('记录到 105 条可见观众评论')

      const reviewBtn = [...host.querySelectorAll('button')].find((b) => b.textContent === '评论回看')!
      await act(async () => reviewBtn.click())
      expect(host.textContent).toContain('共 107 条')
      expect(host.textContent).toContain('观众留言已由评论回复模型归类')
      expect(host.textContent).toContain('模型判断不回 · 问了鞋码，知识库没有这款的尺码表')
      expect(host.textContent).toContain('模型判断不回 · 问发货时间，资料没有说明')
      expect(host.querySelectorAll('[aria-label="整场评论"] li')).toHaveLength(100)
      const nextBtn = [...host.querySelectorAll('button')].find((b) => b.textContent === '下一页')!
      await act(async () => nextBtn.click())
      expect(host.querySelectorAll('[aria-label="整场评论"] li')).toHaveLength(7)
      expect(host.textContent).toContain('普通留言99')
    } finally {
      act(() => root.unmount())
      vi.unstubAllGlobals()
      await rm(rootDir, { recursive: true, force: true })
    }
  })
})
