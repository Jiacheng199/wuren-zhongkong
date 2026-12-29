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
import { createExecutor } from '../executor/executor'
import { createFakeBridge } from '../executor/fakeBridge'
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
  products?: Product[]
  keep?: boolean
  intervalSec?: number
  levels?: Partial<EngineState['levels']>
  resume?: boolean
}

function makeConfig(over: Over = {}): SessionConfig {
  return {
    products: over.products ?? products,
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

/** 页面上读到的商品列表 */
const CART: NonNullable<EngineState['cart']> = products.map((p) => ({ cartIndex: p.cartIndex, title: p.title, explaining: false }))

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
  it('持续讲解断了（暂停期间点过停止）之后，点讲解：点的是“弹出讲解卡”不是“讲解”，弹成后持续讲解接上', async () => {
    const t = setup()
    await keeping(t)
    t.engine.takeover('button')
    t.engine.stopKeepExplain() // 暂停期间点了停止：恢复时不自动接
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

describe('暂停恢复后自动接上持续讲解（所有接管来源）', () => {
  const SOURCES: TakeoverSource[] = ['button', 'hotkey', 'voice', 'offline', 'pageSummoned', 'crashRecovery', 'startup']

  it('每一种接管来源：恢复时页面上同一个商品仍在讲解，接上，等一个完整间隔再弹，不一恢复就点', async () => {
    for (const source of SOURCES) {
      const t = setup({ intervalSec: 30 })
      await keeping(t)
      await tick(10_000)
      t.engine.takeover(source)
      expect(t.keep()).toBeUndefined()
      await tick(120_000)
      expect(t.calls).toHaveLength(0)

      t.engine.resume()
      const at = Date.now()
      expect(t.keep()).toMatchObject({ cartIndex: 3, count: 0, since: at, nextPopAt: at + 30_000 })
      await tick(29_999)
      expect(t.calls).toHaveLength(0)
      await tick(1)
      expect(t.kinds()).toEqual(['explainPop'])
    }
  })

  it('不要求暂停前续的是同一个商品：恢复时页面上谁在讲解就续谁', async () => {
    const t = setup()
    await keeping(t, 3)
    t.engine.takeover('button')
    t.engine.reportPage({ currentExplain: { cartIndex: 1 } })
    t.engine.resume()
    expect(t.keep()).toMatchObject({ cartIndex: 1, productId: 'p1', count: 0 })
  })

  it('暂停前没有在持续讲解也照接（配置里开着就行）', async () => {
    const t = setup({ keep: false })
    t.engine.reportPage({ currentExplain: { cartIndex: 3 } })
    t.engine.takeover('button')
    t.engine.setConfig(makeConfig())
    t.engine.resume()
    expect(t.keep()).toMatchObject({ cartIndex: 3 })
  })

  it('启动后恢复：暂停前的状态没有也照接', async () => {
    const t = setup({ resume: false })
    expect(t.engine.getState()).toMatchObject({ mode: 'paused', pausedBy: 'startup' })
    t.engine.reportPage({ currentExplain: { cartIndex: 2 } })
    expect(t.keep()).toBeUndefined()
    await tick(600_000)
    expect(t.calls).toHaveLength(0)
    t.engine.resume()
    expect(t.keep()).toMatchObject({ cartIndex: 2, count: 0, nextPopAt: Date.now() + 60_000 })
    await tick(60_000)
    expect(t.kinds()).toEqual(['explainPop'])
  })

  it('崩溃重启后恢复：照接', async () => {
    const logStore = createMemoryLogStore()
    const calls: string[] = []
    const engine = createEngine({ logStore, initialPausedBy: 'crashRecovery' })
    engine.setConfig(makeConfig())
    engine.setExecutor({ execute: (r) => (calls.push(r.kind), Promise.resolve(OK)) })
    engine.reportPage({ liveStartedAt: Date.now() - 600_000, currentExplain: { cartIndex: 3 } })
    expect(engine.getState()).toMatchObject({ mode: 'paused', pausedBy: 'crashRecovery' })
    expect(engine.getState().keepExplain).toBeUndefined()
    engine.resume()
    expect(engine.getState().keepExplain).toMatchObject({ cartIndex: 3, count: 0 })
    await tick(60_000)
    expect(calls).toEqual(['explainPop'])
  })

  it('暂停期间运营点了“停止持续讲解”：这次恢复不接，日志写明；下一次暂停恢复照常接', async () => {
    const t = setup()
    await keeping(t)
    t.engine.takeover('button')
    t.engine.stopKeepExplain()
    t.engine.resume()
    expect(t.keep()).toBeUndefined()
    expect(t.logs().some((l) => l.summary === '恢复后没有接上持续讲解（暂停期间运营点了“停止持续讲解”）')).toBe(true)
    await tick(600_000)
    expect(t.calls).toHaveLength(0)

    t.engine.takeover('hotkey')
    t.engine.resume()
    expect(t.keep()).toMatchObject({ cartIndex: 3 })
  })

  it('运行中点过停止、之后接管再恢复：照常接（只看暂停期间）', async () => {
    const t = setup()
    await keeping(t)
    t.engine.stopKeepExplain()
    t.engine.takeover('button')
    t.engine.resume()
    expect(t.keep()).toMatchObject({ cartIndex: 3 })
  })

  it('接不上的情况：页面上没在讲解、没在直播、商品表里没有这个序号、讲解是提示档——不接，日志写明', async () => {
    const cases: Array<[string, (t: T) => void]> = [
      ['页面上没看到正在讲解的商品', (t) => t.engine.reportPage({ currentExplain: undefined, cart: CART })],
      ['没在直播', (t) => t.engine.reportPage({ liveStartedAt: undefined })],
      ['9 号不在本场排品里', (t) => t.engine.reportPage({ currentExplain: { cartIndex: 9 } })],
      ['讲解选的是只提示', (t) => t.engine.setConfig(makeConfig({ levels: { F2: 'hint' } }))]
    ]
    for (const [why, change] of cases) {
      const t = setup()
      await keeping(t)
      t.engine.takeover('button')
      change(t)
      t.engine.resume()
      expect(t.keep()).toBeUndefined()
      expect(t.engine.getState().keepWaiting).toBeUndefined()
      expect(t.logs().some((l) => l.summary.startsWith('恢复后没有接上持续讲解') && l.summary.includes(why))).toBe(true)
      await tick(600_000)
      expect(t.kinds().filter((k) => k === 'explainPop')).toHaveLength(0)
    }
  })

  it('持续讲解在配置里没开：恢复后不接，也不记“没接上”', async () => {
    const t = setup({ keep: false })
    t.engine.reportPage({ currentExplain: { cartIndex: 3 } })
    t.engine.takeover('button')
    t.engine.resume()
    expect(t.keep()).toBeUndefined()
    expect(t.logs().some((l) => l.summary.includes('没有接上'))).toBe(false)
  })

  it('恢复只能由运营手动点：暂停期间页面上一直在讲解，也不会自己恢复、自己续弹', async () => {
    const t = setup({ intervalSec: 10 })
    await keeping(t)
    t.engine.takeover('offline')
    for (let i = 0; i < 10; i++) {
      t.engine.reportPage({ currentExplain: { cartIndex: 3 }, onlineCount: i })
      await tick(60_000)
    }
    expect(t.engine.getState().mode).toBe('paused')
    expect(t.keep()).toBeUndefined()
    expect(t.calls).toHaveLength(0)
  })

  it('一键接管后 1 秒内以及整个暂停期间，执行器不会被调用', async () => {
    const t = setup({ intervalSec: 10 })
    await keeping(t)
    await tick(9_900)
    t.engine.takeover('hotkey')
    await tick(1000)
    expect(t.calls).toHaveLength(0)
    await tick(600_000)
    expect(t.calls).toHaveLength(0)
  })
})

describe('恢复时核对不到谁在讲解：先等着，核对到了再接（RD-0105）', () => {
  const waiting = (t: T): EngineState['keepWaiting'] => t.engine.getState().keepWaiting
  const logged = (t: T, text: string): boolean => t.logs().some((l) => l.summary.includes(text))
  const AWAY = { cartIndex: 3, unverifiedSince: 1 }
  /** 3 号在讲解、那一行这会儿读不到时点了恢复 */
  async function resumedAway(over: Over = {}): Promise<T> {
    const t = setup(over)
    await keeping(t)
    t.engine.takeover('button')
    t.engine.reportPage({ cart: CART, currentExplain: AWAY })
    t.engine.resume()
    expect(t.keep()).toBeUndefined()
    expect(waiting(t)).toEqual({ reason: 'rowAway', cartIndex: 3 })
    return t
  }
  /** 列表很长、第一屏只画得出前两行；讲解中的 3 号在下面 */
  const FIRST_ROWS = { cart: CART.slice(0, 2), cartPartial: true as const }

  it('讲解中的那一行暂时读不到：状态和日志都写明在等；读回来就接上，等一个完整间隔再弹', async () => {
    const t = await resumedAway({ intervalSec: 10 })
    expect(logged(t, '恢复后先等着接持续讲解（页面上暂时核对不到 3 号）')).toBe(true)
    await tick(125_000)
    expect(t.calls).toHaveLength(0)

    t.engine.reportPage({ currentExplain: { cartIndex: 3 } })
    const at = Date.now()
    expect(waiting(t)).toBeUndefined()
    expect(t.keep()).toMatchObject({ cartIndex: 3, count: 0, since: at, nextPopAt: at + 10_000 })
    expect(t.logs().at(-1)).toMatchObject({ summary: expect.stringContaining('开始持续讲解 3 号'), detail: '来源：恢复后等到页面核对上，自动接上' })
    await tick(9_999)
    expect(t.calls).toHaveLength(0)
    await tick(1)
    expect(t.kinds()).toEqual(['explainPop'])
  })

  it('那一行还没核对上时，页面上别的东西变了（在线人数、又读到几行商品）：不接，接着等', async () => {
    const t = await resumedAway({ intervalSec: 10 })
    t.engine.reportPage({ onlineCount: 123 })
    t.engine.reportPage({ cart: [...CART, { cartIndex: 4, title: '围巾', explaining: false }], currentExplain: { ...AWAY, unverifiedSince: 2 } })
    await tick(60_000)
    expect(t.keep()).toBeUndefined()
    expect(waiting(t)).toEqual({ reason: 'rowAway', cartIndex: 3 })
    expect(t.calls).toHaveLength(0)
  })

  it('等着的时候页面上换成别的在讲：续新的那个', async () => {
    const t = await resumedAway()
    t.engine.reportPage({ currentExplain: { cartIndex: 1 } })
    expect(t.keep()).toMatchObject({ cartIndex: 1, count: 0 })
    expect(waiting(t)).toBeUndefined()
  })

  it('软件刚打开、页面还没读到就点了恢复：等第一次读到；读到了没有商品在讲解，就如实记下、不再等', async () => {
    const t = setup()
    expect(waiting(t)).toEqual({ reason: 'unread' })
    expect(logged(t, '恢复后先等着接持续讲解（还没读到谁在讲解）')).toBe(true)
    t.engine.reportPage({ cart: CART, currentExplain: { cartIndex: 2 } })
    expect(t.keep()).toMatchObject({ cartIndex: 2, nextPopAt: Date.now() + 60_000 })
    expect(waiting(t)).toBeUndefined()

    const none = setup()
    none.engine.reportPage({ cart: CART })
    expect(waiting(none)).toBeUndefined()
    expect(none.logs().at(-1)).toMatchObject({ summary: '恢复后没有接上持续讲解（页面上没看到正在讲解的商品）', detail: '读到有商品在讲解时会自动接上' })
    none.engine.reportPage({ currentExplain: { cartIndex: 2 } })
    expect(none.keep()).toMatchObject({ cartIndex: 2 })
  })

  it('列表只读到一部分、讲解中的不在里面：接着等，读到了就接；读全了也没有才不等', async () => {
    const t = setup()
    t.engine.reportPage(FIRST_ROWS)
    expect(waiting(t)).toEqual({ reason: 'unread' })
    t.engine.reportPage({ currentExplain: { cartIndex: 3 } })
    expect(t.keep()).toMatchObject({ cartIndex: 3, nextPopAt: Date.now() + 60_000 })
    expect(waiting(t)).toBeUndefined()

    // 点恢复时就只读到一部分：一样等
    const late = setup({ resume: false })
    late.engine.reportPage(FIRST_ROWS)
    late.engine.resume()
    expect(waiting(late)).toEqual({ reason: 'unread' })
    late.engine.reportPage({ cartPartial: undefined })
    expect(waiting(late)).toBeUndefined()
    expect(logged(late, '恢复后没有接上持续讲解（页面上没看到正在讲解的商品）')).toBe(true)

    // 一直没读全：到 10 分钟为止
    const never = setup()
    never.engine.reportPage(FIRST_ROWS)
    await tick(600_000)
    expect(waiting(never)).toBeUndefined()
    expect(never.logs().at(-1)).toMatchObject({ summary: '恢复后没有接上持续讲解（等了 10 分钟，一直没读到谁在讲解）', detail: '读到有商品在讲解时会自动接上' })
  })

  it('等的那个读到了、已经不在讲解：别的行还没读全就接着找，不再说在等它', async () => {
    const t = await resumedAway()
    t.engine.reportPage({ cart: CART.slice(1), cartPartial: true, currentExplain: undefined })
    expect(waiting(t)).toEqual({ reason: 'unread' })
    await tick(300_000)
    t.engine.reportPage({ currentExplain: { cartIndex: 1 } })
    expect(t.keep()).toMatchObject({ cartIndex: 1 })
  })

  it('接的是核对过的这一个：读得到商品编号带编号，读不到就钉住行标识和标题', async () => {
    const t = await resumedAway({ products: [] })
    t.engine.reportPage({ currentExplain: { cartIndex: 3, title: '袜子', pageRowId: '3800000000000000003' } })
    expect(t.keep()).toMatchObject({ cartIndex: 3, pageTarget: { rowId: '3800000000000000003', title: '袜子' } })
    await tick(60_000)
    expect(t.calls[0]!.record).toMatchObject({ kind: 'explainPop', pageTarget: { rowId: '3800000000000000003', title: '袜子' } })

    const id = await resumedAway({ products: [] })
    id.engine.reportPage({ currentExplain: { cartIndex: 3, title: '袜子', productId: 'page-3', pageRowId: '3800000000000000003' } })
    expect(id.keep()).toMatchObject({ productId: 'page-3' })
    expect(id.keep()?.pageTarget).toBeUndefined()
  })

  it('等的时候点了停止、又接管了、下播了、关了持续讲解、改成只提示：都不再接，日志写明', async () => {
    const cases: Array<[string, (t: T) => void]> = [
      ['运营点了停止', (t) => t.engine.stopKeepExplain()],
      ['一键接管', (t) => t.engine.takeover('hotkey')],
      ['已下播', (t) => t.engine.reportPage({ liveStartedAt: undefined })],
      ['配置里关掉了持续讲解', (t) => t.engine.setConfig(makeConfig({ keep: false }))],
      ['讲解改成了只提示', (t) => t.engine.setConfig(makeConfig({ levels: { F2: 'hint' } }))]
    ]
    for (const [why, end] of cases) {
      const t = await resumedAway({ intervalSec: 10 })
      end(t)
      expect(waiting(t)).toBeUndefined()
      expect(logged(t, `恢复后没有接上持续讲解（${why}）`)).toBe(true)
      t.engine.reportPage({ currentExplain: { cartIndex: 3 } })
      await tick(600_000)
      expect(t.keep()).toBeUndefined()
      expect(t.calls).toHaveLength(0)
      // 没有再补一条“等了 10 分钟”
      expect(logged(t, '等了')).toBe(false)
    }
  })

  it('还没读到页面就点了停止：第一次读到时已经在讲解的那个不接；之后换了商品照常', async () => {
    const t = setup()
    t.engine.stopKeepExplain()
    t.engine.reportPage({ cart: CART, currentExplain: { cartIndex: 3 } })
    expect(t.keep()).toBeUndefined()
    t.engine.reportPage({ currentExplain: AWAY })
    t.engine.reportPage({ currentExplain: { cartIndex: 3 } })
    expect(t.keep()).toBeUndefined()
    t.engine.reportPage({ currentExplain: { cartIndex: 2 } })
    expect(t.keep()).toMatchObject({ cartIndex: 2 })

  })

  it('还没读到谁在讲解就点了“不接了”：先读到前几行、后来才读到讲解中的那个，也不接', async () => {
    for (const before of [{}, FIRST_ROWS]) {
      const t = setup({ intervalSec: 10 })
      t.engine.reportPage(before)
      expect(waiting(t)).toEqual({ reason: 'unread' })
      t.engine.stopKeepExplain()
      t.engine.reportPage(FIRST_ROWS)
      t.engine.reportPage({ onlineCount: 5 })
      t.engine.reportPage({ cartPartial: undefined })
      t.engine.reportPage({ currentExplain: { cartIndex: 3 } })
      t.engine.submit(voice(3))
      await tick(600_000)
      expect(t.keep()).toBeUndefined()
      expect(t.calls).toHaveLength(0)
      // 之后换了商品照常
      t.engine.reportPage({ currentExplain: { cartIndex: 2 } })
      expect(t.keep()).toMatchObject({ cartIndex: 2 })
    }
  })

  it('还没读到就点了“不接了”，之后运营又点了讲解：是新的一次，照常开始', async () => {
    const page = setup()
    page.engine.stopKeepExplain()
    page.engine.reportPage(FIRST_ROWS)
    page.engine.noteManualAction('explain')
    page.engine.reportPage({ currentExplain: { cartIndex: 3 } })
    expect(page.keep()).toMatchObject({ cartIndex: 3 })

    const desk = setup()
    desk.engine.stopKeepExplain()
    desk.engine.reportPage(FIRST_ROWS)
    expect(desk.engine.explainByOperator(3)).toMatchObject({ ok: true })
    await tick(0)
    expect(desk.keep()).toMatchObject({ cartIndex: 3 })
  })

  it('等的时候已经由别的动作开始续弹：不再等，原来那个读回来也不抢', async () => {
    const t = await resumedAway()
    expect(t.engine.explainByOperator(2)).toMatchObject({ ok: true })
    await tick(0)
    expect(t.keep()).toMatchObject({ cartIndex: 2 })
    expect(waiting(t)).toBeUndefined()
    await tick(600_000)
    expect(logged(t, '等了')).toBe(false)
  })

  it('等着 3 号时点“现在接上”：只去弹 3 号的讲解卡，钉住页面上这一行，绝不点“讲解”；弹成了接上，不在讲解就如实说', async () => {
    const t = await resumedAway()
    t.engine.reportPage({ cart: CART.map((r) => ({ ...r, pageRowId: `row-${r.cartIndex}` })), currentExplain: AWAY })
    t.results.push({ ok: false, verified: false, detail: '3 号现在不在讲解中，没有点“弹出讲解卡”' })
    expect(t.engine.explainByOperator(3)).toEqual({ ok: true, message: '去页面上找 3 号了：还在讲解就再弹一次讲解卡，弹出来后接上持续讲解；不在讲解就不点' })
    await tick(0)
    expect(t.calls[0]!.record).toMatchObject({ kind: 'explainPop', cartIndex: 3, pageTarget: { rowId: 'row-3', title: '袜子' } })
    expect(t.keep()).toBeUndefined()
    expect(t.engine.getState().alerts.map((a) => a.message)).toEqual([expect.stringContaining('3 号现在不在讲解中')])

    await tick(2000)
    expect(t.engine.explainByOperator(3)).toMatchObject({ ok: true })
    await tick(0)
    expect(t.kinds()).toEqual(['explainPop', 'explainPop'])
    expect(t.keep()).toMatchObject({ cartIndex: 3, pageTarget: { rowId: 'row-3', title: '袜子' } })
    expect(waiting(t)).toBeUndefined()
  })

  it.each([['在讲 2 号', 2], ['没有商品在讲解', undefined], ['3 号还在讲', 3]] as const)('等着 3 号、页面上其实%s时点“现在接上”：不会把讲解换到 3 号', async (_name, really) => {
    const bridge = createFakeBridge()
    for (const row of bridge.state.cart) row.explaining = row.cartIndex === really
    const t = await resumedAway({ products: [] })
    t.engine.setExecutor(createExecutor({ bridge }))
    expect(t.engine.explainByOperator(3)).toMatchObject({ ok: true })
    await tick(10_000)
    expect(bridge.hits).toEqual(really === 3 ? ['pop:3'] : [])
    expect(bridge.state.cart.filter((r) => r.explaining).map((r) => r.cartIndex)).toEqual(really === undefined ? [] : [really])
    expect(t.keep()?.cartIndex).toBe(really === 3 ? 3 : undefined)
  })

  it.each([['在讲 2 号', 2], ['3 号还在讲', 3]] as const)('点了“不接了”以后、页面上其实%s，再点“接上持续讲解”：按钮写的是再弹，也只弹讲解卡，不会把讲解换到 3 号', async (_name, really) => {
    const bridge = createFakeBridge()
    for (const row of bridge.state.cart) row.explaining = row.cartIndex === really
    const t = await resumedAway({ products: [] })
    t.engine.setExecutor(createExecutor({ bridge }))
    t.engine.stopKeepExplain()
    expect(t.engine.explainByOperator(3)).toMatchObject({ ok: true })
    await tick(10_000)
    expect(bridge.hits).toEqual(really === 3 ? ['pop:3'] : [])
    expect(bridge.state.cart.filter((r) => r.explaining).map((r) => r.cartIndex)).toEqual([really])
    expect(t.keep()?.cartIndex).toBe(really === 3 ? 3 : undefined)
  })

  it('点了“现在接上”、软件还在页面上找 3 号，又点“不接了”：这次再弹叫停，不弹、不接', async () => {
    const t = await resumedAway({ intervalSec: 10 })
    let found!: (res: ExecResult) => void
    t.results.push(new Promise((done) => (found = done)))
    t.engine.explainByOperator(3)
    await tick(3000)
    t.engine.stopKeepExplain()
    expect(t.calls[0]!.signal.aborted).toBe(true)
    expect(t.find(t.calls[0]!.record.id)).toMatchObject({ status: 'cancelled', detail: '运营点了停止' })
    found(OK)
    await tick(60_000)
    expect(t.keep()).toBeUndefined()
    expect(t.calls).toHaveLength(1)
    // 只有暂停之前的那一次
    expect(t.logs().filter((l) => l.summary.startsWith('开始持续讲解'))).toHaveLength(1)
  })

  it('“现在接上”还排在 2 号的讲解后面时点“不接了”：只取消再弹，2 号照常讲', async () => {
    const t = await resumedAway()
    let done2!: (res: ExecResult) => void
    t.results.push(new Promise((done) => (done2 = done)))
    t.engine.explainByOperator(2)
    expect(t.engine.explainByOperator(3).message).toContain('已排队')
    t.engine.stopKeepExplain()
    expect(t.calls[0]!.signal.aborted).toBe(false)
    done2(OK)
    await tick(5000)
    expect(t.kinds()).toEqual(['explain'])
    expect(t.keep()).toMatchObject({ cartIndex: 2 })
  })

  it('等着 3 号时出了 3 号的确认卡片，又点“现在接上”：3 号不在讲解、没有点，卡片还在，确认了照常讲', async () => {
    const t = await resumedAway()
    const card = t.engine.submit(voice(3))
    expect(card.status).toBe('pendingConfirm')
    t.results.push({ ok: false, verified: false, skipped: true, detail: '3 号现在不在讲解中，没有点“弹出讲解卡”' })
    t.engine.explainByOperator(3)
    await tick(2000)
    expect(t.find(card.id)?.status).toBe('pendingConfirm')
    t.engine.confirm(card.id)
    await tick(0)
    expect(t.kinds()).toEqual(['explainPop', 'explain'])
  })

  it('正在讲的那个号还没读到这一行时点“现在接上”：说清是列表没读到、怎么办，不说成页面上没有；别的号照旧', async () => {
    const t = await resumedAway()
    t.engine.reportPage({ ...FIRST_ROWS, cartUpdatedAt: Date.now() })
    expect(t.engine.explainByOperator(3)).toEqual({ ok: false, message: '商品列表还没读到 3 号这一行。点操作台的“读全部商品”，读到就自动接上' })
    expect(waiting(t)).toEqual({ reason: 'rowAway', cartIndex: 3 })
    expect(t.engine.explainByOperator(9)).toEqual({ ok: false, message: '页面上没读到 9 号，先在页面上确认一下有没有这个商品' })
    // 不等了就不会自动接，不能这么说
    t.engine.stopKeepExplain()
    expect(t.engine.explainByOperator(3)).toEqual({ ok: false, message: '商品列表还没读到 3 号这一行。点操作台的“读全部商品”，读到再点一次' })
    expect(t.calls).toHaveLength(0)
  })

  it('等着 3 号时点了“不接了”：之后读到别的号早就在讲解，也不接、不弹；运营又点了讲解、之后又换了商品，照常', async () => {
    const t = await resumedAway({ intervalSec: 10 })
    t.engine.stopKeepExplain()
    // 先读到 3 号不在讲解，再读到 1 号在讲解
    t.engine.reportPage({ currentExplain: undefined })
    t.engine.reportPage({ currentExplain: { cartIndex: 1 } })
    await tick(600_000)
    expect(t.keep()).toBeUndefined()
    expect(t.calls).toHaveLength(0)
    t.engine.reportPage({ currentExplain: { cartIndex: 2 } })
    expect(t.keep()).toMatchObject({ cartIndex: 2 })

    const again = await resumedAway()
    again.engine.stopKeepExplain()
    again.engine.noteManualAction('explain')
    again.engine.reportPage({ currentExplain: { cartIndex: 1 } })
    expect(again.keep()).toMatchObject({ cartIndex: 1 })
  })

  it('暂停期间核对不到 3 号时点了停止：恢复后读到别的号在讲解，也不接', async () => {
    const t = setup({ intervalSec: 10 })
    await keeping(t)
    t.engine.takeover('button')
    t.engine.reportPage({ cart: CART, currentExplain: AWAY })
    t.engine.stopKeepExplain()
    t.engine.resume()
    t.engine.reportPage({ currentExplain: { cartIndex: 1 } })
    await tick(60_000)
    expect(t.keep()).toBeUndefined()
    expect(t.calls).toHaveLength(0)
  })

  it('正在续弹 3 号（那一行滚出了屏幕）时点停止：只停 3 号，之后换了商品照常续', async () => {
    const t = setup()
    await keeping(t)
    t.engine.reportPage({ currentExplain: AWAY })
    t.engine.stopKeepExplain()
    t.engine.reportPage({ currentExplain: { cartIndex: 3 } })
    expect(t.keep()).toBeUndefined()
    t.engine.reportPage({ currentExplain: { cartIndex: 1 } })
    expect(t.keep()).toMatchObject({ cartIndex: 1 })
  })

  it('最多等 10 分钟：到点不再等、如实记日志；之后读回来也不自己接', async () => {
    const t = await resumedAway()
    await tick(599_999)
    expect(waiting(t)).toBeDefined()
    await tick(1)
    expect(waiting(t)).toBeUndefined()
    expect(t.logs().at(-1)).toMatchObject({ summary: '恢复后没有接上持续讲解（等了 10 分钟，一直核对不到 3 号）', detail: '要接上，点控制台上的“接上持续讲解”', cartIndex: 3 })
    t.engine.reportPage({ currentExplain: { cartIndex: 3 } })
    await tick(120_000)
    expect(t.keep()).toBeUndefined()
    expect(t.calls).toHaveLength(0)
  })
})

describe('主播说到正在讲解的这个号、却没在续弹：接上持续讲解（RD-0105）', () => {
  /** 3 号正在讲解、持续讲解刚在配置里打开，没人启动它 */
  function idle(over: Over = {}): T {
    const t = setup({ keep: false })
    t.engine.reportPage({ cart: CART, currentExplain: { cartIndex: 3 } })
    t.engine.setConfig(makeConfig(over))
    expect(t.keep()).toBeUndefined()
    return t
  }
  const card = (t: T): ActionRecord | undefined => t.engine.getState().recent[0]

  it('口令说的就是它：不点“讲解”，只把续弹接上，等一个完整间隔再弹', async () => {
    const t = idle({ intervalSec: 10 })
    t.engine.submit(voice(3))
    expect(card(t)).toMatchObject({ status: 'blocked', detail: '3 号正在讲解中，不重复点；已接上持续讲解' })
    expect(t.keep()).toMatchObject({ cartIndex: 3, count: 0, nextPopAt: Date.now() + 10_000 })
    expect(t.logs().some((l) => l.detail === '来源：主播提到了正在讲解的这个商品')).toBe(true)
    await tick(9_999)
    expect(t.calls).toHaveLength(0)
    await tick(1)
    expect(t.kinds()).toEqual(['explainPop'])
  })

  it('已经在续弹：再说几遍也不动原来的计时', async () => {
    const t = setup()
    await keeping(t)
    await tick(20_000)
    t.engine.submit(voice(3))
    expect(t.engine.keepMentioned(3)).toBe(false)
    expect(card(t)?.detail).toBe('3 号正在讲解中，不重复点')
    expect(t.keep()).toMatchObject({ since: T0, nextPopAt: T0 + 60_000 })
  })

  it('不接的情况：运营点过停止、连续 2 次没成功停掉的、核对不到、说的是别的号、拿不准、没开、暂停、下播', async () => {
    const stopped = setup()
    await keeping(stopped)
    stopped.engine.stopKeepExplain()
    stopped.engine.submit(voice(3))
    expect(stopped.keep()).toBeUndefined()
    // 换过商品再讲回来，是新的一次，照常
    stopped.engine.reportPage({ currentExplain: { cartIndex: 1 } })
    stopped.engine.reportPage({ currentExplain: { cartIndex: 3 } })
    expect(stopped.keep()).toMatchObject({ cartIndex: 3 })

    const failed = setup({ intervalSec: 10 })
    await keeping(failed)
    failed.results.push(FAIL, MISMATCH)
    await tick(20_000)
    expect(failed.keep()).toBeUndefined()
    failed.engine.submit(voice(3))
    expect(failed.keep()).toBeUndefined()

    const cases: Array<[number, (t: T) => void]> = [
      [3, (t) => t.engine.reportPage({ currentExplain: { cartIndex: 3, unverifiedSince: 1 } })],
      [2, () => undefined],
      [3, (t) => t.engine.setConfig(makeConfig({ keep: false }))],
      [3, (t) => t.engine.setConfig(makeConfig({ levels: { F2: 'hint' } }))],
      [3, (t) => t.engine.takeover('button')],
      [3, (t) => t.engine.reportPage({ liveStartedAt: undefined })]
    ]
    for (const [n, change] of cases) {
      const t = idle()
      change(t)
      expect(t.engine.keepMentioned(n)).toBe(false)
      expect(t.keep()).toBeUndefined()
    }
    const unsure = idle()
    unsure.engine.submit({ ...voice(3), reason: { type: 'voice', text: '感谢下单 3 号链接', verb: '讲解', cartIndex: 3, uncertain: '在感谢、播报订单' } as ActionRequest['reason'] })
    expect(card(unsure)).toMatchObject({ status: 'blocked', detail: '3 号正在讲解中，不重复点' })
    expect(unsure.keep()).toBeUndefined()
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
