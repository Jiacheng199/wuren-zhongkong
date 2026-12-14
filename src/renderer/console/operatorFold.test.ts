import { describe, expect, it, vi } from 'vitest'
import type { CartReadStatus, CartRow } from '@shared/types'
import { OPERATOR_FOLD_KEY, foldToggle, loadFolded, operatorSections, operatorSummary, saveFolded, truncateTitle, type FoldStorage } from './operatorFold'
import { cartReadPollMs } from './cartRead'
import { createDemo, createDemoCartRead } from './demo'

const T = 1_765_000_000_000

function memStorage(init: Record<string, string> = {}): FoldStorage & { data: Record<string, string> } {
  const data = { ...init }
  return { data, getItem: (k) => data[k] ?? null, setItem: (k, v) => void (data[k] = String(v)) }
}

const row = (cartIndex: number, title: string, explaining = false): CartRow => ({ cartIndex, title, explaining }) as CartRow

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

describe('折叠状态记在这台电脑上', () => {
  it('没存过：展开', () => {
    expect(loadFolded(memStorage())).toBe(false)
    expect(loadFolded(null)).toBe(false)
  })

  it('存了折叠，重开（重新读）还是折叠；再存展开就是展开', () => {
    const s = memStorage()
    saveFolded(s, true)
    expect(s.data[OPERATOR_FOLD_KEY]).toBe('1')
    expect(loadFolded(s)).toBe(true)
    saveFolded(s, false)
    expect(loadFolded(s)).toBe(false)
  })

  it('存储用不了不报错：读当作展开，存就算了', () => {
    const broken: FoldStorage = {
      getItem: () => {
        throw new Error('denied')
      },
      setItem: () => {
        throw new Error('quota')
      }
    }
    expect(loadFolded(broken)).toBe(false)
    expect(() => saveFolded(broken, true)).not.toThrow()
  })
})

describe('折叠 / 展开各显示什么', () => {
  it('折叠：只有摘要，没有列表、搜索框、读全部那一条；停止刷新的警告照样显示', () => {
    expect(operatorSections(true)).toEqual({ summary: true, readBar: false, search: false, list: false, stalledWarning: true })
  })
  it('展开：和原来一样', () => {
    expect(operatorSections(false)).toEqual({ summary: false, readBar: true, search: true, list: true, stalledWarning: true })
  })
  it('标题行按钮：箭头 + “收起 / 展开”', () => {
    expect(foldToggle(false)).toMatchObject({ arrow: '▾', label: '收起' })
    expect(foldToggle(true)).toMatchObject({ arrow: '▸', label: '展开' })
  })
})

describe('折叠后的摘要', () => {
  const cart = [row(1, '纯棉短袖T恤'), row(5, '羊毛围巾', true), row(8, '保温杯')]

  it('正在讲解：序号 + 标题；带上读到多少', () => {
    expect(operatorSummary({ cart, currentExplain: undefined, cartRead: st({}) })).toEqual({
      explainText: '讲解中 5 号 羊毛围巾',
      explainingIndex: 5,
      explainTitle: '羊毛围巾',
      countText: '已读到 41 个 / 共约 56 个',
      countWarn: true
    })
  })

  it('标题太长截断，完整标题留着鼠标放上去看', () => {
    const long = '加厚保暖羊毛混纺围巾男女同款冬季百搭礼盒装'
    const s = operatorSummary({ cart: [row(12, long, true)], currentExplain: undefined, cartRead: null })
    expect(s.explainText).toBe(`讲解中 12 号 ${truncateTitle(long)}`)
    expect(s.explainText.endsWith('…')).toBe(true)
    expect(s.explainTitle).toBe(long)
  })

  it('列表里没标讲解中，但引擎知道在讲哪个：照样写', () => {
    const s = operatorSummary({ cart: [row(1, 'T恤')], currentExplain: { cartIndex: 33, title: '小白鞋' }, cartRead: null })
    expect(s.explainText).toBe('讲解中 33 号 小白鞋')
  })

  it('没在讲解：“没有商品在讲解”', () => {
    const s = operatorSummary({ cart: [row(1, 'T恤')], currentExplain: undefined, cartRead: null })
    expect(s.explainText).toBe('没有商品在讲解')
    expect(s.explainingIndex).toBeUndefined()
  })

  it('读到多少：读全、确数、正在读、在等、没有状态接口', () => {
    const sum = (r: CartReadStatus | null, c: CartRow[] | undefined = cart) => operatorSummary({ cart: c, currentExplain: undefined, cartRead: r })
    expect(sum(st({ known: 56, missing: 0, complete: true, totalConfirmed: true }))).toMatchObject({ countText: '已读全 56 个', countWarn: false })
    expect(sum(st({ totalConfirmed: true }))).toMatchObject({ countText: '已读到 41 个 / 共 56 个', countWarn: true })
    expect(sum(st({ state: 'reading', known: 46 }))).toMatchObject({ countText: '正在读… 已读到 46 个 / 共约 56 个', countWarn: false })
    expect(sum(st({ state: 'waiting' }))).toMatchObject({ countText: '已读到 41 个 / 共约 56 个', countWarn: false })
    expect(sum(st({ total: undefined }))).toMatchObject({ countText: '已读到 41 个' })
    expect(sum(null)).toMatchObject({ countText: '已读到 3 个', countWarn: false })
    expect(sum(null, [])).toMatchObject({ countText: '还没读到商品', countWarn: true })
  })
})

describe('折叠不停读取', () => {
  it('轮询间隔只看读的状态，跟折不折叠无关', () => {
    // cartReadPollMs 没有“折叠”这个参数：轮询在上层 useCartRead 里，操作台折叠时面板也一直挂着
    expect(cartReadPollMs.length).toBe(2)
  })

  it('正在读全部商品时折叠：照样读完，摘要从“正在读…”变成“已读全”', async () => {
    vi.useFakeTimers()
    try {
      const s = memStorage()
      const demo = createDemo(T)
      const api = createDemoCartRead(demo, () => T + 9_000)
      const p = api.readAllCart()
      await vi.advanceTimersByTimeAsync(1_000)
      saveFolded(s, true) // 读到一半折叠
      expect(loadFolded(s)).toBe(true)
      const mid = operatorSummary({ cart: demo.getState().cart, currentExplain: undefined, cartRead: await api.getCartRead() })
      expect(mid.countText).toMatch(/^正在读… 已读到 \d+ 个/)
      await vi.advanceTimersByTimeAsync(5_000)
      await expect(p).resolves.toMatchObject({ ok: true })
      const end = operatorSummary({ cart: demo.getState().cart, currentExplain: undefined, cartRead: await api.getCartRead() })
      expect(end.countText).toBe('已读全 56 个')
    } finally {
      vi.useRealTimers()
    }
  })
})
