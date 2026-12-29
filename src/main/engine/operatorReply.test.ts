/**
 * 运营在控制台手动回复一条评论（RD-0026），引擎这一侧：
 * 不出卡片、不倒数，不受“没打开、发送间隔、单场上限”限制；其余护栏照旧，也不放松自动回复自己的限制。全部用假时钟。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ExecResult, OperatorReply } from '@shared/engine'
import { DEFAULT_LIMITS, DEFAULT_VOICE, type ActionRecord, type ActionRequest, type LogEntry, type SessionConfig } from '@shared/types'
import { createMemoryLogStore } from '../store'
import { createEngine } from './index'

const OK: ExecResult = { ok: true, verified: true }
const FAIL: ExecResult = { ok: false, verified: false, detail: '找不到回复框' }
const UNSURE: ExecResult = { ok: true, verified: false, detail: '已按回车，但没有读到，不确定有没有发出去' }

type ReplyCfg = NonNullable<SessionConfig['commentReply']>

function setup(over: { reply?: Partial<ReplyCfg>; executor?: boolean; live?: boolean; resume?: boolean; execMs?: number } = {}) {
  const logStore = createMemoryLogStore()
  const calls: { record: ActionRecord; signal: AbortSignal; at: number }[] = []
  const results: ExecResult[] = []
  const engine = createEngine({ logStore, allowAuto: true })
  engine.setConfig({
    products: [], voice: DEFAULT_VOICE, timeline: [], levels: { F1: 'confirm', F2: 'confirm', F3: 'confirm' }, limits: { ...DEFAULT_LIMITS },
    commentReply: { enabled: true, level: 'confirm', minIntervalSec: 30, maxPerSession: 60, ...over.reply }
  })
  if (over.executor !== false) {
    engine.setExecutor({
      execute: (record, signal) => {
        calls.push({ record, signal, at: Date.now() })
        return new Promise((resolve) => setTimeout(() => resolve(results.shift() ?? OK), over.execMs ?? 100))
      }
    })
  }
  if (over.resume !== false) engine.resume()
  if (over.live !== false) engine.reportPage({ liveStartedAt: Date.now() - 600_000, liveStartSource: 'page' })
  const logs = (): (LogEntry & { replyText?: string })[] => logStore.recent(5000).reverse()
  const find = (id: string | undefined): ActionRecord | undefined => [...engine.getState().pending, ...engine.getState().recent].find((r) => r.id === id)
  const send = (body = '有的，正常码', extra: Partial<OperatorReply> = {}): { ok: boolean; id?: string; message?: string } =>
    engine.replyByOperator({ comment: '这双有38码吗', replyText: body, replyBody: body, summary: `运营手动回复“这双有38码吗”：${body}`, ...extra })
  return { engine, calls, results, logs, find, send }
}

const auto = (replyText: string): ActionRequest => ({
  kind: 'replyComment', feature: 'F4', level: 'confirm', replyText, summary: '回复“什么时候发货”', reason: { type: 'comment', text: '什么时候发货', answerId: 'a1' }
})

const tick = (ms: number): Promise<unknown> => vi.advanceTimersByTimeAsync(ms)

beforeEach(() => {
  vi.useFakeTimers()
  vi.setSystemTime(new Date('2026-12-29T20:00:00+08:00'))
})
afterEach(() => vi.useRealTimers())

describe('运营手动回复', () => {
  it('自动回复没打开也能发：不出卡片、不倒数，直接交给执行器，日志写“运营手动回复”和评论、回复内容', async () => {
    const { engine, calls, logs, find, send } = setup({ reply: { enabled: false } })
    const r = send()
    expect(r).toMatchObject({ ok: true })
    expect(engine.getState().pending).toEqual([])
    expect(calls).toHaveLength(1)
    expect(calls[0]!.record).toMatchObject({ kind: 'replyComment', replyText: '有的，正常码', reason: { type: 'comment', text: '这双有38码吗', byOperator: true } })
    await tick(200)
    expect(find(r.id)).toMatchObject({ status: 'succeeded' })
    const mine = logs().filter((l) => l.actionId === r.id)
    expect(mine.map((l) => l.status)).toEqual(['executing', 'succeeded'])
    expect(mine[1]).toMatchObject({ summary: '运营手动回复“这双有38码吗”：有的，正常码', replyText: '有的，正常码', reason: { text: '这双有38码吗', byOperator: true } })
    // 自动回复照旧没打开
    expect(engine.submit(auto('48 小时发货'))).toMatchObject({ status: 'blocked', detail: '回复评论没有打开' })
  })

  it.each(['小鹿爱吃糖', '一二三四五六七八九十一二三四五六七八九十'])('带 @昵称 发出去，日志和告警里都不写昵称（%s）', async (name) => {
    const { engine, calls, results, logs, send } = setup()
    // 执行器的说明里会带要发的文字，长的只留前 20 个字
    const shown = [...`@${name} 有的，正常码`].slice(0, 20).join('')
    results.push({ ok: true, verified: false, detail: `已按回车，但没有读到“${shown}…”，不确定有没有发出去` })
    send('有的，正常码', { replyText: `@${name} 有的，正常码` })
    await tick(200)
    expect(calls[0]!.record.replyText).toBe(`@${name} 有的，正常码`)
    const text = JSON.stringify([logs(), engine.getState().alerts])
    expect(text).toContain('有的，正常码')
    expect(text).toContain('不确定有没有发出去')
    expect(text).not.toContain(name.slice(0, 5))
  })

  it('不受发送间隔和单场上限限制，但计入已发条数；自动回复自己的间隔和上限不放松', async () => {
    const t = setup({ reply: { maxPerSession: 2 } })
    for (const body of ['第一句', '第二句', '第三句']) {
      expect(t.send(body)).toMatchObject({ ok: true })
      await tick(2000)
    }
    expect(t.calls.map((c) => c.record.replyText)).toEqual(['第一句', '第二句', '第三句'])
    expect(t.engine.submit(auto('48 小时发货')).detail).toContain('单场上限（2 条）')

    // 自动回复之间照样隔 30 秒，中间手动发过也一样
    const u = setup({ reply: { level: 'auto' } })
    u.engine.submit(auto('自动一'))
    await tick(5000)
    u.send('手动一句')
    await tick(5000)
    expect(u.calls.map((c) => c.record.replyText)).toEqual(['自动一', '手动一句'])
    expect(u.engine.submit(auto('自动二')).detail).toBe('两次回复至少间隔 30 秒')
  })

  it.each(['confirm', 'auto'] as const)('别的评论已经出了卡片（%s）：运营手动回了一条，那张卡片照样发得出去', async (level) => {
    const { engine, calls, find, send } = setup({ reply: { level } })
    const card = engine.submit(auto('48 小时发货'))
    await tick(1000)
    send('有的')
    await tick(1500)
    if (level === 'confirm') engine.confirm(card.id)
    await tick(5000)
    expect(find(card.id)).toMatchObject({ status: 'succeeded' })
    expect(calls.map((c) => c.record.replyText)).toEqual(['有的', '48 小时发货'])
  })

  it('已暂停、只读、没开播：不发，说清楚为什么，什么都不记', () => {
    const paused = setup({ resume: false })
    expect(paused.send()).toEqual({ ok: false, message: '已暂停，先点恢复再发' })
    const readOnly = setup({ executor: false })
    expect(readOnly.send().message).toContain('只读模式')
    const offAir = setup({ live: false })
    expect(offAir.send().message).toContain('还没开播')
    for (const t of [paused, readOnly, offAir]) {
      expect(t.calls).toEqual([])
      expect(t.engine.getState().recent).toEqual([])
    }
  })

  it('和别的点击排队，两次至少隔 1 秒；排队时下播了就不发', async () => {
    const { engine, calls, send, find } = setup({ execMs: 300 })
    engine.reportPage({ cart: [{ cartIndex: 1, title: '保温杯', productId: 'p1', explaining: false }], cartUpdatedAt: Date.now() })
    engine.explainByOperator(1)
    const r = send()
    expect(calls.map((c) => c.record.kind)).toEqual(['explain'])
    await tick(1299)
    expect(calls).toHaveLength(1)
    await tick(1)
    expect(calls.map((c) => c.record.kind)).toEqual(['explain', 'replyComment'])
    await tick(300)
    expect(find(r.id)?.status).toBe('succeeded')
    const late = send('再来一句')
    engine.reportPage({ liveStartedAt: undefined })
    await tick(5000)
    expect(calls).toHaveLength(2)
    expect(find(late.id)).toMatchObject({ status: 'blocked', detail: '已经下播，没有发' })
  })

  it('一键接管：正在发的马上叫停，排着的不再发', async () => {
    const { engine, calls, send, find } = setup({ execMs: 5000 })
    const a = send('第一句')
    const b = send('第二句')
    await tick(500)
    engine.takeover('button')
    expect(calls[0]!.signal.aborted).toBe(true)
    await tick(20_000)
    expect(calls).toHaveLength(1)
    expect([find(a.id)?.status, find(b.id)?.status]).toEqual(['cancelled', 'cancelled'])
  })

  it('同一句话正在发、60 秒内刚发过、发了没能确认：都不再发一遍', async () => {
    const { calls, results, send } = setup()
    results.push(UNSURE)
    expect(send().ok).toBe(true)
    expect(send()).toMatchObject({ ok: false, message: expect.stringContaining('正在发') })
    await tick(2000)
    expect(send()).toMatchObject({ ok: false, message: expect.stringContaining('60 秒内刚发过') })
    expect(calls).toHaveLength(1)
    await tick(60_000)
    expect(send().ok).toBe(true)
  })

  it('执行超时叫停的，说不准发没发出去：不许马上再发同一句', async () => {
    const { calls, find, send } = setup({ execMs: 600_000 })
    const r = send()
    await tick(16_000)
    expect(find(r.id)).toMatchObject({ status: 'failed', detail: expect.stringContaining('没有结果，已叫停') })
    expect(send()).toMatchObject({ ok: false, message: expect.stringContaining('60 秒内刚发过') })
    expect(calls).toHaveLength(1)
  })

  it('明确没发出去的可以马上再发同一句，也不占条数', async () => {
    const { engine, calls, results, send } = setup({ reply: { maxPerSession: 1 } })
    results.push(FAIL, { ...FAIL, skipped: true })
    for (let i = 0; i < 3; i++) {
      expect(send().ok).toBe(true)
      await tick(2000)
    }
    expect(calls).toHaveLength(3)
    // 三次里只有最后一次真的发了
    expect(engine.submit(auto('48 小时发货')).detail).toContain('已经回复 1 条')
  })

  it('没发成就告警，但不算进自动回复的连续失败；发成了也不解除自动回复的停用', async () => {
    const { engine, results, send } = setup({ reply: { minIntervalSec: 10 } })
    results.push(FAIL, FAIL, FAIL)
    for (const body of ['第一句', '第二句', '第三句']) {
      send(body)
      await tick(2000)
    }
    expect(engine.getState().alerts[0]).toMatchObject({ code: 'pageActionFailed', feature: 'F4', message: '运营手动回复“这双有38码吗”：第三句：找不到回复框' })
    expect(engine.getState().degraded).toBeUndefined()

    results.push(FAIL, FAIL)
    for (const text of ['自动一', '自动二']) {
      await tick(11_000)
      engine.confirm(engine.submit(auto(text)).id)
      await tick(2000)
    }
    expect(engine.getState().degraded).toEqual({ reply: true })
    expect(send('停用了运营自己还能发').ok).toBe(true)
    await tick(11_000)
    expect(engine.getState().degraded).toEqual({ reply: true })
    expect(engine.submit(auto('自动三')).detail).toContain('已停用')
  })

  it('自动回复停用以后手动又没发成：两条告警都看得到；手动发成了只收手动那条', async () => {
    const { engine, results, send } = setup({ reply: { minIntervalSec: 10 } })
    results.push(FAIL, FAIL, FAIL)
    for (const text of ['自动一', '自动二']) {
      await tick(11_000)
      engine.confirm(engine.submit(auto(text)).id)
      await tick(2000)
    }
    send('手动一')
    await tick(2000)
    const about = (word: string): number => engine.getState().alerts.filter((a) => a.message.includes(word)).length
    expect([about('回复评论已停用'), about('运营手动回复')]).toEqual([1, 1])
    send('手动二')
    await tick(2000)
    expect([about('回复评论已停用'), about('运营手动回复')]).toEqual([1, 0])
  })

  it('按过回车、说不准发没发出去：60 秒内不许再发同一句；一下都没按的可以马上再发', async () => {
    const { calls, results, send } = setup()
    results.push({ ...FAIL, pressed: true }, FAIL)
    send('有的')
    await tick(2000)
    expect(send('有的')).toMatchObject({ ok: false, message: expect.stringContaining('同一句话 60 秒内刚发过') })
    expect(send('换一句').ok).toBe(true)
    await tick(2000)
    expect(send('换一句').ok).toBe(true)
    await tick(2000)
    expect(calls.map((c) => c.record.replyText)).toEqual(['有的', '换一句', '换一句'])
  })

  it('同一条评论的卡片：在等确认、倒数的一起作废；已经在发的先等它，不再发一遍', async () => {
    const { engine, calls, find, send } = setup({ execMs: 3000 })
    const card = engine.submit(auto('48 小时发货'))
    expect(send('今天就发', { replaces: card.id }).ok).toBe(true)
    expect(find(card.id)).toMatchObject({ status: 'cancelled', detail: '运营自己回了这条评论，这张卡片作废' })
    engine.confirm(card.id)
    await tick(60_000)
    expect(calls.map((c) => c.record.replyText)).toEqual(['今天就发'])

    const busy = engine.submit(auto('支持七天无理由'))
    engine.confirm(busy.id)
    await tick(100)
    expect(send('可以退的', { replaces: busy.id })).toMatchObject({ ok: false, message: expect.stringContaining('正在发这条的回复') })
    expect(find(busy.id)?.status).toBe('executing')
  })
})
