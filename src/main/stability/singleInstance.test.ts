import { describe, expect, it, vi } from 'vitest'
import { createKeepAwake } from './keepAwake'
import { acquireSingleInstance, bringToFront, type FocusableWindow } from './singleInstance'

function fakeWindow(over: Partial<{ destroyed: boolean; minimized: boolean }> = {}) {
  const calls: string[] = []
  const window: FocusableWindow = {
    isDestroyed: () => over.destroyed ?? false,
    isMinimized: () => over.minimized ?? false,
    restore: () => void calls.push('restore'),
    show: () => void calls.push('show'),
    focus: () => void calls.push('focus')
  }
  return { window, calls }
}

function fakeApp(gotLock: boolean) {
  let listener: (() => void) | undefined
  return {
    app: {
      requestSingleInstanceLock: () => gotLock,
      on: (_event: 'second-instance', fn: () => void) => {
        listener = fn
      }
    },
    openSecond: () => listener?.(),
    hasListener: () => listener !== undefined
  }
}

describe('只允许开一个实例', () => {
  it('第一个实例：拿到锁，继续启动', () => {
    const a = fakeApp(true)
    expect(acquireSingleInstance(a.app, () => undefined)).toBe(true)
    expect(a.hasListener()).toBe(true)
  })

  it('第二个实例：拿不到锁，返回 false，也不监听任何东西', () => {
    const a = fakeApp(false)
    expect(acquireSingleInstance(a.app, () => undefined)).toBe(false)
    expect(a.hasListener()).toBe(false)
  })

  it('第二次打开时，把已有窗口带到前面（最小化的先还原）', () => {
    const a = fakeApp(true)
    const w = fakeWindow({ minimized: true })
    acquireSingleInstance(a.app, () => w.window)
    a.openSecond()
    expect(w.calls).toEqual(['restore', 'show', 'focus'])
  })

  it('没最小化就不还原；窗口还没建好或已销毁就什么都不做', () => {
    const normal = fakeWindow()
    bringToFront(normal.window)
    expect(normal.calls).toEqual(['show', 'focus'])

    const gone = fakeWindow({ destroyed: true })
    bringToFront(gone.window)
    expect(gone.calls).toEqual([])
    expect(() => bringToFront(undefined)).not.toThrow()

    const a = fakeApp(true)
    acquireSingleInstance(a.app, () => {
      throw new Error('窗口正在关闭')
    })
    expect(() => a.openSecond()).not.toThrow()
  })
})

describe('直播中防休眠', () => {
  it('开播时拦住休眠，下播放开；重复告知不重复拦', () => {
    const release = vi.fn()
    const prevent = vi.fn(() => release)
    const awake = createKeepAwake(prevent)
    expect(awake.isActive()).toBe(false)

    awake.setLive(true)
    awake.setLive(true)
    expect(prevent).toHaveBeenCalledTimes(1)
    expect(awake.isActive()).toBe(true)

    awake.setLive(false)
    awake.setLive(false)
    expect(release).toHaveBeenCalledTimes(1)
    expect(awake.isActive()).toBe(false)

    awake.setLive(true)
    expect(prevent).toHaveBeenCalledTimes(2)
  })

  it('退出时（dispose）放开', () => {
    const release = vi.fn()
    const awake = createKeepAwake(() => release)
    awake.setLive(true)
    awake.dispose()
    awake.dispose()
    expect(release).toHaveBeenCalledTimes(1)
  })

  it('系统不让拦：不抛错，下次再试', () => {
    let fail = true
    const awake = createKeepAwake(() => {
      if (fail) throw new Error('不让')
      return () => {}
    })
    expect(() => awake.setLive(true)).not.toThrow()
    expect(awake.isActive()).toBe(false)
    fail = false
    awake.setLive(true)
    expect(awake.isActive()).toBe(true)
  })
})
