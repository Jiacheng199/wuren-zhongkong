// @vitest-environment jsdom
/** 商品下面的货号和商品 ID（RD-0101）：几种情况怎么写；操作台什么时候取货号、按货号找得到 */
import { act, createElement as h } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { SessionProductRow, SessionProductsView, StyleNoLookup } from '@shared/productCatalog'
import type { CartRow, EngineState } from '@shared/types'
import { createDemo } from './demo'
import { OperatorPanel } from './OperatorPanel'
import { ProductIds, STYLE_NO_POLL_MS } from './ProductIds'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const A = '3800000000000000001'
const B = '3800000000000000002'
const win = window as unknown as Record<string, unknown>
let host: HTMLDivElement
let root: Root
let rows: SessionProductRow[]
let get: ReturnType<typeof vi.fn>
beforeEach(() => {
  vi.useFakeTimers()
  localStorage.clear()
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
  rows = []
  get = vi.fn(async (): Promise<SessionProductsView> => ({ rows, linked: 0, withId: 0, catalog: { count: 1 } }))
  win['wzk'] = { getSessionProducts: get }
})
afterEach(() => {
  act(() => root.unmount())
  host.remove()
  delete win['wzk']
  vi.useRealTimers()
})

it('有货号写货号；表里没有这个 ID、货号没填、对上两款、表是空的，各写各的；没读到 ID 就写没读到', () => {
  const text = (id?: string, styleNos?: StyleNoLookup): string => {
    act(() => root.render(h(ProductIds, { ...(id ? { id } : {}), ...(styleNos ? { styleNos } : {}) })))
    return host.textContent!
  }
  expect(text(A, ['T01-黑', 'T01-棕'])).toBe(`货号 T01-黑、T01-棕ID ${A}`)
  // 地方不够时会截短，鼠标停上去看得全
  expect(host.querySelector('.pid-style')!.getAttribute('title')).toBe('公司货号：T01-黑、T01-棕')
  expect(text(A, 'notFound')).toBe(`货号 表里没有ID ${A}`)
  expect(text(A, [])).toBe(`货号 没读到ID ${A}`)
  expect(text(A, 'ambiguous')).toBe(`货号 对上不止一款ID ${A}`)
  expect(text(A, 'empty')).toBe(`货号 产品表是空的ID ${A}`)
  // 货号还没取到：先只写 ID，不说“没有”
  expect(text(A)).toBe(`ID ${A}`)
  expect(text()).toBe('商品 ID 没读到')
})

const cartRow = (cartIndex: number, extra: Partial<CartRow> = {}): CartRow => ({ cartIndex, title: `商品${cartIndex}`, price: 99, explaining: false, ...extra })
const show = async (cart: CartRow[]): Promise<void> => {
  const state = { ...createDemo(1).getState(), mode: 'running', cart, cartUpdatedAt: 1 } as EngineState
  const props = { state, page: { separate: false, summoned: true }, actions: { explainNow: vi.fn() }, readOnly: false, now: 1, cartRead: { available: false, status: null, busy: false, result: null, readAll: vi.fn() } }
  await act(async () => root.render(h(OperatorPanel, props as unknown as Parameters<typeof OperatorPanel>[0])))
}
const lines = (): string[] => [...host.querySelectorAll('.op-row')].map((r) => `${r.querySelector('.op-idx')!.textContent} ${r.querySelector('.op-sub')!.textContent}`)

it('操作台：每一行带货号和 ID，不像商品 ID 的行标识不显示；换了商品马上再取，平时隔一会儿取一次，折叠着不取', async () => {
  rows = [{ cartIndex: 1, title: '商品1', info: 'linked', productId: A, styleNos: ['T01'] }]
  await show([cartRow(1, { pageRowId: A }), cartRow(2, { pageRowId: 'row-2' }), cartRow(3)])
  expect(lines()).toEqual([`1 货号 T01ID ${A}`, '2 商品 ID 没读到', '3 商品 ID 没读到'])
  expect(host.textContent).not.toContain('row-2')
  expect(get).toHaveBeenCalledTimes(1)

  // 同一批商品重新读到，不多取
  await show([cartRow(1, { pageRowId: A, explaining: true }), cartRow(2, { pageRowId: 'row-2' }), cartRow(3)])
  expect(get).toHaveBeenCalledTimes(1)

  // 1 号换成了另一款：旧货号立刻不写在它下面
  let answer: (v: SessionProductsView) => void = () => undefined
  get.mockImplementationOnce(() => new Promise((r) => (answer = r)))
  await show([cartRow(1, { pageRowId: B })])
  expect(lines()).toEqual([`1 ID ${B}`])
  await act(async () => answer({ rows: [{ cartIndex: 1, title: '商品1', info: 'notFound', productId: B, styleNos: 'notFound' }], linked: 0, withId: 1, catalog: { count: 1 } }))
  expect(lines()).toEqual([`1 货号 表里没有ID ${B}`])

  // 飞书补上以后，隔一会儿自己出来；取不到时留着上一次的
  rows = [{ cartIndex: 1, title: '商品1', info: 'linked', productId: B, styleNos: ['T02'] }]
  await act(async () => vi.advanceTimersByTimeAsync(STYLE_NO_POLL_MS))
  expect(lines()).toEqual([`1 货号 T02ID ${B}`])
  get.mockRejectedValueOnce(new Error('x'))
  await act(async () => vi.advanceTimersByTimeAsync(STYLE_NO_POLL_MS))
  expect(lines()).toEqual([`1 货号 T02ID ${B}`])

  const count = get.mock.calls.length
  await act(async () => host.querySelector<HTMLButtonElement>('.op-fold')!.click())
  await act(async () => vi.advanceTimersByTimeAsync(STYLE_NO_POLL_MS * 3))
  expect(get).toHaveBeenCalledTimes(count)
})

it('操作台：查找框写明能按什么找，打货号只剩那一行；旧版主程序没有这个接口也不报错', async () => {
  rows = [{ cartIndex: 2, title: '商品2', info: 'linked', productId: B, styleNos: ['T02-棕'] }]
  const cart = [cartRow(1, { pageRowId: A }), cartRow(2, { pageRowId: B })]
  await show(cart)
  const input = host.querySelector<HTMLInputElement>('.op-input')!
  expect(input.placeholder).toBe('序号、名称、货号或商品 ID')
  const type = (v: string) =>
    act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, v)
      input.dispatchEvent(new Event('input', { bubbles: true }))
    })
  await type('t02')
  expect(lines()).toEqual([`2 货号 T02-棕ID ${B}`])
  await type(A)
  expect(lines()).toEqual([`1 ID ${A}`])
  await type('')
  win['wzk'] = {}
  await show([...cart, cartRow(3)])
  await act(async () => vi.advanceTimersByTimeAsync(STYLE_NO_POLL_MS))
  expect(lines()).toHaveLength(3)
})
