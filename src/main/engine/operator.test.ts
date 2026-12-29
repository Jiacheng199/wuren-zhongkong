/**
 * 后台操作页第 1 步，引擎这一侧：
 * - 操作台点讲解 explainByOperator（运营本人的操作，软件代点）
 * - reportPage 收页面商品列表 cart / cartUpdatedAt
 * - 没有导入商品表时，口令按页面序号认商品：一律出卡片，写明按页面第 N 号，钉住页面上这一行的商品编号
 * 全部用假时钟。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ActionExecutor, ExecResult } from '@shared/engine'
import { DEFAULT_LIMITS, DEFAULT_VOICE, type ActionRecord, type ActionRequest, type CartRow, type EngineState, type LogEntry, type Product, type SessionConfig } from '@shared/types'
import { createMemoryLogStore } from '../store'
import { CART_STALE_MS, CART_TOUCH_MS, createEngine } from './index'

const OK: ExecResult = { ok: true, verified: true }
const MISMATCH: ExecResult = { ok: true, verified: false, detail: '点了以后页面没显示讲解中' }

const products: Product[] = [
  { id: 'p1', cartIndex: 1, title: '保温杯', aliases: [] },
  { id: 'p2', cartIndex: 2, title: '小白鞋', shortName: '白鞋', aliases: [] },
  { id: 'p3', cartIndex: 3, title: '袜子', aliases: [] }
]

const cart = (...rows: Array<[number, string, string?, boolean?]>): CartRow[] =>
  rows.map(([cartIndex, title, productId, explaining]) => ({ cartIndex, title, explaining: explaining ?? false, ...(productId ? { productId } : {}) }))

interface Over {
  products?: Product[]
  levels?: Partial<EngineState['levels']>
  direct?: boolean
  keepExplain?: SessionConfig['keepExplain']
  overrideManualWhileRunning?: boolean
  executor?: boolean
  live?: boolean
  resume?: boolean
}

function makeConfig(over: Over = {}): SessionConfig {
  const config: SessionConfig = {
    products: over.products ?? products,
    voice: DEFAULT_VOICE,
    timeline: [],
    levels: { F1: 'confirm', F2: 'confirm', F3: 'confirm', ...over.levels },
    ...(over.overrideManualWhileRunning !== undefined ? { overrideManualWhileRunning: over.overrideManualWhileRunning } : {}),
    limits: { ...DEFAULT_LIMITS }
  }
  if (over.direct) config.voiceDirectExplain = { enabled: true }
  if (over.keepExplain) config.keepExplain = over.keepExplain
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
  if (over.executor !== false) engine.setExecutor(executor)
  if (over.resume !== false) engine.resume()
  if (over.live !== false) engine.reportPage({ liveStartedAt: Date.now() - 600_000, liveStartSource: 'page' })
  const logs = (): LogEntry[] => logStore.recent(5000).reverse()
  const find = (id: string): ActionRecord | undefined => [...engine.getState().pending, ...engine.getState().recent].find((r) => r.id === id)
  const latest = (): ActionRecord => engine.getState().recent[0]!
  return { engine, calls, results, logs, find, latest }
}

const voice = (n: number, over: Partial<ActionRequest> = {}): ActionRequest => ({
  kind: 'explain',
  feature: 'F2',
  level: 'confirm',
  cartIndex: n,
  summary: `该切到 ${n} 号了`,
  reason: { type: 'voice', text: `介绍一下 ${n} 号链接`, verb: '介绍', cartIndex: n },
  ...over
})

const tick = (ms: number): Promise<unknown> => vi.advanceTimersByTimeAsync(ms)

let T0 = 0
beforeEach(() => {
  vi.useFakeTimers()
  vi.setSystemTime(new Date(2026, 11, 14, 20, 0, 0))
  T0 = Date.now()
})
afterEach(() => {
  vi.useRealTimers()
})

describe('操作台点讲解：直接交给执行器', () => {
  it('不出卡片、不倒数，直接执行；reason 是运营本人，出现在“最近操作”里，回读成功记为成功', async () => {
    const t = setup()
    expect(t.engine.explainByOperator(2)).toEqual({ ok: true })
    expect(t.engine.getState().pending).toHaveLength(0)
    expect(t.calls).toHaveLength(1)
    expect(t.calls[0]!.at).toBe(T0)
    expect(t.calls[0]!.record).toMatchObject({ kind: 'explain', feature: 'F2', cartIndex: 2, productId: 'p2', reason: { type: 'manual', by: 'operator' }, summary: '操作台：讲解 2 号（白鞋）' })
    expect(t.latest()).toMatchObject({ status: 'executing', reason: { type: 'manual', by: 'operator' } })
    await tick(0)
    expect(t.latest()).toMatchObject({ status: 'succeeded', cartIndex: 2 })
  })

  it('每一步都记日志：时间、运营本人、动作、结果', async () => {
    const t = setup()
    t.engine.explainByOperator(3)
    await tick(0)
    const id = t.calls[0]!.record.id
    const mine = t.logs().filter((l) => l.actionId === id)
    expect(mine.map((l) => l.status)).toEqual(['executing', 'succeeded'])
    for (const entry of mine) expect(entry).toMatchObject({ at: T0, kind: 'explain', feature: 'F2', cartIndex: 3, productId: 'p3', reason: { type: 'manual', by: 'operator' } })
  })

  it('回读对不上：记失败、告警', async () => {
    const t = setup()
    t.results.push(MISMATCH)
    t.engine.explainByOperator(3)
    await tick(0)
    expect(t.latest()).toMatchObject({ status: 'failed', detail: expect.stringContaining('没显示讲解中') })
    expect(t.engine.getState().alerts[0]).toMatchObject({ code: 'verifyMismatch', feature: 'F2' })
  })

  it('不受 60 秒去重限制：刚讲过的商品，运营还能再点', async () => {
    const t = setup()
    t.engine.explainByOperator(3)
    await tick(5000)
    expect(t.engine.explainByOperator(3).ok).toBe(true)
    await tick(0)
    expect(t.calls).toHaveLength(2)
  })

  it('商品表里没有、或之前失败被停了自动执行的商品，运营照样能点', async () => {
    const t = setup()
    t.engine.reportPage({ cart: cart([7, '新上的链接', 'x7']), cartUpdatedAt: T0 })
    expect(t.engine.explainByOperator(7).ok).toBe(true)
    await tick(0)
    expect(t.calls[0]!.record).toMatchObject({ cartIndex: 7, productId: 'x7', summary: '操作台：讲解 7 号（新上的链接）' })
  })

  it('成功后和口令讲解一样进入持续讲解（开了的话）', async () => {
    const t = setup({ keepExplain: { enabled: true, intervalSec: 30 } })
    t.engine.explainByOperator(3)
    await tick(0)
    expect(t.engine.getState().keepExplain).toMatchObject({ cartIndex: 3, count: 0, nextPopAt: T0 + 30_000 })
    await tick(30_000)
    expect(t.calls.map((c) => c.record.kind)).toEqual(['explain', 'explainPop'])
  })
})

describe('操作台点讲解：什么时候拒绝', () => {
  it('暂停中拒绝：“已暂停，先点恢复”，不调用执行器', async () => {
    const t = setup({ resume: false })
    expect(t.engine.explainByOperator(3)).toEqual({ ok: false, message: '已暂停，先点恢复' })
    t.engine.resume()
    t.engine.takeover('pageSummoned')
    expect(t.engine.explainByOperator(3)).toEqual({ ok: false, message: '已暂停，先点恢复' })
    await tick(60_000)
    expect(t.calls).toHaveLength(0)
    expect(t.engine.getState().recent).toHaveLength(0)
  })

  it('没有执行器（只读模式）时拒绝并说明', () => {
    const t = setup({ executor: false })
    expect(t.engine.explainByOperator(3)).toMatchObject({ ok: false, message: expect.stringContaining('只读模式') })
  })

  it('没开播时拒绝并说明；开播后可以', () => {
    const t = setup({ live: false })
    expect(t.engine.explainByOperator(3)).toMatchObject({ ok: false, message: expect.stringContaining('还没开播') })
    t.engine.reportPage({ liveStartedAt: T0 })
    expect(t.engine.explainByOperator(3).ok).toBe(true)
  })

  it('同一个商品有动作正在执行时拒绝（讲解或续弹）；别的商品可以排队', async () => {
    const t = setup()
    t.results.push(new Promise<ExecResult>(() => {}))
    t.engine.explainByOperator(3)
    expect(t.engine.explainByOperator(3)).toMatchObject({ ok: false, message: expect.stringContaining('3 号有动作正在执行') })
    expect(t.engine.explainByOperator(2)).toMatchObject({ ok: true, message: expect.stringContaining('排队') })
  })

  it('页面上这个商品已经在讲解中：不点“讲解”，改成再弹一次讲解卡（细节见 repop.test.ts）；滚出屏幕没法核对时也一样，先去页面上看', async () => {
    const t = setup()
    t.engine.reportPage({ currentExplain: { cartIndex: 3 } })
    expect(t.engine.explainByOperator(3)).toMatchObject({ ok: true, message: expect.stringContaining('再弹一次讲解卡') })
    expect(t.calls[0]!.record.kind).toBe('explainPop')
    await tick(5000)
    t.engine.reportPage({ currentExplain: { cartIndex: 3, unverifiedSince: Date.now() } })
    expect(t.engine.explainByOperator(3)).toEqual({ ok: true, message: '去页面上找 3 号了：还在讲解就再弹一次讲解卡；不在讲解就不点' })
    await tick(0)
    expect(t.calls.map((c) => c.record.kind)).toEqual(['explainPop', 'explainPop'])
  })

  it('页面商品列表是新的、里面没有这一行：拒绝；列表旧了就不拿它判断', async () => {
    const t = setup()
    t.engine.reportPage({ cart: cart([1, '保温杯'], [2, '小白鞋']), cartUpdatedAt: T0 })
    expect(t.engine.explainByOperator(9)).toMatchObject({ ok: false, message: expect.stringContaining('没读到 9 号') })
    await tick(CART_STALE_MS + 1)
    expect(t.engine.explainByOperator(9).ok).toBe(true)
  })

  it('序号不对时拒绝', () => {
    const t = setup()
    expect(t.engine.explainByOperator(0).ok).toBe(false)
    expect(t.engine.explainByOperator(1.5).ok).toBe(false)
  })
})

describe('操作台点讲解：护栏', () => {
  it('两次点击间隔 ≥ 1 秒：不够就排队，返回“稍等一下”，到点自己点', async () => {
    const t = setup()
    t.engine.explainByOperator(1)
    await tick(300)
    expect(t.engine.explainByOperator(2)).toEqual({ ok: true, message: '稍等一下，两次点击至少隔 1 秒' })
    await tick(699)
    expect(t.calls).toHaveLength(1)
    await tick(1)
    expect(t.calls.map((c) => [c.record.cartIndex, c.at - T0])).toEqual([
      [1, 0],
      [2, 1000]
    ])
  })

  it('一键接管：正在执行的叫停、排队的取消，接管后 1 秒内以及更久都不再调用执行器', async () => {
    const t = setup()
    t.results.push(new Promise<ExecResult>(() => {}))
    t.engine.explainByOperator(1)
    t.engine.explainByOperator(2)
    const [a, b] = [t.calls[0]!.record.id, t.engine.getState().recent[0]!.id]
    await tick(200)
    t.engine.takeover('hotkey')
    expect(t.calls[0]!.signal.aborted).toBe(true)
    expect(t.find(a)?.status).toBe('cancelled')
    expect(t.find(b)?.status).toBe('cancelled')
    await tick(1000)
    expect(t.calls).toHaveLength(1)
    await tick(600_000)
    expect(t.calls).toHaveLength(1)
    t.engine.resume()
    await tick(60_000)
    expect(t.calls).toHaveLength(1)
  })

  it('关闭接管覆盖手动操作时，算“运营手动点过讲解”：10 秒内的口令讲解让路（开了直接讲解的退回出卡片）', async () => {
    const t = setup({ direct: true, overrideManualWhileRunning: false })
    t.engine.explainByOperator(1)
    await tick(5000)
    expect(t.engine.submit(voice(2))).toMatchObject({ status: 'pendingConfirm', detail: expect.stringContaining('手动') })
    await tick(5000)
    expect(t.engine.submit(voice(3)).status).toBe('executing')

    const plain = setup({ overrideManualWhileRunning: false })
    plain.engine.explainByOperator(1)
    expect(plain.engine.submit(voice(2))).toMatchObject({ status: 'blocked', detail: expect.stringContaining('手动') })
  })

  it('RD-0081：默认开启接管覆盖手动操作时，操作台点过讲解后 1 秒内语音直接讲解可直接覆盖执行', async () => {
    const t = setup({ direct: true })
    t.engine.explainByOperator(1)
    await tick(1000)
    expect(t.engine.submit(voice(2)).status).toBe('executing')
    await tick(0)
    expect(t.calls.map((c) => c.record.cartIndex)).toEqual([1, 2])
  })

  it('同一个商品的口令卡片作废；排队中的直接讲解取消', async () => {
    const t = setup({ direct: true })
    const card = setup()
    const pending = card.engine.submit(voice(3))
    expect(pending.status).toBe('pendingConfirm')
    card.engine.explainByOperator(3)
    expect(card.find(pending.id)).toMatchObject({ status: 'cancelled', detail: expect.stringContaining('操作台') })
    expect(card.engine.getState().pending).toHaveLength(0)

    t.engine.submit(voice(1)) // 直接执行，正在跑
    const queued = t.engine.submit(voice(2)) // 直接执行，排队等间隔
    expect(t.find(queued.id)?.status).toBe('executing')
    t.engine.explainByOperator(3)
    expect(t.find(queued.id)).toMatchObject({ status: 'blocked', detail: expect.stringContaining('操作台') })
    await tick(5000)
    expect(t.calls.map((c) => c.record.cartIndex)).toEqual([1, 3])
  })
})

describe('reportPage：页面商品列表', () => {
  it('cart、cartUpdatedAt 放进 EngineState', () => {
    const t = setup()
    const rows = cart([1, '保温杯', 'p1'], [2, '小白鞋', 'p2', true])
    t.engine.reportPage({ cart: rows, cartUpdatedAt: T0 })
    expect(t.engine.getState()).toMatchObject({ cart: rows, cartUpdatedAt: T0 })
  })

  it('只在变化时通知订阅者：内容没变不通知；cartUpdatedAt 隔 5 秒才往外更新一次', async () => {
    const t = setup()
    const rows = cart([1, '保温杯'], [2, '小白鞋'])
    t.engine.reportPage({ cart: rows, cartUpdatedAt: T0, onlineCount: 100 })
    let n = 0
    t.engine.subscribe(() => n++)

    t.engine.reportPage({ cart: cart([1, '保温杯'], [2, '小白鞋']), cartUpdatedAt: T0 + 500, onlineCount: 100 })
    expect(n).toBe(0)
    expect(t.engine.getState().cartUpdatedAt).toBe(T0)
    t.engine.reportPage({ cart: rows, cartUpdatedAt: T0 + CART_TOUCH_MS, onlineCount: 100 })
    expect(n).toBe(1)
    expect(t.engine.getState().cartUpdatedAt).toBe(T0 + CART_TOUCH_MS)

    // 内容变了（讲解中换了一行）：马上通知，时间也跟上
    t.engine.reportPage({ cart: cart([1, '保温杯', undefined, true], [2, '小白鞋']), cartUpdatedAt: T0 + CART_TOUCH_MS + 300, onlineCount: 100 })
    expect(n).toBe(2)
    expect(t.engine.getState().cartUpdatedAt).toBe(T0 + CART_TOUCH_MS + 300)
    // 别的字段变了照样通知
    t.engine.reportPage({ onlineCount: 101 })
    expect(n).toBe(3)
  })

  it('下播、页面不在中控台时保留旧的列表，靠 cartUpdatedAt 标旧；显式报 cart: undefined 才清掉', () => {
    const t = setup()
    const rows = cart([1, '保温杯'])
    t.engine.reportPage({ cart: rows, cartUpdatedAt: T0 })
    t.engine.reportPage({ liveStartedAt: undefined, liveStartSource: undefined })
    expect(t.engine.getState()).toMatchObject({ cart: rows, cartUpdatedAt: T0 })
    t.engine.reportPage({ cart: undefined, cartUpdatedAt: undefined })
    expect(t.engine.getState().cart).toBeUndefined()
    expect(t.engine.getState().cartUpdatedAt).toBeUndefined()
  })
})

describe('没有导入商品表：口令按页面序号认商品', () => {
  it('页面列表旧了或里面没有这个序号：打开了直接讲解也出卡片，写明按页面上的第 N 号（细节见 pageCart.test.ts）', async () => {
    const t = setup({ products: [], direct: true })
    t.engine.reportPage({ cart: cart([3, '防晒衣', 'x3']), cartUpdatedAt: T0 })
    const r = t.engine.submit(voice(2))
    expect(r).toMatchObject({ status: 'pendingConfirm', level: 'confirm' })
    expect(r.detail).toContain('没有导入商品表，按页面上的 2 号操作')
    await tick(5000)
    expect(t.calls).toHaveLength(0)
  })

  it('提出时钉住页面上这一行的商品编号，确认后交给执行器核对（这一行换了商品执行器就不点）', async () => {
    const t = setup({ products: [] })
    t.engine.reportPage({ cart: cart([3, '防晒衣', 'x3']), cartUpdatedAt: T0 })
    const r = t.engine.submit(voice(3))
    expect(r.productId).toBe('x3')
    // 确认前页面变了，3 号换成了别的商品：记录里还是提出时那个
    t.engine.reportPage({ cart: cart([3, '帽子', 'x9']), cartUpdatedAt: T0 + 1000 })
    t.engine.confirm(r.id)
    await tick(0)
    expect(t.calls[0]!.record).toMatchObject({ cartIndex: 3, productId: 'x3' })
  })

  it('页面上没读到这一行、列表旧了、还没读到列表：卡片上分别说明；列表旧了但行还在照样钉编号', async () => {
    const t = setup({ products: [] })
    expect(t.engine.submit(voice(1)).detail).toContain('页面商品列表还没读到')
    t.engine.reportPage({ cart: cart([3, '防晒衣', 'x3']), cartUpdatedAt: T0 })
    const missing = t.engine.submit(voice(2))
    expect(missing.detail).toContain('页面上暂时没读到 2 号')
    expect(missing.productId).toBeUndefined()
    await tick(CART_STALE_MS + 1)
    // 列表旧了，但 3 号那一行还在：照样钉住编号、写出页面上的商品名
    const stale = t.engine.submit(voice(3))
    expect(stale.detail).toContain('页面上 3 号是「防晒衣」')
    expect(stale.productId).toBe('x3')
    // 列表旧了、也没有这一行：说明列表有一阵没更新
    expect(t.engine.submit(voice(5)).detail).toContain('有一阵没更新')
  })

  it('有商品表时不加这段说明，直接讲解照常', () => {
    const t = setup({ direct: true })
    t.engine.reportPage({ cart: cart([3, '防晒衣', 'x3']), cartUpdatedAt: T0 })
    const r = t.engine.submit(voice(3))
    expect(r.status).toBe('executing')
    expect(r.productId).toBe('p3')
    expect(r.detail ?? '').not.toContain('没有导入商品表')
  })

  it('F2 是提示档时只提示，不加说明', () => {
    const t = setup({ products: [], levels: { F2: 'hint' } })
    const r = t.engine.submit(voice(3, { level: 'hint' }))
    expect(r.status).toBe('hinted')
    expect(r.detail ?? '').not.toContain('没有导入商品表')
  })
})
