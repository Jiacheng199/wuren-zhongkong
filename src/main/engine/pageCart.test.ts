/**
 * 没有导入商品表时，按页面上读到的商品列表认商品（2026-12-14 用户定）：
 * 列表里有这个序号、这一行有商品编号（不管多久以前读到的）→ 算能确定，自动档倒数后执行、听到口令直接讲解直接执行，钉住编号；
 * 这一行没有商品编号、列表里没有这个序号、还没读到列表 → 照旧出卡片；商品表不是空的但没有这个序号 → 照旧拦下。全部用假时钟。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ActionExecutor, ExecResult } from '@shared/engine'
import { DEFAULT_LIMITS, DEFAULT_VOICE, type ActionRecord, type ActionRequest, type CartRow, type EngineState, type Product, type SessionConfig } from '@shared/types'
import { createMemoryLogStore } from '../store'
import { CART_STALE_MS, COUNTDOWN_MS, createEngine } from './index'

const OK: ExecResult = { ok: true, verified: true }

interface Over {
  products?: Product[]
  levels?: Partial<EngineState['levels']>
  direct?: boolean
  keep?: boolean
  overrideManualWhileRunning?: boolean
}

function makeConfig(over: Over = {}): SessionConfig {
  const config: SessionConfig = {
    products: over.products ?? [],
    voice: DEFAULT_VOICE,
    timeline: [],
    levels: { F1: 'confirm', F2: 'confirm', F3: 'confirm', ...over.levels },
    ...(over.overrideManualWhileRunning !== undefined ? { overrideManualWhileRunning: over.overrideManualWhileRunning } : {}),
    limits: { ...DEFAULT_LIMITS }
  }
  if (over.direct) config.voiceDirectExplain = { enabled: true }
  if (over.keep) config.keepExplain = { enabled: true, intervalSec: 30 }
  return config
}

function setup(over: Over = {}) {
  const calls: Array<{ record: ActionRecord; at: number }> = []
  const results: ExecResult[] = []
  const executor: ActionExecutor = {
    execute: (record) => {
      calls.push({ record, at: Date.now() })
      return Promise.resolve(results.shift() ?? OK)
    }
  }
  const engine = createEngine({ logStore: createMemoryLogStore(), allowAuto: true })
  engine.setConfig(makeConfig(over))
  engine.setExecutor(executor)
  engine.resume()
  engine.reportPage({ liveStartedAt: Date.now() - 600_000, liveStartSource: 'page' })
  const find = (id: string): ActionRecord | undefined => [...engine.getState().pending, ...engine.getState().recent].find((r) => r.id === id)
  return { engine, calls, results, find }
}

const rows = (...list: Array<[number, string, string?]>): CartRow[] => list.map(([cartIndex, title, productId]) => ({ cartIndex, title, explaining: false, ...(productId ? { productId } : {}) }))

const explain = (n: number, level: ActionRequest['level'], reason: ActionRequest['reason'] = { type: 'voice', text: `${n} 号链接`, verb: '讲解', cartIndex: n }): ActionRequest => ({
  kind: 'explain',
  feature: 'F2',
  level,
  cartIndex: n,
  summary: `该切到 ${n} 号了`,
  reason
})

const tick = (ms: number): Promise<unknown> => vi.advanceTimersByTimeAsync(ms)

let T0 = 0
beforeEach(() => {
  vi.useFakeTimers()
  vi.setSystemTime(new Date(2026, 11, 14, 22, 0, 0))
  T0 = Date.now()
})
afterEach(() => {
  vi.useRealTimers()
})

describe('没有商品表、页面列表里有这个序号并且有商品编号', () => {
  it('F2 自动档：照常倒数后执行，钉住页面上的商品编号，说明里写明按页面第 N 号', async () => {
    const t = setup({ levels: { F2: 'auto' } })
    t.engine.reportPage({ cart: rows([3, '防晒衣', 'x3']), cartUpdatedAt: T0 })
    const r = t.engine.submit(explain(3, 'auto', { type: 'timeline', ruleId: 'r1' }))
    expect(r).toMatchObject({ status: 'countdown', level: 'auto', productId: 'x3', deadlineAt: T0 + COUNTDOWN_MS })
    expect(r.detail).toBe('没有导入商品表，按页面第 3 号（「防晒衣」）')
    await tick(COUNTDOWN_MS - 1)
    expect(t.calls).toHaveLength(0)
    await tick(1)
    expect(t.calls[0]!.record).toMatchObject({ kind: 'explain', cartIndex: 3, productId: 'x3' })
    expect(t.find(r.id)?.status).toBe('succeeded')
  })

  it('听到口令直接讲解：直接执行，钉住页面上的商品编号，说明里写明按页面第 N 号', async () => {
    const t = setup({ direct: true })
    t.engine.reportPage({ cart: rows([3, '防晒衣', 'x3']), cartUpdatedAt: T0 })
    const r = t.engine.submit(explain(3, 'confirm'))
    expect(r).toMatchObject({ status: 'executing', level: 'auto', productId: 'x3' })
    expect(r.detail).toContain('没有导入商品表，按页面第 3 号（「防晒衣」）')
    expect(r.detail).toContain('直接执行')
    expect(t.calls).toHaveLength(1)
    await tick(0)
    expect(t.find(r.id)?.status).toBe('succeeded')
  })

  it('列表读到的时间很旧（10 分钟前），行还在、有商品编号：自动档照常倒数后执行，钉住编号', async () => {
    const t = setup({ levels: { F2: 'auto' } })
    t.engine.reportPage({ cart: rows([3, '防晒衣', 'x3']), cartUpdatedAt: T0 - 600_000 })
    const r = t.engine.submit(explain(3, 'auto'))
    expect(r).toMatchObject({ status: 'countdown', productId: 'x3' })
    expect(r.detail).toBe('没有导入商品表，按页面第 3 号（「防晒衣」）')
    await tick(COUNTDOWN_MS)
    expect(t.calls[0]!.record).toMatchObject({ cartIndex: 3, productId: 'x3' })
  })

  it('列表读到的时间很旧（10 分钟前），行还在、有商品编号：直接讲解直接执行，钉住编号', async () => {
    const t = setup({ direct: true })
    t.engine.reportPage({ cart: rows([3, '防晒衣', 'x3']), cartUpdatedAt: T0 - 600_000 })
    const r = t.engine.submit(explain(3, 'confirm'))
    expect(r).toMatchObject({ status: 'executing', level: 'auto', productId: 'x3' })
    expect(t.calls[0]!.record.productId).toBe('x3')
  })

  it('列表报上来之后又过了很久也一样（列表没变时页面适配层很少重报）', async () => {
    const t = setup({ direct: true })
    t.engine.reportPage({ cart: rows([3, '防晒衣', 'x3']), cartUpdatedAt: T0 })
    await tick(CART_STALE_MS * 10)
    expect(t.engine.submit(explain(3, 'confirm'))).toMatchObject({ status: 'executing', productId: 'x3' })
  })

  it('成功后照常衔接持续讲解', async () => {
    const t = setup({ direct: true, keep: true })
    t.engine.reportPage({ cart: rows([3, '防晒衣', 'x3']), cartUpdatedAt: T0 })
    t.engine.submit(explain(3, 'confirm'))
    await tick(0)
    expect(t.engine.getState().keepExplain).toMatchObject({ cartIndex: 3, productId: 'x3', count: 0 })
  })

  it('护栏照旧：暂停时拦下，接管后 1 秒内不再调用执行器', async () => {
    const t = setup({ levels: { F2: 'auto' } })
    t.engine.reportPage({ cart: rows([3, '防晒衣', 'x3'], [2, '帽子', 'x2']), cartUpdatedAt: T0 })
    const r = t.engine.submit(explain(3, 'auto'))
    await tick(2_900)
    t.engine.takeover('hotkey')
    expect(t.find(r.id)?.status).toBe('cancelled')
    expect(t.engine.submit(explain(2, 'auto')).status).toBe('blocked')
    await tick(1000)
    expect(t.calls).toHaveLength(0)
    await tick(600_000)
    expect(t.calls).toHaveLength(0)
  })

  it('关闭接管覆盖手动操作时，护栏照旧：运营手动点过讲解的 10 秒内，直接讲解退回出卡片', () => {
    const t = setup({ direct: true, overrideManualWhileRunning: false })
    t.engine.reportPage({ cart: rows([3, '防晒衣', 'x3']), cartUpdatedAt: T0 })
    t.engine.noteManualAction('explain')
    expect(t.engine.submit(explain(3, 'confirm'))).toMatchObject({ status: 'pendingConfirm', detail: expect.stringContaining('手动') })
  })

  it('RD-0081：默认开启接管覆盖手动操作时，按页面列表识别的直接讲解在手动操作后 1 秒内照常直接执行', async () => {
    const t = setup({ direct: true })
    t.engine.reportPage({ cart: rows([3, '防晒衣', 'x3']), cartUpdatedAt: T0 })
    t.engine.noteManualAction('explain')
    await tick(1000)
    expect(t.engine.submit(explain(3, 'confirm')).status).toBe('executing')
    expect(t.calls).toHaveLength(1)
  })
})

describe('照旧出卡片的情况', () => {
  it('这一行没有商品编号（执行器点之前没法核对）：自动档和直接讲解都出卡片，说明里写明', async () => {
    for (const over of [{ levels: { F2: 'auto' as const } }, { direct: true }]) {
      const t = setup(over)
      t.engine.reportPage({ cart: rows([3, '防晒衣']), cartUpdatedAt: T0 })
      const r = t.engine.submit(explain(3, over.levels ? 'auto' : 'confirm'))
      expect(r).toMatchObject({ status: 'pendingConfirm', level: 'confirm' })
      expect(r.detail).toContain('页面上 3 号是「防晒衣」，但没读到商品编号，点之前没法核对')
      expect(r.productId).toBeUndefined()
      await tick(COUNTDOWN_MS + 1000)
      expect(t.calls).toHaveLength(0)
    }
  })

  it('页面列表里没有这个序号、或者还没读到列表：出卡片', async () => {
    const t = setup({ levels: { F2: 'auto' }, direct: true })
    expect(t.engine.submit(explain(3, 'confirm')).status).toBe('pendingConfirm')
    t.engine.reportPage({ cart: rows([1, '保温杯', 'x1']), cartUpdatedAt: T0 })
    expect(t.engine.submit(explain(2, 'auto')).status).toBe('pendingConfirm')
    expect(t.engine.submit(explain(4, 'confirm')).status).toBe('pendingConfirm')
    await tick(COUNTDOWN_MS + 1000)
    expect(t.calls).toHaveLength(0)
  })

  it('商品表不是空的但表里没有这个序号：照旧拦下，页面列表里有也不算', () => {
    const t = setup({ products: [{ id: 'p1', cartIndex: 1, title: '保温杯', aliases: [] }], direct: true, levels: { F2: 'auto' } })
    t.engine.reportPage({ cart: rows([3, '防晒衣', 'x3']), cartUpdatedAt: T0 })
    expect(t.engine.submit(explain(3, 'confirm'))).toMatchObject({ status: 'blocked', detail: '本场排品里没有 3 号' })
    expect(t.engine.submit(explain(3, 'auto'))).toMatchObject({ status: 'blocked' })
  })

  it('时间轴触发的确认档讲解：不受直接讲解影响，仍出卡片', () => {
    const t = setup({ direct: true })
    t.engine.reportPage({ cart: rows([3, '防晒衣', 'x3']), cartUpdatedAt: T0 })
    expect(t.engine.submit(explain(3, 'confirm', { type: 'timeline', ruleId: 'r1' })).status).toBe('pendingConfirm')
  })
})

describe('页面暂时不收点击，一下都没点（2026-12-17 直播反馈：两次之后整场不再直接讲解）', () => {
  const BUSY: ExecResult = { ok: false, verified: false, pageBusy: true, detail: '3 号商品的“讲解”按钮在屏幕里，但页面暂时不收点击，没有点' }

  it('直接讲解：每次都告警，但不计入连续失败，后面的口令照样直接执行；马上再说一遍也执行', async () => {
    const t = setup({ direct: true })
    t.engine.reportPage({ cart: rows([3, '防晒衣', 'x3']), cartUpdatedAt: T0 })
    t.results.push(BUSY, BUSY, BUSY)
    for (let i = 0; i < 3; i++) {
      const r = t.engine.submit(explain(3, 'confirm'))
      await tick(1500)
      expect(t.find(r.id)).toMatchObject({ status: 'failed', detail: expect.stringContaining('没有点') })
    }
    expect(t.engine.getState().alerts.some((a) => a.code === 'pageActionFailed')).toBe(true)
    expect(t.engine.getState().degraded).toBeUndefined()
    const next = t.engine.submit(explain(3, 'confirm'))
    await tick(1500)
    expect(t.calls).toHaveLength(4)
    expect(t.find(next.id)?.status).toBe('succeeded')
  })

  it('真的点了但没成功的照旧：连续 2 次就退回出卡片', async () => {
    const t = setup({ direct: true })
    t.engine.reportPage({ cart: rows([3, '防晒衣', 'x3']), cartUpdatedAt: T0 })
    const bad: ExecResult = { ok: false, verified: false, detail: '点了，但页面没有变' }
    t.results.push(bad, BUSY, bad)
    for (let i = 0; i < 3; i++) {
      t.engine.submit(explain(3, 'confirm'))
      await tick(60_000)
    }
    expect(t.engine.getState().degraded).toMatchObject({ directExplain: true })
    expect(t.engine.submit(explain(3, 'confirm')).status).toBe('pendingConfirm')
  })

  it('倒数后自动讲：不停掉这个商品的自动执行', async () => {
    const t = setup({ levels: { F2: 'auto' } })
    t.engine.reportPage({ cart: rows([3, '防晒衣', 'x3']), cartUpdatedAt: T0 })
    t.results.push(BUSY)
    const r = t.engine.submit(explain(3, 'auto'))
    await tick(COUNTDOWN_MS + 1500)
    expect(t.find(r.id)?.status).toBe('failed')
    const again = t.engine.submit(explain(3, 'auto'))
    expect(again.status).toBe('countdown')
    await tick(COUNTDOWN_MS + 1500)
    expect(t.find(again.id)?.status).toBe('succeeded')
  })
})

it('人工讲解也锁定页面行标识和标题，同名替换不能沿用原序号', async () => {
  const { engine, calls } = setup()
  engine.reportPage({ cart: [{ cartIndex: 3, title: '防晒衣', pageRowId: 'row-3', explaining: false }], cartUpdatedAt: T0 })
  expect(engine.explainByOperator(3).ok).toBe(true)
  await tick(1)
  expect(calls[0]?.record.pageTarget).toEqual({rowId:'row-3', title:'防晒衣'})
})

it('序号、标题没变、只有行标识变了（换成同名的另一款）：正在讲解的商品也更新', () => {
  const { engine } = setup()
  const on = (pageRowId: string) => engine.reportPage({ currentExplain: { cartIndex: 3, title: '防晒衣', pageRowId } })
  on('3800000000000000001')
  on('3800000000000000002')
  expect(engine.getState().currentExplain?.pageRowId).toBe('3800000000000000002')
})

it('护栏：行标识就算和导入表的商品 ID 一样，也不当商品编号写进讲解、再弹、续弹的记录', async () => {
  const id = '3800000000000000001'
  const cart: CartRow[] = [{ cartIndex: 3, title: '防晒衣', pageRowId: id, explaining: false }]
  const { engine, calls } = setup({ keep: true })
  engine.reportPage({ cart, cartUpdatedAt: T0 })
  // 导入表里有这个商品 ID、但没有 3 号：照旧拦下
  const other = setup({ products: [{ id, cartIndex: 9, title: '防晒衣', aliases: [] }], direct: true })
  other.engine.reportPage({ cart, cartUpdatedAt: T0 })
  expect(other.engine.submit(explain(3, 'confirm'))).toMatchObject({ status: 'blocked', detail: '本场排品里没有 3 号' })
  // 时间轴触发的没有别的办法核对，照旧出卡片
  const card = engine.submit(explain(3, 'auto', { type: 'timeline', ruleId: 'r1' }))
  expect([card.status, card.productId, card.pageTarget]).toEqual(['pendingConfirm', undefined, undefined])
  engine.reportPage({ cart: [{ ...cart[0]!, explaining: true }], currentExplain: { cartIndex: 3, title: '防晒衣', pageRowId: id } })
  expect(engine.getState().keepExplain?.productId).toBeUndefined()
  engine.explainByOperator(3)
  await tick(60_000)
  expect(calls.map((c) => c.record.kind)).toContain('explainPop')
  expect(calls.every((c) => c.record.productId === undefined)).toBe(true)
})
