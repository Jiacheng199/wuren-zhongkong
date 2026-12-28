// @vitest-environment jsdom
/** 正在讲解的商品的资料标签：几种状态怎么写、换品立刻换、取不到不显示 */
import { act, createElement as h } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { SessionProductRow, SessionProductsView } from '@shared/productCatalog'
import type { EngineState } from '@shared/types'
import { ConsoleApp } from './App'
import { createDemo } from './demo'
import { ExplainInfoTag, explainInfoView } from './ExplainInfoTag'
import type { ConsoleSource } from './source'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const win = window as unknown as Record<string, unknown>
let host: HTMLDivElement
let root: Root
let rows: SessionProductRow[]
let get: ReturnType<typeof vi.fn>
beforeEach(() => {
  vi.useFakeTimers()
  host = document.createElement('div')
  root = createRoot(host)
  rows = []
  get = vi.fn(async (): Promise<SessionProductsView> => ({ rows, linked: 0, withId: 0, catalog: { count: 1 } }))
  win['wzk'] = { getSessionProducts: get }
})
afterEach(() => {
  act(() => root.unmount())
  delete win['wzk']
  vi.useRealTimers()
})
const render = async (currentExplain: EngineState['currentExplain'], cartIndex = currentExplain!.cartIndex): Promise<void> => {
  await act(async () => root.render(h(ExplainInfoTag, { state: { currentExplain }, cartIndex })))
}

it('五种状态各写各的；对上了但表里没填，不写“已对上”', () => {
  const facts = [{ label: '鞋面材料', value: '牛反绒' }, { label: '跟高', value: '3 厘米' }]
  expect(explainInfoView({ info: 'linked', facts })).toEqual({ text: '资料已对上', hint: '产品信息表里有：鞋面材料、跟高', tone: 'ok' })
  expect(explainInfoView({ info: 'linked' })).toMatchObject({ text: '资料没填', tone: 'warn' })
  expect((['notFound', 'noId', 'ambiguous', 'empty'] as const).map((info) => explainInfoView({ info }).text)).toEqual(['产品表里没有', '没认出是哪款', '对上不止一款', '产品表是空的'])
})

it('显示正在讲的那一个；换成同名的另一款，旧结果立刻不算；隔 30 秒再取', async () => {
  rows = [{ cartIndex: 3, title: '甲', info: 'linked', facts: [{ label: '跟高', value: '3 厘米' }] }, { cartIndex: 5, title: '乙', info: 'notFound' }]
  await render({ cartIndex: 3, title: '甲', pageRowId: '3800000000000000001' })
  expect(host.textContent).toBe('资料已对上')
  let answer: (v: SessionProductsView) => void = () => undefined
  get.mockImplementationOnce(() => new Promise((r) => (answer = r)))
  await render({ cartIndex: 3, title: '甲', pageRowId: '3800000000000000002' })
  expect(host.textContent).toBe('')
  await act(async () => answer({ rows: [{ cartIndex: 3, title: '甲', info: 'notFound' }], linked: 0, withId: 1, catalog: { count: 1 } }))
  expect(host.textContent).toBe('产品表里没有')
  await act(async () => vi.advanceTimersByTimeAsync(30_000))
  expect(host.textContent).toBe('资料已对上')
})

it('没对上的：不说成“没有资料”，开播配置里导入的商品知识照样会用', () => {
  for (const info of ['notFound', 'noId', 'ambiguous'] as const) expect(explainInfoView({ info }).hint).toContain('回复评论只能用开播配置“商品”里导入的商品知识')
})

it('控制台：没开持续讲解、正在续弹、停了续弹、暂停中，都有且只有一个标签', async () => {
  rows = [{ cartIndex: 3, title: '甲', info: 'notFound' }]
  const demo = createDemo(0)
  const keep = { cartIndex: 3, title: '甲', count: 0, startedAt: 0 } as unknown as EngineState['keepExplain']
  const cases: [string, boolean, Partial<EngineState>][] = [
    ['正在讲解', false, {}],
    ['正在持续讲解', true, { keepExplain: keep }],
    ['没在持续讲解', true, {}],
    ['没在持续讲解', true, { mode: 'paused' }]
  ]
  for (const [text, enabled, patch] of cases) {
    const state: EngineState = { ...demo.getState(), mode: 'running', keepExplain: undefined, cart: undefined, currentExplain: { cartIndex: 3, title: '甲' }, ...patch }
    const source = {
      state, actions: demo.actions(() => 0), mediaLogs: [], appSettings: null, config: { keepExplain: { enabled, intervalSec: 30 } }, media: { settings: null, status: null },
      pageWindow: { state: null, error: null, busy: false, toggle: () => undefined }, cartRead: { available: false, status: null, busy: false, result: null, readAll: () => undefined }
    } as unknown as ConsoleSource
    await act(async () => root.render(h(ConsoleApp, { source, selfCheck: { report: null, running: false, run: () => undefined }, demo: true })))
    const status = host.querySelector('.status')!
    expect(status.textContent).toContain(text)
    expect([...status.querySelectorAll('.explain-info')].map((e) => e.textContent), `${text} ${state.mode}`).toEqual(['产品表里没有'])
  }
})

it('取不到、列表里没有这个号、旧版主程序没有这个接口：什么都不显示', async () => {
  await render({ cartIndex: 3 })
  expect(host.innerHTML).toBe('')
  get.mockRejectedValue(new Error('断了'))
  await render({ cartIndex: 4 })
  expect(host.innerHTML).toBe('')
  win['wzk'] = {}
  await render({ cartIndex: 5 })
  expect(host.innerHTML).toBe('')
})
