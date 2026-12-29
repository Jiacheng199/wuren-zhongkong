// @vitest-environment jsdom
/** 持续讲解那一条上的按钮：没接上不说“已接上”；点“不接了”“停止”以后，同一个位置马上换成“接上持续讲解”，防双击点反 */
import { act, createElement as h } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { EngineState } from '@shared/types'
import { ConsoleApp } from './App'
import { createDemo } from './demo'
import { useLiveSource } from './source'

let host: HTMLDivElement
let root: Root
let push: (s: EngineState) => void
const explainNow = vi.fn(async (_n: number): Promise<{ ok: boolean; message?: string }> => ({ ok: true }))
/** 3 号在讲解，没在持续讲解 */
const base: EngineState = { ...createDemo(Date.now()).getState(), keepExplain: undefined, pending: [], alerts: [] }
const waiting: EngineState = { ...base, keepWaiting: { reason: 'rowAway', cartIndex: 3 } }
/** 和引擎一样：停了就不再等、不再续弹 */
const stopKeepExplain = vi.fn(async () => push(base))

const show = (s: EngineState): Promise<void> => act(async () => push(s))
const button = (text: string): HTMLButtonElement | undefined => [...host.querySelectorAll('button')].find((b) => b.textContent === text)
const click = (text: string): Promise<void> => act(async () => button(text)!.click())

beforeEach(async () => {
  vi.useFakeTimers()
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('wzk', {
    getState: async () => base,
    onState: (l: typeof push) => ((push = l), () => undefined),
    getConfig: async () => ({}),
    recentLogs: async () => [],
    explainNow,
    stopKeepExplain
  })
  host = document.body.appendChild(document.createElement('div'))
  root = createRoot(host)
  const Live = () => h(ConsoleApp, { source: useLiveSource(), selfCheck: { report: null, running: false, run: () => undefined }, demo: false })
  await act(async () => root.render(h(Live)))
})
afterEach(() => {
  act(() => root.unmount())
  host.remove()
  vi.clearAllMocks()
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

it('点“现在接上”只是开始去找：不说“已接上”，照旧写在等什么；排队、没接成的说明照样显示', async () => {
  const sub = (): string | undefined => host.querySelector('.keep-resume-sub')?.textContent ?? undefined
  await show(waiting)
  await click('现在接上')
  expect(explainNow).toHaveBeenCalledWith(3)
  expect(host.textContent).not.toContain('已接上')
  expect(sub()).toBe('这一行读不到，读到就接')

  explainNow.mockResolvedValueOnce({ ok: true, message: '已排队，前面还有 1 个动作' })
  await click('现在接上')
  expect(sub()).toBe('已排队，前面还有 1 个动作')
  explainNow.mockResolvedValueOnce({ ok: false, message: '3 号有动作正在执行，稍等一下' })
  await click('现在接上')
  expect(sub()).toBe('3 号有动作正在执行，稍等一下')
})

it.each([
  ['不接了', waiting],
  ['停止', { ...base, keepExplain: { cartIndex: 3, since: 0, count: 1 } }]
] as const)('连点两下“%s”：第二下落在“接上持续讲解”上，不算；1 秒后能点', async (label, state) => {
  await show(state)
  await click(label)
  expect(stopKeepExplain).toHaveBeenCalledOnce()
  await click('接上持续讲解')
  expect(explainNow).not.toHaveBeenCalled()
  await act(async () => vi.advanceTimersByTime(1000))
  await click('接上持续讲解')
  expect(explainNow).toHaveBeenCalledWith(3)
})
