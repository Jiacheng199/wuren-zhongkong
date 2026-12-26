/**
 * 持续讲解：某个商品讲解成功后，按间隔自动点“弹出讲解卡”（CLAUDE.md 已定的第 8 条）。
 * 全部用假时钟。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ActionExecutor, ExecResult } from '@shared/engine'
import { DEFAULT_LIMITS, DEFAULT_VOICE, type ActionRecord, type ActionRequest, type EngineState, type LogEntry, type Product, type SessionConfig } from '@shared/types'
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
  levels?: Partial<EngineState['levels']>
  limits?: Partial<SessionConfig['limits']>
  keepExplain?: SessionConfig['keepExplain'] | null
  overrideManualWhileRunning?: boolean
  products?: Product[]
  resume?: boolean
}

function makeConfig(over: Over = {}): SessionConfig {
  const config: SessionConfig = {
    products: over.products ?? products,
    voice: DEFAULT_VOICE,
    timeline: [],
    levels: { F1: 'confirm', F2: 'confirm', F3: 'confirm', ...over.levels },
    ...(over.overrideManualWhileRunning !== undefined ? { overrideManualWhileRunning: over.overrideManualWhileRunning } : {}),
    limits: { ...DEFAULT_LIMITS, ...over.limits }
  }
  // null 表示配置里根本没有这一项
  if (over.keepExplain !== null) config.keepExplain = over.keepExplain ?? { enabled: true, intervalSec: 60 }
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
  const engine = createEngine({ logStore })
  engine.setConfig(makeConfig(over))
  engine.setExecutor(executor)
  if (over.resume !== false) engine.resume()
  const pops = (): Call[] => calls.filter((c) => c.record.kind === 'explainPop')
  const logs = (): LogEntry[] => logStore.recent(5000).reverse()
  const keep = (): EngineState['keepExplain'] => engine.getState().keepExplain
  const find = (id: string): ActionRecord | undefined => [...engine.getState().pending, ...engine.getState().recent].find((r) => r.id === id)
  return { engine, calls, results, pops, logs, keep, find }
}

const explain = (n: number, level: ActionRequest['level'] = 'confirm'): ActionRequest => ({
  kind: 'explain',
  feature: 'F2',
  level,
  cartIndex: n,
  summary: `切到 ${n} 号`,
  reason: { type: 'voice', text: `讲解${n}号链接`, verb: '讲解', cartIndex: n }
})
const luckyBag = (name = '福袋A'): ActionRequest => ({
  kind: 'grantLuckyBag',
  feature: 'F3',
  level: 'confirm',
  targetName: name,
  summary: `发放${name}`,
  reason: { type: 'timeline', ruleId: 'r1' }
})

const tick = (ms: number): Promise<unknown> => vi.advanceTimersByTimeAsync(ms)

type T = ReturnType<typeof setup>
/** 口令 → 确认 → 执行成功，从而开始持续讲解 n 号 */
async function explainOk(t: T, n: number): Promise<void> {
  const r = t.engine.submit(explain(n))
  expect(r.status).toBe('pendingConfirm')
  t.engine.confirm(r.id)
  await tick(0)
  expect(t.find(r.id)?.status).toBe('succeeded')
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

describe('持续讲解：启动条件', () => {
  it('配置开了、F2 是确认档：讲解确认并执行成功后开始，count=0，下一次在一个间隔之后', async () => {
    const t = setup()
    expect(t.keep()).toBeUndefined()
    const r = t.engine.submit(explain(3))
    expect(t.keep()).toBeUndefined() // 还没确认
    t.engine.confirm(r.id)
    await tick(0)
    expect(t.keep()).toEqual({ cartIndex: 3, productId: 'p3', title: '袜子', since: T0, count: 0, nextPopAt: T0 + 60_000 })
    expect(t.logs().some((l) => l.kind === 'explainPop' && l.summary.includes('开始持续讲解 3 号') && l.cartIndex === 3)).toBe(true)
  })

  it('讲解没成功不启动', async () => {
    const t = setup()
    t.results.push(FAIL)
    const r = t.engine.submit(explain(3))
    t.engine.confirm(r.id)
    await tick(0)
    expect(t.find(r.id)?.status).toBe('failed')
    expect(t.keep()).toBeUndefined()
    await tick(600_000)
    expect(t.pops()).toHaveLength(0)
  })

  it('页面上报当前讲解变成某个商品（运营手动点的讲解）也会开始', async () => {
    const t = setup()
    t.engine.reportPage({ currentExplain: { cartIndex: 2, title: '页面上的标题' }, onlineCount: 10, liveStartedAt: undefined, liveStartSource: undefined })
    expect(t.keep()).toMatchObject({ cartIndex: 2, productId: 'p2', title: '页面上的标题', count: 0, nextPopAt: T0 + 60_000 })
    await tick(60_000)
    expect(t.pops()).toHaveLength(1)
  })

  it('页面重复上报同一个商品不会重新开始', async () => {
    const t = setup()
    t.engine.reportPage({ currentExplain: { cartIndex: 2 } })
    await tick(30_000)
    t.engine.reportPage({ currentExplain: { cartIndex: 2 }, onlineCount: 99 })
    expect(t.keep()).toMatchObject({ since: T0, nextPopAt: T0 + 60_000 })
  })

  it('配置里没开、或者根本没有这一项：不启动', async () => {
    for (const keepExplain of [{ enabled: false, intervalSec: 60 }, null] as const) {
      const t = setup({ keepExplain })
      await explainOk(t, 3)
      t.engine.reportPage({ currentExplain: { cartIndex: 3 } })
      expect(t.keep()).toBeUndefined()
      await tick(600_000)
      expect(t.pops()).toHaveLength(0)
    }
  })

  it('F2 是提示档或关闭：不启动', async () => {
    for (const F2 of ['hint', 'off'] as const) {
      const t = setup({ levels: { F2 } })
      t.engine.submit(explain(3, 'hint'))
      t.engine.reportPage({ currentExplain: { cartIndex: 3 } })
      expect(t.keep()).toBeUndefined()
      await tick(600_000)
      expect(t.calls).toHaveLength(0)
    }
  })

  it('已暂停（启动后还没恢复）时页面上报讲解：不启动；之后恢复也不会自己开始', async () => {
    const t = setup({ resume: false })
    t.engine.reportPage({ currentExplain: { cartIndex: 3 } })
    expect(t.keep()).toBeUndefined()
    t.engine.resume()
    t.engine.reportPage({ currentExplain: { cartIndex: 3 }, onlineCount: 5 })
    expect(t.keep()).toBeUndefined()
    await tick(600_000)
    expect(t.pops()).toHaveLength(0)
  })

  it('导入了商品表但表里没有这个序号：不启动；没导入商品表时照常', async () => {
    const t = setup()
    t.engine.reportPage({ currentExplain: { cartIndex: 9 } })
    expect(t.keep()).toBeUndefined()

    const empty = setup({ products: [] })
    empty.engine.reportPage({ currentExplain: { cartIndex: 9 } })
    expect(empty.keep()).toMatchObject({ cartIndex: 9 })
  })

  it('间隔不得低于 10 秒；间隔不是数字时按 60 秒', async () => {
    const t = setup({ keepExplain: { enabled: true, intervalSec: 3 } })
    await explainOk(t, 3)
    expect(t.keep()?.nextPopAt).toBe(T0 + 10_000)

    const bad = setup({ keepExplain: { enabled: true, intervalSec: Number.NaN } })
    await explainOk(bad, 3)
    expect(bad.keep()?.nextPopAt).toBe(T0 + 60_000)
  })

  it('新建的引擎（启动、崩溃重启）keepExplain 一律为空', () => {
    expect(createEngine().getState().keepExplain).toBeUndefined()
    expect(createEngine({ initialPausedBy: 'crashRecovery' }).getState().keepExplain).toBeUndefined()
  })
})

describe('持续讲解：按时续弹', () => {
  it('到点直接向执行器发 explainPop：不进待确认、不倒数，原因是 keepExplain', async () => {
    const t = setup()
    await explainOk(t, 3)
    await tick(59_999)
    expect(t.pops()).toHaveLength(0)
    await tick(1)
    expect(t.pops()).toHaveLength(1)
    expect(t.engine.getState().pending).toHaveLength(0)
    const first = t.pops()[0]!
    expect(first.at).toBe(T0 + 60_000)
    expect(first.record).toMatchObject({
      kind: 'explainPop',
      feature: 'F2',
      cartIndex: 3,
      productId: 'p3',
      status: 'executing',
      reason: { type: 'keepExplain', cartIndex: 3, round: 1 }
    })
    expect(first.signal.aborted).toBe(false)
    expect(t.keep()).toMatchObject({ count: 1, lastPopAt: T0 + 60_000, nextPopAt: T0 + 120_000 })

    await tick(60_000)
    expect(t.pops()).toHaveLength(2)
    expect(t.pops()[1]!.record.reason).toEqual({ type: 'keepExplain', cartIndex: 3, round: 2 })
    expect(t.keep()).toMatchObject({ count: 2, lastPopAt: T0 + 120_000, nextPopAt: T0 + 180_000, since: T0 })
  })

  it('每次续弹都写操作日志：时间、原因、动作、结果', async () => {
    const t = setup()
    await explainOk(t, 3)
    await tick(120_000)
    const popLogs = t.logs().filter((l) => l.kind === 'explainPop' && l.status !== undefined)
    expect(popLogs.map((l) => [l.at - T0, l.status])).toEqual([
      [60_000, 'executing'],
      [60_000, 'succeeded'],
      [120_000, 'executing'],
      [120_000, 'succeeded']
    ])
    expect(popLogs[0]).toMatchObject({ feature: 'F2', cartIndex: 3, productId: 'p3', reason: { type: 'keepExplain', cartIndex: 3, round: 1 } })
    expect(popLogs[0]!.actionId).toBe(popLogs[1]!.actionId)
    expect(popLogs[2]!.actionId).not.toBe(popLogs[0]!.actionId)
  })

  it('不受 explainDedupeSec 限制：间隔 10 秒就每 10 秒弹一次', async () => {
    const t = setup({ keepExplain: { enabled: true, intervalSec: 10 } })
    await explainOk(t, 3)
    await tick(60_000)
    expect(t.pops().map((c) => c.at - T0)).toEqual([10_000, 20_000, 30_000, 40_000, 50_000, 60_000])
  })

  it('连续 60 次自动续弹只更新状态条，执行中和成功都不挤走最近操作，日志保留每一轮', async () => {
    const t = setup({ keepExplain: { enabled: true, intervalSec: 10 } })
    for (let i = 0; i < 19; i++) t.engine.submit(explain(1, 'hint'))
    await explainOk(t, 3)
    const before = t.engine.getState().recent
    expect(before).toHaveLength(20)
    expect(before[0]).toMatchObject({ kind: 'explain', status: 'succeeded', cartIndex: 3 })
    const changes: string[] = []
    const off = t.engine.subscribe(s => {
      if (s.recent !== before) changes.push(s.recent[0]!.status)
    })
    await tick(600_000)
    off()
    expect(t.pops()).toHaveLength(60)
    expect(t.keep()).toMatchObject({ count: 60, lastPopAt: T0 + 600_000, nextPopAt: T0 + 610_000 })
    expect(t.logs().filter(l => l.reason?.type === 'keepExplain').map(l => l.status)).toEqual(
      Array.from({ length: 60 }, () => ['executing', 'succeeded']).flat()
    )
    expect(changes).toHaveLength(0)
    expect(t.engine.getState().recent).toEqual(before)
  })

  it('自动续弹恢复成功后，先前的人工再弹、被拦和失败仍能逐条看到', async () => {
    const t = setup()
    await explainOk(t, 3)
    t.engine.reportPage({ liveStartedAt: T0, currentExplain: { cartIndex: 3, productId: 'p3' } })
    await tick(2000)
    expect(t.engine.explainByOperator(3).ok).toBe(true)
    await tick(2000)
    expect(t.engine.explainByOperator(3).ok).toBe(true)
    await tick(0)
    t.results.push({ ...FAIL, skipped: true }, FAIL, OK)
    await tick(180_000)
    expect(t.keep()).toMatchObject({ count: 1 })
    expect(t.engine.getState().recent.map(r => [r.kind, r.reason.type, r.status])).toEqual([
      ['explainPop', 'keepExplain', 'failed'],
      ['explainPop', 'keepExplain', 'blocked'],
      ['explainPop', 'manual', 'succeeded'],
      ['explainPop', 'manual', 'succeeded'],
      ['explain', 'voice', 'succeeded']
    ])
  })

  it('同一个商品再讲解成功一次：不重新开始，只把下一次续弹从现在重新算', async () => {
    const t = setup()
    await explainOk(t, 3)
    await tick(70_000) // 60 秒时弹过一次
    expect(t.keep()).toMatchObject({ count: 1 })
    // 页面还没报“正在讲解 3 号”，所以同一个口令能再来一次
    await explainOk(t, 3)
    expect(t.keep()).toMatchObject({ since: T0, count: 1, nextPopAt: T0 + 130_000 })
  })

  it('口令或脚本直接提交 explainPop 会被拦下', async () => {
    const t = setup()
    const r = t.engine.submit({ ...explain(3), kind: 'explainPop' })
    expect(r).toMatchObject({ status: 'blocked', detail: expect.stringContaining('只由持续讲解发起') })
    await tick(60_000)
    expect(t.calls).toHaveLength(0)
  })

  it('没接执行器：续弹记为失败，连续 2 次后停，不崩', async () => {
    const engine = createEngine()
    engine.setConfig(makeConfig())
    engine.resume()
    engine.reportPage({ currentExplain: { cartIndex: 3 } })
    await tick(60_000)
    expect(engine.getState().keepExplain).toBeDefined()
    await tick(60_000)
    expect(engine.getState().keepExplain).toBeUndefined()
    expect(engine.getState().alerts[0]).toMatchObject({ code: 'pageActionFailed', feature: 'F2' })
  })
})

describe('持续讲解：顺延，不丢', () => {
  it('关闭接管覆盖手动操作时，运营刚手动点过讲解类按钮：manualPrioritySec 内不点，过了再点', async () => {
    const t = setup({ overrideManualWhileRunning: false })
    await explainOk(t, 3)
    await tick(55_000)
    t.engine.noteManualAction('explain')
    await tick(5000) // 原定的 60 秒
    expect(t.pops()).toHaveLength(0)
    expect(t.keep()).toMatchObject({ count: 0, nextPopAt: T0 + 65_000 })
    await tick(4999)
    expect(t.pops()).toHaveLength(0)
    await tick(1)
    expect(t.pops().map((c) => c.at - T0)).toEqual([65_000])
    // 之后还是按间隔走
    expect(t.keep()?.nextPopAt).toBe(T0 + 125_000)
  })

  it('RD-0081：默认开启接管覆盖手动操作时，运营手动点讲解后 1 秒内持续讲解续弹照常按点触发不被延后 10 秒', async () => {
    const t = setup()
    await explainOk(t, 3)
    await tick(59_000)
    t.engine.noteManualAction('explain')
    expect(t.logs().some((l) => l.kind === 'explain' && l.summary === '运营在页面上手动操作')).toBe(true)
    await tick(1000) // 原定的 60 秒
    expect(t.pops().map((c) => c.at - T0)).toEqual([60_000])
    expect(t.keep()).toMatchObject({ count: 1, nextPopAt: T0 + 120_000 })

    // 一键接管后立刻停止续弹
    t.engine.takeover('button')
    expect(t.keep()).toBeUndefined()
    await tick(600_000)
    expect(t.pops()).toHaveLength(1)
  })

  it('运营手动点的是别的按钮（福袋）：不影响续弹', async () => {
    const t = setup()
    await explainOk(t, 3)
    await tick(55_000)
    t.engine.noteManualAction('grantLuckyBag')
    await tick(5000)
    expect(t.pops()).toHaveLength(1)
  })

  it('刚点过别的按钮：隔够 minClickIntervalMs 再点', async () => {
    const t = setup()
    await explainOk(t, 3)
    await tick(59_500)
    const bag = t.engine.submit(luckyBag())
    t.engine.confirm(bag.id) // 59.5 秒时点了一次页面
    await tick(500)
    expect(t.pops()).toHaveLength(0)
    await tick(499)
    expect(t.pops()).toHaveLength(0)
    await tick(1)
    expect(t.pops().map((c) => c.at - T0)).toEqual([60_500])
    const all = t.calls.map((c) => c.at)
    for (let i = 1; i < all.length; i++) expect(all[i]! - all[i - 1]!).toBeGreaterThanOrEqual(1000)
  })

  it('执行器正忙：等它做完、再隔够间隔才点', async () => {
    const t = setup()
    await explainOk(t, 3)
    await tick(59_000)
    let finish: (r: ExecResult) => void = () => {}
    t.results.push(new Promise<ExecResult>((resolve) => (finish = resolve)))
    const bag = t.engine.submit(luckyBag())
    t.engine.confirm(bag.id) // 59 秒开始，一直没做完
    await tick(4000) // 63 秒
    expect(t.pops()).toHaveLength(0)
    expect(t.keep()).toMatchObject({ cartIndex: 3, count: 0 })
    finish(OK)
    await tick(999)
    expect(t.pops()).toHaveLength(0)
    await tick(1)
    expect(t.pops().map((c) => c.at - T0)).toEqual([64_000])
  })

  it('确认过的动作排在续弹前面，续弹随后补上', async () => {
    const t = setup()
    await explainOk(t, 3)
    await tick(59_900)
    const a = t.engine.submit(luckyBag('福袋A'))
    const b = t.engine.submit(luckyBag('福袋B'))
    t.engine.confirm(a.id)
    t.engine.confirm(b.id)
    await tick(5000)
    expect(t.calls.slice(1).map((c) => [c.record.kind, c.at - T0])).toEqual([
      ['grantLuckyBag', 59_900],
      ['grantLuckyBag', 60_900],
      ['explainPop', 61_900]
    ])
  })
})

describe('持续讲解：回读', () => {
  it('连续 2 次没成功：停掉并告警，之后不再点', async () => {
    const t = setup()
    await explainOk(t, 3)
    t.results.push(FAIL, FAIL)
    await tick(60_000)
    expect(t.pops()).toHaveLength(1)
    expect(t.keep()).toMatchObject({ cartIndex: 3, count: 0, nextPopAt: T0 + 120_000 })
    expect(t.engine.getState().alerts).toHaveLength(0)

    await tick(60_000)
    expect(t.pops()).toHaveLength(2)
    expect(t.keep()).toBeUndefined()
    expect(t.engine.getState().alerts[0]).toMatchObject({ code: 'pageActionFailed', feature: 'F2', message: expect.stringContaining('持续讲解已停') })
    expect(t.find(t.pops()[1]!.record.id)).toMatchObject({ status: 'failed' })
    expect(t.logs().some((l) => l.kind === 'explainPop' && l.summary.includes('停止持续讲解 3 号') && l.summary.includes('连续 2 次'))).toBe(true)

    await tick(600_000)
    expect(t.pops()).toHaveLength(2)
    // 讲解本身没有被停用：重新讲解一次就能再开始
    await explainOk(t, 3)
    expect(t.keep()).toMatchObject({ cartIndex: 3, count: 0 })
  })

  it('点了但回读对不上，连续 2 次：告警码是 verifyMismatch', async () => {
    const t = setup()
    await explainOk(t, 3)
    t.results.push(MISMATCH, MISMATCH)
    await tick(120_000)
    expect(t.keep()).toBeUndefined()
    expect(t.engine.getState().alerts[0]).toMatchObject({ code: 'verifyMismatch', feature: 'F2' })
  })

  it('成功一次就清零连续失败数：失败、成功、失败不会停', async () => {
    const t = setup()
    await explainOk(t, 3)
    t.results.push(FAIL, OK, FAIL)
    await tick(180_000)
    expect(t.pops()).toHaveLength(3)
    expect(t.keep()).toMatchObject({ cartIndex: 3, count: 1 })
    expect(t.engine.getState().alerts).toHaveLength(0)
    t.results.push(FAIL)
    await tick(60_000)
    expect(t.keep()).toBeUndefined()
  })

  it('执行器迟迟不返回算一次失败', async () => {
    const t = setup()
    await explainOk(t, 3)
    t.results.push(new Promise<ExecResult>(() => {}))
    await tick(60_000)
    expect(t.pops()).toHaveLength(1)
    await tick(15_000)
    expect(t.pops()[0]!.signal.aborted).toBe(true)
    expect(t.keep()).toMatchObject({ cartIndex: 3, count: 0, nextPopAt: T0 + 75_000 + 60_000 })
  })
})

describe('持续讲解：停止条件', () => {
  /** 停了之后 10 分钟内一次续弹都没有 */
  async function expectStopped(t: T, popsBefore = 0): Promise<void> {
    expect(t.keep()).toBeUndefined()
    await tick(600_000)
    expect(t.pops()).toHaveLength(popsBefore)
  }

  it('换品（新商品讲解成功）：改为持续新商品，次数从 0 开始', async () => {
    const t = setup()
    await explainOk(t, 3)
    await tick(60_000)
    expect(t.keep()).toMatchObject({ cartIndex: 3, count: 1 })
    await tick(10_000)
    await explainOk(t, 2)
    expect(t.keep()).toEqual({ cartIndex: 2, productId: 'p2', title: '小白鞋', since: T0 + 70_000, count: 0, nextPopAt: T0 + 130_000 })
    await tick(60_000)
    const last = t.pops().at(-1)!
    expect(last.record).toMatchObject({ cartIndex: 2, reason: { type: 'keepExplain', cartIndex: 2, round: 1 } })
    expect(t.pops().filter((c) => c.record.cartIndex === 3)).toHaveLength(1)
  })

  it('换品（页面上报当前讲解变成别的商品）：改为持续新商品', async () => {
    const t = setup()
    t.engine.reportPage({ currentExplain: { cartIndex: 3 } })
    await tick(20_000)
    t.engine.reportPage({ currentExplain: { cartIndex: 1 } })
    expect(t.keep()).toMatchObject({ cartIndex: 1, since: T0 + 20_000, count: 0, nextPopAt: T0 + 80_000 })
    await tick(60_000)
    expect(t.pops().map((c) => c.record.cartIndex)).toEqual([1])
  })

  it('页面上换到了商品表里没有的序号：停', async () => {
    const t = setup()
    t.engine.reportPage({ currentExplain: { cartIndex: 3 } })
    t.engine.reportPage({ currentExplain: { cartIndex: 9 } })
    await expectStopped(t)
  })

  it('页面上报不再讲解（运营手动取消了讲解）：停', async () => {
    const t = setup()
    await explainOk(t, 3)
    t.engine.reportPage({ currentExplain: { cartIndex: 3 }, onlineCount: 1, liveStartedAt: T0, liveStartSource: 'page' })
    expect(t.keep()).toMatchObject({ cartIndex: 3 })
    t.engine.reportPage({ currentExplain: undefined, onlineCount: 1, liveStartedAt: T0, liveStartSource: 'page' })
    await expectStopped(t)
    expect(t.logs().some((l) => l.summary.includes('停止持续讲解 3 号') && l.summary.includes('不在讲解'))).toBe(true)
  })

  it('页面一直没报过“正在讲解”时，再报一次“没有在讲解”不算取消', async () => {
    const t = setup()
    await explainOk(t, 3)
    // 讲解成功后页面的下一份快照还没跟上，报的还是老样子
    t.engine.reportPage({ currentExplain: undefined, onlineCount: 20, liveStartedAt: undefined, liveStartSource: undefined })
    expect(t.keep()).toMatchObject({ cartIndex: 3 })
    await tick(60_000)
    expect(t.pops()).toHaveLength(1)
  })

  it('下播（liveStartedAt 变成 undefined）：停', async () => {
    const t = setup()
    t.engine.reportPage({ liveStartedAt: T0 - 600_000, liveStartSource: 'page', currentExplain: { cartIndex: 3 } })
    expect(t.keep()).toMatchObject({ cartIndex: 3 })
    // 只是校正开播时间不算下播
    t.engine.reportPage({ liveStartedAt: T0 - 900_000, liveStartSource: 'manual', currentExplain: { cartIndex: 3 } })
    expect(t.keep()).toMatchObject({ cartIndex: 3 })
    t.engine.reportPage({ liveStartedAt: undefined, liveStartSource: undefined, currentExplain: { cartIndex: 3 } })
    await expectStopped(t)
  })

  it('运营点“停止”（stopKeepExplain）：停；页面还在讲解也不会自己再开始', async () => {
    const t = setup()
    t.engine.reportPage({ currentExplain: { cartIndex: 3 } })
    await tick(60_000)
    expect(t.pops()).toHaveLength(1)
    t.engine.stopKeepExplain()
    t.engine.reportPage({ currentExplain: { cartIndex: 3 }, onlineCount: 7 })
    await expectStopped(t, 1)
    expect(t.logs().some((l) => l.summary.includes('运营点了停止') && l.detail === '共续弹 1 次')).toBe(true)
    // 没有在持续讲解时再点停止：什么都不发生
    const n = t.logs().length
    t.engine.stopKeepExplain()
    expect(t.logs()).toHaveLength(n)
  })

  it('配置改成关闭：停', async () => {
    const t = setup()
    await explainOk(t, 3)
    t.engine.setConfig(makeConfig({ keepExplain: { enabled: false, intervalSec: 60 } }))
    await expectStopped(t)
  })

  it('配置里删掉这一项：停', async () => {
    const t = setup()
    await explainOk(t, 3)
    t.engine.setConfig(makeConfig({ keepExplain: null }))
    await expectStopped(t)
  })

  it('F2 档位变成提示或关闭：停', async () => {
    for (const F2 of ['hint', 'off'] as const) {
      const t = setup()
      await explainOk(t, 3)
      t.engine.setConfig(makeConfig({ levels: { F2 } }))
      await expectStopped(t)
    }
  })

  it('商品表里删掉了这个商品：停', async () => {
    const t = setup()
    await explainOk(t, 3)
    t.engine.setConfig(makeConfig({ products: products.slice(0, 2) }))
    await expectStopped(t)
  })

  it('配置没变化（重复下发）不影响；改了间隔按新间隔重新排', async () => {
    const t = setup()
    await explainOk(t, 3)
    t.engine.setConfig(makeConfig())
    expect(t.keep()).toMatchObject({ since: T0, nextPopAt: T0 + 60_000 })
    await tick(20_000)
    t.engine.setConfig(makeConfig({ keepExplain: { enabled: true, intervalSec: 30 } }))
    expect(t.keep()?.nextPopAt).toBe(T0 + 30_000)
    await tick(10_000)
    expect(t.pops().map((c) => c.at - T0)).toEqual([30_000])
    expect(t.keep()?.nextPopAt).toBe(T0 + 60_000)
  })

  it('停的时候正好有一次续弹在执行：叫停（AbortSignal），晚到的结果不算数', async () => {
    const t = setup()
    await explainOk(t, 3)
    let finish: (r: ExecResult) => void = () => {}
    t.results.push(new Promise<ExecResult>((resolve) => (finish = resolve)))
    await tick(60_000)
    const pop = t.pops()[0]!
    expect(pop.signal.aborted).toBe(false)
    t.engine.stopKeepExplain()
    expect(pop.signal.aborted).toBe(true)
    expect(t.find(pop.record.id)).toMatchObject({ status: 'cancelled' })
    finish(OK)
    await expectStopped(t, 1)
    expect(t.find(pop.record.id)).toMatchObject({ status: 'cancelled' })
  })
})

describe('持续讲解：一键接管', () => {
  it('接管时立刻停，之后 1 秒内以及更久都没有任何续弹', async () => {
    const t = setup({ keepExplain: { enabled: true, intervalSec: 10 } })
    await explainOk(t, 3)
    await tick(9_900) // 再过 0.1 秒就该弹了
    t.engine.takeover('hotkey')
    expect(t.keep()).toBeUndefined()
    expect(t.engine.getState().mode).toBe('paused')
    await tick(1000)
    expect(t.pops()).toHaveLength(0)
    await tick(600_000)
    expect(t.calls).toHaveLength(1) // 只有最开始那一次讲解
    expect(t.logs().some((l) => l.summary.includes('停止持续讲解 3 号') && l.summary.includes('一键接管'))).toBe(true)
  })

  it('接管时正在执行的续弹被叫停并取消', async () => {
    const t = setup()
    await explainOk(t, 3)
    t.results.push(new Promise<ExecResult>(() => {}))
    await tick(60_000)
    const pop = t.pops()[0]!
    t.engine.takeover('button')
    expect(pop.signal.aborted).toBe(true)
    expect(t.find(pop.record.id)?.status).toBe('cancelled')
    await tick(600_000)
    expect(t.pops()).toHaveLength(1)
    expect(t.engine.getState().alerts).toHaveLength(0)
  })

  it('顺延中的续弹（等人工优先过去）也不会在接管后补上', async () => {
    const t = setup({ overrideManualWhileRunning: false })
    await explainOk(t, 3)
    await tick(58_000)
    t.engine.noteManualAction('explain')
    await tick(2000)
    expect(t.keep()?.nextPopAt).toBe(T0 + 68_000)
    t.engine.takeover('voice')
    await tick(600_000)
    expect(t.pops()).toHaveLength(0)
  })

  it('恢复后自动接上：页面上同一个商品还在讲解，等一个完整间隔再弹（细节见 repop.test.ts）', async () => {
    const t = setup()
    t.engine.reportPage({ liveStartedAt: T0 - 600_000 })
    await explainOk(t, 3)
    t.engine.reportPage({ currentExplain: { cartIndex: 3 } })
    await tick(60_000)
    expect(t.pops()).toHaveLength(1)
    t.engine.takeover('hotkey')
    await tick(30_000)
    t.engine.resume()
    const at = Date.now()
    expect(t.keep()).toMatchObject({ cartIndex: 3, count: 0, since: at, nextPopAt: at + 60_000 })
    await tick(59_999)
    expect(t.pops()).toHaveLength(1)
    await tick(1)
    expect(t.pops()).toHaveLength(2)
  })

  it('暂停期间页面上换了品：恢复后续新的那个', async () => {
    const t = setup()
    t.engine.reportPage({ liveStartedAt: T0 - 600_000 })
    await explainOk(t, 3)
    t.engine.takeover('hotkey')
    t.engine.reportPage({ currentExplain: { cartIndex: 2 } })
    expect(t.keep()).toBeUndefined()
    t.engine.resume()
    expect(t.keep()).toMatchObject({ cartIndex: 2, count: 0 })
    await tick(60_000)
    expect(t.pops().map((c) => c.record.cartIndex)).toEqual([2])
  })

  it('没在直播（页面上没读到开播时间）：恢复后不接', async () => {
    const t = setup()
    await explainOk(t, 3)
    t.engine.reportPage({ currentExplain: { cartIndex: 3 } })
    t.engine.takeover('hotkey')
    t.engine.resume()
    expect(t.keep()).toBeUndefined()
    await tick(600_000)
    expect(t.pops()).toHaveLength(0)
  })
})

describe('持续讲解：运营明确要求继续（startKeepExplain）', () => {
  it('恢复后对正在讲解的商品重新开始；没有在讲解、已暂停、没开时不启动', async () => {
    const t = setup()
    expect(t.engine.startKeepExplain()).toBe(false) // 页面上没有在讲解
    t.engine.reportPage({ currentExplain: { cartIndex: 3 } })
    t.engine.takeover('hotkey')
    expect(t.engine.startKeepExplain()).toBe(false) // 已暂停
    t.engine.resume()
    expect(t.keep()).toBeUndefined()
    expect(t.engine.startKeepExplain()).toBe(true)
    expect(t.keep()).toMatchObject({ cartIndex: 3, count: 0, nextPopAt: Date.now() + 60_000 })
    await tick(60_000)
    expect(t.pops()).toHaveLength(1)

    const off = setup({ keepExplain: { enabled: false, intervalSec: 60 } })
    off.engine.reportPage({ currentExplain: { cartIndex: 3 } })
    expect(off.engine.startKeepExplain()).toBe(false)
  })
})

describe('持续讲解：和页面适配层对接（skipped、unverifiedSince）', () => {
  const SKIP: ExecResult = { ok: false, verified: false, skipped: true, detail: '运营刚动过页面' }

  it('执行器让着运营跳过（skipped）：不算成功，也不计入连续失败，下一个间隔再试，日志里记下来', async () => {
    const t = setup()
    await explainOk(t, 3)
    t.results.push(SKIP, SKIP, SKIP)
    await tick(180_000)
    expect(t.pops().map((c) => c.at - T0)).toEqual([60_000, 120_000, 180_000])
    expect(t.keep()).toMatchObject({ cartIndex: 3, count: 0, nextPopAt: T0 + 240_000 })
    expect(t.keep()?.lastPopAt).toBeUndefined()
    expect(t.engine.getState().alerts).toHaveLength(0)
    expect(t.find(t.pops()[2]!.record.id)).toMatchObject({ status: 'blocked', detail: expect.stringContaining('这次没有续弹：运营刚动过页面') })
    const skips = t.logs().filter((l) => l.kind === 'explainPop' && l.status === 'blocked')
    expect(skips).toHaveLength(3)
    expect(skips[0]).toMatchObject({ cartIndex: 3, detail: expect.stringContaining('这次没有续弹：运营刚动过页面'), reason: { type: 'keepExplain', round: 1 } })
    // “最近操作”里跳过的续弹也只留最新一条
    expect(t.engine.getState().recent.filter((r) => r.kind === 'explainPop')).toHaveLength(1)
    // 之后照常
    await tick(60_000)
    expect(t.keep()).toMatchObject({ count: 1 })
  })

  it('skipped 夹在两次失败中间：不清零也不加数，第二次失败照样停', async () => {
    const t = setup()
    await explainOk(t, 3)
    t.results.push(FAIL, SKIP, FAIL)
    await tick(120_000)
    expect(t.keep()).toMatchObject({ cartIndex: 3 })
    await tick(60_000)
    expect(t.keep()).toBeUndefined()
    expect(t.engine.getState().alerts[0]).toMatchObject({ code: 'pageActionFailed', feature: 'F2' })
  })

  it('讲解行滚出屏幕（出现 unverifiedSince）又滚回来（消失）：不算换品，不算取消，持续讲解照常', async () => {
    const t = setup()
    t.engine.reportPage({ currentExplain: { cartIndex: 3 } })
    await tick(20_000)
    t.engine.reportPage({ currentExplain: { cartIndex: 3, unverifiedSince: Date.now() } })
    expect(t.keep()).toMatchObject({ cartIndex: 3, since: T0, count: 0, nextPopAt: T0 + 60_000 })
    await tick(40_000)
    expect(t.pops()).toHaveLength(1)
    t.engine.reportPage({ currentExplain: { cartIndex: 3 } })
    expect(t.keep()).toMatchObject({ cartIndex: 3, since: T0, count: 1, nextPopAt: T0 + 120_000 })
    await tick(60_000)
    expect(t.pops()).toHaveLength(2)
    expect(t.logs().filter((l) => l.summary.includes('停止持续讲解') || l.summary.includes('开始持续讲解'))).toHaveLength(1)
  })

  it('停止之后，unverifiedSince 出现或消失不会让持续讲解自己再开始', async () => {
    const t = setup()
    t.engine.reportPage({ currentExplain: { cartIndex: 3 } })
    t.engine.stopKeepExplain()
    t.engine.reportPage({ currentExplain: { cartIndex: 3, unverifiedSince: Date.now() } })
    t.engine.reportPage({ currentExplain: { cartIndex: 3 } })
    expect(t.keep()).toBeUndefined()
    await tick(600_000)
    expect(t.pops()).toHaveLength(0)
  })

  it('没核对过的值不拿来启动；核对过的换品照常', async () => {
    const t = setup()
    t.engine.reportPage({ currentExplain: { cartIndex: 3, unverifiedSince: Date.now() } })
    expect(t.keep()).toBeUndefined()
    t.engine.reportPage({ currentExplain: { cartIndex: 2 } })
    expect(t.keep()).toMatchObject({ cartIndex: 2 })
    // 滚出屏幕后页面真的不在讲解了：照常停
    t.engine.reportPage({ currentExplain: { cartIndex: 2, unverifiedSince: Date.now() } })
    t.engine.reportPage({ currentExplain: undefined })
    expect(t.keep()).toBeUndefined()
  })
})
