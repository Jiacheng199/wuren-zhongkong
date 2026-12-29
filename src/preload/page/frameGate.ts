import type { LocateResultEx } from './protocol'

/** 隐藏页可能降到每秒一帧，最多等这么久。和主进程滚动列表时等的时间一样 */
export const FRAME_WAIT_MS = 1100

export interface FrameTimers {
  requestFrame(cb: () => void): unknown
  setTimeout(cb: () => void, ms: number): unknown
  clearTimeout(handle: unknown): void
  now(): number
}

/** 软件让页面滚动以后，页面要到下一帧才派发滚动事件、重画列表。在那之前读到的按钮位置是旧的 */
export function createFrameGate(timers: FrameTimers) {
  let seq = 0
  let drawn = 0
  let drawnAt = timers.now()
  const drew = (): void => { drawnAt = timers.now() }
  return {
    /** 页面画了一帧（帧心跳一直在数，每一帧都来说一声） */
    drew,
    /** 有一阵子没画了：页面可能已经停止刷新，看到的位置不一定还对（RD-0026） */
    stopped: (): boolean => timers.now() - drawnAt > FRAME_WAIT_MS,
    /** 刚滚过 */
    scrolled(): void {
      const mine = ++seq
      timers.requestFrame(() => { drew(); drawn = Math.max(drawn, mine) })
    },
    /** 滚过、还没画出新的一帧 */
    pending: (): boolean => drawn < seq,
    /** 画出一帧就回 true；maxMs 毫秒内一帧都没画回 false */
    wait(done: (ok: boolean) => void, maxMs: number): void {
      let over = false
      const finish = (ok: boolean): void => {
        if (over) return
        over = true
        timers.clearTimeout(timer)
        done(ok)
      }
      const timer = timers.setTimeout(() => finish(false), maxMs)
      timers.requestFrame(() => { drew(); finish(true) })
    }
  }
}

/** 一直没画出新的一帧：位置可能是旧的，不给能点的结果。当成“页面暂时不收点击”，主进程会等一等再看 */
export function stalePosition(result: LocateResultEx): LocateResultEx {
  if (!result.found || !result.visible) return result
  return { ...result, visible: false, hidden: 'blocked', undrawn: true, diag: '页面一直没有刷新，看到的位置可能是旧的' }
}
