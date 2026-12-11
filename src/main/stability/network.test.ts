import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createNetworkWatch } from './network'

beforeEach(() => {
  vi.useFakeTimers()
  vi.setSystemTime(new Date('2026-12-13T20:00:00+08:00'))
})
afterEach(() => vi.useRealTimers())

function setup() {
  let online = true
  const onOffline = vi.fn()
  const onOnline = vi.fn()
  const watch = createNetworkWatch({ isOnline: () => online, onOffline, onOnline })
  watch.start()
  return { watch, onOffline, onOnline, set: (v: boolean) => (online = v) }
}

describe('断网检测', () => {
  it('一直在线：什么都不触发', () => {
    const t = setup()
    vi.advanceTimersByTime(60_000)
    expect(t.onOffline).not.toHaveBeenCalled()
    expect(t.onOnline).not.toHaveBeenCalled()
    expect(t.watch.isOffline()).toBe(false)
  })

  it('连续断网满 3 秒才算断网，只触发一次', () => {
    const t = setup()
    t.set(false)
    vi.advanceTimersByTime(3000)
    expect(t.onOffline).not.toHaveBeenCalled()
    vi.advanceTimersByTime(1000)
    expect(t.onOffline).toHaveBeenCalledTimes(1)
    expect(t.watch.isOffline()).toBe(true)
    vi.advanceTimersByTime(120_000)
    expect(t.onOffline).toHaveBeenCalledTimes(1)
  })

  it('网络抖一下（断 2 秒又好）不算断网；反复抖也不算', () => {
    const t = setup()
    for (let i = 0; i < 20; i++) {
      t.set(false)
      vi.advanceTimersByTime(2000)
      t.set(true)
      vi.advanceTimersByTime(2000)
    }
    expect(t.onOffline).not.toHaveBeenCalled()
  })

  it('断网后，连续在线满 5 秒才算恢复；刚连上又掉不来回切', () => {
    const t = setup()
    t.set(false)
    vi.advanceTimersByTime(5000)
    expect(t.onOffline).toHaveBeenCalledTimes(1)

    // 连上 3 秒又掉：不算恢复，也不会再触发一次断网
    t.set(true)
    vi.advanceTimersByTime(3000)
    t.set(false)
    vi.advanceTimersByTime(10_000)
    expect(t.onOnline).not.toHaveBeenCalled()
    expect(t.onOffline).toHaveBeenCalledTimes(1)

    t.set(true)
    vi.advanceTimersByTime(4000)
    expect(t.onOnline).not.toHaveBeenCalled()
    vi.advanceTimersByTime(2000)
    expect(t.onOnline).toHaveBeenCalledTimes(1)
    expect(t.watch.isOffline()).toBe(false)
  })

  it('恢复后再断，会再触发一次', () => {
    const t = setup()
    t.set(false)
    vi.advanceTimersByTime(5000)
    t.set(true)
    vi.advanceTimersByTime(7000)
    t.set(false)
    vi.advanceTimersByTime(5000)
    expect(t.onOffline).toHaveBeenCalledTimes(2)
    expect(t.onOnline).toHaveBeenCalledTimes(1)
  })

  it('读网络状态出错：当这次没读', () => {
    let fail = false
    const onOffline = vi.fn()
    const watch = createNetworkWatch({
      isOnline: () => {
        if (fail) throw new Error('读不了')
        return true
      },
      onOffline,
      onOnline: vi.fn()
    })
    watch.start()
    fail = true
    vi.advanceTimersByTime(30_000)
    expect(onOffline).not.toHaveBeenCalled()
  })

  it('stop 之后不再读', () => {
    const t = setup()
    t.watch.stop()
    t.set(false)
    vi.advanceTimersByTime(30_000)
    expect(t.onOffline).not.toHaveBeenCalled()
    expect(vi.getTimerCount()).toBe(0)
  })
})
