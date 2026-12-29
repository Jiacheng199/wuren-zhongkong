import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { PRODUCT_CARD_ACK_MS, type ProductCardState } from '@shared/productCard'
import type { EngineState } from '@shared/types'
import { createProductCards, SWITCH_SETTLE_MS, type CardPick } from './productCard'

type Explain = NonNullable<EngineState['currentExplain']>
const AT = 1_700_000_000_000
const ID = '380000000000000000'
const ex = (n: number, over: Partial<Explain> = {}): Explain => ({ cartIndex: n, title: `商品${n}`, pageRowId: `${ID}${n}`, ...over })

let states: ProductCardState[]
let logs: { at: number; summary: string; status?: string; detail?: string; cartIndex?: number }[]
/** 现在页面上在讲哪个；9 号在产品信息表里没有 */
let current: Explain | undefined
/** 页面上读不到商品编号时，几号对上的货号（手动商品表按序号填）；没写就是同一款 */
let byNumber: Record<number, string> = {}
const pick = (): CardPick => {
  if (!current) return { ok: false, message: '现在没有正在讲解的商品，没弹' }
  const n = current.cartIndex
  if (n === 9) return { ok: false, message: '产品信息表里没有 9 号这一款，没弹', cartIndex: 9 }
  const { title = '', pageRowId } = current
  return { ok: true, explain: current, content: { cartIndex: n, name: title, styleNo: pageRowId ? `T0${pageRowId.at(-1)}` : (byNumber[n] ?? `T-${title}`), key: [{ label: '跟高', value: '机密资料 4 厘米' }], more: [] } }
}
const make = (config?: { seconds?: number; autoOnSwitch?: boolean }) => {
  const c = createProductCards({ pick, onChange: (s) => states.push(s), log: (e) => logs.push(e) })
  c.setScreenOpen(true)
  c.setConfig({ seconds: 5, autoOnSwitch: false, ...config })
  states = []
  return {
    ...c,
    explain(e: Explain | undefined) {
      current = e
      c.noteExplain(e)
    },
    up: () => c.getState().card?.cartIndex,
    draw: () => c.shown(c.getState().card?.id)
  }
}
const wait = (ms: number) => vi.advanceTimersByTime(ms)

beforeEach(() => {
  vi.useFakeTimers({ now: AT })
  states = []
  logs = []
  current = undefined
  byNumber = {}
})
afterEach(() => vi.useRealTimers())

describe('点一下弹出来', () => {
  it('5 秒后自己收起；时长跟着配置走；没有配置按默认', () => {
    const c = make()
    c.explain(ex(3))
    expect(c.show()).toEqual({ ok: true })
    expect(c.getState().card).toMatchObject({ cartIndex: 3, at: AT, until: AT + 5000 })
    wait(4999)
    expect(c.up()).toBe(3)
    wait(1)
    expect(states.at(-1)).toEqual({ screenOpen: true, card: null })
    c.setConfig({ seconds: 12, autoOnSwitch: false })
    c.show()
    wait(11_999)
    expect(c.up()).toBe(3)
    wait(1)
    expect(c.up()).toBeUndefined()
    c.setConfig(undefined)
    c.show()
    wait(5000)
    expect(c.up()).toBeUndefined()
  })

  it('再点一次重新计时，上一次的计时不会把它提前收掉；能提前收起', () => {
    const c = make()
    c.explain(ex(3))
    c.show()
    c.draw()
    wait(4000)
    c.show()
    wait(4000)
    expect(c.up()).toBe(3)
    wait(1000)
    expect(c.up()).toBeUndefined()
    c.show()
    c.hide()
    expect(c.up()).toBeUndefined()
    c.hide()
    c.show()
    wait(4999)
    expect(c.up()).toBe(3)
  })

  it('提词屏没开、没在讲解、表里没有：不弹，说为什么，也记一条', () => {
    const c = make()
    expect(c.show()).toEqual({ ok: false, message: '现在没有正在讲解的商品，没弹' })
    c.explain(ex(9))
    expect(c.show()).toMatchObject({ ok: false, message: '产品信息表里没有 9 号这一款，没弹' })
    c.setScreenOpen(false)
    expect(c.show()).toEqual({ ok: false, message: '提词屏没开，主播看不到，没弹' })
    expect(c.getState().card).toBeNull()
    expect(logs.map((l) => [l.summary, l.status])).toEqual([['弹商品信息', 'failed'], ['弹商品信息：9 号', 'failed'], ['弹商品信息', 'failed']])
  })

  it('提词屏关掉就收起来，重新打开不会接着弹', () => {
    const c = make()
    c.explain(ex(3))
    c.show()
    c.setScreenOpen(false)
    expect(states.at(-1)).toEqual({ screenOpen: false, card: null })
    c.setScreenOpen(true)
    expect(c.getState()).toEqual({ screenOpen: true, card: null })
  })
})

describe('操作日志', () => {
  it('画出来了记一条成功：几号、货号，不记内容；晚到的、别的编号的回报不算', () => {
    const c = make()
    c.explain(ex(3))
    c.show()
    wait(200)
    c.shown('别的')
    c.draw()
    c.draw()
    wait(10_000)
    expect(logs).toEqual([{ at: AT, feature: 'F4', kind: 'productCard', summary: '弹商品信息：3 号（货号 T03）', status: 'succeeded', detail: '0.2 秒后显示在提词屏上，显示 5 秒', cartIndex: 3 }])
    expect(JSON.stringify(logs)).not.toContain('机密')
  })
  it('一直没画出来记一条失败，显示的时间和等的时间一样长也只有一条', () => {
    const c = make({ seconds: PRODUCT_CARD_ACK_MS / 1000 })
    c.explain(ex(3))
    c.show()
    wait(20_000)
    expect(logs).toMatchObject([{ status: 'failed', detail: '提词屏没显示出来（可能最小化了或被挡住）' }])
  })
  it('日志写不进去：弹、收起都照常', () => {
    const c = createProductCards({ pick, onChange: (s) => states.push(s), log: () => { throw new Error('磁盘满') } })
    c.setScreenOpen(true)
    expect(c.show()).toMatchObject({ ok: false })
    current = ex(3)
    expect(c.show()).toEqual({ ok: true })
    expect(() => wait(10_000)).not.toThrow()
    expect(c.getState().card).toBeNull()
  })
})

it('查资料出错：说没弹成，换商品时也不往外抛', () => {
  const c = createProductCards({ pick: () => { throw new Error('坏了') }, onChange: (s) => states.push(s) })
  c.setScreenOpen(true)
  c.setConfig({ seconds: 5, autoOnSwitch: true })
  expect(c.show()).toEqual({ ok: false, message: '查资料时出错了，没弹' })
  c.noteExplain(ex(3))
  expect(() => wait(SWITCH_SETTLE_MS)).not.toThrow()
  expect(c.getState().card).toBeNull()
})

describe('弹着的时候换了商品', () => {
  it('跟着换成新的那一款，重新计时', () => {
    const c = make()
    c.explain(ex(3))
    c.show()
    wait(3000)
    c.explain(ex(5))
    wait(SWITCH_SETTLE_MS)
    expect(c.up()).toBe(5)
    wait(4999)
    expect(c.up()).toBe(5)
    wait(1)
    expect(c.up()).toBeUndefined()
    expect(logs.map((l) => l.summary)).toContain('换了商品，跟着弹商品信息：5 号（货号 T05）')
  })
  it('新的认不出来就收起，不留着旧的', () => {
    const c = make({ seconds: 30 })
    c.explain(ex(3))
    c.show()
    c.explain(ex(9))
    wait(SWITCH_SETTLE_MS)
    expect(c.getState().card).toBeNull()
    // 没人点过“收起”，得说清楚是换到了表里没有的
    expect(states.at(-1)).toEqual({ screenOpen: true, card: null, missed: { at: AT + SWITCH_SETTLE_MS, message: '换了商品，上一款收起了：产品信息表里没有 9 号这一款，没弹' } })
    c.explain(ex(3))
    c.show()
    expect(c.getState().missed).toBeUndefined()
  })
  it('两条链接标题一样、又读不到编号：换过去的是另一款就换成它的资料，不会新的序号配旧资料', () => {
    byNumber = { 3: 'T3', 5: 'T5' }
    const c = make({ seconds: 30 })
    c.explain({ cartIndex: 3, title: '德训鞋' })
    c.show()
    c.explain({ cartIndex: 5, title: '德训鞋' })
    wait(SWITCH_SETTLE_MS)
    expect(states.map((s) => [s.card?.cartIndex, s.card?.styleNo])).toEqual([[3, 'T3'], [5, 'T5']])
    // 这回认不出来：收起
    c.explain({ cartIndex: 9, title: '德训鞋' })
    wait(SWITCH_SETTLE_MS)
    expect(c.getState().card).toBeNull()
  })
  it('读不到编号，同一款只是换了位置（货号、资料都没变）：停住以后把号改过来，不重新计时', () => {
    const c = make({ seconds: 30 })
    c.explain({ cartIndex: 3, title: '德训鞋' })
    c.show()
    const { id, until } = c.getState().card!
    c.explain({ cartIndex: 5, title: '德训鞋' })
    expect(c.up()).toBe(3)
    wait(SWITCH_SETTLE_MS)
    expect(c.getState().card).toMatchObject({ id, until, cartIndex: 5 })
  })
  it('一下子没读到、讲解行滚出屏幕、切换时来回跳：弹着的不动', () => {
    const c = make({ seconds: 30 })
    c.explain(ex(3))
    c.show()
    const { id } = c.getState().card!
    c.explain(undefined)
    wait(5000)
    c.explain(ex(3, { unverifiedSince: AT }))
    wait(5000)
    c.explain(ex(5))
    wait(SWITCH_SETTLE_MS - 1)
    c.explain(ex(3))
    wait(5000)
    expect(c.getState().card).toMatchObject({ id, cartIndex: 3 })
  })
  it('还是这一款，只是排到了别的序号：号改过来，不重新计时', () => {
    const c = make()
    c.explain(ex(3))
    c.show()
    const { until } = c.getState().card!
    c.explain(ex(3, { cartIndex: 4 }))
    expect(c.getState().card).toMatchObject({ cartIndex: 4, until })
  })
  it('没弹着、也没开自动弹：换商品什么都不做', () => {
    const c = make()
    c.explain(ex(3))
    wait(5000)
    c.explain(ex(5))
    wait(5000)
    expect(states).toEqual([])
    expect(logs).toEqual([])
  })
})

describe('换商品时自动弹一次', () => {
  it('换一款弹一次；同一款反复报、没读到又读到、临时没核实都不再弹', () => {
    const c = make({ autoOnSwitch: true })
    c.explain(ex(3))
    wait(SWITCH_SETTLE_MS)
    expect(c.up()).toBe(3)
    wait(60_000)
    for (const e of [ex(3), undefined, ex(3), ex(3, { unverifiedSince: AT }), ex(3, { cartIndex: 7 })]) {
      c.explain(e)
      wait(10_000)
    }
    expect(logs.filter((l) => l.summary.startsWith('自动弹'))).toHaveLength(1)
    c.explain(ex(5))
    wait(SWITCH_SETTLE_MS)
    expect(c.up()).toBe(5)
    expect(logs.filter((l) => l.summary.startsWith('自动弹商品信息：5 号'))).toHaveLength(0)
    c.draw()
    expect(logs.at(-1)).toMatchObject({ summary: '自动弹商品信息：5 号（货号 T05）', status: 'succeeded' })
  })
  it('中控已经手动弹了新的这一款：不再自动弹一遍，也不重新计时', () => {
    const c = make({ autoOnSwitch: true })
    c.explain(ex(3))
    wait(60_000)
    c.explain(ex(5))
    wait(300)
    c.show()
    const { id } = c.getState().card!
    wait(3000)
    expect(c.getState().card!.id).toBe(id)
  })
  it('讲到一半才打开开关：正在讲的这一款不弹，等下一款', () => {
    const c = make()
    c.explain(ex(3))
    wait(5000)
    c.setConfig({ seconds: 5, autoOnSwitch: true })
    c.explain(ex(3))
    wait(5000)
    expect(states).toEqual([])
    c.explain(ex(5))
    wait(SWITCH_SETTLE_MS)
    expect(c.up()).toBe(5)
  })
  it('提词屏没开时换商品：不弹，也不每换一次记一条', () => {
    const c = make({ autoOnSwitch: true })
    c.setScreenOpen(false)
    c.explain(ex(3))
    wait(5000)
    expect(logs).toEqual([])
  })
  it('换到表里没有的：不弹，控制台上说为什么；之后弹成了、提词屏关了就不再说', () => {
    const c = make({ autoOnSwitch: true })
    c.explain(ex(9))
    wait(SWITCH_SETTLE_MS)
    expect(states).toEqual([{ screenOpen: true, card: null, missed: { at: AT + SWITCH_SETTLE_MS, message: '自动弹：产品信息表里没有 9 号这一款，没弹' } }])
    c.explain(ex(3))
    wait(SWITCH_SETTLE_MS)
    expect(c.getState()).toMatchObject({ card: { cartIndex: 3 } })
    expect(c.getState().missed).toBeUndefined()
    c.explain(ex(9))
    wait(SWITCH_SETTLE_MS)
    expect(c.getState().missed).toBeDefined()
    c.setScreenOpen(false)
    expect(states.at(-1)).toEqual({ screenOpen: false, card: null })
  })
  it('中控自己点的没弹成，不算软件没弹成：原因已经写在他点的地方', () => {
    const c = make()
    c.explain(ex(9))
    c.show()
    expect(states).toEqual([])
  })
  it('页面上读不到商品编号时按标题认是不是同一款；标题一样但货号不一样的也弹', () => {
    const c = make({ autoOnSwitch: true })
    c.explain({ cartIndex: 3, title: '甲' })
    wait(60_000)
    c.explain({ cartIndex: 4, title: '甲' })
    wait(60_000)
    expect(logs).toHaveLength(1)
    c.explain({ cartIndex: 4, title: '乙' })
    wait(SWITCH_SETTLE_MS)
    expect(c.up()).toBe(4)
    wait(60_000)
    byNumber = { 6: 'T6' }
    c.explain({ cartIndex: 6, title: '乙' })
    wait(SWITCH_SETTLE_MS)
    expect(c.getState().card).toMatchObject({ cartIndex: 6, styleNo: 'T6' })
  })
})
