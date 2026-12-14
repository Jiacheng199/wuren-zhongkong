/**
 * 没有导入商品表时，按页面上读到的商品列表认商品（2026-12-14 用户定）：
 * 页面列表是新的、里面有这个序号 → 算能确定，自动档倒数后执行、听到口令直接讲解直接执行；
 * 列表旧了或没有这个序号 → 照旧出卡片；商品表不是空的但没有这个序号 → 照旧拦下。全部用假时钟。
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
}

function makeConfig(over: Over = {}): SessionConfig {
  const config: SessionConfig = {
    products: over.products ?? [],
    voice: DEFAULT_VOICE,
    timeline: [],
    levels: { F1: 'confirm', F2: 'confirm', F3: 'confirm', ...over.levels },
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

describe('没有商品表、页面列表是新的、里面有这个序号', () => {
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

  it('页面上这一行没读到商品编号：照样执行，只是不钉编号', async () => {
    const t = setup({ direct: true })
    t.engine.reportPage({ cart: rows([3, '防晒衣']), cartUpdatedAt: T0 })
    const r = t.engine.submit(explain(3, 'confirm'))
    expect(r.status).toBe('executing')
    expect(r.productId).toBeUndefined()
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

  it('护栏照旧：运营手动点过讲解的 10 秒内，直接讲解退回出卡片', () => {
    const t = setup({ direct: true })
    t.engine.reportPage({ cart: rows([3, '防晒衣', 'x3']), cartUpdatedAt: T0 })
    t.engine.noteManualAction('explain')
    expect(t.engine.submit(explain(3, 'confirm'))).toMatchObject({ status: 'pendingConfirm', detail: expect.stringContaining('手动') })
  })
})

describe('照旧出卡片的情况', () => {
  it('页面列表旧了：自动档和直接讲解都出卡片', async () => {
    for (const over of [{ levels: { F2: 'auto' as const } }, { direct: true }]) {
      const t = setup(over)
      t.engine.reportPage({ cart: rows([3, '防晒衣', 'x3']), cartUpdatedAt: T0 })
      await tick(CART_STALE_MS + 1)
      const r = t.engine.submit(explain(3, over.levels ? 'auto' : 'confirm'))
      expect(r).toMatchObject({ status: 'pendingConfirm', level: 'confirm' })
      expect(r.detail).toContain('有一阵没更新')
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
