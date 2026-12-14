/**
 * 2026-12-14 用户反馈：商品已经在讲解中时再点“讲解”没用、持续讲解接不上；告警要能关掉。
 * - 已在讲解的商品，运营再点讲解（操作台 / 确认了指向它的卡片）→ 再弹一次讲解卡，弹成后接上持续讲解
 * - 因为“查看百应页面”暂停的，恢复后页面上同一个商品仍在讲解 → 自动接上持续讲解（等一个间隔再弹）
 * - dismissAlert：关掉一条告警
 * 全部用假时钟。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ActionExecutor, ExecResult } from '@shared/engine'
import { DEFAULT_LIMITS, DEFAULT_VOICE, type ActionRecord, type ActionRequest, type EngineState, type LogEntry, type Product, type SessionConfig, type TakeoverSource } from '@shared/types'
import { createMemoryLogStore } from '../store'
import { createEngine } from './index'

const OK: ExecResult = { ok: true, verified: true }
const FAIL: ExecResult = { ok: false, verified: false, detail: '找不到“弹出讲解卡”' }
const MISMATCH: ExecResult = { ok: true, verified: false }

const products: Product[] = [
  { id: 'p1', cartIndex: 1, title: '保温杯', aliases: [] },
  { id: 'p2', cartIndex: 2, title: '小白鞋', aliases: [] },
  { id: 'p3', cartIndex: 3, title: '袜子', aliases: [] }
]

interface Over {
  keep?: boolean
  intervalSec?: number
  levels?: Partial<EngineState['levels']>
  resume?: boolean
}

function makeConfig(over: Over = {}): SessionConfig {
  return {
    products,
    voice: DEFAULT_VOICE,
    timeline: [],
    levels: { F1: 'confirm', F2: 'confirm', F3: 'confirm', ...over.levels },
    limits: { ...DEFAULT_LIMITS },
    keepExplain: { enabled: over.keep ?? true, intervalSec: over.intervalSec ?? 60 }
  }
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
  const engine = createEngine({ logStore })
  engine.setConfig(makeConfig(over))
  engine.setExecutor(executor)
  if (over.resume !== false) engine.resume()
  engine.reportPage({ liveStartedAt: Date.now() - 600_000, liveStartSource: 'page' })
  const logs = (): LogEntry[] => logStore.recent(5000).reverse()
  const find = (id: string): ActionRecord | undefined => [...engine.getState().pending, ...engine.getState().recent].find((r) => r.id === id)
  const kinds = (): string[] => calls.map((c) => c.record.kind)
  const keep = (): EngineState['keepExplain'] => engine.getState().keepExplain
  return { engine, calls, results, logs, find, kinds, keep }
}
type T = ReturnType<typeof setup>

const voice = (n: number): ActionRequest => ({
  kind: 'explain',
  feature: 'F2',
  level: 'confirm',
  cartIndex: n,
  summary: `该切到 ${n} 号了`,
  reason: { type: 'voice', text: `${n} 号链接`, verb: '讲解', cartIndex: n }
})

const tick = (ms: number): Promise<unknown> => vi.advanceTimersByTimeAsync(ms)

/** 页面上 3 号在讲解，持续讲解在跑（运营在页面上点的讲解） */
async function keeping(t: T, n = 3): Promise<void> {
  t.engine.reportPage({ currentExplain: { cartIndex: n } })
  expect(t.keep()).toMatchObject({ cartIndex: n })
}

let T0 = 0
beforeEach(() => {
  vi.useFakeTimers()
  vi.setSystemTime(new Date(2026, 11, 14, 21, 0, 0))
  T0 = Date.now()
})
afterEach(() => {
  vi.useRealTimers()
})

describe('已在讲解的商品，操作台再点讲解：再弹一次讲解卡', () => {
  it('暂停过一次（持续讲解断了）之后，点讲解：点的是“弹出讲解卡”不是“讲解”，弹成后持续讲解接上', async () => {
    const t = setup()
    await keeping(t)
    t.engine.takeover('button')
    t.engine.resume()
    expect(t.keep()).toBeUndefined()

    const res = t.engine.explainByOperator(3)
    expect(res).toEqual({ ok: true, message: '3 号已在讲解，正在再弹一次讲解卡，弹出来后接上持续讲解' })
    expect(t.kinds()).toEqual(['explainPop'])
    expect(t.calls[0]!.record).toMatchObject({ cartIndex: 3, productId: 'p3', reason: { type: 'manual', by: 'operator' }, summary: '操作台：再弹一次讲解卡：3 号（袜子）' })
    await tick(0)
    const done = t.find(t.calls[0]!.record.id)!
    expect(done).toMatchObject({ status: 'succeeded', detail: expect.stringContaining('持续讲解已接上') })
    expect(t.keep()).toMatchObject({ cartIndex: 3, count: 0, nextPopAt: T0 + 60_000 })
    await tick(60_000)
    expect(t.kinds()).toEqual(['explainPop', 'explainPop'])
    expect(t.calls[1]!.record.reason).toMatchObject({ type: 'keepExplain', cartIndex: 3, round: 1 })
  })

  it('持续讲解本来就在跑：照样再弹一次，下一次续弹从现在重新计时', async () => {
    const t = setup()
    await keeping(t)
    await tick(20_000)
    expect(t.engine.explainByOperator(3).message).toBe('3 号已在讲解，正在再弹一次讲解卡，持续讲解照常')
    await tick(0)
    expect(t.find(t.calls[0]!.record.id)?.detail).toContain('持续讲解照常')
    expect(t.keep()).toMatchObject({ cartIndex: 3, since: T0, nextPopAt: T0 + 80_000 })
  })

  it('配置里没开持续讲解：只再弹一次，message 不提持续讲解', async () => {
    const t = setup({ keep: false })
    t.engine.reportPage({ currentExplain: { cartIndex: 3 } })
    expect(t.engine.explainByOperator(3).message).toBe('3 号已在讲解，正在再弹一次讲解卡')
    await tick(0)
    expect(t.keep()).toBeUndefined()
  })

  it('两次点击间隔照旧：刚点过别的，排队并在 message 里说明', async () => {
    const t = setup()
    t.engine.explainByOperator(1)
    t.engine.reportPage({ currentExplain: { cartIndex: 3 } })
    await tick(300)
    expect(t.engine.explainByOperator(3).message).toBe('3 号已在讲解，正在再弹一次讲解卡，弹出来后接上持续讲解（稍等一下，两次点击至少隔 1 秒）')
    await tick(699)
    expect(t.calls).toHaveLength(1)
    await tick(1)
    expect(t.calls.map((c) => [c.record.kind, c.at - T0])).toEqual([
      ['explain', 0],
      ['explainPop', 1000]
    ])
  })

  it('暂停中仍然拒绝，不调用执行器', async () => {
    const t = setup()
    t.engine.reportPage({ currentExplain: { cartIndex: 3 } })
    t.engine.takeover('pageSummoned')
    expect(t.engine.explainByOperator(3)).toEqual({ ok: false, message: '已暂停，先点恢复' })
    await tick(60_000)
    expect(t.calls).toHaveLength(0)
  })

  it('一键接管：正在弹的叫停，之后 1 秒内以及更久都不再调用执行器，持续讲解不会接上', async () => {
    const t = setup()
    t.engine.reportPage({ currentExplain: { cartIndex: 3 } })
    t.results.push(new Promise<ExecResult>(() => {}))
    t.engine.explainByOperator(3)
    const id = t.calls[0]!.record.id
    await tick(200)
    t.engine.takeover('hotkey')
    expect(t.calls[0]!.signal.aborted).toBe(true)
    expect(t.find(id)?.status).toBe('cancelled')
    await tick(1000)
    expect(t.calls).toHaveLength(1)
    await tick(600_000)
    expect(t.calls).toHaveLength(1)
    expect(t.keep()).toBeUndefined()
  })

  it('回读对不上：记失败、告警；不计入持续讲解的连续失败，持续讲解不受影响', async () => {
    const t = setup()
    await keeping(t)
    t.results.push(MISMATCH)
    t.engine.explainByOperator(3)
    await tick(0)
    expect(t.find(t.calls[0]!.record.id)).toMatchObject({ status: 'failed' })
    expect(t.engine.getState().alerts[0]).toMatchObject({ code: 'verifyMismatch', feature: 'F2' })
    // 持续讲解自己的续弹失败一次也不会因此就停
    t.results.push(FAIL)
    await tick(60_000)
    expect(t.keep()).toMatchObject({ cartIndex: 3 })
  })

  it('没接上就不接：弹失败了持续讲解不会开始', async () => {
    const t = setup()
    t.engine.reportPage({ currentExplain: { cartIndex: 3 } })
    t.engine.stopKeepExplain()
    t.results.push(FAIL)
    t.engine.explainByOperator(3)
    await tick(600_000)
    expect(t.keep()).toBeUndefined()
    expect(t.calls).toHaveLength(1)
  })

  it('执行器让着运营跳过：记为失败，不告警，持续讲解不接上', async () => {
    const t = setup()
    t.engine.reportPage({ currentExplain: { cartIndex: 3 } })
    t.engine.stopKeepExplain()
    t.results.push({ ok: false, verified: false, skipped: true })
    t.engine.explainByOperator(3)
    await tick(0)
    expect(t.find(t.calls[0]!.record.id)).toMatchObject({ status: 'failed', detail: expect.stringContaining('没有再弹讲解卡') })
    expect(t.engine.getState().alerts).toHaveLength(0)
    expect(t.keep()).toBeUndefined()
  })

  it('每次都记日志：时间、运营本人、动作、结果', async () => {
    const t = setup()
    t.engine.reportPage({ currentExplain: { cartIndex: 3 } })
    t.engine.explainByOperator(3)
    await tick(0)
    const id = t.calls[0]!.record.id
    const mine = t.logs().filter((l) => l.actionId === id)
    expect(mine.map((l) => l.status)).toEqual(['executing', 'succeeded'])
    for (const e of mine) expect(e).toMatchObject({ kind: 'explainPop', cartIndex: 3, at: T0, reason: { type: 'manual', by: 'operator' } })
  })

  it('同一商品等着的口令卡片作废', () => {
    const t = setup()
    const card = t.engine.submit(voice(3))
    t.engine.reportPage({ currentExplain: { cartIndex: 3 } })
    t.engine.explainByOperator(3)
    expect(t.find(card.id)).toMatchObject({ status: 'cancelled', detail: expect.stringContaining('操作台') })
  })
})

describe('已在讲解的商品，运营确认了一张指向它的讲解卡片', () => {
  it('改成再弹一次讲解卡，原卡片记明原因；弹成后接上持续讲解；口令原因保留', async () => {
    const t = setup()
    const card = t.engine.submit(voice(3))
    expect(card.status).toBe('pendingConfirm')
    t.engine.reportPage({ currentExplain: { cartIndex: 3 } })
    t.engine.stopKeepExplain() // 模拟持续讲解已断
    t.engine.confirm(card.id)
    await tick(0)
    expect(t.kinds()).toEqual(['explainPop'])
    expect(t.calls[0]!.record.reason).toMatchObject({ type: 'voice', cartIndex: 3 })
    expect(t.find(card.id)).toMatchObject({ status: 'blocked', detail: expect.stringContaining('改为再弹一次讲解卡') })
    expect(t.find(t.calls[0]!.record.id)?.status).toBe('succeeded')
    expect(t.keep()).toMatchObject({ cartIndex: 3, count: 0 })
  })

  it('自动执行的讲解（听到口令直接讲解）碰到已在讲解：照旧不点，不改成再弹', async () => {
    const t = setup()
    t.engine.setConfig({ ...makeConfig(), voiceDirectExplain: { enabled: true } })
    t.results.push(new Promise<ExecResult>(() => {})) // 第一个一直不返回，后面的排队
    t.engine.submit(voice(1))
    const direct = t.engine.submit(voice(2))
    expect(direct.status).toBe('executing')
    t.engine.reportPage({ currentExplain: { cartIndex: 2 } })
    await tick(20_000) // 第一个超时叫停，轮到 2 号
    expect(t.find(direct.id)).toMatchObject({ status: 'blocked', detail: expect.stringContaining('正在讲解') })
    expect(t.calls.filter((c) => c.record.cartIndex === 2)).toHaveLength(0)
  })
})

describe('查看百应页面暂停后恢复：自动接上持续讲解', () => {
  it('暂停前在持续讲解、恢复时页面上同一个商品仍在讲解：接上，等一个间隔再弹，不一恢复就点', async () => {
    const t = setup({ intervalSec: 30 })
    await keeping(t)
    await tick(10_000)
    t.engine.takeover('pageSummoned')
    expect(t.keep()).toBeUndefined()
    await tick(120_000)
    expect(t.calls).toHaveLength(0)

    t.engine.resume()
    const resumedAt = Date.now()
    expect(t.keep()).toMatchObject({ cartIndex: 3, count: 0, since: resumedAt, nextPopAt: resumedAt + 30_000 })
    await tick(29_999)
    expect(t.calls).toHaveLength(0)
    await tick(1)
    expect(t.kinds()).toEqual(['explainPop'])
  })

  it('页面上已经换了品、不在讲解、或讲解行不在屏幕上核对不到：不接，日志里写明', async () => {
    const cases: Array<[string, EngineState['currentExplain']]> = [
      ['已经不在讲解', { cartIndex: 2 }],
      ['已经不在讲解', undefined],
      ['核对不到', { cartIndex: 3, unverifiedSince: 1 }]
    ]
    for (const [why, cur] of cases) {
      const t = setup()
      await keeping(t)
      t.engine.takeover('pageSummoned')
      t.engine.reportPage({ currentExplain: cur })
      t.engine.resume()
      expect(t.keep()).toBeUndefined()
      expect(t.logs().some((l) => l.summary.includes('没有接上 3 号的持续讲解') && l.summary.includes(why))).toBe(true)
      await tick(600_000)
      expect(t.kinds().filter((k) => k === 'explainPop')).toHaveLength(0)
    }
  })

  it('暂停期间关了持续讲解、点了停止、或者下播了：不接', async () => {
    const off = setup()
    await keeping(off)
    off.engine.takeover('pageSummoned')
    off.engine.setConfig(makeConfig({ keep: false }))
    off.engine.resume()
    expect(off.keep()).toBeUndefined()

    const stopped = setup()
    await keeping(stopped)
    stopped.engine.takeover('pageSummoned')
    stopped.engine.stopKeepExplain()
    stopped.engine.resume()
    expect(stopped.keep()).toBeUndefined()

    const ended = setup()
    await keeping(ended)
    ended.engine.takeover('pageSummoned')
    ended.engine.reportPage({ liveStartedAt: undefined })
    ended.engine.reportPage({ liveStartedAt: Date.now() })
    ended.engine.resume()
    expect(ended.keep()).toBeUndefined()
  })

  it('暂停前没有在持续讲解：恢复后不会自己开始', async () => {
    const t = setup({ keep: false })
    t.engine.reportPage({ currentExplain: { cartIndex: 3 } })
    t.engine.takeover('pageSummoned')
    t.engine.setConfig(makeConfig())
    t.engine.resume()
    expect(t.keep()).toBeUndefined()
    await tick(600_000)
    expect(t.calls).toHaveLength(0)
  })

  it('其他来源的接管（按钮、快捷键、口令、断网、崩溃重启）恢复后照旧不自己续', async () => {
    const sources: TakeoverSource[] = ['button', 'hotkey', 'voice', 'offline', 'crashRecovery']
    for (const source of sources) {
      const t = setup()
      await keeping(t)
      t.engine.takeover(source)
      t.engine.resume()
      expect(t.keep()).toBeUndefined()
      await tick(600_000)
      expect(t.calls).toHaveLength(0)
    }
  })

  it('查看百应页面暂停中又按了一键接管（原因不变）：恢复时照样按查看百应页面处理', async () => {
    const t = setup()
    await keeping(t)
    t.engine.takeover('pageSummoned')
    t.engine.takeover('hotkey')
    expect(t.engine.getState().pausedBy).toBe('pageSummoned')
    t.engine.resume()
    expect(t.keep()).toMatchObject({ cartIndex: 3 })
  })

  it('只接这一次：恢复后再按一键接管、再恢复，不会又自己接上', async () => {
    const t = setup()
    await keeping(t)
    t.engine.takeover('pageSummoned')
    t.engine.resume()
    expect(t.keep()).toMatchObject({ cartIndex: 3 })
    t.engine.takeover('button')
    t.engine.resume()
    expect(t.keep()).toBeUndefined()
  })

  it('查看百应页面暂停后 1 秒内以及整个暂停期间，执行器不会被调用', async () => {
    const t = setup({ intervalSec: 10 })
    await keeping(t)
    await tick(9_900)
    t.engine.takeover('pageSummoned')
    await tick(1000)
    expect(t.calls).toHaveLength(0)
    await tick(600_000)
    expect(t.calls).toHaveLength(0)
  })
})

describe('dismissAlert：关掉一条告警', () => {
  it('从 state.alerts 拿掉这一条，记一条日志（运营关的、关的是哪条）', () => {
    const t = setup()
    t.engine.raiseAlert({ code: 'micSilent', feature: 'F2', message: '麦克风没信号' })
    t.engine.raiseAlert({ code: 'loginExpired', message: '登录失效' })
    const mic = t.engine.getState().alerts.find((a) => a.code === 'micSilent')!
    t.engine.dismissAlert(mic.id)
    expect(t.engine.getState().alerts.map((a) => a.code)).toEqual(['loginExpired'])
    const log = t.logs().at(-1)!
    expect(log).toMatchObject({ kind: 'alert', feature: 'F2', summary: '运营在控制台关掉了告警：麦克风没信号', detail: expect.stringContaining('micSilent') })
  })

  it('只是不显示：不恢复、不解除停用', async () => {
    const t = setup()
    t.results.push(FAIL)
    const card = t.engine.submit(voice(3))
    t.engine.confirm(card.id)
    await tick(0)
    expect(t.engine.getHalted()).toHaveProperty('explain:3')
    t.engine.takeover('button')
    const alert = t.engine.getState().alerts[0]!
    t.engine.dismissAlert(alert.id)
    expect(t.engine.getState().alerts).toHaveLength(0)
    expect(t.engine.getState().mode).toBe('paused')
    expect(t.engine.getHalted()).toHaveProperty('explain:3')
  })

  it('同样的问题再出现照常重新告警', () => {
    const t = setup()
    t.engine.raiseAlert({ code: 'micSilent', feature: 'F2', message: '麦克风没信号' })
    t.engine.dismissAlert(t.engine.getState().alerts[0]!.id)
    t.engine.raiseAlert({ code: 'micSilent', feature: 'F2', message: '麦克风没信号' })
    expect(t.engine.getState().alerts).toHaveLength(1)
  })

  it('找不到 id 就什么都不做，也不通知订阅者', () => {
    const t = setup()
    t.engine.raiseAlert({ code: 'micSilent', message: '麦克风没信号' })
    let n = 0
    t.engine.subscribe(() => n++)
    const before = t.logs().length
    t.engine.dismissAlert('没有这个')
    expect(n).toBe(0)
    expect(t.engine.getState().alerts).toHaveLength(1)
    expect(t.logs()).toHaveLength(before)
  })
})
