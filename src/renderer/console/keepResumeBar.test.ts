// @vitest-environment jsdom
/** 持续讲解那一条上的按钮：没接上不说“已接上”，过时的说明自己收掉；点“不接了”“停止”以后，同一个位置马上换成别的按钮，防双击点错 */
import { act, createElement as h } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { ActionRecord, EngineState } from '@shared/types'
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
const keeping: EngineState = { ...base, keepExplain: { cartIndex: 3, since: 0, count: 1 } }
/** 和引擎一样：停了就不再等、不再续弹 */
const stopKeepExplain = vi.fn(async () => push(base))

/** 第一行下面的小字：在等什么，或者点了按钮以后的说明 */
const sub = (): string | undefined => host.querySelector('.keep-resume-sub')?.textContent ?? undefined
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

it('点“现在接上”留下的说明：这一号有了结果就收掉，写回在等什么；接上了也不留在下面', async () => {
  const pop = (status: ActionRecord['status'], cartIndex = 3): ActionRecord => ({ id: `${status}-${cartIndex}`, kind: 'explainPop', feature: 'F2', level: 'confirm', reason: { type: 'manual', by: 'operator' }, cartIndex, summary: '再弹一次讲解卡', createdAt: Date.now(), status, statusAt: Date.now() })
  await show(waiting)
  explainNow.mockResolvedValueOnce({ ok: true, message: '去页面上找 3 号了' })
  await click('现在接上')
  await show({ ...waiting, recent: [pop('executing'), pop('failed', 5)] })
  expect(sub()).toBe('去页面上找 3 号了')
  await show({ ...waiting, recent: [pop('failed')] })
  expect(sub()).toBe('这一行读不到，读到就接')

  // 连点两下：第二下说“正在执行”，随后真的接上了
  await act(async () => vi.advanceTimersByTime(1000))
  explainNow.mockResolvedValueOnce({ ok: false, message: '3 号有动作正在执行，稍等一下' })
  await click('现在接上')
  expect(sub()).toBe('3 号有动作正在执行，稍等一下')
  await show(keeping)
  expect(host.textContent).toContain('正在持续讲解 3 号')
  expect(host.textContent).not.toContain('稍等一下')
})

it('还没读到谁在讲解时点“不接了”：这一条原地留 1 秒，下面的“一键接管”不会移到鼠标底下', async () => {
  const unread: EngineState = { ...base, cart: [], currentExplain: undefined }
  stopKeepExplain.mockImplementationOnce(async () => push(unread))
  await show({ ...unread, keepWaiting: { reason: 'unread' } })
  await click('不接了')
  expect(host.querySelector('.keep-resume')?.textContent).toBe('不续弹了刚停下')
  expect(host.querySelector('.keep-resume button')).toBeNull()
  await act(async () => vi.advanceTimersByTime(1000))
  expect(host.querySelector('.keep-resume')).toBeNull()
})

it.each([
  ['不接了', waiting],
  ['停止', keeping]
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
