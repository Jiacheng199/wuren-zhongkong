/**
 * 回复按了回车、5 秒内没看到，执行器接着看（ExecResult.later，RD-0104），引擎这一侧：
 * 不占执行位置；后来看到了就改成已发出、收掉告警、不算失败；一直没有就改成没发出去。全部用假时钟。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ExecResult } from '@shared/engine'
import { DEFAULT_LIMITS, DEFAULT_VOICE, type ActionRecord, type ActionRequest, type SessionConfig } from '@shared/types'
import { createMemoryLogStore } from '../store'
import { createEngine } from './index'

const LATE_MS = 15_000
const SENT: ExecResult = { ok: true, verified: true, detail: '已发送评论“…”，过了 8 秒才在评论列表里看到' }
const NEVER: ExecResult = { ok: false, verified: false, pressed: true, detail: '没发出去：等了 20 秒一直没有。没看到平台提示，原因不知道' }
/** 5 秒没读到；ms 毫秒后有最后的结果 */
const unsure = (last: ExecResult, ms = LATE_MS): ExecResult => ({
  ok: true, verified: false, detail: '5 秒内没有读到，不确定有没有发出去，再接着看 15 秒',
  later: () => new Promise((done) => setTimeout(() => done(last), ms))
})

/** 按了回车、回复框 5 秒没清空：算没成，但有没有发出去一样说不准，也接着看 */
const stuck = (last: ExecResult): ExecResult => ({ ...unsure(last), ok: false, pressed: true, detail: '按了回车，但 5 秒内回复框没有清空，评论可能没有发出去，请到百应评论区看一眼' })

function setup(level: 'confirm' | 'auto' = 'confirm') {
  const logStore = createMemoryLogStore()
  const calls: ActionRecord[] = []
  const results: ExecResult[] = []
  const engine = createEngine({ logStore, allowAuto: true })
  const config: SessionConfig = {
    products: [], voice: DEFAULT_VOICE, timeline: [], levels: { F1: 'hint', F2: 'confirm', F3: 'hint' }, limits: { ...DEFAULT_LIMITS, autoCountdownSec: 0 },
    commentReply: { enabled: true, level, minIntervalSec: 10, maxPerSession: 60 }
  }
  engine.setConfig(config)
  engine.setExecutor({ execute: async (record) => { calls.push(record); return results.shift() ?? { ok: true, verified: true } } })
  engine.resume()
  engine.reportPage({ liveStartedAt: Date.now() - 600_000, liveStartSource: 'page', cart: [{ cartIndex: 1, title: '保温杯', productId: 'p1', explaining: false }], cartUpdatedAt: Date.now() })
  const find = (id: string): ActionRecord => engine.getState().recent.find((r) => r.id === id)!
  const send = async (text: string): Promise<string> => {
    const request: ActionRequest = { kind: 'replyComment', feature: 'F4', level, replyText: `@小鹿 ${text}`, replyBody: text, summary: `回复“发货”：${text}`, reason: { type: 'comment', text: '什么时候发货', answerId: 'a' } }
    const r = engine.submit(request)
    if (r.status === 'pendingConfirm') engine.confirm(r.id)
    await tick(0)
    return r.id
  }
  const alerts = (): string[] => engine.getState().alerts.map((a) => a.message)
  const logs = (id: string) => logStore.recent(500).reverse().filter((l) => l.actionId === id).map((l) => l.status)
  return { engine, calls, results, find, send, alerts, logs, logStore }
}
const tick = (ms: number): Promise<unknown> => vi.advanceTimersByTimeAsync(ms)

beforeEach(() => {
  vi.useFakeTimers()
  vi.setSystemTime(new Date('2026-12-29T20:00:00+08:00'))
})
afterEach(() => vi.useRealTimers())

describe('接着看有没有发出去', () => {
  it('先告警、标“确认中”；后来看到了：改成成功，告警收掉，日志记下两次', async () => {
    const { results, find, send, alerts, logs } = setup()
    results.push(unsure(SENT, 3000))
    const id = await send('48 小时内发货')
    expect(find(id)).toMatchObject({ status: 'failed', checking: true, detail: expect.stringContaining('不确定有没有发出去') })
    expect(alerts()).toHaveLength(1)
    await tick(3000)
    expect(find(id)).toMatchObject({ status: 'succeeded', detail: SENT.detail })
    expect(find(id).checking).toBeUndefined()
    expect(alerts()).toEqual([])
    expect(logs(id)).toEqual(['pendingConfirm', 'executing', 'failed', 'succeeded'])
  })

  it('一直没有：改成没发出去，还是那一条告警，只换文字；不重发', async () => {
    const { calls, results, find, send, alerts } = setup()
    results.push(unsure(NEVER))
    const id = await send('48 小时内发货')
    await tick(LATE_MS)
    expect(find(id)).toMatchObject({ status: 'failed', detail: NEVER.detail })
    expect(find(id).checking).toBeUndefined()
    expect(alerts()).toEqual([`回复“发货”：48 小时内发货：${NEVER.detail}`])
    await tick(60_000)
    expect(calls).toHaveLength(1)
  })

  it('接着看的时候不挡别的动作：讲解照常执行', async () => {
    const { engine, calls, results, send } = setup()
    results.push(unsure(SENT))
    await send('48 小时内发货')
    expect(engine.isExecuting()).toBe(false)
    expect(engine.explainByOperator(1).ok).toBe(true)
    await tick(1500)
    expect(calls.map((c) => c.kind)).toEqual(['replyComment', 'explain'])
    expect(engine.getState().recent[0]).toMatchObject({ kind: 'explain', status: 'succeeded' })
  })

  it('平台当时就说了不让发、结论没变：看完只去掉“还在看”，不再记一遍，告警还是那条', async () => {
    const { results, find, send, alerts, logs } = setup()
    const blocked: ExecResult = { ok: false, verified: false, pressed: true, detail: '没发出去：5 秒内没有读到。平台提示：发送太频繁' }
    results.push({ ...blocked, later: () => new Promise((done) => setTimeout(() => done(blocked), LATE_MS)) })
    const id = await send('48 小时内发货')
    expect(find(id)).toMatchObject({ status: 'failed', checking: true, detail: blocked.detail })
    await tick(LATE_MS)
    expect(find(id)).toMatchObject({ status: 'failed', detail: blocked.detail })
    expect(find(id).checking).toBeUndefined()
    expect(alerts()).toEqual([`回复“发货”：48 小时内发货：${blocked.detail}`])
    expect(logs(id)).toEqual(['pendingConfirm', 'executing', 'failed'])
  })

  it('关掉了的告警，结论出来以后不再弹出来；接着看出错了也有结论', async () => {
    const { engine, results, find, send, alerts } = setup()
    results.push({ ...unsure(NEVER), later: () => Promise.reject(new Error('页面关了')) })
    const lost = await send('第一句')
    await tick(0)
    expect(find(lost)).toMatchObject({ status: 'failed', detail: '不确定有没有发出去，请到百应评论区看一眼' })
    await tick(11_000)
    results.push(unsure(NEVER))
    await send('第二句')
    for (const a of engine.getState().alerts) engine.dismissAlert(a.id)
    await tick(LATE_MS)
    expect(alerts()).toEqual([])
  })

  it('昵称不进日志和告警', async () => {
    const { results, send, alerts, logStore } = setup()
    results.push({ ok: true, verified: false, detail: '没有读到“@小鹿 48…”', later: async () => ({ ...NEVER, detail: '没发出去：一直没有“@小鹿 48…”' }) })
    await send('48 小时内发货')
    expect(alerts()[0]).toContain('没发出去：一直没有“48…”')
    expect(JSON.stringify([alerts(), logStore.recent(100)])).not.toContain('小鹿')
  })
})

describe('连续 2 次停用的规则不变', () => {
  it('两次都没发出去：第二次当场停用，结论出来以后告警里仍然写着停用', async () => {
    const { engine, results, find, send, alerts } = setup('auto')
    results.push(unsure(NEVER), unsure(NEVER))
    await send('第一句')
    await tick(10_000)
    const second = await send('第二句')
    expect(engine.getState().degraded).toEqual({ replyAuto: true, reply: true })
    await tick(LATE_MS)
    expect(find(second).detail).toMatch(/^没发出去：.*；连续 2 次没发出去，回复评论已停用/)
    expect(alerts()).toHaveLength(2)
    expect(alerts()[0]).toMatch(/没发出去：.*回复评论已停用/)
    expect(engine.getState().degraded).toEqual({ replyAuto: true, reply: true })
  })

  it.each([['第二句', 1], ['第一句', 0]] as const)('停用以后发现%s其实发出去了：不算连着 2 次，重新打开，自动档也还回去', async (_name, which) => {
    const { engine, results, find, send, alerts } = setup('auto')
    results.push(unsure(which === 0 ? SENT : NEVER, 14_000), unsure(which === 1 ? SENT : NEVER, 6000))
    const ids = [await send('第一句')]
    await tick(10_000)
    ids.push(await send('第二句'))
    expect(engine.getState().degraded).toEqual({ replyAuto: true, reply: true })
    await tick(which === 1 ? 6000 : 4000)
    expect(engine.getState().degraded).toBeUndefined()
    expect(find(ids[which]!)).toMatchObject({ status: 'succeeded', detail: expect.stringContaining('回复评论已重新打开') })
    await tick(10_000)
    // 剩下那条的告警不再说停用了
    expect(alerts()).toHaveLength(1)
    expect(alerts()[0]).not.toContain('停用')
    expect(engine.submit({ kind: 'replyComment', feature: 'F4', level: 'auto', replyText: '第三句', summary: '第三句', reason: { type: 'comment', text: '第三个问题' } }).status).toBe('executing')
  })

  it('接管再恢复以后才有结论：只改记录，不再弹告警，也不影响重新算的次数', async () => {
    const { engine, results, find, send, alerts } = setup()
    results.push(unsure(NEVER), unsure(NEVER))
    await send('第一句')
    await tick(10_000)
    const second = await send('第二句')
    engine.takeover('button')
    engine.resume()
    await tick(LATE_MS)
    expect(find(second)).toMatchObject({ status: 'failed', detail: NEVER.detail })
    expect(alerts()).toEqual([])
    expect(engine.getState().degraded).toBeUndefined()
  })

  it('退回确认档以后接管又恢复，后来查实其实发出去了：自动档还回去；一直没有的不还', async () => {
    for (const last of [SENT, NEVER]) {
      const { engine, results, find, send } = setup('auto')
      results.push(unsure(last), unsure(NEVER))
      const first = await send('第一句')
      await tick(10_000)
      await send('第二句')
      engine.takeover('button')
      engine.resume()
      expect(engine.getState().degraded).toEqual({ replyAuto: true })
      await tick(LATE_MS)
      expect(find(first).status).toBe(last === SENT ? 'succeeded' : 'failed')
      expect(engine.getState().degraded).toEqual(last === SENT ? undefined : { replyAuto: true })
    }
  })

  it('还回去以后又连着 2 次没发出去：照样退回，前面那条才查实也不再还', async () => {
    const { engine, results, send } = setup('auto')
    results.push(unsure(SENT), unsure(SENT, 60_000))
    await send('第一句')
    await tick(10_000)
    await send('第二句')
    engine.takeover('button')
    engine.resume()
    await tick(LATE_MS)
    expect(engine.getState().degraded).toBeUndefined()
    for (const text of ['第三句', '第四句']) {
      results.push(NEVER)
      await send(text)
      await tick(10_000)
    }
    expect(engine.getState().degraded).toEqual({ replyAuto: true, reply: true })
    await tick(60_000)
    expect(engine.getState().degraded).toEqual({ replyAuto: true, reply: true })
  })

  it('给讲解让路、没等到回读的：不算次数；后来看到了改成成功，一直没有才告警', async () => {
    const { engine, results, find, send, alerts } = setup()
    results.push({ ...unsure(SENT), yielded: true })
    const a = await send('第一句')
    expect(alerts()).toEqual([])
    await tick(LATE_MS)
    expect(find(a).status).toBe('succeeded')
    for (const text of ['第二句', '第三句']) {
      results.push({ ...unsure(NEVER), yielded: true })
      await send(text)
      await tick(LATE_MS)
    }
    expect(alerts()).toHaveLength(1)
    expect(alerts()[0]).toContain('没发出去')
    expect(engine.getState().degraded).toBeUndefined()
  })
})

const byOperator = (engine: ReturnType<typeof createEngine>) => async (text: string): Promise<string> => {
  const r = engine.replyByOperator({ comment: '发货', replyText: text, replyBody: text, summary: `运营手动回复：${text}` })
  if (!r.ok) throw new Error(r.message)
  await tick(0)
  return r.id
}

it.each([
  ['列表里没看到', '发成了', unsure(NEVER), { ok: true, verified: true } as ExecResult, 0],
  ['列表里没看到', '也没看到', unsure(NEVER), unsure(SENT), 1],
  ['回复框没清空', '发成了', stuck(NEVER), { ok: true, verified: true } as ExecResult, 0],
  ['回复框没清空', '也没清空', stuck(NEVER), stuck(SENT), 1]
] as const)('手动回复 A %s、还在接着看，又回复了 B，B %s：A 的告警留着，最后写明没发出去', async (_a, _b, a, b, left) => {
  const { engine, results, alerts } = setup()
  const send = byOperator(engine)
  results.push(a, b)
  await send('今天发')
  await tick(3000)
  await send('明天发')
  expect(alerts()).toHaveLength(1 + left)
  expect(alerts().at(-1)).toBe(`运营手动回复：今天发：${a.detail}`)
  await tick(LATE_MS)
  expect(alerts()).toEqual([`运营手动回复：今天发：${NEVER.detail}`])
  // 有了结论的，下一条发成了就收掉
  await send('后天发')
  expect(alerts()).toEqual([])
})

it('手动回复 A 平台已经说了不让发，改了字再发 B 发成了：A 的告警收掉，不等它看完', async () => {
  const { engine, results, alerts } = setup()
  const send = byOperator(engine)
  const refused: ExecResult = { ok: false, verified: false, pressed: true, detail: '没发出去：5 秒内没有读到。平台提示：内容包含敏感词' }
  results.push({ ...refused, later: () => new Promise((done) => setTimeout(() => done(refused), LATE_MS)) }, { ok: true, verified: true })
  await send('今天发')
  expect(alerts()).toHaveLength(1)
  await tick(3000)
  await send('明天发')
  expect(alerts()).toEqual([])
  await tick(LATE_MS)
  expect(alerts()).toEqual([])
})

it('运营手动回复：后来看到了收掉告警，一直没有就换成没发出去；不算进自动回复的次数', async () => {
  const { engine, results, find, alerts } = setup()
  const send = byOperator(engine)
  results.push(unsure(SENT))
  const a = await send('今天发')
  expect(alerts()).toHaveLength(1)
  // 还没有结论，不能叫人改几个字再发：真发出去了就成了两条
  const again = { comment: '发货', replyText: '今天发', replyBody: '今天发', summary: '运营手动回复：今天发' }
  expect(engine.replyByOperator(again)).toEqual({ ok: false, message: '这句刚发过，还在看有没有发出去，等结果出来再说' })
  await tick(LATE_MS)
  expect(find(a).status).toBe('succeeded')
  expect(engine.replyByOperator(again)).toMatchObject({ ok: false, message: expect.stringContaining('真要再发，改几个字') })
  expect(alerts()).toEqual([])
  for (const text of ['明天发', '后天发']) {
    results.push(unsure(NEVER))
    await send(text)
    await tick(LATE_MS)
  }
  expect(alerts()).toEqual([`运营手动回复：后天发：${NEVER.detail}`])
  expect(engine.getState().degraded).toBeUndefined()
})
