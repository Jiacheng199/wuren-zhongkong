import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { makeReplySnapshot } from '@shared/replyBook'
import { DEFAULT_LIMITS, DEFAULT_VOICE, type SessionConfig } from '@shared/types'
import { COUNTDOWN_MS, createEngine } from '../engine'
import { createExecutor } from '../executor/executor'
import { createFakeBridge } from '../executor/fakeBridge'
import { createReplyProposer } from './replies'
import { buildSessionProducts } from './sessionProducts'

function setup() {
  const a = '3800000000000000001'
  const b = '3800000000000000002'
  const shops = { [a]: 'one', [b]: 'two' } as const
  const book = { text: '', entries: [], answers: [{ keywords: ['发货'], answer: '隔天发', one: '当天发', two: '三天内发' }] }
  let snapshot = makeReplySnapshot(book, shops, 1)
  const bridge = createFakeBridge()
  const engine = createEngine({ executor: createExecutor({ bridge }) })
  const commentReply: SessionConfig['commentReply'] = { enabled: true, level: 'auto', minIntervalSec: 10, maxPerSession: 1, source: 'answers' }
  engine.setConfig({
    products: [], voice: DEFAULT_VOICE, timeline: [], levels: { F1: 'confirm', F2: 'confirm', F3: 'confirm' },
    limits: { ...DEFAULT_LIMITS, autoCountdownSec: 3 }, commentReply
  })
  const cart = (ids: string[]) => ids.map((pageRowId, i) => ({ cartIndex: i + 1, title: '同名商品', pageRowId, explaining: false }))
  engine.reportPage({ liveStartedAt: Date.now(), cart: cart([a, b]) })
  engine.resume()
  const replier = createReplyProposer({
    engine, getConfig: () => commentReply, getReplyBook: () => snapshot,
    getContext: () => ({ products: buildSessionProducts({ cart: engine.getState().cart, products: [] }) })
  })
  const ask = () => replier.consider({ text: '1号什么时候发货', category: 'other', flagged: false }, [], 0)
  const swap = () => engine.reportPage({ cart: cart([b, a]) })
  const update = () => { snapshot = makeReplySnapshot({ ...book, text: '新规则' }, shops, 2) }
  return { ask, bridge, engine, swap, update }
}

beforeEach(() => { vi.useFakeTimers() })
afterEach(() => { vi.useRealTimers() })

describe('共享回复发送前核对', () => {
  it.each(['换号', '改库', '未变'] as const)('输入后等回车期间%s，资料仍有效才发', async change => {
    const { ask, bridge, engine, swap, update } = setup()
    ask()
    await vi.advanceTimersByTimeAsync(COUNTDOWN_MS + 300)
    expect(bridge.state.reply.value).toBe('当天发')
    expect(bridge.state.reply.sent).toEqual([])
    if (change === '换号') swap()
    if (change === '改库') update()
    await vi.advanceTimersByTimeAsync(2500)
    expect(bridge.state.reply.sent).toEqual(change === '未变' ? ['当天发'] : [])
    expect(bridge.state.reply.value).toBe('')
    expect(engine.getState().recent[0]?.status).toBe(change === '未变' ? 'succeeded' : 'blocked')
    expect(engine.getState().alerts).toEqual([])
  })

  it('点进回复框时换号，不输入', async () => {
    const { ask, bridge, swap } = setup()
    bridge.hooks.afterHit = swap
    ask()
    await vi.advanceTimersByTimeAsync(COUNTDOWN_MS + 2000)
    expect(bridge.inserts).toEqual([])
    expect(bridge.keys).toEqual([])
  })

  it('首次输入落空后换号，不再补填', async () => {
    const { ask, bridge, swap } = setup()
    bridge.faults.insertTruncate = 0
    bridge.hooks.afterInsert = () => {
      delete bridge.faults.insertTruncate
      swap()
    }
    ask()
    await vi.advanceTimersByTimeAsync(COUNTDOWN_MS + 2000)
    expect(bridge.inserts).toEqual(['当天发'])
    expect(bridge.keys).toEqual([])
  })

  it('页面桥准备按回车时改库，取消并保留本场回复名额', async () => {
    const { ask, bridge, update, engine } = setup()
    bridge.hooks.beforeKey = key => { if (key === 'Enter') update() }
    ask()
    await vi.advanceTimersByTimeAsync(COUNTDOWN_MS + 2000)
    expect(bridge.keys).not.toContain('Enter')
    expect(bridge.state.reply.value).toBe('')
    expect(engine.getState().recent[0]?.status).toBe('blocked')
    delete bridge.hooks.beforeKey
    expect(ask()?.status()?.label).toBe('未到发送间隔')
    await vi.advanceTimersByTimeAsync(10_000)
    ask()
    await vi.advanceTimersByTimeAsync(COUNTDOWN_MS + 2000)
    expect(bridge.state.reply.sent).toEqual(['当天发'])
  })

  it('已按回车后才换号，按原消息回读结果记账', async () => {
    const { ask, bridge, swap, engine } = setup()
    bridge.hooks.afterHit = hit => { if (hit === 'enter') swap() }
    ask()
    await vi.advanceTimersByTimeAsync(COUNTDOWN_MS + 2000)
    expect(bridge.state.reply.sent).toEqual(['当天发'])
    expect(engine.getState().recent[0]?.status).toBe('succeeded')
    expect(ask()?.status()?.label).toBe('达到单场回复上限')
  })

  it('换号同时运营改了草稿，不回车也不删字', async () => {
    const { ask, bridge, swap, engine } = setup()
    ask()
    await vi.advanceTimersByTimeAsync(COUNTDOWN_MS + 300)
    swap()
    bridge.state.reply.value = '运营草稿'
    bridge.state.reply.operatorInputCount++
    await vi.advanceTimersByTimeAsync(2500)
    expect(bridge.keys).toEqual([])
    expect(bridge.state.reply.value).toBe('运营草稿')
    expect(engine.getState().recent[0]?.status).toBe('blocked')
    expect(engine.getState().alerts).toEqual([])
  })
})
