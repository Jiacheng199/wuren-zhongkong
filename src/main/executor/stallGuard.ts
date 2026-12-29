/**
 * 百应原页藏着（在面板或别的标签后面）时停止刷新怎么办（RD-0026）。停没停由 ./renderWatch 判断，这里管后果：
 *
 * 1. 一判定停了就告警，如实写停了几秒、有什么影响，并试着让页面重新画。不暂停。
 * 2. 之后又画了：收掉告警，记一条日志，接着运行。
 * 3. 一直没画，连着停满 pauseAfterMs（默认 20 秒）：暂停，把原页调到前面，告警换成“已暂停、接下来怎么做”。
 *    之后页面自己好了也不恢复，告警留到运营点“恢复”。
 *
 * 要等的时间从第一次看到“藏着、停着、又在运行”算起，每次都先告警再等，在那以前停的（原页在前面、暂停着、电脑睡着）不算进去：
 * 页面可能已经好了，只是心跳还没报上来，马上暂停就是误暂停。
 *
 * 本来就暂停着的（运营接管、登录失效、断网……）只告警，不抢着把原页调到前面。
 * 停着的时候一下都不点，由页面（src/preload/page/frameGate.ts）和 ./backgroundExplain 管。
 */
import type { Engine } from '@shared/engine'
import type { LogEntry } from '@shared/types'
import { RENDER_STALL_MS, type RenderWatch } from './renderWatch'

/** 连着停这么久还没恢复才暂停。用户要求能不退出运行就不退出（CLAUDE.md 第 33 条） */
export const STALL_PAUSE_MS = 20_000

export interface StallGuardOptions {
  watch: Pick<RenderWatch, 'getInfo'>
  engine: Pick<Engine, 'getState' | 'takeover' | 'raiseAlert' | 'clearAlert'>
  /** 原页是不是藏在面板或别的标签后面 */
  isHidden(): boolean
  /** 试着让藏着的原页重新画 */
  wake(): void
  /** 把原页调到前面 */
  summon(): void
  /** 开没开着浏览页：恢复的步骤不一样 */
  hasBrowse?(): boolean
  log(entry: Omit<LogEntry, 'id' | 'at'>): void
  /** 停的时候主窗口怎么样，写进反馈 */
  windowState?(): string
  pauseAfterMs?: number
  now?: () => number
}

export interface StallGuard {
  /** 刷新状态一变就看一次，不等下一秒；平时自己每秒看一次 */
  check(): void
  /** 反馈诊断里的一行 */
  feedbackLine(): string
  dispose(): void
}

const seconds = (ms: number): number => Math.round(ms / 1000)

export function createStallGuard(options: StallGuardOptions): StallGuard {
  const { watch, engine } = options
  const now = options.now ?? Date.now
  /** 判定停了、告警以后再等这么久 */
  const waitMs = Math.max(0, (options.pauseAfterMs ?? STALL_PAUSE_MS) - RENDER_STALL_MS)
  /** 正在停的这一次：最后一帧是什么时候。没见到新的一帧就一直不变，中间重新加载过也不往后挪 */
  let since: number | undefined
  /** 从什么时候起藏着、停着、又在运行。到前面了、暂停了、又画了都清掉，下次重新等 */
  let waitFrom: number | undefined
  let count = 0
  let longestMs = 0
  /** 最近一次停的时候原页、主窗口在什么状态 */
  let where = ''
  /** 挂着的是哪一条告警。同一条只发一次，运营关掉了不再冒出来 */
  let shown: 'running' | 'idle' | 'front' | 'paused' | undefined

  const alert = (kind: NonNullable<typeof shown>, message: string): void => {
    if (shown === kind) return
    shown = kind
    engine.raiseAlert({ code: 'pageStalled', message })
  }
  const clear = (): void => {
    if (shown === undefined) return
    shown = undefined
    engine.clearAlert('pageStalled')
  }

  let disposed = false
  function check(): void {
    if (disposed) return
    const { status, noFrameMs } = watch.getInfo()
    const running = engine.getState().mode === 'running'
    // 因为停刷暂停过，运营已经点了“恢复”：那条说“已暂停”的告警作废
    if (running && shown === 'paused') clear()
    if (status === 'stalled' && noFrameMs !== undefined) {
      const hidden = options.isHidden()
      if (since === undefined) {
        count++
        where = `原页${hidden ? '藏着' : '在前面'}${options.windowState ? `，${options.windowState()}` : ''}`
        since = now() - noFrameMs
      }
      const stoppedMs = now() - since
      longestMs = Math.max(longestMs, stoppedMs)
      if (!hidden || !running) waitFrom = undefined
      // 在前面时这里只记次数：讲解、续弹、回复本来就不点；保护弹窗的“恢复”在前面也点，它自己等、等不到自己告警（见 ./idleModalDismiss）。
      if (shown === 'paused') return
      if (!hidden) {
        // 告警以后被运营调到前面、还停着：“再过几秒会暂停”就不对了
        if (shown !== undefined) alert('front', `百应原页已经 ${seconds(stoppedMs)} 秒没有刷新，现在就在前面。一直不动就点标签栏左边的重新加载，软件会暂停，好了再点“恢复”`)
        return
      }
      if (running && waitFrom === undefined) {
        waitFrom = now()
        shown = undefined
      }
      if (shown === undefined) options.wake()
      const what = `百应原页藏在后面，已经 ${seconds(stoppedMs)} 秒没有刷新，读到的商品、讲解状态和评论可能不是最新的`
      if (waitFrom === undefined) return alert('idle', `${what}。软件现在是暂停的，请点“查看百应页面”看一眼，正常了再点“恢复”`)
      if (now() - waitFrom < waitMs) {
        return alert('running', `${what}。讲解、续弹、回复先不点，软件没有暂停，正在试着让它重新刷新；再过 ${seconds(waitMs)} 秒还不行会暂停并把原页调到前面`)
      }
      engine.takeover('pageSummoned')
      options.summon()
      return alert('paused', `百应原页已经 ${seconds(stoppedMs)} 秒没有刷新，软件已暂停，并把原页调到了前面。先看页面内容在不在动，${options.hasBrowse?.() ? '在动就点“恢复”，再点“返回浏览页”；一直不动就点标签栏左边的重新加载，再在控制台点“关闭浏览页返回原页”，正常了点“恢复”，然后点“后台运行”' : '一直不动就点标签栏左边的重新加载；正常了再点“恢复”，然后切到别的标签或点“后台运行”'}`)
    }
    // 正在加载、崩溃了：不判断，等它画出新的一帧
    if (status !== 'ok' || since === undefined) return
    const stoppedMs = Math.max(0, now() - since)
    since = undefined
    waitFrom = undefined
    longestMs = Math.max(longestMs, stoppedMs)
    if (shown === undefined) return
    options.log({ feature: 'F5', kind: 'alert', summary: `百应原页恢复刷新，前后停了 ${seconds(stoppedMs)} 秒${running ? '，继续运行' : '，软件仍是暂停的，等运营点“恢复”'}` })
    if (shown !== 'paused') clear()
  }

  const timer = setInterval(check, 1000)
  return {
    check,
    feedbackLine() {
      if (count === 0) return '百应原页停止刷新：这次打开以来没有停过'
      const current = since === undefined ? '现在没停' : `现在正停着，已经 ${seconds(now() - since)} 秒`
      const longest = Math.max(longestMs, since === undefined ? 0 : now() - since)
      return `百应原页停止刷新：这次打开以来 ${count} 次，最长 ${seconds(longest)} 秒，${current}（最近一次停时${where}）`
    },
    dispose() {
      disposed = true
      clearInterval(timer)
    }
  }
}
