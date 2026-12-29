/**
 * 帧心跳（主进程一侧）：假时钟、假 webContents、手动喂心跳。
 */
import { EventEmitter } from 'node:events'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { FrameBeat } from '../../preload/page/protocol'
import { createRenderWatch, type RenderStatus, type RenderWatchContents } from './renderWatch'

class FakeContents extends EventEmitter implements RenderWatchContents {
  loading = false
  destroyed = false
  isLoading(): boolean {
    return this.loading
  }
  isDestroyed(): boolean {
    return this.destroyed
  }
  startLoading(): void {
    this.loading = true
    this.emit('did-start-loading')
    this.emit('did-start-navigation', { isMainFrame: true, isSameDocument: false })
  }
  /** 页面里插了一个小框架（iframe），或者页面自己换了一下网址里的参数：页面还是原来那一页 */
  subframeLoad(): void {
    this.emit('did-start-loading')
    this.emit('did-start-navigation', { isMainFrame: false, isSameDocument: false })
    this.emit('did-stop-loading')
    this.emit('did-start-navigation', { isMainFrame: true, isSameDocument: true })
  }
  stopLoading(): void {
    this.loading = false
    this.emit('did-stop-loading')
  }
}

function setup(loading = false) {
  const wc = new FakeContents()
  wc.loading = loading
  let listener: ((b: FrameBeat) => void) | undefined
  const bridge = {
    onFrames(l: (b: FrameBeat) => void) {
      listener = l
      return () => void (listener = undefined)
    }
  }
  const events: string[] = []
  const statuses: RenderStatus[] = []
  const watch = createRenderWatch({
    webContents: wc,
    bridge,
    onStalled: (info) => events.push(`停了 ${info.sinceMs}`),
    onRecovered: (info) => events.push(`恢复 ${info.stalledMs}`),
    onChange: (s) => statuses.push(s)
  })
  /** 页面报一次心跳：这 2 秒画了几帧 */
  const beat = (frames: number): void => listener?.({ frames, ms: 2000, visible: true, at: Date.now() })
  /** 让时间走 ms 毫秒，每 2 秒报一次心跳 */
  const run = (ms: number, frames: number | null): void => {
    for (let t = 0; t < ms; t += 2000) {
      vi.advanceTimersByTime(Math.min(2000, ms - t))
      if (frames !== null) beat(frames)
    }
  }
  return { wc, watch, events, statuses, beat, run, hasListener: () => !!listener }
}

beforeEach(() => {
  vi.useFakeTimers()
  vi.setSystemTime(1_000_000)
})
afterEach(() => vi.useRealTimers())

describe('帧心跳', () => {
  it('刚开始没见过帧是 unknown；有帧就是 ok', () => {
    const { watch, beat } = setup()
    expect(watch.getStatus()).toBe('unknown')
    beat(120)
    expect(watch.getStatus()).toBe('ok')
    expect(watch.getInfo()).toMatchObject({ status: 'ok', fps: 60, loading: false })
  })

  it('noFrameMs：多久没有新帧了；加载时没有，加载完重新算', () => {
    const { wc, watch, run } = setup()
    run(4000, 60)
    expect(watch.getInfo().noFrameMs).toBe(0)
    run(8000, 0)
    expect(watch.getInfo()).toMatchObject({ status: 'stalled', noFrameMs: 8000 })
    wc.startLoading()
    expect(watch.getInfo().noFrameMs).toBeUndefined()
    vi.advanceTimersByTime(3000)
    wc.stopLoading()
    vi.advanceTimersByTime(1000)
    expect(watch.getInfo().noFrameMs).toBe(1000)
  })

  it('一直有帧：不报停', () => {
    const { watch, events, run } = setup()
    run(60_000, 100)
    expect(watch.getStatus()).toBe('ok')
    expect(events).toEqual([])
  })

  it('心跳照来但一帧都没有，满 6 秒算停了，只报一次；又有帧了报一次恢复', () => {
    const { watch, events, run, statuses } = setup()
    run(4000, 100)
    run(4000, 0)
    // 最后一次有帧在第 4 秒，到第 8 秒才 4 秒，还没停
    expect(watch.getStatus()).toBe('ok')
    run(2000, 0)
    expect(watch.getStatus()).toBe('stalled')
    expect(events).toEqual(['停了 6000'])
    run(20_000, 0)
    expect(events).toEqual(['停了 6000'])
    run(2000, 30)
    expect(watch.getStatus()).toBe('ok')
    expect(events).toEqual(['停了 6000', '恢复 22000'])
    expect(statuses).toEqual(['ok', 'stalled', 'ok'])
  })

  it('连心跳都没有了（页面的脚本卡住）：也算停了', () => {
    const { watch, events, run } = setup()
    run(2000, 60)
    run(6000, null)
    expect(watch.getStatus()).toBe('stalled')
    expect(events).toEqual(['停了 6000'])
  })

  it('从开始就一帧都没有：从开始看的时候起算 6 秒', () => {
    const { watch, events, run } = setup()
    run(5000, 0)
    expect(watch.getStatus()).toBe('unknown')
    run(1000, 0)
    expect(watch.getStatus()).toBe('stalled')
    expect(events).toHaveLength(1)
  })

  it('页面在加载 / 跳转：不判断（unknown），加载完从那一刻重新计时', () => {
    const { wc, watch, events, run } = setup()
    run(2000, 60)
    wc.startLoading()
    expect(watch.getStatus()).toBe('unknown')
    // 加载了 30 秒，期间没有帧也不算停；上一份文档最后的心跳也不算数
    run(30_000, 0)
    expect(watch.getStatus()).toBe('unknown')
    expect(events).toEqual([])
    wc.stopLoading()
    run(4000, 0)
    expect(watch.getStatus()).toBe('unknown')
    expect(events).toEqual([])
    run(2000, 0)
    expect(watch.getStatus()).toBe('stalled')
  })

  it('只是页面里的小框架在加载：不重新计时，该算停的照样算停，一直不变回“不判断”（RD-0026）', () => {
    const { wc, watch, events, run } = setup()
    run(2000, 60)
    for (let i = 0; i < 6; i++) {
      wc.subframeLoad()
      run(4000, 0)
    }
    expect(events).toEqual(['停了 6000'])
    expect(watch.getInfo()).toMatchObject({ status: 'stalled', noFrameMs: 24_000 })
    wc.subframeLoad()
    expect(watch.getInfo()).toMatchObject({ status: 'stalled', noFrameMs: 24_000 })
  })

  it('一开始页面就在加载：加载完之前不判断', () => {
    const { wc, watch, events, run } = setup(true)
    run(20_000, null)
    expect(watch.getStatus()).toBe('unknown')
    wc.stopLoading()
    run(2000, 90)
    expect(watch.getStatus()).toBe('ok')
    expect(events).toEqual([])
  })

  it('渲染进程崩溃：不判断，直到重新加载完', () => {
    const { wc, watch, events, run } = setup()
    run(2000, 60)
    wc.emit('render-process-gone', {}, { reason: 'crashed' })
    run(30_000, null)
    expect(watch.getStatus()).toBe('unknown')
    expect(events).toEqual([])
    wc.startLoading()
    wc.stopLoading()
    run(2000, 60)
    expect(watch.getStatus()).toBe('ok')
  })

  it('停着的时候页面重新加载：加载完有帧了才报恢复，期间不重复报停', () => {
    const { wc, watch, events, run } = setup()
    run(2000, 60)
    run(8000, 0)
    expect(events).toEqual(['停了 6000'])
    wc.startLoading()
    expect(watch.getStatus()).toBe('unknown')
    wc.stopLoading()
    // 加载完还是没帧：又停了，但不重复报
    run(8000, 0)
    expect(watch.getStatus()).toBe('stalled')
    expect(events).toEqual(['停了 6000'])
    run(2000, 60)
    expect(events).toEqual(['停了 6000', '恢复 12000'])
  })

  it('webContents 销毁了就自己停；dispose 后不再回调', () => {
    const { wc, watch, events, run, hasListener } = setup()
    run(2000, 60)
    wc.destroyed = true
    wc.emit('destroyed')
    expect(hasListener()).toBe(false)
    run(30_000, null)
    expect(events).toEqual([])
    watch.dispose()
  })
})
