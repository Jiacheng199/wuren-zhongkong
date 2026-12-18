import { describe, expect, it, vi } from 'vitest'
import { NO_PANELS, footerMark, loadPanels } from './panels'

describe('底部入口按钮看得出哪个面板开着', () => {
  it('正显示的、被挡在后面的、没开的各不一样', () => {
    const panels = { open: ['config', 'recap'] as const, top: 'recap' as const }
    expect(footerMark({ open: [...panels.open], top: panels.top }, 'recap').className).toBe(' is-open')
    expect(footerMark({ open: [...panels.open], top: panels.top }, 'config').className).toBe(' is-behind')
    expect(footerMark({ open: [...panels.open], top: panels.top }, 'feedback')).toEqual({ className: '', note: '' })
  })
  it('提词屏是独立窗口，从不标记', () => {
    expect(footerMark({ open: ['config'], top: 'config' }, 'prompter').className).toBe('')
  })
})

describe('取面板状态', () => {
  it('没有接口、接口出错、返回的不像样：都当作一个没开', async () => {
    expect(await loadPanels(undefined)).toBe(NO_PANELS)
    expect(await loadPanels({})).toBe(NO_PANELS)
    expect(await loadPanels({ getPanels: vi.fn().mockRejectedValue(new Error('x')) })).toBe(NO_PANELS)
    expect(await loadPanels({ getPanels: vi.fn().mockResolvedValue(null) })).toBe(NO_PANELS)
  })
  it('正常时原样返回', async () => {
    const state = { open: ['feedback' as const], top: 'feedback' as const }
    expect(await loadPanels({ getPanels: vi.fn().mockResolvedValue(state) })).toBe(state)
  })
})
