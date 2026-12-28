import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { HOTKEY_RETRY_MS, createTakeoverHotkeys, hotkeySelfCheck } from './takeoverHotkey'

/** taken：被别的程序或系统占着的键 */
function setup(taken: string[] = []) {
  const busy = new Set(taken)
  const callbacks = new Map<string, () => void>()
  const shortcuts = {
    register: vi.fn((acc: string, cb: () => void) => {
      if (busy.has(acc) || callbacks.has(acc)) return false
      callbacks.set(acc, cb)
      return true
    }),
    unregister: vi.fn((acc: string) => void callbacks.delete(acc))
  }
  const onTakeover = vi.fn()
  const onState = vi.fn()
  const hotkeys = createTakeoverHotkeys({ shortcuts, onTakeover, onState })
  const press = (key: string, patch: { type?: string; isAutoRepeat?: boolean } = {}): boolean => hotkeys.handleInput({ type: 'keyDown', key, isAutoRepeat: false, ...patch })
  const tries = (acc: string): number => shortcuts.register.mock.calls.filter((c) => c[0] === acc).length
  return { busy, callbacks, shortcuts, onTakeover, onState, hotkeys, press, tries }
}

describe('一键接管快捷键', () => {
  beforeEach(() => void vi.useFakeTimers())
  afterEach(() => void vi.useRealTimers())

  it('F12 被系统占着：Ctrl + F12 管用', () => {
    const t = setup(['F12'])
    t.hotkeys.start()
    expect(t.hotkeys.getState()).toEqual({ active: ['Ctrl + F12'], failed: ['F12'] })
    t.callbacks.get('Control+F12')!()
    expect(t.onTakeover).toHaveBeenCalledTimes(1)
    expect(t.hotkeys.feedbackLine()).toBe('接管快捷键：Ctrl + F12 可用；F12 没注册上（只在本软件窗口里管用）')
  })

  it('两个都注册上：都管用，不再重试', () => {
    const t = setup()
    t.hotkeys.start()
    expect(t.hotkeys.getState()).toEqual({ active: ['F12', 'Ctrl + F12'], failed: [] })
    t.callbacks.get('F12')!()
    expect(t.onTakeover).toHaveBeenCalledTimes(1)
    expect(vi.getTimerCount()).toBe(0)
    expect(t.hotkeys.feedbackLine()).toBe('接管快捷键：F12、Ctrl + F12 可用')
  })

  it('都没注册上：只报一次；占用的软件关掉后自己注册上，再报一次；注册上的不再重复注册', () => {
    const t = setup(['F12', 'Control+F12'])
    t.hotkeys.start()
    vi.advanceTimersByTime(HOTKEY_RETRY_MS * 5)
    expect(t.onState.mock.calls).toEqual([[{ active: [], failed: ['F12', 'Ctrl + F12'] }]])
    expect(t.hotkeys.feedbackLine()).toBe('接管快捷键：都没注册上（F12、Ctrl + F12）')
    t.busy.delete('Control+F12')
    vi.advanceTimersByTime(HOTKEY_RETRY_MS)
    expect(t.onState).toHaveBeenCalledTimes(2)
    expect(t.hotkeys.getState().active).toEqual(['Ctrl + F12'])
    const before = t.tries('Control+F12')
    vi.advanceTimersByTime(HOTKEY_RETRY_MS * 3)
    expect(t.tries('Control+F12')).toBe(before)
    expect(t.tries('F12')).toBeGreaterThan(before)
  })

  it('没 start（测试实例）：不占全局键，本软件窗口里按 F12 仍能接管', () => {
    const t = setup()
    vi.advanceTimersByTime(60_000)
    expect(t.press('F12')).toBe(true)
    expect(t.onTakeover).toHaveBeenCalledTimes(1)
    expect(t.shortcuts.register).not.toHaveBeenCalled()
    expect(t.onState).not.toHaveBeenCalled()
    expect(t.hotkeys.feedbackLine()).toBe('接管快捷键：没注册（测试模式）')
  })

  it('窗口里按住不放只接管一次，F12 的后续按键也不交给页面；别的键不管', () => {
    const t = setup()
    expect(t.press('F12')).toBe(true)
    expect(t.press('F12', { isAutoRepeat: true })).toBe(true)
    expect(t.press('F12', { type: 'keyUp' })).toBe(true)
    expect(t.onTakeover).toHaveBeenCalledTimes(1)
    for (const key of ['F11', 'F1', 'a', 'Enter', 'Escape']) expect(t.press(key), key).toBe(false)
    expect(t.onTakeover).toHaveBeenCalledTimes(1)
  })

  it('注册抛异常：当作没注册上，另一个键照常注册，之后还会再试', () => {
    const t = setup()
    const real = t.shortcuts.register.getMockImplementation()!
    t.shortcuts.register.mockImplementation((acc, cb) => {
      if (acc === 'F12') throw new Error('x')
      return real(acc, cb)
    })
    t.hotkeys.start()
    expect(t.hotkeys.getState()).toEqual({ active: ['Ctrl + F12'], failed: ['F12'] })
    t.shortcuts.register.mockImplementation(real)
    vi.advanceTimersByTime(HOTKEY_RETRY_MS)
    expect(t.hotkeys.getState().failed).toEqual([])
  })

  it('提告警时出错：不往外抛，下次再试时重新提', () => {
    const t = setup(['F12', 'Control+F12'])
    t.onState.mockImplementationOnce(() => {
      throw new Error('x')
    })
    expect(() => t.hotkeys.start()).not.toThrow()
    vi.advanceTimersByTime(HOTKEY_RETRY_MS * 3)
    expect(t.onState).toHaveBeenCalledTimes(2)
  })

  it('退出收尾：放掉注册上的键，不再重试', () => {
    const t = setup(['F12'])
    t.hotkeys.start()
    t.hotkeys.dispose()
    expect(t.callbacks.size).toBe(0)
    const before = t.shortcuts.register.mock.calls.length
    vi.advanceTimersByTime(60_000)
    expect(t.shortcuts.register.mock.calls.length).toBe(before)
  })
})

describe('给开播自检的结果', () => {
  it('有一个键管用就通过；F12 不管用时说明只在本软件窗口里管用；一个都没有不通过', () => {
    expect(hotkeySelfCheck({ active: ['F12', 'Ctrl + F12'], failed: [] })).toEqual({ key: 'F12、Ctrl + F12', registered: true })
    expect(hotkeySelfCheck({ active: ['Ctrl + F12'], failed: ['F12'] })).toEqual({ key: 'Ctrl + F12', registered: true, note: expect.stringContaining('只在本软件窗口里管用') })
    expect(hotkeySelfCheck({ active: [], failed: ['F12', 'Ctrl + F12'] })).toEqual({ key: 'F12、Ctrl + F12', registered: false })
  })
})
