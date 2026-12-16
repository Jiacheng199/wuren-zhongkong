import { describe, expect, it, vi } from 'vitest'
import type { CartReadStatus } from '@shared/types'
import { CART_READ_FAST_POLL_MS, CART_READ_POLL_MS, cartReadLine, cartReadPollMs, hasCartReadApi, loadCartRead, readAllButton, readAllCart, readAllMessage } from './cartRead'
import { explainButton, showOperator } from './operator'
import { DEMO_CART_INITIAL, DEMO_CART_TOTAL, createDemo, createDemoCartRead } from './demo'

const T = 1_765_000_000_000

const st = (patch: Partial<CartReadStatus>): CartReadStatus => ({
  known: 41,
  total: 56,
  totalConfirmed: false,
  missing: 15,
  complete: false,
  state: 'idle',
  manual: false,
  ...patch
})

describe('商品列表读到哪了', () => {
  it('接口没有、页面没接上：不显示', () => {
    expect(cartReadLine(null, T)).toBeNull()
    expect(cartReadLine(undefined, T)).toBeNull()
  })

  it('行高估出 54 个，实际读到 51 个：不把估计当总数或缺口', () => {
    expect(cartReadLine(st({ known: 51, total: 54, missing: 3 }), T)?.text).toBe('已读到 51 个')
  })

  it('没读全：只显示读到的数量，带上没在读的原因', () => {
    expect(cartReadLine(st({ reason: { code: 'summoned', message: '百应页面显示着，不自动读，可以点“读全部商品”' } }), T)).toEqual({
      text: '已读到 41 个',
      tone: 'warn',
      sub: '百应页面显示着，不自动读，可以点“读全部商品”'
    })
  })

  it('total 是数出来的确数时去掉“约”；没有 total 只写读到几个', () => {
    expect(cartReadLine(st({ totalConfirmed: true }), T)?.text).toBe('已读到 41 个 / 共 56 个，还缺 15 个')
    expect(cartReadLine(st({ total: undefined, missing: 0 }), T)?.text).toBe('已读到 41 个')
  })

  it('读全了：“已读全，N 个”和上次读全是多久前', () => {
    expect(cartReadLine(st({ known: 56, missing: 0, complete: true, totalConfirmed: true, lastCompleteAt: T - 180_000 }), T)).toEqual({ text: '已读全，56 个，3 分钟前读全的', tone: 'ok' })
    expect(cartReadLine(st({ known: 56, missing: 0, complete: true }), T)?.text).toBe('已读全，56 个')
  })

  it('正在读：写“正在读…”，数字跟着变', () => {
    expect(cartReadLine(st({ state: 'reading', known: 48 }), T)).toEqual({ text: '正在读… 已读到 48 个', tone: 'info' })
  })

  it('在等：写明等软件手上的动作做完再读', () => {
    expect(cartReadLine(st({ state: 'waiting' }), T)).toEqual({ text: '已读到 41 个', tone: 'info', sub: '等软件手上的动作做完再读' })
  })
})

describe('读全部商品按钮', () => {
  it('平时能点；点了以后“正在读…”置灰', () => {
    expect(readAllButton(false)).toMatchObject({ label: '读全部商品', disabled: false })
    expect(readAllButton(true)).toMatchObject({ label: '正在读…', disabled: true })
  })

  it('暂停中、只读模式下“讲解”置灰，“读全部商品”不受影响（它不吃这两个状态）', () => {
    expect(explainButton({ cartIndex: 1, paused: true, readOnly: false, inflight: null }).disabled).toBe(true)
    expect(explainButton({ cartIndex: 1, paused: false, readOnly: true, inflight: null }).disabled).toBe(true)
    expect(readAllButton(false).disabled).toBe(false)
  })

  it('只读模式 + 独立窗口：操作台照样显示（显示条件只看独立窗口）', () => {
    expect(showOperator({ separate: true, summoned: false })).toBe(true)
  })

  it('读完的那句话：读全了灰字；没读全琥珀色；没给说明也有一句', () => {
    expect(readAllMessage({ ok: true, message: '读全了，一共 56 个商品', status: st({ complete: true, known: 56 }) })).toEqual({ text: '读全了，一共 56 个商品', tone: 'info' })
    expect(readAllMessage({ ok: true, message: '读到 50 个，没读全：页面不动了', status: st({ known: 50 }) })).toEqual({ text: '读到 50 个，没读全：页面不动了', tone: 'warn' })
    expect(readAllMessage({ ok: false, status: null })).toEqual({ text: '没读全', tone: 'warn' })
    expect(readAllMessage({ ok: true, status: st({ complete: true, known: 56 }) }).text).toBe('读全了，一共 56 个商品')
  })
})

describe('轮询', () => {
  it('平时 2.5 秒一次；正在读、在等、自己点了读全部时 1 秒一次', () => {
    expect(cartReadPollMs(st({}), false)).toBe(CART_READ_POLL_MS)
    expect(cartReadPollMs(null, false)).toBe(CART_READ_POLL_MS)
    expect(cartReadPollMs(st({ state: 'reading' }), false)).toBe(CART_READ_FAST_POLL_MS)
    expect(cartReadPollMs(st({ state: 'waiting' }), false)).toBe(CART_READ_FAST_POLL_MS)
    expect(cartReadPollMs(st({}), true)).toBe(CART_READ_FAST_POLL_MS)
  })
})

describe('接口容错', () => {
  it('没有接口：不显示；读状态返回 null', async () => {
    expect(hasCartReadApi(undefined)).toBe(false)
    expect(hasCartReadApi({})).toBe(false)
    expect(hasCartReadApi({ getCartRead: vi.fn() })).toBe(true)
    await expect(loadCartRead({})).resolves.toBeNull()
    await expect(loadCartRead({ getCartRead: vi.fn().mockRejectedValue(new Error('x')) })).resolves.toBeNull()
    await expect(loadCartRead({ getCartRead: vi.fn().mockResolvedValue(null) })).resolves.toBeNull()
  })

  it('读全部：没有接口、抛错都给一句话', async () => {
    await expect(readAllCart(undefined)).resolves.toEqual({ ok: false, message: '这个版本还不能读全部商品', status: null })
    await expect(readAllCart({ readAllCart: vi.fn().mockRejectedValue(new Error('页面关了')) })).resolves.toEqual({ ok: false, message: '没读成：页面关了', status: null })
  })
})

describe('演示：读全部商品', () => {
  it('开场只读到 41 个；读全部后变成 56 个并“读全了”', async () => {
    vi.useFakeTimers()
    try {
      const demo = createDemo(T)
      expect(demo.getState().cart).toHaveLength(DEMO_CART_INITIAL)
      const api = createDemoCartRead(demo, () => T + 9_000)
      await expect(api.getCartRead()).resolves.toMatchObject({ known: 41, complete: false, state: 'idle' })
      const p = api.readAllCart()
      await vi.advanceTimersByTimeAsync(1_000)
      const mid = await api.getCartRead()
      expect(mid).toMatchObject({ state: 'reading' })
      expect(mid!.known).toBeGreaterThan(DEMO_CART_INITIAL)
      await vi.advanceTimersByTimeAsync(5_000)
      await expect(p).resolves.toMatchObject({ ok: true, message: '读全了，一共 56 个商品' })
      expect(demo.getState().cart).toHaveLength(DEMO_CART_TOTAL)
      await expect(api.getCartRead()).resolves.toMatchObject({ known: 56, complete: true, totalConfirmed: true, state: 'idle', lastCompleteAt: T + 9_000 })
    } finally {
      vi.useRealTimers()
    }
  })
})
