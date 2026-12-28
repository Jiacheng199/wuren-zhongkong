import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ActionExecutor, ExecResult } from '@shared/engine'
import { DEFAULT_LIMITS, DEFAULT_VOICE, type ActionRecord, type ActionRequest, type EngineState, type Product, type SessionConfig } from '@shared/types'
import { createMemoryLogStore, type StoredLogEntry } from '../store'
import { COUNTDOWN_MS, createEngine, type EngineOptions } from './index'

const OK: ExecResult = { ok: true, verified: true }

const products: Product[] = [
  { id: 'p1', cartIndex: 1, title: '保温杯', aliases: [], price: 100, priceMin: 40, priceMax: 120 },
  { id: 'p2', cartIndex: 2, title: '小白鞋', aliases: [], price: 199, priceMin: 99, priceMax: 199 },
  { id: 'p3', cartIndex: 3, title: '袜子', aliases: [], price: 20 }
]

function makeConfig(
  over: { levels?: Partial<EngineState['levels']>; limits?: Partial<SessionConfig['limits']>; overrideManualWhileRunning?: boolean } = {}
): SessionConfig {
  return {
    products,
    voice: DEFAULT_VOICE,
    timeline: [],
    levels: { F1: 'confirm', F2: 'confirm', F3: 'confirm', ...over.levels },
    ...(over.overrideManualWhileRunning !== undefined ? { overrideManualWhileRunning: over.overrideManualWhileRunning } : {}),
    limits: { ...DEFAULT_LIMITS, ...over.limits }
  }
}

interface Call {
  record: ActionRecord
  signal: AbortSignal
  at: number
}

function setup(over: Parameters<typeof makeConfig>[0] & Pick<EngineOptions, 'allowAuto' | 'execTimeoutMs'> & { resume?: boolean } = {}) {
  const logStore = createMemoryLogStore()
  const calls: Call[] = []
  /** 每次调用执行器时取下一个结果；用完了就一直成功 */
  const results: Array<ExecResult | Promise<ExecResult>> = []
  const executor: ActionExecutor = {
    execute: (record, signal) => {
      calls.push({ record, signal, at: Date.now() })
      return Promise.resolve(results.shift() ?? OK)
    }
  }
  const engine = createEngine({ logStore, allowAuto: over.allowAuto, execTimeoutMs: over.execTimeoutMs })
  engine.setConfig(makeConfig(over))
  engine.setExecutor(executor)
  if (over.resume !== false) engine.resume()
  const logs = (): StoredLogEntry[] => logStore.recent(1000).reverse()
  const find = (id: string): ActionRecord | undefined => [...engine.getState().pending, ...engine.getState().recent].find((r) => r.id === id)
  return { engine, calls, results, logs, find }
}

const voice = (n: number): ActionRequest['reason'] => ({ type: 'voice', text: `讲解${n}号链接`, verb: '讲解', cartIndex: n })
const timeline = (ruleId = 'r1'): ActionRequest['reason'] => ({ type: 'timeline', ruleId, ruleName: '脚本' })

const explain = (n: number, level: ActionRequest['level'] = 'confirm'): ActionRequest => ({
  kind: 'explain',
  feature: 'F2',
  level,
  cartIndex: n,
  summary: `切到 ${n} 号`,
  reason: voice(n)
})
const luckyBag = (name = '福袋A', level: ActionRequest['level'] = 'confirm'): ActionRequest => ({
  kind: 'grantLuckyBag',
  feature: 'F3',
  level,
  targetName: name,
  summary: `发放${name}`,
  reason: timeline()
})
const flash = (productId: string, toPrice: number, level: ActionRequest['level'] = 'confirm'): ActionRequest => ({
  kind: 'flashStart',
  feature: 'F1',
  level,
  productId,
  toPrice,
  summary: `${productId} 改价到 ${toPrice}`,
  reason: timeline('flash')
})

const tick = (ms: number): Promise<unknown> => vi.advanceTimersByTimeAsync(ms)

beforeEach(() => {
  vi.useFakeTimers()
  vi.setSystemTime(new Date(2026, 11, 13, 20, 0, 0))
})
afterEach(() => {
  vi.useRealTimers()
})

describe('启动、暂停、恢复', () => {
  it('启动时是已暂停，必须手动恢复', () => {
    const engine = createEngine()
    expect(engine.getState()).toMatchObject({ mode: 'paused', pausedBy: 'startup' })
    engine.resume()
    expect(engine.getState().mode).toBe('running')
    expect(engine.getState().pausedBy).toBeUndefined()
  })

  it('暂停时提交的动作被拦下，不调用执行器', async () => {
    const { engine, calls } = setup({ resume: false })
    const record = engine.submit(explain(3))
    expect(record).toMatchObject({ status: 'blocked', detail: expect.stringContaining('已暂停') })
    await tick(60_000)
    expect(calls).toHaveLength(0)
    expect(engine.getState().recent[0]).toMatchObject({ id: record.id, status: 'blocked' })
  })

  it('状态变化会通知订阅者，取消订阅后不再通知', () => {
    const { engine } = setup()
    const modes: string[] = []
    const off = engine.subscribe((s) => modes.push(s.mode))
    engine.takeover('hotkey')
    expect(engine.getState()).toMatchObject({ mode: 'paused', pausedBy: 'hotkey' })
    expect(modes).toContain('paused')
    off()
    const n = modes.length
    engine.resume()
    expect(modes).toHaveLength(n)
  })
})

describe('档位', () => {
  it('提示档：只记一条“已提示”，不调用执行器', async () => {
    const { engine, calls, logs } = setup({ levels: { F2: 'hint' } })
    const record = engine.submit(explain(3, 'hint'))
    expect(record.status).toBe('hinted')
    await tick(60_000)
    expect(calls).toHaveLength(0)
    expect(engine.getState().pending).toHaveLength(0)
    expect(logs().filter((l) => l.actionId === record.id).map((l) => l.status)).toEqual(['hinted'])
  })

  it('功能档位比请求的档位低时，按低的来', () => {
    const { engine } = setup({ levels: { F2: 'hint' } })
    expect(engine.submit(explain(3, 'confirm')).status).toBe('hinted')
  })

  it('确认档：进入待确认，确认后才执行，回读成功记为成功', async () => {
    const { engine, calls, find } = setup()
    const record = engine.submit(explain(3))
    expect(record.status).toBe('pendingConfirm')
    expect(record.deadlineAt).toBe(Date.now() + 10_000)
    expect(engine.getState().pending.map((p) => p.id)).toEqual([record.id])
    await tick(5000)
    expect(calls).toHaveLength(0)

    engine.confirm(record.id)
    await tick(0)
    expect(calls).toHaveLength(1)
    expect(calls[0]!.record.id).toBe(record.id)
    expect(engine.getState().pending).toHaveLength(0)
    expect(find(record.id)).toMatchObject({ status: 'succeeded' })
  })

  it('确认档：confirmExpireSec 秒没人处理就作废，之后再点确认也不执行', async () => {
    const { engine, calls, find } = setup()
    const record = engine.submit(explain(3))
    await tick(9999)
    expect(find(record.id)?.status).toBe('pendingConfirm')
    await tick(1)
    expect(find(record.id)).toMatchObject({ status: 'expired' })
    expect(engine.getState().pending).toHaveLength(0)
    engine.confirm(record.id)
    await tick(60_000)
    expect(calls).toHaveLength(0)
  })

  it('确认档：运营取消后不执行', async () => {
    const { engine, calls, find } = setup()
    const record = engine.submit(explain(3))
    engine.cancel(record.id)
    expect(find(record.id)).toMatchObject({ status: 'cancelled', detail: '运营取消' })
    engine.confirm(record.id)
    await tick(60_000)
    expect(calls).toHaveLength(0)
  })

  it('自动档：倒数 3 秒，到点执行', async () => {
    const { engine, calls, find } = setup({ allowAuto: true, levels: { F3: 'auto' } })
    const record = engine.submit(luckyBag('福袋A', 'auto'))
    expect(record).toMatchObject({ status: 'countdown', deadlineAt: Date.now() + COUNTDOWN_MS })
    await tick(2999)
    expect(calls).toHaveLength(0)
    await tick(1)
    expect(calls).toHaveLength(1)
    expect(find(record.id)?.status).toBe('succeeded')
  })

  it('自动档：倒数中可以取消', async () => {
    const { engine, calls, find } = setup({ allowAuto: true, levels: { F3: 'auto' } })
    const record = engine.submit(luckyBag('福袋A', 'auto'))
    await tick(1500)
    engine.cancel(record.id)
    await tick(60_000)
    expect(calls).toHaveLength(0)
    expect(find(record.id)?.status).toBe('cancelled')
  })

  it('自动档默认不开：配置和请求都写了 auto 也降成人工确认', async () => {
    const { engine, calls } = setup({ levels: { F3: 'auto' } })
    expect(engine.getState().levels.F3).toBe('confirm')
    const record = engine.submit(luckyBag('福袋A', 'auto'))
    expect(record.status).toBe('pendingConfirm')
    await tick(60_000)
    expect(calls).toHaveLength(0)
  })

  it('自动档的讲解：商品表里没有这个序号时不自己执行，出卡片等确认', async () => {
    const { engine, calls } = setup({ allowAuto: true, levels: { F2: 'auto' } })
    engine.setConfig({ ...makeConfig({ levels: { F2: 'auto' } }), products: [] })
    const record = engine.submit(explain(7, 'auto'))
    expect(record).toMatchObject({ status: 'pendingConfirm', level: 'confirm', detail: expect.stringContaining('等确认') })
    await tick(COUNTDOWN_MS + 2000)
    expect(calls).toHaveLength(0)
  })

  it('自动档的讲解：商品表里有这个序号，倒数 3 秒后执行', async () => {
    const { engine, calls } = setup({ allowAuto: true, levels: { F2: 'auto' } })
    const record = engine.submit(explain(3, 'auto'))
    expect(record.status).toBe('countdown')
    await tick(COUNTDOWN_MS + 2000)
    expect(calls).toHaveLength(1)
  })

  it('自动档倒数几秒可以配：1 秒就 1 秒后执行', async () => {
    const { engine, calls } = setup({ allowAuto: true, levels: { F2: 'auto' }, limits: { autoCountdownSec: 1 } })
    const record = engine.submit(explain(3, 'auto'))
    expect(record).toMatchObject({ status: 'countdown', deadlineAt: record.createdAt + 1000 })
    await tick(900)
    expect(calls).toHaveLength(0)
    await tick(200)
    expect(calls).toHaveLength(1)
  })

  it('自动档倒数配成 0 秒：不倒数，直接执行；暂停时照样不执行', async () => {
    const { engine, calls } = setup({ allowAuto: true, levels: { F2: 'auto' }, limits: { autoCountdownSec: 0 } })
    const record = engine.submit(explain(3, 'auto'))
    expect(record.status).toBe('executing')
    await tick(50)
    expect(calls).toHaveLength(1)
    engine.takeover('button')
    expect(engine.submit(explain(2, 'auto')).status).toBe('blocked')
    await tick(5000)
    expect(calls).toHaveLength(1)
  })

  it('倒数秒数的设置不管福袋和券：配成 0 秒也固定倒数 3 秒', async () => {
    const { engine, calls } = setup({ allowAuto: true, levels: { F3: 'auto' }, limits: { autoCountdownSec: 0 } })
    const record = engine.submit(luckyBag('福袋A', 'auto'))
    expect(record).toMatchObject({ status: 'countdown', deadlineAt: record.createdAt + COUNTDOWN_MS })
    await tick(2900)
    expect(calls).toHaveLength(0)
    await tick(200)
    expect(calls).toHaveLength(1)
  })

  it('功能档位是 off 时拦下', () => {
    const { engine } = setup({ levels: { F2: 'off' } })
    expect(engine.submit(explain(3))).toMatchObject({ status: 'blocked', detail: expect.stringContaining('已关闭') })
  })

  it('提词屏提醒不碰页面：只记一条', async () => {
    const { engine, calls } = setup()
    const record = engine.submit({ kind: 'prompterNotice', feature: 'F4', level: 'auto', summary: '提醒大家点关注', reason: timeline() })
    expect(record.status).toBe('hinted')
    await tick(10_000)
    expect(calls).toHaveLength(0)
  })
})

describe('一键接管', () => {
  it('取消全部待确认和倒数，之后执行器不再被调用', async () => {
    const { engine, calls, find } = setup({ allowAuto: true, levels: { F3: 'auto' } })
    const pending = engine.submit(explain(3))
    const counting = engine.submit(luckyBag('福袋A', 'auto'))
    await tick(1000)

    engine.takeover('hotkey')
    expect(engine.getState()).toMatchObject({ mode: 'paused', pausedBy: 'hotkey', pending: [] })
    expect(find(pending.id)).toMatchObject({ status: 'cancelled', detail: expect.stringContaining('一键接管') })
    expect(find(counting.id)?.status).toBe('cancelled')

    engine.confirm(pending.id)
    await tick(60_000)
    expect(calls).toHaveLength(0)
  })

  it('中止正在执行的动作（AbortSignal），排队的不再执行，晚到的结果不算数', async () => {
    const { engine, calls, results, find } = setup()
    let finish: (r: ExecResult) => void = () => {}
    results.push(new Promise<ExecResult>((resolve) => (finish = resolve)))
    const a = engine.submit(explain(1))
    const b = engine.submit(explain(2))
    engine.confirm(a.id)
    engine.confirm(b.id)
    await tick(500)
    expect(calls).toHaveLength(1)
    expect(calls[0]!.signal.aborted).toBe(false)
    expect(find(b.id)?.status).toBe('executing')

    engine.takeover('button')
    expect(calls[0]!.signal.aborted).toBe(true)
    expect(find(a.id)?.status).toBe('cancelled')
    expect(find(b.id)?.status).toBe('cancelled')

    finish(OK)
    await tick(60_000)
    expect(calls).toHaveLength(1)
    expect(find(a.id)?.status).toBe('cancelled')
    expect(engine.getState().alerts).toHaveLength(0)
  })

  it('只能由 resume 恢复；恢复后被取消的动作不会复活', async () => {
    const { engine, calls } = setup()
    const a = engine.submit(explain(1))
    const b = engine.submit(luckyBag())
    engine.confirm(a.id) // 立刻开始执行
    engine.confirm(b.id) // 排在后面
    expect(calls).toHaveLength(1)
    engine.takeover('voice')
    await tick(600_000)
    expect(engine.getState().mode).toBe('paused')
    expect(engine.submit(explain(2)).status).toBe('blocked')

    engine.resume()
    await tick(60_000)
    expect(calls).toHaveLength(1)
    const next = engine.submit(explain(2))
    expect(next.status).toBe('pendingConfirm')
  })

  it('接管和恢复都写进日志', () => {
    const { engine, logs } = setup()
    engine.submit(explain(1))
    engine.takeover('hotkey')
    engine.resume()
    const kinds = logs().map((l) => l.kind)
    expect(kinds).toContain('takeover')
    expect(kinds.filter((k) => k === 'resume')).toHaveLength(2) // setup 里恢复了一次
    const takeover = logs().find((l) => l.kind === 'takeover')!
    expect(takeover).toMatchObject({ feature: 'F5', summary: expect.stringContaining('快捷键'), detail: expect.stringContaining('1') })
    expect(takeover.at).toBe(Date.now())
  })

  it('连着接管几次和一次一样：不重复记日志，暂停时间和来源不变', async () => {
    const { engine, logs } = setup()
    engine.takeover('hotkey')
    const first = engine.getState()
    await tick(300)
    engine.takeover('hotkey')
    engine.takeover('button')
    expect(engine.getState()).toMatchObject({ mode: 'paused', pausedBy: 'hotkey', pausedAt: first.pausedAt })
    expect(logs().filter((l) => l.kind === 'takeover')).toHaveLength(1)
  })
})

describe('护栏：讲解去重', () => {
  it('同一商品 explainDedupeSec 内不重复触发；过了就可以', async () => {
    const { engine } = setup({ levels: { F2: 'hint' } })
    expect(engine.submit(explain(3, 'hint')).status).toBe('hinted')
    await tick(59_000)
    expect(engine.submit(explain(3, 'hint'))).toMatchObject({ status: 'blocked', detail: expect.stringContaining('60 秒') })
    // 别的商品不受影响
    expect(engine.submit(explain(2, 'hint')).status).toBe('hinted')
    await tick(1000)
    expect(engine.submit(explain(3, 'hint')).status).toBe('hinted')
  })

  it('同一商品已有待确认时，再来一条被拦下；过期没执行的不占去重时间', async () => {
    const { engine } = setup()
    expect(engine.submit(explain(3)).status).toBe('pendingConfirm')
    expect(engine.submit(explain(3))).toMatchObject({ status: 'blocked', detail: expect.stringContaining('正在处理') })
    await tick(10_000)
    expect(engine.submit(explain(3)).status).toBe('pendingConfirm')
  })

  it('执行过之后 60 秒内同一商品不再触发', async () => {
    const { engine, calls } = setup()
    const a = engine.submit(explain(3))
    engine.confirm(a.id)
    await tick(30_000)
    expect(calls).toHaveLength(1)
    expect(engine.submit(explain(3)).status).toBe('blocked')
    await tick(30_000)
    expect(engine.submit(explain(3)).status).toBe('pendingConfirm')
  })

  it('正在讲解的商品不重复点', () => {
    const { engine } = setup()
    engine.reportPage({ currentExplain: { cartIndex: 3 } })
    expect(engine.submit(explain(3))).toMatchObject({ status: 'blocked', detail: expect.stringContaining('正在讲解') })
    expect(engine.submit(explain(2)).status).toBe('pendingConfirm')
  })

  it('确认前页面已经切到该商品：不点“讲解”（那样会取消讲解），改成再弹一次讲解卡', async () => {
    const { engine, calls, find } = setup()
    const a = engine.submit(explain(3))
    engine.reportPage({ currentExplain: { cartIndex: 3 } })
    engine.confirm(a.id)
    await tick(5000)
    expect(calls.map((c) => c.record.kind)).toEqual(['explainPop'])
    expect(find(a.id)).toMatchObject({ status: 'blocked', detail: expect.stringContaining('改为再弹一次讲解卡') })
  })

  it('排品里没有的序号、缺序号的请求被拦下', () => {
    const { engine } = setup()
    expect(engine.submit(explain(9))).toMatchObject({ status: 'blocked', detail: expect.stringContaining('没有 9 号') })
    expect(engine.submit({ ...explain(1), cartIndex: undefined }).status).toBe('blocked')
  })
})

describe('护栏：福袋和券的间隔与上限', () => {
  it('同一个福袋两次发放不小于最小间隔；过了间隔可以再发', async () => {
    const { engine, calls } = setup()
    const a = engine.submit(luckyBag())
    engine.confirm(a.id)
    await tick(1000)
    expect(calls).toHaveLength(1)

    await tick(4 * 60_000)
    expect(engine.submit(luckyBag())).toMatchObject({ status: 'blocked', detail: expect.stringContaining('5 分钟') })
    // 另一个福袋不受影响
    expect(engine.submit(luckyBag('福袋B')).status).toBe('pendingConfirm')
    await tick(60_000)
    expect(engine.submit(luckyBag()).status).toBe('pendingConfirm')
  })

  it('到单场次数上限后只提示，不再执行；换一场重新计数', async () => {
    const { engine, calls } = setup({ limits: { grantMaxPerSession: 2 } })
    engine.reportPage({ liveStartedAt: 1 })
    for (let i = 0; i < 2; i++) {
      const r = engine.submit(luckyBag())
      expect(r.status).toBe('pendingConfirm')
      engine.confirm(r.id)
      await tick(5 * 60_000)
    }
    expect(calls).toHaveLength(2)

    const third = engine.submit(luckyBag())
    expect(third).toMatchObject({ status: 'hinted', detail: expect.stringContaining('上限') })
    await tick(5 * 60_000)
    expect(calls).toHaveLength(2)

    // 手动校正开播时间不算新的一场
    engine.reportPage({ liveStartedAt: 2 })
    await tick(5 * 60_000)
    expect(engine.submit(luckyBag()).status).toBe('hinted')
    // 下播再开播才是新的一场
    engine.reportPage({ liveStartedAt: undefined })
    engine.reportPage({ liveStartedAt: 3 })
    await tick(5 * 60_000)
    expect(engine.submit(luckyBag()).status).toBe('pendingConfirm')
  })

  it('没写名称的发放请求被拦下', () => {
    const { engine } = setup()
    expect(engine.submit({ ...luckyBag(), targetName: undefined }).status).toBe('blocked')
  })
})

describe('护栏：改价', () => {
  it('目标价在上下限内：通过', () => {
    const { engine } = setup()
    expect(engine.submit(flash('p2', 99)).status).toBe('pendingConfirm')
    expect(engine.getState().alerts).toHaveLength(0)
  })

  it('目标价超出上下限：拦下并告警', async () => {
    const { engine, calls, logs } = setup()
    const low = engine.submit(flash('p2', 9.9))
    expect(low).toMatchObject({ status: 'blocked', detail: expect.stringContaining('超出上下限') })
    expect(engine.submit(flash('p2', 299)).status).toBe('blocked')
    expect(engine.getState().alerts).toHaveLength(1)
    expect(engine.getState().alerts[0]).toMatchObject({ feature: 'F1', message: expect.stringContaining('299') })
    expect(logs().some((l) => l.kind === 'alert' && l.summary.includes('超出上下限'))).toBe(true)
    await tick(60_000)
    expect(calls).toHaveLength(0)
  })

  it('没设上下限、商品不在排品里、没有目标价：都拦下', () => {
    const { engine } = setup()
    expect(engine.submit(flash('p3', 10))).toMatchObject({ status: 'blocked', detail: expect.stringContaining('没有设置价格上下限') })
    expect(engine.submit(flash('nope', 10)).status).toBe('blocked')
    expect(engine.submit({ ...flash('p2', 99), toPrice: undefined }).status).toBe('blocked')
  })

  it('等确认期间上下限被改小：执行前再查一次，拦下', async () => {
    const { engine, calls, find } = setup()
    const r = engine.submit(flash('p2', 99))
    engine.setConfig({ ...makeConfig(), products: [{ ...products[1]!, priceMin: 150 }] })
    engine.confirm(r.id)
    await tick(5000)
    expect(calls).toHaveLength(0)
    expect(find(r.id)?.status).toBe('blocked')
  })

  it('改价幅度超过 priceChangeConfirmRatio：自动档也必须人工确认', async () => {
    const { engine, calls } = setup({ allowAuto: true, levels: { F1: 'auto' } })
    // 100 → 40，幅度 60%
    const big = engine.submit(flash('p1', 40, 'auto'))
    expect(big).toMatchObject({ status: 'pendingConfirm', detail: expect.stringContaining('必须人工确认') })
    await tick(COUNTDOWN_MS + 1000)
    expect(calls).toHaveLength(0)
  })

  it('改价幅度没超过比例：自动档走倒数', async () => {
    const { engine, calls } = setup({ allowAuto: true, levels: { F1: 'auto' } })
    // 199 → 99.5，幅度正好 50%，不算超过
    const ok = engine.submit(flash('p2', 99.5, 'auto'))
    expect(ok.status).toBe('countdown')
    await tick(COUNTDOWN_MS)
    expect(calls).toHaveLength(1)
  })
})

describe('护栏：限速排队', () => {
  it('两次调用执行器间隔不小于 minClickIntervalMs，排队不丢', async () => {
    const { engine, calls, find } = setup()
    const records = [1, 2].map((n) => engine.submit(explain(n)))
    records.push(engine.submit(luckyBag()))
    for (const r of records) engine.confirm(r.id)
    await tick(0)
    expect(calls).toHaveLength(1)
    await tick(999)
    expect(calls).toHaveLength(1)
    await tick(1)
    expect(calls).toHaveLength(2)
    await tick(1000)
    expect(calls).toHaveLength(3)

    expect(calls.map((c) => c.record.id)).toEqual(records.map((r) => r.id))
    expect(calls[1]!.at - calls[0]!.at).toBeGreaterThanOrEqual(1000)
    expect(calls[2]!.at - calls[1]!.at).toBeGreaterThanOrEqual(1000)
    for (const r of records) expect(find(r.id)?.status).toBe('succeeded')
  })

  it('配置里把间隔写得低于 1 秒也按 1 秒算', async () => {
    const { engine, calls } = setup({ limits: { minClickIntervalMs: 10 } })
    const a = engine.submit(explain(1))
    const b = engine.submit(explain(2))
    engine.confirm(a.id)
    engine.confirm(b.id)
    await tick(999)
    expect(calls).toHaveLength(1)
    await tick(1)
    expect(calls).toHaveLength(2)
  })

  it('间隔已经过了就马上执行，不白等', async () => {
    const { engine, calls } = setup()
    const a = engine.submit(explain(1))
    engine.confirm(a.id)
    await tick(5000)
    const b = engine.submit(explain(2))
    engine.confirm(b.id)
    await tick(0)
    expect(calls).toHaveLength(2)
  })
})

describe('护栏：人工优先（关闭接管中覆盖手动操作时）', () => {
  it('运营手动点过后 manualPrioritySec 内同类动作不执行；过了可以；别的动作不受影响', async () => {
    const { engine } = setup({ overrideManualWhileRunning: false })
    engine.noteManualAction('explain')
    await tick(9000)
    expect(engine.submit(explain(3))).toMatchObject({ status: 'blocked', detail: expect.stringContaining('手动') })
    expect(engine.submit(luckyBag()).status).toBe('pendingConfirm')
    await tick(1000)
    expect(engine.submit(explain(3)).status).toBe('pendingConfirm')
  })

  it('倒数中运营手动点了同类按钮：倒数作废，不执行', async () => {
    const { engine, calls, find } = setup({ allowAuto: true, levels: { F3: 'auto' }, overrideManualWhileRunning: false })
    const r = engine.submit(luckyBag('福袋A', 'auto'))
    await tick(1000)
    engine.noteManualAction('grantLuckyBag')
    expect(find(r.id)).toMatchObject({ status: 'blocked', detail: expect.stringContaining('手动') })
    await tick(60_000)
    expect(calls).toHaveLength(0)
  })

  it('运营自己在控制台发起的动作不受人工优先和去重限制', () => {
    const { engine } = setup({ overrideManualWhileRunning: false })
    engine.noteManualAction('explain')
    const r = engine.submit({ ...explain(3), reason: { type: 'manual', by: 'operator' } })
    expect(r.status).toBe('pendingConfirm')
  })
})

describe('RD-0081：接管中默认允许覆盖手动操作', () => {
  it('默认配置下，运营在百应页面手动点讲解后 1 秒内，自动档讲解可立即覆盖执行且保留手动操作日志', async () => {
    const { engine, calls, logs, find } = setup({ allowAuto: true, levels: { F2: 'auto' } })
    engine.noteManualAction('explain')
    expect(logs().some((l) => l.kind === 'explain' && l.summary === '运营在页面上手动操作')).toBe(true)

    await tick(1000)
    const r = engine.submit(explain(3, 'auto'))
    expect(r.status).toBe('countdown')
    await tick(COUNTDOWN_MS)
    expect(calls).toHaveLength(1)
    expect(calls[0]!.record.cartIndex).toBe(3)
    expect(find(r.id)?.status).toBe('succeeded')
  })

  it('默认配置下，倒数中的自动动作不会被 noteManualAction 取消', async () => {
    const { engine, calls, logs, find } = setup({ allowAuto: true, levels: { F2: 'auto' } })
    const r = engine.submit(explain(2, 'auto'))
    await tick(1000)
    engine.noteManualAction('explain')
    expect(logs().some((l) => l.kind === 'explain' && l.summary === '运营在页面上手动操作')).toBe(true)
    expect(find(r.id)?.status).toBe('countdown')
    await tick(COUNTDOWN_MS - 1000)
    expect(calls).toHaveLength(1)
    expect(find(r.id)?.status).toBe('succeeded')
  })

  it('安全红线：即使默认允许覆盖手动操作，一键接管后仍立即全部停下不再执行', async () => {
    const { engine, calls, find } = setup({ allowAuto: true, levels: { F2: 'auto' } })
    const r = engine.submit(explain(3, 'auto'))
    await tick(1000)
    engine.takeover('button')
    expect(engine.getState()).toMatchObject({ mode: 'paused', pausedBy: 'button' })
    expect(find(r.id)?.status).toBe('cancelled')
    expect(engine.submit(explain(2, 'auto'))).toMatchObject({ status: 'blocked', detail: expect.stringContaining('已暂停') })
    await tick(600_000)
    expect(calls).toHaveLength(0)
  })
})

describe('回查', () => {
  it('执行器返回失败：告警 pageActionFailed，停掉该商品后续的自动执行（只提示）', async () => {
    const { engine, calls, results, find } = setup()
    results.push({ ok: false, verified: false, detail: '找不到讲解按钮' })
    const a = engine.submit(explain(3))
    engine.confirm(a.id)
    await tick(5000)
    expect(calls).toHaveLength(1) // 讲解不重试
    expect(find(a.id)).toMatchObject({ status: 'failed', detail: expect.stringContaining('找不到讲解按钮') })
    expect(engine.getState().alerts[0]).toMatchObject({ code: 'pageActionFailed', feature: 'F2' })
    expect(Object.keys(engine.getHalted())).toEqual(['explain:3'])

    await tick(60_000)
    const again = engine.submit(explain(3))
    expect(again).toMatchObject({ status: 'hinted', detail: expect.stringContaining('人工处理') })
    // 别的商品照常
    expect(engine.submit(explain(2)).status).toBe('pendingConfirm')
    await tick(60_000)
    expect(calls).toHaveLength(1)
  })

  it('执行了但没有回读确认：告警 verifyMismatch', async () => {
    const { engine, results, find } = setup()
    results.push({ ok: true, verified: false })
    const a = engine.submit(explain(3))
    engine.confirm(a.id)
    await tick(5000)
    expect(find(a.id)?.status).toBe('failed')
    expect(engine.getState().alerts[0]).toMatchObject({ code: 'verifyMismatch' })
  })

  it('执行器抛错按失败处理', async () => {
    const { engine, results, find } = setup()
    results.push(Promise.reject(new Error('页面崩了')))
    const a = engine.submit(explain(3))
    engine.confirm(a.id)
    await tick(5000)
    expect(find(a.id)).toMatchObject({ status: 'failed', detail: expect.stringContaining('页面崩了') })
  })

  it('改价失败自动重试 1 次，重试成功就算成功，重试也守限速', async () => {
    const { engine, calls, results, find } = setup()
    results.push({ ok: true, verified: false, detail: '回读价格还是 199' })
    const r = engine.submit(flash('p2', 99))
    engine.confirm(r.id)
    await tick(0)
    expect(calls).toHaveLength(1)
    expect(find(r.id)).toMatchObject({ status: 'executing', detail: expect.stringContaining('重试') })
    await tick(1000)
    expect(calls).toHaveLength(2)
    expect(calls[1]!.at - calls[0]!.at).toBeGreaterThanOrEqual(1000)
    expect(find(r.id)?.status).toBe('succeeded')
    expect(engine.getState().alerts).toHaveLength(0)
  })

  it('改价重试后仍失败：告警，不再自动操作这个商品（恢复原价也只提示）', async () => {
    const { engine, calls, results, find } = setup()
    results.push({ ok: false, verified: false }, { ok: false, verified: false })
    const r = engine.submit(flash('p2', 99))
    engine.confirm(r.id)
    await tick(10_000)
    expect(calls).toHaveLength(2)
    expect(find(r.id)).toMatchObject({ status: 'failed', detail: expect.stringContaining('已重试 1 次') })
    expect(engine.getState().alerts[0]).toMatchObject({ code: 'pageActionFailed', feature: 'F1' })

    const end = engine.submit({ ...flash('p2', 199), kind: 'flashEnd' })
    expect(end.status).toBe('hinted')
    await tick(10_000)
    expect(calls).toHaveLength(2)
  })

  it('福袋和券失败不重试，停掉这一个福袋的自动执行', async () => {
    const { engine, calls, results, find } = setup()
    results.push({ ok: true, verified: false })
    const r = engine.submit(luckyBag())
    engine.confirm(r.id)
    await tick(10_000)
    expect(calls).toHaveLength(1)
    expect(find(r.id)?.status).toBe('failed')
    await tick(5 * 60_000)
    expect(engine.submit(luckyBag()).status).toBe('hinted')
    expect(engine.submit(luckyBag('福袋B')).status).toBe('pendingConfirm')
  })

  it('运营接管处理后点恢复：停用解除，对应告警收掉', async () => {
    const { engine, results } = setup()
    results.push({ ok: false, verified: false })
    const a = engine.submit(explain(3))
    engine.confirm(a.id)
    await tick(61_000)
    engine.takeover('button')
    engine.resume()
    expect(engine.getHalted()).toEqual({})
    expect(engine.getState().alerts).toHaveLength(0)
    expect(engine.submit(explain(3)).status).toBe('pendingConfirm')
  })

  it('执行器迟迟不返回：超时叫停、告警、停掉后续自动执行，队列继续走', async () => {
    const { engine, calls, results, find } = setup({ execTimeoutMs: 5000 })
    results.push(new Promise<ExecResult>(() => {}))
    const a = engine.submit(explain(1))
    const b = engine.submit(explain(2))
    engine.confirm(a.id)
    engine.confirm(b.id)
    await tick(5000)
    expect(calls[0]!.signal.aborted).toBe(true)
    expect(find(a.id)).toMatchObject({ status: 'failed', detail: expect.stringContaining('没有结果') })
    await tick(1000)
    expect(calls).toHaveLength(2)
    expect(find(b.id)?.status).toBe('succeeded')
  })

  it('没有接入执行器时确认：记为失败，不崩', async () => {
    const engine = createEngine()
    engine.setConfig(makeConfig())
    engine.resume()
    const r = engine.submit(explain(1))
    engine.confirm(r.id)
    await tick(1000)
    expect(engine.getState().recent[0]).toMatchObject({ id: r.id, status: 'failed' })
  })
})

describe('和页面适配层对接（skipped、unverifiedSince）', () => {
  const SKIP: ExecResult = { ok: false, verified: false, skipped: true, detail: '运营刚动过页面，这次没有点' }

  it('讲解被执行器跳过（skipped）：记为失败，不告警、不停掉该商品，同一个口令马上能再来', async () => {
    const { engine, calls, results, find } = setup()
    results.push(SKIP)
    const a = engine.submit(explain(3))
    engine.confirm(a.id)
    await tick(1000)
    expect(calls).toHaveLength(1)
    expect(find(a.id)).toMatchObject({ status: 'failed', detail: '运营刚动过页面，这次没有点' })
    expect(engine.getState().alerts).toHaveLength(0)
    expect(engine.getHalted()).toEqual({})
    // 没点成，不占讲解去重的 60 秒
    const again = engine.submit(explain(3))
    expect(again.status).toBe('pendingConfirm')
    engine.confirm(again.id)
    await tick(1000)
    expect(find(again.id)?.status).toBe('succeeded')
  })

  it('改价被跳过：不重试，不停掉该商品', async () => {
    const { engine, calls, results, find } = setup()
    results.push(SKIP)
    const r = engine.submit(flash('p2', 99))
    engine.confirm(r.id)
    await tick(10_000)
    expect(calls).toHaveLength(1)
    expect(find(r.id)?.status).toBe('failed')
    expect(engine.getHalted()).toEqual({})
    expect(engine.getState().alerts).toHaveLength(0)
  })

  it('福袋被跳过：不占单场次数和发放间隔', async () => {
    const { engine, calls, results } = setup({ limits: { grantMaxPerSession: 1 } })
    results.push(SKIP)
    const a = engine.submit(luckyBag())
    engine.confirm(a.id)
    await tick(1000)
    const b = engine.submit(luckyBag())
    expect(b.status).toBe('pendingConfirm')
    engine.confirm(b.id)
    await tick(1000)
    expect(calls).toHaveLength(2)
    await tick(5 * 60_000)
    expect(engine.submit(luckyBag())).toMatchObject({ status: 'hinted', detail: expect.stringContaining('上限') })
  })

  it('回复评论被跳过：不计入连续失败，不占单场条数，同一段文字能再提', async () => {
    const engine = createEngine()
    const results: ExecResult[] = [SKIP, { ok: false, verified: false }, SKIP]
    const sent: string[] = []
    engine.setExecutor({
      execute: (record) => {
        sent.push(record.replyText ?? '')
        return Promise.resolve(results.shift() ?? OK)
      }
    })
    engine.setConfig({ ...makeConfig(), commentReply: { enabled: true, level: 'confirm', minIntervalSec: 10, maxPerSession: 2 } })
    engine.resume()
    const reply = (text: string): ActionRequest => ({ kind: 'replyComment', feature: 'F4', level: 'confirm', replyText: text, summary: '回复', reason: { type: 'comment', text: '几天发货' } })
    const statuses: string[] = []
    // 跳过、失败、跳过：只有 1 次失败，不停用；跳过的两次不占条数
    for (const text of ['48 小时内发货', '48 小时内发货', '七天无理由']) {
      const r = engine.submit(reply(text))
      expect(r.status).toBe('pendingConfirm')
      engine.confirm(r.id)
      await tick(10_000)
      statuses.push(engine.getState().recent.find((x) => x.id === r.id)!.status)
    }
    expect(statuses).toEqual(['failed', 'failed', 'failed'])
    expect(sent).toHaveLength(3)
    expect(engine.getHalted()).toEqual({})
    expect(engine.getState().alerts).toHaveLength(1) // 只有真失败的那一次告警
    // 条数只用了 1 条（上限 2）：还能再发 1 条，再多就拦下
    const ok = engine.submit(reply('七天无理由'))
    engine.confirm(ok.id)
    await tick(10_000)
    expect(engine.getState().recent.find((x) => x.id === ok.id)?.status).toBe('succeeded')
    expect(engine.submit(reply('再来一条'))).toMatchObject({ status: 'blocked', detail: expect.stringContaining('单场上限') })
  })

  it('当前讲解带 unverifiedSince（那一行滚出屏幕了）：不拦“正在讲解”，交给执行器去核对', async () => {
    const { engine, calls } = setup()
    engine.reportPage({ currentExplain: { cartIndex: 3, unverifiedSince: Date.now() } })
    const r = engine.submit(explain(3))
    expect(r.status).toBe('pendingConfirm')
    engine.confirm(r.id)
    await tick(1000)
    expect(calls).toHaveLength(1)
    // 核对过的值照常拦
    engine.reportPage({ currentExplain: { cartIndex: 2 } })
    expect(engine.submit(explain(2))).toMatchObject({ status: 'blocked', detail: expect.stringContaining('正在讲解') })
  })

  it('等确认期间那一行滚出屏幕：执行前再查时也不拦', async () => {
    const { engine, calls } = setup()
    const r = engine.submit(explain(3))
    engine.reportPage({ currentExplain: { cartIndex: 3, unverifiedSince: Date.now() } })
    engine.confirm(r.id)
    await tick(1000)
    expect(calls).toHaveLength(1)
  })
})

describe('其他接口', () => {
  it('setUpcoming / skipUpcoming：跳过的条目在时间轴重新推送后仍是已跳过', () => {
    const { engine } = setup()
    const items = [
      { id: 'u1', ruleId: 'r1', dueAt: 1, summary: '发福袋', skipped: false },
      { id: 'u2', ruleId: 'r2', dueAt: 2, summary: '发券', skipped: false }
    ]
    engine.setUpcoming(items)
    engine.skipUpcoming('u1')
    expect(engine.getState().upcoming.map((u) => u.skipped)).toEqual([true, false])
    engine.setUpcoming(items)
    expect(engine.getState().upcoming.map((u) => u.skipped)).toEqual([true, false])
    engine.setUpcoming([items[1]!])
    expect(engine.getState().upcoming).toEqual([items[1]])
  })

  it('reportPage / reportMic 更新状态', () => {
    const { engine } = setup()
    engine.reportPage({ currentExplain: { cartIndex: 2, title: '小白鞋' }, onlineCount: 321 })
    engine.reportMic({ ok: true, level: 0.4, speaking: true })
    expect(engine.getState()).toMatchObject({ currentExplain: { cartIndex: 2 }, onlineCount: 321, mic: { ok: true, speaking: true } })
    engine.reportPage({ currentExplain: undefined })
    expect(engine.getState().currentExplain).toBeUndefined()
    expect(engine.getState().onlineCount).toBe(321)
  })

  it('raiseAlert / clearAlert：同类告警只留最新一条，一模一样的不重复刷', () => {
    const { engine, logs } = setup()
    engine.raiseAlert({ code: 'micSilent', feature: 'F2', message: '麦克风没信号' })
    engine.raiseAlert({ code: 'micSilent', feature: 'F2', message: '麦克风没信号' })
    engine.raiseAlert({ code: 'loginExpired', message: '登录失效' })
    expect(engine.getState().alerts.map((a) => a.code)).toEqual(['loginExpired', 'micSilent'])
    expect(logs().filter((l) => l.kind === 'alert')).toHaveLength(2)
    engine.clearAlert('micSilent')
    expect(engine.getState().alerts.map((a) => a.code)).toEqual(['loginExpired'])
  })

  it('接管快捷键用不了的告警：不会被别的 F5 告警顶掉', () => {
    const { engine } = setup()
    engine.raiseAlert({ code: 'takeoverHotkeyDown', feature: 'F5', message: '接管快捷键都没注册上' })
    engine.raiseAlert({ code: 'other', feature: 'F5', message: '界面有更新' })
    expect(engine.getState().alerts.map((a) => a.code)).toEqual(['other', 'takeoverHotkeyDown'])
  })

  it('recent 只保留最近 20 条，新的在前', () => {
    const { engine } = setup({ levels: { F3: 'hint' } })
    const ids: string[] = []
    for (let i = 0; i < 25; i++) ids.push(engine.submit(luckyBag(`福袋${i}`, 'hint')).id)
    const recent = engine.getState().recent
    expect(recent).toHaveLength(20)
    expect(recent[0]!.id).toBe(ids[24])
    expect(recent[19]!.id).toBe(ids[5])
  })

  it('时钟和定时器可以注入', () => {
    let t = 1000
    const scheduled: Array<{ fn: () => void; at: number }> = []
    const engine = createEngine({
      now: () => t,
      timers: {
        setTimeout: (fn, ms) => scheduled.push({ fn, at: t + ms }),
        clearTimeout: () => {}
      }
    })
    engine.setConfig(makeConfig())
    engine.resume()
    const r = engine.submit(explain(1))
    expect(r).toMatchObject({ createdAt: 1000, deadlineAt: 11_000 })
    expect(scheduled).toHaveLength(1)
    t = 11_000
    scheduled[0]!.fn()
    expect(engine.getState().recent[0]).toMatchObject({ id: r.id, status: 'expired', statusAt: 11_000 })
  })
})

describe('后续小改', () => {
  it('initialPausedBy：启动时的暂停原因可以指定，默认 startup', () => {
    expect(createEngine().getState().pausedBy).toBe('startup')
    const engine = createEngine({ initialPausedBy: 'crashRecovery' })
    expect(engine.getState()).toMatchObject({ mode: 'paused', pausedBy: 'crashRecovery' })
  })

  it('已暂停且原因是 startup 时，takeover(crashRecovery) 把原因改成 crashRecovery 并记日志', () => {
    const { engine, logs } = setup({ resume: false })
    const pausedAt = engine.getState().pausedAt
    engine.takeover('crashRecovery')
    expect(engine.getState()).toMatchObject({ mode: 'paused', pausedBy: 'crashRecovery', pausedAt })
    expect(logs().filter((l) => l.kind === 'takeover')).toHaveLength(1)
    // 再来一次不重复记
    engine.takeover('crashRecovery')
    expect(logs().filter((l) => l.kind === 'takeover')).toHaveLength(1)
  })

  it('已暂停时别的来源不覆盖暂停原因；原因不是 startup 时 crashRecovery 也不覆盖', () => {
    const { engine } = setup({ resume: false })
    engine.takeover('offline')
    expect(engine.getState().pausedBy).toBe('startup')

    const other = setup()
    other.engine.takeover('hotkey')
    other.engine.takeover('crashRecovery')
    expect(other.engine.getState().pausedBy).toBe('hotkey')
  })

  it('日志带上 productId、cartIndex、toPrice、fromPrice；没有的不写', async () => {
    const { engine, logs } = setup()
    const r = engine.submit(flash('p2', 99))
    engine.confirm(r.id)
    await tick(1000)
    const mine = logs().filter((l) => l.actionId === r.id)
    expect(mine.map((l) => l.status)).toEqual(['pendingConfirm', 'executing', 'succeeded'])
    for (const entry of mine) expect(entry).toMatchObject({ kind: 'flashStart', productId: 'p2', cartIndex: 2, toPrice: 99, fromPrice: 199 })

    const bag = engine.submit(luckyBag())
    const bagLog = logs().find((l) => l.actionId === bag.id)!
    for (const key of ['productId', 'cartIndex', 'toPrice', 'fromPrice']) expect(bagLog).not.toHaveProperty(key)
  })

  it('价格越界的告警码是 priceOutOfRange', () => {
    const { engine } = setup()
    engine.submit(flash('p2', 1))
    expect(engine.getState().alerts.map((a) => a.code)).toEqual(['priceOutOfRange'])
  })

  it('提词提醒不记去重时间：同一条可以反复提醒，条数再多也不占内存', () => {
    const { engine } = setup()
    const notice = (text: string): ActionRequest => ({ kind: 'prompterNotice', feature: 'F4', level: 'hint', summary: text, reason: timeline() })
    expect(engine.submit(notice('提醒大家点关注')).status).toBe('hinted')
    expect(engine.submit(notice('提醒大家点关注')).status).toBe('hinted')
    // 一万条文字各不相同的提醒之后，讲解去重照常
    for (let i = 0; i < 10_000; i++) engine.submit(notice(`第 ${i} 条提醒`))
    expect(engine.submit(explain(3)).status).toBe('pendingConfirm')
  })

  it('运营跳过“即将执行”的条目会写一条日志；重复跳过、跳过不存在的不写', () => {
    const { engine, logs } = setup()
    engine.setUpcoming([{ id: 'u1', ruleId: 'r9', dueAt: Date.now() + 60_000, summary: '发福袋A', skipped: false }])
    engine.skipUpcoming('u1')
    engine.skipUpcoming('u1')
    engine.skipUpcoming('nope')
    const skips = logs().filter((l) => (l.kind as string) === 'skipUpcoming')
    expect(skips).toHaveLength(1)
    expect(skips[0]).toMatchObject({
      feature: 'F5',
      at: Date.now(),
      summary: '跳过：发福袋A',
      status: 'cancelled',
      reason: { type: 'timeline', ruleId: 'r9' }
    })
  })
})

describe('操作日志', () => {
  it('一次动作能查到：时间、触发原因、动作、每一步的结果', async () => {
    const { engine, logs } = setup()
    const start = Date.now()
    const r = engine.submit(explain(3))
    await tick(2000)
    engine.confirm(r.id)
    await tick(1000)

    const mine = logs().filter((l) => l.actionId === r.id)
    expect(mine.map((l) => l.status)).toEqual(['pendingConfirm', 'executing', 'succeeded'])
    expect(mine.map((l) => l.at)).toEqual([start, start + 2000, start + 2000])
    for (const entry of mine) {
      expect(entry).toMatchObject({
        feature: 'F2',
        kind: 'explain',
        summary: '切到 3 号',
        reason: { type: 'voice', text: '讲解3号链接', verb: '讲解', cartIndex: 3 }
      })
      expect(entry.id).toBeTruthy()
    }
  })

  it('拦下、过期、失败和告警都有记录', async () => {
    const { engine, results, logs } = setup()
    engine.submit(flash('p2', 1)) // 超出下限
    const expired = engine.submit(explain(1))
    await tick(10_000)
    results.push({ ok: false, verified: false, detail: '按钮点不了' })
    const failed = engine.submit(luckyBag())
    engine.confirm(failed.id)
    await tick(1000)

    const all = logs()
    expect(all.find((l) => l.status === 'blocked')).toMatchObject({ kind: 'flashStart', detail: expect.stringContaining('超出上下限'), reason: { type: 'timeline', ruleId: 'flash' } })
    expect(all.find((l) => l.actionId === expired.id && l.status === 'expired')).toBeTruthy()
    expect(all.find((l) => l.actionId === failed.id && l.status === 'failed')).toMatchObject({ detail: expect.stringContaining('按钮点不了') })
    expect(all.filter((l) => l.kind === 'alert').map((l) => l.detail)).toEqual(['priceOutOfRange', 'pageActionFailed'])
  })

  it('日志写不进去：告警，但动作照常处理', () => {
    const engine = createEngine({
      logStore: {
        append: () => {
          throw new Error('磁盘满了')
        },
        recent: () => [],
        prune: () => {}
      }
    })
    engine.setConfig(makeConfig())
    engine.resume()
    expect(engine.getState().mode).toBe('running')
    expect(engine.submit(explain(1)).status).toBe('pendingConfirm')
    expect(engine.getState().alerts).toHaveLength(1)
    expect(engine.getState().alerts[0]!.message).toContain('磁盘满了')
  })
})
