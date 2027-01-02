/**
 * 回复评论 replyComment（CLAUDE.md 已定的第 9 条）：评论助手提出建议回复，运营确认后才发。
 * 全部用假时钟。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ActionExecutor, ExecResult } from '@shared/engine'
import { DEFAULT_LIMITS, DEFAULT_VOICE, type ActionRecord, type ActionRequest, type LogEntry, type SessionConfig } from '@shared/types'
import { createMemoryLogStore } from '../store'
import { COUNTDOWN_MS, createEngine } from './index'

const OK: ExecResult = { ok: true, verified: true }
const FAIL: ExecResult = { ok: false, verified: false, detail: '找不到回复框' }
const MISMATCH: ExecResult = { ok: true, verified: false }

type ReplyCfg = NonNullable<SessionConfig['commentReply']>

interface Over {
  commentReply?: Partial<ReplyCfg> | null
  limits?: Partial<SessionConfig['limits']>
  overrideManualWhileRunning?: boolean
  allowAuto?: boolean
  resume?: boolean
}

function makeConfig(over: Over = {}): SessionConfig {
  const config: SessionConfig = {
    products: [],
    voice: DEFAULT_VOICE,
    timeline: [],
    levels: { F1: 'confirm', F2: 'confirm', F3: 'confirm' },
    ...(over.overrideManualWhileRunning !== undefined ? { overrideManualWhileRunning: over.overrideManualWhileRunning } : {}),
    limits: { ...DEFAULT_LIMITS, ...over.limits }
  }
  // null 表示配置里根本没有这一项
  if (over.commentReply !== null) config.commentReply = { enabled: true, level: 'confirm', minIntervalSec: 30, maxPerSession: 60, ...over.commentReply }
  return config
}

interface Call {
  record: ActionRecord
  signal: AbortSignal
  at: number
}

function setup(over: Over = {}) {
  const logStore = createMemoryLogStore()
  const calls: Call[] = []
  const results: Array<ExecResult | Promise<ExecResult>> = []
  const executor: ActionExecutor = {
    execute: (record, signal) => {
      calls.push({ record, signal, at: Date.now() })
      return Promise.resolve(results.shift() ?? OK)
    }
  }
  const engine = createEngine({ logStore, allowAuto: over.allowAuto })
  engine.setConfig(makeConfig(over))
  engine.setExecutor(executor)
  if (over.resume !== false) engine.resume()
  const logs = (): Array<LogEntry & { replyText?: string }> => logStore.recent(5000).reverse()
  const find = (id: string): ActionRecord | undefined => [...engine.getState().pending, ...engine.getState().recent].find((r) => r.id === id)
  return { engine, calls, results, logs, find }
}

const reply = (text = '亲，今天下单 48 小时内发货', over: Partial<ActionRequest> = {}): ActionRequest => ({
  kind: 'replyComment',
  feature: 'F4',
  level: 'confirm',
  replyText: text,
  summary: `回复“什么时候发货”`,
  reason: { type: 'comment', text: '什么时候发货', nickname: '小明', answerId: 'a1' },
  ...over
})

const tick = (ms: number): Promise<unknown> => vi.advanceTimersByTimeAsync(ms)

type T = ReturnType<typeof setup>
/** 提交 → 确认 → 等执行器返回 */
async function send(t: T, text: string): Promise<ActionRecord> {
  const r = t.engine.submit(reply(text))
  expect(r.status).toBe('pendingConfirm')
  t.engine.confirm(r.id)
  await tick(0)
  return t.find(r.id)!
}

let T0 = 0
beforeEach(() => {
  vi.useFakeTimers()
  vi.setSystemTime(new Date(2026, 11, 13, 20, 0, 0))
  T0 = Date.now()
})
afterEach(() => {
  vi.useRealTimers()
})

describe('回复评论：档位看 config.commentReply', () => {
  it('没打开、或配置里没有这一项：拦下', async () => {
    for (const commentReply of [{ enabled: false }, null] as const) {
      const t = setup({ commentReply })
      expect(t.engine.submit(reply())).toMatchObject({ status: 'blocked', detail: '回复评论没有打开' })
      await tick(60_000)
      expect(t.calls).toHaveLength(0)
    }
  })

  it('确认档：进待确认，不确认不发；确认后发出去的是去掉首尾空白的文字', async () => {
    const t = setup()
    const r = t.engine.submit(reply('  亲，48 小时内发货 \n'))
    expect(r).toMatchObject({ status: 'pendingConfirm', replyText: '亲，48 小时内发货', deadlineAt: T0 + 10_000 })
    expect(t.engine.getState().pending.map((p) => p.id)).toEqual([r.id])
    await tick(5000)
    expect(t.calls).toHaveLength(0)

    t.engine.confirm(r.id)
    await tick(0)
    expect(t.calls).toHaveLength(1)
    expect(t.calls[0]!.record).toMatchObject({ kind: 'replyComment', feature: 'F4', replyText: '亲，48 小时内发货', reason: { type: 'comment', text: '什么时候发货' } })
    expect(t.find(r.id)?.status).toBe('succeeded')
  })

  it('确认档：没人确认就作废，不发', async () => {
    const t = setup()
    const r = t.engine.submit(reply())
    await tick(10_000)
    expect(t.find(r.id)?.status).toBe('expired')
    t.engine.confirm(r.id)
    await tick(60_000)
    expect(t.calls).toHaveLength(0)
  })

  it('确认档：运营取消后不发', async () => {
    const t = setup()
    const r = t.engine.submit(reply())
    t.engine.cancel(r.id)
    expect(t.find(r.id)?.status).toBe('cancelled')
    await tick(60_000)
    expect(t.calls).toHaveLength(0)
  })

  it('请求里自带的 level 不算数：写了 auto 或 hint，配置是确认档就进待确认', async () => {
    const t = setup({ allowAuto: true })
    expect(t.engine.submit(reply('第一段', { level: 'auto' })).status).toBe('pendingConfirm')
    expect(t.engine.submit(reply('第二段', { level: 'hint' })).status).toBe('pendingConfirm')
    await tick(COUNTDOWN_MS + 1000)
    expect(t.calls).toHaveLength(0)
  })

  it('自动档（放开了 allowAuto）：倒数 3 秒后发', async () => {
    const t = setup({ allowAuto: true, commentReply: { level: 'auto' } })
    const r = t.engine.submit(reply())
    expect(r).toMatchObject({ status: 'countdown', deadlineAt: T0 + COUNTDOWN_MS })
    await tick(COUNTDOWN_MS - 1)
    expect(t.calls).toHaveLength(0)
    await tick(1)
    expect(t.calls).toHaveLength(1)
    expect(t.find(r.id)?.status).toBe('succeeded')
  })

  it('自动档：倒数中可以取消', async () => {
    const t = setup({ allowAuto: true, commentReply: { level: 'auto' } })
    const r = t.engine.submit(reply())
    await tick(1500)
    t.engine.cancel(r.id)
    await tick(60_000)
    expect(t.calls).toHaveLength(0)
    expect(t.find(r.id)?.status).toBe('cancelled')
  })

  it('自动档 2026-12-13 起放开：配置里选了 auto 就认，不看 allowAuto；请求自带的 level 仍不算数', async () => {
    const t = setup({ commentReply: { level: 'auto' } }) // 没有 allowAuto
    const r = t.engine.submit(reply('一段话', { level: 'confirm' }))
    expect(r).toMatchObject({ status: 'countdown', level: 'auto', deadlineAt: T0 + COUNTDOWN_MS })
    await tick(COUNTDOWN_MS)
    expect(t.calls).toHaveLength(1)
    expect(t.find(r.id)?.status).toBe('succeeded')
  })

  it('回复评论的自动档放开不影响别的功能：F2 配置成 auto 仍然降成确认', async () => {
    const t = setup({ commentReply: { level: 'auto' } })
    t.engine.setConfig({ ...makeConfig({ commentReply: { level: 'auto' } }), levels: { F1: 'auto', F2: 'auto', F3: 'auto' } })
    expect(t.engine.getState().levels).toEqual({ F1: 'confirm', F2: 'confirm', F3: 'confirm' })
    const r = t.engine.submit({ kind: 'explain', feature: 'F2', level: 'auto', cartIndex: 3, summary: '切到 3 号', reason: { type: 'timeline', ruleId: 'r1' } })
    expect(r.status).toBe('pendingConfirm')
    await tick(60_000)
    expect(t.calls).toHaveLength(0)
  })

  it('不看 levels：F1–F3 全关也不影响回复评论', () => {
    const t = setup()
    t.engine.setConfig({ ...makeConfig(), levels: { F1: 'off', F2: 'off', F3: 'off' } })
    expect(t.engine.submit(reply()).status).toBe('pendingConfirm')
  })
})

describe('回复评论：护栏', () => {
  it('确认前资料已变或核对出错就拦下，核对函数不随动作发给界面', async () => {
    const t = setup()
    let valid = true
    const r = t.engine.submit(reply(), () => valid)
    expect(r.status).toBe('pendingConfirm')
    expect(() => structuredClone(t.engine.getState())).not.toThrow()
    valid = false
    t.engine.confirm(r.id)
    expect(t.find(r.id)).toMatchObject({ status: 'blocked', detail: expect.stringContaining('资料') })
    const failed = t.engine.submit(reply(), () => { throw new Error('读取失败') })
    t.engine.confirm(failed.id)
    expect(t.find(failed.id)?.status).toBe('blocked')
    expect(t.calls).toHaveLength(0)
    expect((await send(t, '这条可以发')).status).toBe('succeeded')
  })

  it('文字去掉首尾空白后必须 1–100 字', () => {
    const t = setup()
    expect(t.engine.submit(reply('   \n '))).toMatchObject({ status: 'blocked', detail: expect.stringContaining('空的') })
    expect(t.engine.submit(reply('', { replyText: undefined })).status).toBe('blocked')
    expect(t.engine.submit(reply('字'.repeat(101)))).toMatchObject({ status: 'blocked', detail: expect.stringContaining('101 个字') })
    expect(t.engine.submit(reply('字'.repeat(100))).status).toBe('pendingConfirm')
    expect(t.engine.submit(reply(` ${'好'.repeat(100)} `)).status).toBe('pendingConfirm')
    expect(t.engine.submit(reply('好')).status).toBe('pendingConfirm')
  })

  it('两次发送间隔不低于 minIntervalSec：没到拦下，到了放行', async () => {
    const t = setup()
    expect((await send(t, '第一段')).status).toBe('succeeded')
    await tick(29_999)
    expect(t.engine.submit(reply('第二段'))).toMatchObject({ status: 'blocked', detail: expect.stringContaining('30 秒') })
    await tick(1)
    expect((await send(t, '第二段')).status).toBe('succeeded')
    expect(t.calls.map((c) => c.at - T0)).toEqual([0, 30_000])
  })

  it('配置里把间隔写得低于 10 秒也按 10 秒算', async () => {
    const t = setup({ commentReply: { minIntervalSec: 1 } })
    await send(t, '第一段')
    await tick(9_999)
    expect(t.engine.submit(reply('第二段')).status).toBe('blocked')
    await tick(1)
    expect(t.engine.submit(reply('第二段')).status).toBe('pendingConfirm')
  })

  it('两条都在等确认，先后确认：第二条发送前再查一次间隔，拦下', async () => {
    const t = setup()
    const a = t.engine.submit(reply('第一段'))
    const b = t.engine.submit(reply('第二段'))
    expect([a.status, b.status]).toEqual(['pendingConfirm', 'pendingConfirm'])
    t.engine.confirm(a.id)
    t.engine.confirm(b.id)
    await tick(5000)
    expect(t.calls).toHaveLength(1)
    expect(t.find(a.id)?.status).toBe('succeeded')
    expect(t.find(b.id)).toMatchObject({ status: 'blocked', detail: expect.stringContaining('间隔') })
  })

  it('单场不超过 maxPerSession；到了上限拦下', async () => {
    const t = setup({ commentReply: { maxPerSession: 2, minIntervalSec: 10 } })
    t.engine.reportPage({ liveStartedAt: T0 - 60_000 })
    await send(t, '第一段')
    await tick(10_000)
    await send(t, '第二段')
    await tick(10_000)
    expect(t.calls).toHaveLength(2)
    expect(t.engine.submit(reply('第三段'))).toMatchObject({ status: 'blocked', detail: expect.stringContaining('单场上限') })
    await tick(600_000)
    expect(t.calls).toHaveLength(2)
  })

  it('按场计数：手动校正开播时间不算新的一场，下播再开播才清零', async () => {
    const t = setup({ commentReply: { maxPerSession: 1, minIntervalSec: 10 } })
    t.engine.reportPage({ liveStartedAt: T0 - 60_000, liveStartSource: 'seen' })
    await send(t, '第一段')
    await tick(60_000)
    // 运营校正“已经播了 20 分钟”：开播时间变了，但还是同一场
    t.engine.reportPage({ liveStartedAt: T0 - 1_200_000, liveStartSource: 'manual' })
    expect(t.engine.submit(reply('第二段')).status).toBe('blocked')
    // 下播
    t.engine.reportPage({ liveStartedAt: undefined, liveStartSource: undefined })
    expect(t.engine.submit(reply('第二段')).status).toBe('blocked')
    // 新的一场
    t.engine.reportPage({ liveStartedAt: Date.now(), liveStartSource: 'page' })
    expect(t.engine.submit(reply('第二段')).status).toBe('pendingConfirm')
  })

  it('同一段文字 60 秒内不重复发；过了可以；别的文字不受影响', async () => {
    const t = setup({ commentReply: { minIntervalSec: 10 } })
    await send(t, '48 小时内发货')
    await tick(59_999)
    expect(t.engine.submit(reply(' 48 小时内发货 '))).toMatchObject({ status: 'blocked', detail: expect.stringContaining('60 秒内不重复') })
    expect(t.engine.submit(reply('支持七天无理由')).status).toBe('pendingConfirm')
    await tick(1)
    expect(t.engine.submit(reply('48 小时内发货')).status).toBe('pendingConfirm')
  })

  it('同一段文字已经在等确认：再来一条拦下', () => {
    const t = setup()
    expect(t.engine.submit(reply('48 小时内发货')).status).toBe('pendingConfirm')
    expect(t.engine.submit(reply('48 小时内发货'))).toMatchObject({ status: 'blocked', detail: expect.stringContaining('不重复提') })
  })

  it('已暂停时拦下', async () => {
    const t = setup({ resume: false })
    expect(t.engine.submit(reply())).toMatchObject({ status: 'blocked', detail: expect.stringContaining('已暂停') })
    await tick(60_000)
    expect(t.calls).toHaveLength(0)
  })

  it('关闭接管覆盖手动操作时，运营刚在页面上手动回复过：manualPrioritySec 内拦下，过了放行', async () => {
    const t = setup({ overrideManualWhileRunning: false })
    t.engine.noteManualAction('replyComment')
    await tick(9_999)
    expect(t.engine.submit(reply())).toMatchObject({ status: 'blocked', detail: expect.stringContaining('手动') })
    await tick(1)
    expect(t.engine.submit(reply()).status).toBe('pendingConfirm')
  })

  it('RD-0081：默认开启接管覆盖手动操作时，运营手动回复评论后 1 秒内自动回复评论不被拦截且不被取消', async () => {
    const t = setup({ commentReply: { enabled: true, level: 'auto', minIntervalSec: 10, maxPerSession: 60 } })
    t.engine.noteManualAction('replyComment')
    expect(t.logs().some((l) => l.kind === 'replyComment' && l.summary === '运营在页面上手动操作')).toBe(true)

    await tick(1000)
    const r = t.engine.submit(reply('48小时内发货'))
    expect(r.status).toBe('countdown')
    await tick(1000)
    // 倒数中再次手动回复评论也不取消自动回复
    t.engine.noteManualAction('replyComment')
    expect(t.find(r.id)?.status).toBe('countdown')
    await tick(COUNTDOWN_MS - 1000)
    expect(t.calls).toHaveLength(1)
    expect(t.find(r.id)?.status).toBe('succeeded')

    // 一键接管后立刻停下
    t.engine.takeover('button')
    expect(t.engine.submit(reply('七天无理由'))).toMatchObject({ status: 'blocked', detail: expect.stringContaining('已暂停') })
    await tick(60_000)
    expect(t.calls).toHaveLength(1)
  })

  it('遵守两次页面点击间隔：前一个动作刚点完，回复排队等够 1 秒', async () => {
    const t = setup()
    const explain = t.engine.submit({ kind: 'explain', feature: 'F2', level: 'confirm', cartIndex: 3, summary: '切到 3 号', reason: { type: 'manual', by: 'operator' } })
    const r = t.engine.submit(reply())
    t.engine.confirm(explain.id)
    t.engine.confirm(r.id)
    await tick(999)
    expect(t.calls.map((c) => c.record.kind)).toEqual(['explain'])
    await tick(1)
    expect(t.calls.map((c) => c.record.kind)).toEqual(['explain', 'replyComment'])
    expect(t.calls[1]!.at - t.calls[0]!.at).toBeGreaterThanOrEqual(1000)
  })

  it('等确认期间配置里把回复评论关了：确认后也不发', async () => {
    const t = setup()
    const r = t.engine.submit(reply())
    t.engine.setConfig(makeConfig({ commentReply: { enabled: false } }))
    t.engine.confirm(r.id)
    await tick(5000)
    expect(t.calls).toHaveLength(0)
    expect(t.find(r.id)).toMatchObject({ status: 'blocked', detail: '回复评论没有打开' })
  })
})

describe('回复评论：一键接管', () => {
  it('待确认的全部取消，接管后 1 秒内以及更久都不会发出任何评论', async () => {
    const t = setup()
    const a = t.engine.submit(reply('第一段'))
    const b = t.engine.submit(reply('第二段'))
    t.engine.takeover('hotkey')
    expect(t.engine.getState().pending).toHaveLength(0)
    expect(t.find(a.id)).toMatchObject({ status: 'cancelled', detail: expect.stringContaining('一键接管') })
    expect(t.find(b.id)?.status).toBe('cancelled')
    t.engine.confirm(a.id)
    await tick(1000)
    expect(t.calls).toHaveLength(0)
    await tick(600_000)
    expect(t.calls).toHaveLength(0)
  })

  it('自动档倒数中接管：取消，到点也不发', async () => {
    const t = setup({ allowAuto: true, commentReply: { level: 'auto' } })
    const r = t.engine.submit(reply())
    await tick(2_900) // 再过 0.1 秒就要发了
    t.engine.takeover('button')
    expect(t.find(r.id)?.status).toBe('cancelled')
    await tick(1000)
    expect(t.calls).toHaveLength(0)
    await tick(600_000)
    expect(t.calls).toHaveLength(0)
  })

  it('正在发送时接管：叫停（AbortSignal），排队的不再发，晚到的结果不算数', async () => {
    const t = setup()
    let finish: (r: ExecResult) => void = () => {}
    t.results.push(new Promise<ExecResult>((resolve) => (finish = resolve)))
    const a = t.engine.submit(reply('第一段'))
    const explain = t.engine.submit({ kind: 'explain', feature: 'F2', level: 'confirm', cartIndex: 3, summary: '切到 3 号', reason: { type: 'manual', by: 'operator' } })
    t.engine.confirm(a.id)
    t.engine.confirm(explain.id)
    await tick(500)
    expect(t.calls).toHaveLength(1)
    expect(t.calls[0]!.signal.aborted).toBe(false)

    t.engine.takeover('voice')
    expect(t.calls[0]!.signal.aborted).toBe(true)
    expect(t.find(a.id)?.status).toBe('cancelled')
    finish(OK)
    await tick(600_000)
    expect(t.calls).toHaveLength(1)
    expect(t.find(a.id)?.status).toBe('cancelled')
    expect(t.engine.getState().alerts).toHaveLength(0)
  })

  it('恢复后被取消的回复不会复活；新的请求照常', async () => {
    const t = setup()
    const a = t.engine.submit(reply('第一段'))
    t.engine.takeover('hotkey')
    t.engine.resume()
    await tick(60_000)
    expect(t.calls).toHaveLength(0)
    expect(t.find(a.id)?.status).toBe('cancelled')
    expect(t.engine.submit(reply('第一段')).status).toBe('pendingConfirm')
  })
})

describe('回复评论：回查', () => {
  it('执行器返回失败：记失败、告警 pageActionFailed，不重试；一次失败还不停用', async () => {
    const t = setup({ commentReply: { minIntervalSec: 10 } })
    t.results.push(FAIL)
    const r = await send(t, '第一段')
    expect(r).toMatchObject({ status: 'failed', detail: '找不到回复框' })
    expect(t.engine.getState().alerts[0]).toMatchObject({ code: 'pageActionFailed', feature: 'F4', message: expect.stringContaining('找不到回复框') })
    await tick(10_000)
    expect(t.calls).toHaveLength(1)
    expect(t.engine.submit(reply('第二段')).status).toBe('pendingConfirm')
  })

  it('发了但回读评论列表对不上：告警 verifyMismatch', async () => {
    const t = setup()
    t.results.push(MISMATCH)
    const r = await send(t, '第一段')
    expect(r.status).toBe('failed')
    expect(t.engine.getState().alerts[0]).toMatchObject({ code: 'verifyMismatch', feature: 'F4' })
  })

  it('连续 2 次失败：停掉回复评论，之后的请求拦下', async () => {
    const t = setup({ commentReply: { minIntervalSec: 10 } })
    t.results.push(FAIL, MISMATCH)
    await send(t, '第一段')
    await tick(10_000)
    const second = await send(t, '第二段')
    expect(second).toMatchObject({ status: 'failed', detail: expect.stringContaining('已停用') })
    expect(t.engine.getHalted()).toHaveProperty('replyComment')

    await tick(600_000)
    expect(t.engine.submit(reply('第三段'))).toMatchObject({ status: 'blocked', detail: expect.stringContaining('已停用') })
    await tick(600_000)
    expect(t.calls).toHaveLength(2)
  })

  it('回复框被弹窗挡住、什么都没填：不计入连续失败、不停用，同一阵子只告警一次；弹窗关了照常发', async () => {
    const t = setup({ commentReply: { minIntervalSec: 10 } })
    const busy: ExecResult = { ok: false, verified: false, pageBusy: true, detail: '评论回复框被页面上的弹窗或浮层挡住了，没有发' }
    t.results.push(busy, busy, busy)
    for (const text of ['第一段', '第二段', '第三段']) {
      expect(await send(t, text)).toMatchObject({ status: 'failed', detail: expect.stringContaining('挡住了') })
      await tick(10_000)
    }
    expect(t.engine.getHalted()).not.toHaveProperty('replyComment')
    expect(t.engine.getState().alerts.filter((a) => a.code === 'pageActionFailed')).toHaveLength(1)
    expect(await send(t, '第一段')).toMatchObject({ status: 'succeeded' })
    // 又发得出去了，那条自己收掉
    expect(t.engine.getState().alerts).toEqual([])
  })

  it('停用后只有运营接管再恢复才重新打开，连续失败数也清零', async () => {
    const t = setup({ commentReply: { minIntervalSec: 10 } })
    t.results.push(FAIL, FAIL)
    await send(t, '第一段')
    await tick(10_000)
    await send(t, '第二段')
    await tick(10_000)
    // 没暂停时点恢复不起作用
    t.engine.resume()
    expect(t.engine.submit(reply('第三段')).status).toBe('blocked')

    t.engine.takeover('button')
    t.engine.resume()
    expect(t.engine.getHalted()).toEqual({})
    expect(t.engine.getState().alerts).toHaveLength(0)
    // 恢复后失败一次不会立刻又停用
    t.results.push(FAIL)
    expect((await send(t, '第三段')).status).toBe('failed')
    await tick(10_000)
    expect(t.engine.submit(reply('第四段')).status).toBe('pendingConfirm')
  })

  it('成功一次就清零连续失败数：失败、成功、失败不会停用', async () => {
    const t = setup({ commentReply: { minIntervalSec: 10 } })
    t.results.push(FAIL, OK, FAIL)
    for (const text of ['第一段', '第二段', '第三段']) {
      await send(t, text)
      await tick(10_000)
    }
    expect(t.calls).toHaveLength(3)
    expect(t.engine.getHalted()).toEqual({})
    expect(t.engine.submit(reply('第四段')).status).toBe('pendingConfirm')
  })

  it('执行器迟迟不返回：超时叫停，算一次失败', async () => {
    const t = setup()
    t.results.push(new Promise<ExecResult>(() => {}))
    const r = t.engine.submit(reply())
    t.engine.confirm(r.id)
    await tick(15_000)
    expect(t.calls[0]!.signal.aborted).toBe(true)
    expect(t.find(r.id)).toMatchObject({ status: 'failed', detail: expect.stringContaining('没有结果') })
    expect(t.engine.getState().alerts[0]).toMatchObject({ code: 'pageActionFailed', feature: 'F4' })
  })
})

describe('回复评论：操作日志', () => {
  it('每一步都写日志，带上发出去的文字和触发它的评论', async () => {
    const t = setup()
    const r = t.engine.submit(reply('  亲，48 小时内发货  '))
    await tick(2000)
    t.engine.confirm(r.id)
    await tick(0)
    const mine = t.logs().filter((l) => l.actionId === r.id)
    expect(mine.map((l) => [l.at - T0, l.status])).toEqual([
      [0, 'pendingConfirm'],
      [2000, 'executing'],
      [2000, 'succeeded']
    ])
    for (const entry of mine) {
      expect(entry).toMatchObject({
        feature: 'F4',
        kind: 'replyComment',
        replyText: '亲，48 小时内发货',
        detail: expect.stringContaining('回复内容：亲，48 小时内发货'),
        reason: { type: 'comment', text: '什么时候发货', nickname: '小明', answerId: 'a1' }
      })
    }
  })

  it('拦下、作废、失败也有记录', async () => {
    const t = setup({ commentReply: { minIntervalSec: 10 } })
    const expired = t.engine.submit(reply('没人理的'))
    await tick(10_000)
    t.results.push(FAIL)
    const failed = await send(t, '发不出去的')
    const blocked = t.engine.submit(reply('太快了'))
    const all = t.logs()
    expect(all.find((l) => l.actionId === expired.id && l.status === 'expired')).toMatchObject({ replyText: '没人理的' })
    expect(all.find((l) => l.actionId === failed.id && l.status === 'failed')).toMatchObject({ detail: '回复内容：发不出去的；找不到回复框' })
    expect(all.find((l) => l.actionId === blocked.id)).toMatchObject({ status: 'blocked', replyText: '太快了' })
    expect(all.some((l) => l.kind === 'alert' && l.detail === 'pageActionFailed')).toBe(true)
  })
})

describe('回复评论：自动档（不看 allowAuto）', () => {
  const auto = (over: Partial<ReplyCfg> = {}): Over => ({ commentReply: { level: 'auto', minIntervalSec: 10, ...over } })

  it('已暂停时不发；接管时倒数中的取消掉，之后 1 秒内以及更久都不发', async () => {
    const paused = setup({ ...auto(), resume: false })
    expect(paused.engine.submit(reply()).status).toBe('blocked')

    const t = setup(auto())
    const r = t.engine.submit(reply())
    expect(r.status).toBe('countdown')
    await tick(2_900)
    t.engine.takeover('hotkey')
    expect(t.find(r.id)).toMatchObject({ status: 'cancelled' })
    expect(t.engine.getState().pending).toHaveLength(0)
    await tick(1000)
    expect(t.calls).toHaveLength(0)
    await tick(600_000)
    expect(t.calls).toHaveLength(0)
  })

  it('间隔和单场上限照旧', async () => {
    const t = setup(auto({ maxPerSession: 2 }))
    t.engine.submit(reply('第一段'))
    await tick(COUNTDOWN_MS)
    expect(t.calls).toHaveLength(1)
    // 间隔从真正发出去那一刻算
    await tick(9_999)
    expect(t.engine.submit(reply('第二段'))).toMatchObject({ status: 'blocked', detail: expect.stringContaining('间隔') })
    await tick(1)
    t.engine.submit(reply('第二段'))
    await tick(COUNTDOWN_MS + 10_000)
    expect(t.calls).toHaveLength(2)
    expect(t.engine.submit(reply('第三段'))).toMatchObject({ status: 'blocked', detail: expect.stringContaining('单场上限') })
  })

  it('关闭接管覆盖手动操作时，倒数中运营在页面上手动回复了：这条自动回复作废', async () => {
    const t = setup({ ...auto(), overrideManualWhileRunning: false })
    const r = t.engine.submit(reply())
    await tick(1000)
    t.engine.noteManualAction('replyComment')
    expect(t.find(r.id)).toMatchObject({ status: 'blocked', detail: expect.stringContaining('手动') })
    await tick(60_000)
    expect(t.calls).toHaveLength(0)
  })

  it('自动发连续 2 次回读对不上：告警、停用，本场退回确认后发送（接管再恢复后也是确认档）', async () => {
    const t = setup(auto())
    t.engine.reportPage({ liveStartedAt: T0 - 60_000 })
    t.results.push(MISMATCH, MISMATCH)
    t.engine.submit(reply('第一段'))
    await tick(COUNTDOWN_MS + 10_000)
    const second = t.engine.submit(reply('第二段'))
    await tick(COUNTDOWN_MS)
    expect(t.calls).toHaveLength(2)
    expect(t.find(second.id)).toMatchObject({ status: 'failed', detail: expect.stringContaining('退回“确认后发送”') })
    expect(t.engine.getState().alerts[0]).toMatchObject({ code: 'verifyMismatch', feature: 'F4', message: expect.stringContaining('退回“确认后发送”') })
    expect(t.engine.getHalted()).toHaveProperty('replyComment')
    expect(t.engine.getHalted()).toHaveProperty('commentReplyAuto')
    expect(t.engine.getState().degraded).toEqual({ replyAuto: true, reply: true })
    // 停用期间拦下
    await tick(60_000)
    expect(t.engine.submit(reply('第三段')).status).toBe('blocked')

    // 接管再恢复：重新打开，但这一场只走确认档
    t.engine.takeover('button')
    t.engine.resume()
    expect(Object.keys(t.engine.getHalted())).toEqual(['commentReplyAuto'])
    expect(t.engine.getState().degraded).toEqual({ replyAuto: true })
    const third = t.engine.submit(reply('第三段'))
    expect(third).toMatchObject({ status: 'pendingConfirm', level: 'confirm', detail: expect.stringContaining('退回确认后发送') })
    await tick(COUNTDOWN_MS + 1000)
    expect(t.calls).toHaveLength(2)
    t.engine.confirm(third.id)
    await tick(0)
    expect(t.calls).toHaveLength(3)

    // 配置重复下发（没变化）不解除
    t.engine.setConfig(makeConfig(auto()))
    await tick(60_000)
    expect(t.engine.submit(reply('第四段')).status).toBe('pendingConfirm')
  })

  it('退回确认档只管本场：新的一场、或运营重新选“自动发送”后恢复自动', async () => {
    for (const how of ['newSession', 'reselect'] as const) {
      const t = setup(auto())
      t.engine.reportPage({ liveStartedAt: T0 - 60_000 })
      t.results.push(FAIL, FAIL)
      t.engine.submit(reply('第一段'))
      await tick(COUNTDOWN_MS + 10_000)
      t.engine.submit(reply('第二段'))
      await tick(COUNTDOWN_MS + 60_000)
      t.engine.takeover('button')
      t.engine.resume()
      expect(t.engine.submit(reply('还在本场')).status).toBe('pendingConfirm')

      if (how === 'newSession') {
        t.engine.reportPage({ liveStartedAt: undefined })
        t.engine.reportPage({ liveStartedAt: Date.now() })
      } else {
        t.engine.setConfig(makeConfig(auto({ level: 'confirm' })))
        t.engine.setConfig(makeConfig(auto()))
      }
      expect(t.engine.getHalted()).toEqual({})
      expect(t.engine.submit(reply('之后的')).status).toBe('countdown')
    }
  })

  it('成功一次清零：失败、成功、失败不会停用也不会退回', async () => {
    const t = setup(auto())
    t.results.push(FAIL, OK, FAIL)
    for (const text of ['第一段', '第二段', '第三段']) {
      t.engine.submit(reply(text))
      await tick(COUNTDOWN_MS + 10_000)
    }
    expect(t.calls).toHaveLength(3)
    expect(t.engine.getHalted()).toEqual({})
    expect(t.engine.submit(reply('第四段')).status).toBe('countdown')
  })

  it('确认档连续 2 次失败只是停用，不会留下“退回确认档”的标记', async () => {
    const t = setup({ commentReply: { minIntervalSec: 10 } })
    t.results.push(FAIL, FAIL)
    await send(t, '第一段')
    await tick(10_000)
    await send(t, '第二段')
    expect(Object.keys(t.engine.getHalted())).toEqual(['replyComment'])
  })

  it('自动发的日志里 level 是 auto，确认后发的是 confirm', async () => {
    const t = setup(auto())
    const a = t.engine.submit(reply('自动的'))
    await tick(COUNTDOWN_MS + 10_000)
    t.engine.setConfig(makeConfig(auto({ level: 'confirm' })))
    const c = await send(t, '确认的')
    const level = (id: string): unknown[] => t.logs().filter((l) => l.actionId === id).map((l) => (l as { level?: string }).level)
    expect(level(a.id)).toEqual(['auto', 'auto', 'auto'])
    expect(level(c.id)).toEqual(['confirm', 'confirm', 'confirm'])
  })
})
