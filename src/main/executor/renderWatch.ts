/**
 * 帧心跳：看百应页面还在不在刷新。
 *
 * 为什么要有：百应页面收到后台时放在一个透明、不拦鼠标的窗口里（见 src/main/windows.ts 的 PageWindowControl）。
 * q 路在 Windows 实机上见过这种窗口约 20 分钟完全不刷新（requestAnimationFrame 一帧都没有）。
 * 页面不刷新时虚拟列表不会画出新的行、滚轮滚不动，软件找不到商品、点不准。所以要一直盯着，停了先告警，一直不恢复再退回人工（见 ./stallGuard）。
 *
 * 做法：页面里的预加载脚本数 requestAnimationFrame，约每 2 秒报一次这段时间画了几帧（bridge.onFrames）。
 * 这里记下最近一次“有新帧”的时刻，连续 stallMs（默认 6 秒）没有新帧就算停了。
 * 页面的脚本整个卡死时连心跳都报不上来，也一样算“没有新帧”。
 *
 * 不误报：整个页面在加载、跳转（主框架 did-start-navigation 到 did-stop-loading 之间）、渲染进程崩溃之后还没重新加载时，
 * 状态是 unknown，不判断；加载完从那一刻起重新计时。
 * 不漏报：页面里的小框架（iframe）加载也会触发 did-start-loading / did-stop-loading，但页面还是原来那一页，不能重新计时（RD-0026）。
 *
 * 用法（集成会话在 src/main/index.ts 里接，页面桥建好之后）：
 *
 *   const watch = createRenderWatch({
 *     webContents: mainWindow.page.webContents,
 *     bridge,                                   // installPageAdapter(...).bridge 或只读的页面桥都行
 *   })
 *   createStallGuard({ watch, ... })            // 停了以后告警、暂停、调出，见 ./stallGuard
 *   PageWindowState.rendering = watch.getStatus()
 *   // 不用时 watch.dispose()（webContents 销毁时会自己停）
 */
import type { FrameBeat } from '../../preload/page/protocol'

export type RenderStatus = 'ok' | 'stalled' | 'unknown'

/** 只用到 webContents 的这几样，写成最小接口方便测试 */
export interface RenderWatchContents {
  on(event: 'did-start-navigation' | 'did-stop-loading' | 'render-process-gone' | 'destroyed', listener: (...args: any[]) => void): unknown
  removeListener(event: 'did-start-navigation' | 'did-stop-loading' | 'render-process-gone' | 'destroyed', listener: (...args: any[]) => void): unknown
  isLoading(): boolean
  isDestroyed(): boolean
}

export interface RenderStallInfo {
  /** 最后一次有新帧是什么时候（主进程的时钟）；从开始看就没见过新帧时是开始计时的时刻 */
  lastFrameAt: number
  /** 已经多久没有新帧了，毫秒 */
  sinceMs: number
  /** 最后一次收到心跳是什么时候（收到过才有）。心跳也停了 = 页面的脚本卡住了，不只是不画 */
  lastBeatAt?: number
}

export interface RenderRecoverInfo {
  /** 停了多久，毫秒（从判定停了算起） */
  stalledMs: number
}

export interface RenderWatchOptions {
  webContents: RenderWatchContents
  bridge: { onFrames(listener: (beat: FrameBeat) => void): () => void }
  /** 连续多久没有新帧算停了，毫秒，默认 6000 */
  stallMs?: number
  /** 多久检查一次，毫秒，默认 1000 */
  checkMs?: number
  /** 停了（每次从“没停”变成“停了”调一次） */
  onStalled?: (info: RenderStallInfo) => void
  /** 停了之后又有新帧了（和 onStalled 成对，一次停只调一次） */
  onRecovered?: (info: RenderRecoverInfo) => void
  /** 状态每次变化都调（ok / stalled / unknown），用来更新 PageWindowState.rendering */
  onChange?: (status: RenderStatus) => void
  now?: () => number
  setInterval?: (fn: () => void, ms: number) => unknown
  clearInterval?: (handle: unknown) => void
}

export interface RenderWatch {
  getStatus(): RenderStatus
  /** 最近一次有新帧的时刻、最近一次心跳的帧率（帧 / 秒），给排查用 */
  getInfo(): { status: RenderStatus; lastFrameAt?: number; lastBeatAt?: number; fps?: number; loading: boolean; /** 多久没有新帧了，毫秒；正在加载或崩溃了没有 */ noFrameMs?: number }
  dispose(): void
}

export const RENDER_STALL_MS = 6000

export function createRenderWatch(options: RenderWatchOptions): RenderWatch {
  const { webContents: wc } = options
  const now = options.now ?? Date.now
  const stallMs = Math.max(1000, options.stallMs ?? RENDER_STALL_MS)
  const checkMs = Math.max(100, options.checkMs ?? 1000)
  const setTimer = options.setInterval ?? ((fn: () => void, ms: number) => setInterval(fn, ms))
  const clearTimer = options.clearInterval ?? ((h: unknown) => clearInterval(h as ReturnType<typeof setInterval>))

  let status: RenderStatus = 'unknown'
  /** 整个页面正在加载 / 跳转；或者渲染进程没了、还没重新加载 */
  let loading = wc.isLoading()
  let gone = false
  /** 从这个时刻起算“多久没有新帧” */
  let clockFrom = now()
  /** 收到过新帧（这一轮加载以来） */
  let lastFrameAt: number | undefined
  let lastBeatAt: number | undefined
  let fps: number | undefined
  /** 已经报过 onStalled、还没报 onRecovered */
  let stalledSince: number | undefined
  let disposed = false

  const setStatus = (next: RenderStatus): void => {
    if (next === status) return
    status = next
    options.onChange?.(status)
  }

  const recovered = (): void => {
    if (stalledSince === undefined) return
    const stalledMs = Math.max(0, now() - stalledSince)
    stalledSince = undefined
    options.onRecovered?.({ stalledMs })
  }

  function check(): void {
    if (disposed) return
    if (loading || gone) return setStatus('unknown')
    const at = now()
    const from = lastFrameAt ?? clockFrom
    if (at - from >= stallMs) {
      setStatus('stalled')
      if (stalledSince === undefined) {
        stalledSince = at
        options.onStalled?.({ lastFrameAt: from, sinceMs: at - from, ...(lastBeatAt !== undefined ? { lastBeatAt } : {}) })
      }
      return
    }
    // 还没到判定时间：这一轮加载以来见过新帧就是 ok，没见过就还是 unknown
    setStatus(lastFrameAt !== undefined ? 'ok' : 'unknown')
  }

  const onBeat = (beat: FrameBeat): void => {
    if (disposed) return
    const at = now()
    lastBeatAt = at
    fps = beat.ms > 0 ? Math.round((beat.frames * 1000) / beat.ms) : undefined
    // 加载期间也可能收到上一份文档最后的心跳，不算数
    if (loading || gone) return
    if (beat.frames > 0) {
      lastFrameAt = at
      setStatus('ok')
      recovered()
    } else {
      check()
    }
  }

  const onStartNavigation = (event: { isMainFrame: boolean; isSameDocument: boolean }): void => {
    if (!event.isMainFrame || event.isSameDocument) return
    loading = true
    setStatus('unknown')
  }
  const onStopLoading = (): void => {
    // 只是小框架加载完了：还是原来那一页，接着计时
    if (!loading && !gone) return
    loading = false
    gone = false
    // 新的文档：从现在起重新计时，之前的帧不算
    clockFrom = now()
    lastFrameAt = undefined
    check()
  }
  const onGone = (): void => {
    gone = true
    lastFrameAt = undefined
    setStatus('unknown')
  }
  const onDestroyed = (): void => dispose()

  const offFrames = options.bridge.onFrames(onBeat)
  wc.on('did-start-navigation', onStartNavigation)
  wc.on('did-stop-loading', onStopLoading)
  wc.on('render-process-gone', onGone)
  wc.on('destroyed', onDestroyed)
  const timer = setTimer(check, checkMs)

  function dispose(): void {
    if (disposed) return
    disposed = true
    clearTimer(timer)
    offFrames()
    if (!wc.isDestroyed()) {
      wc.removeListener('did-start-navigation', onStartNavigation)
      wc.removeListener('did-stop-loading', onStopLoading)
      wc.removeListener('render-process-gone', onGone)
      wc.removeListener('destroyed', onDestroyed)
    }
  }

  return {
    getStatus: () => status,
    getInfo: () => ({ status, ...(lastFrameAt !== undefined ? { lastFrameAt } : {}), ...(lastBeatAt !== undefined ? { lastBeatAt } : {}), ...(fps !== undefined ? { fps } : {}), loading: loading || gone, ...(loading || gone ? {} : { noFrameMs: now() - (lastFrameAt ?? clockFrom) }) }),
    dispose
  }
}
