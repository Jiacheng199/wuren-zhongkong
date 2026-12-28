// @vitest-environment jsdom
/** 往下滚着看告警时来了新的待处理：滚回最上面；别的变化不动，免得鼠标底下换了东西 */
import { act, createElement as h } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, expect, it, vi } from 'vitest'
import type { ActionRecord, EngineState } from '@shared/types'
import { ConsoleApp } from './App'
import { createDemo } from './demo'
import { useLiveSource } from './source'

afterEach(() => vi.unstubAllGlobals())

it('来了新的、排在最前面的待处理才滚回最上面', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const base = createDemo(Date.now()).getState()
  const card = (id: string, kind: ActionRecord['kind'] = 'explain', at = 0): ActionRecord => ({ ...base.pending[0]!, id, kind, deadlineAt: Date.now() + 9000 + at })
  let push: (s: EngineState) => void = () => undefined
  vi.stubGlobal('wzk', { getState: async () => ({ ...base, pending: [] }), onState: (l: typeof push) => ((push = l), () => undefined), getConfig: async () => ({}), recentLogs: async () => [] })
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  const Live = () => h(ConsoleApp, { source: useLiveSource(), selfCheck: { report: null, running: false, run: () => undefined }, demo: false })
  await act(async () => root.render(h(Live)))
  const fixed = host.querySelector('.wzk-fixed')!
  /** 滚下去 200，再换成这几张，看停在哪 */
  const after = async (...pending: ActionRecord[]): Promise<number> => {
    fixed.scrollTop = 200
    await act(async () => push({ ...base, pending }))
    return fixed.scrollTop
  }
  try {
    const a = card('a')
    const reply = card('b', 'replyComment')
    expect(await after(a)).toBe(0)
    expect(await after({ ...a })).toBe(200)
    // 新来的排在后面：前面那张还在处理，不动
    expect(await after(a, reply)).toBe(200)
    // 前面那张处理完，后面的顶上来：不是新来的，不动
    expect(await after(reply)).toBe(200)
    expect(await after(reply, card('c'))).toBe(0)
    expect(await after()).toBe(200)
  } finally {
    act(() => root.unmount())
    host.remove()
  }
})
