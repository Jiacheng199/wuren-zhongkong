/**
 * 百应“检测到您长时间未操作”闲置保护弹窗自动点击“恢复”控制器（RD-0072）。
 *
 * 安全红线：
 * 1. 只在允许真实操作（allowAutoClick=true）、引擎运行中（mode === 'running'）且已开播时尝试点击；
 *    暂停态、只读模式、未开播状态严格零点击。
 * 2. 只点击预加载侧精确匹配到的闲置保护弹窗内唯一可见“恢复”按钮（严禁触碰登录/验证码/未知弹窗），
 *    且点击必须经由 bridge.clickAt（webContents.sendInputEvent）并做点击前坐标与状态二次核验。
 * 3. 防循环冷却（默认 60 秒内最多自动尝试 1 次）；若按钮缺失、点击失败、回读超时弹窗仍在或冷却期内重现，
 *    立刻降级回 RD-0066 安全流程：暂停、切回原百应页、发出 pageBlocked 告警并写可审计日志。
 */
import { setTimeout as delay } from 'node:timers/promises'
import type { Engine } from '@shared/engine'
import type { LogEntry } from '@shared/types'
import type { PageSnapshotEx } from '../../preload/page/protocol'
import { ClickAbortedError, type PageBridgeEx } from './bridge'
import {
  IDLE_MODAL_ALERT_MESSAGE,
  IDLE_MODAL_AUTO_FAIL_ALERT_MESSAGE,
  IDLE_MODAL_CLICKED_PAUSED_ALERT_MESSAGE,
  IDLE_MODAL_COOLDOWN_ALERT_MESSAGE,
  IDLE_MODAL_NOT_LIVE_ALERT_MESSAGE,
  IDLE_MODAL_PAUSED_ALERT_MESSAGE,
  IDLE_MODAL_SUMMON_MESSAGE,
  IDLE_MODAL_UNDRAWN_ALERT_MESSAGE
} from './blockerMessage'
import type { SummonSignal } from './wire'

export const IDLE_MODAL_DEFAULTS = {
  /** 两次自动点击之间的最小冷却时间（毫秒），防止死循环 */
  cooldownMs: 60_000,
  /** 点击后等待弹窗关闭并回读确认的最长时间（毫秒） */
  verifyTimeoutMs: 1500,
  /** 回读轮询间隔（毫秒） */
  verifyPollMs: 120,
  /** 页面没有在刷新时先不点，隔这么久再看（毫秒，RD-0026） */
  undrawnRetryMs: 1000,
  /** 同一个弹窗因为页面不刷新等满这么久还点不了，就按没成处理：告警、暂停、调到前面（毫秒）。原页在前面时停了没有别处管 */
  undrawnLimitMs: 20_000
} as const

export interface IdleModalDismisserOptions {
  bridge: Pick<PageBridgeEx, 'getSnapshot' | 'locate' | 'clickAt' | 'onSnapshot'>
  engine: Pick<Engine, 'getState' | 'subscribe' | 'raiseAlert' | 'clearAlert'>
  /** 是否允许对页面发真实点击；只读模式必须传 false */
  allowAutoClick?: boolean
  /** 启用开关（默认 true）；为 false 时完全退化为 RD-0066 纯告警+调出 */
  enabled?: boolean
  /** 是否发出 pageBlocked 告警（与 ConnectOptions.alerts 对齐，默认 true） */
  alerts?: boolean
  /** 无法自动关闭或只读模式时触发，回退到暂停 + 切回原页流程 */
  onFallbackSummon?: (signal: SummonSignal) => void
  /** 弹窗消失或离开中控台时通知上层解除 idleModal 状态 */
  onResolved?: () => void
  /** 可审计操作日志 */
  log?: (entry: Omit<LogEntry, 'id' | 'at'>) => void
  cooldownMs?: number
  verifyTimeoutMs?: number
  verifyPollMs?: number
  now?: () => number
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>
}

export interface IdleModalDismisser {
  /** 供外部在手动喂快照（ingest）时同步观察弹窗状态 */
  observe(snap: PageSnapshotEx): void
  dispose(): void
}

function isLiveIdleModal(snap: PageSnapshotEx | undefined): snap is PageSnapshotEx {
  return !!snap && snap.page === 'liveConsole' && snap.loggedIn && snap.idleProtectionModal === true
}

function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve()
  return delay(ms, undefined, signal ? { signal } : undefined).catch(() => undefined)
}

export function createIdleModalDismisser(options: IdleModalDismisserOptions): IdleModalDismisser {
  const { bridge, engine } = options
  const allowAutoClick = options.allowAutoClick !== false && options.enabled !== false
  const alerts = options.alerts ?? true
  const cooldownMs = Math.max(0, options.cooldownMs ?? IDLE_MODAL_DEFAULTS.cooldownMs)
  const verifyTimeoutMs = Math.max(50, options.verifyTimeoutMs ?? IDLE_MODAL_DEFAULTS.verifyTimeoutMs)
  const verifyPollMs = Math.max(10, options.verifyPollMs ?? IDLE_MODAL_DEFAULTS.verifyPollMs)
  const now = options.now ?? Date.now
  const wait = options.sleep ?? defaultSleep

  let disposed = false
  let inFlight: AbortController | undefined
  /** 上一次真的点出去是什么时候。没点出去的不算，不然运营点了“恢复”也不会再点 */
  let lastClickAt = -Infinity
  let lastSnap: PageSnapshotEx | undefined
  let lastMode = engine.getState().mode
  let alertRaised = false
  let alertMessage = ''
  /** 已因当前这轮弹窗向调用方发过 onFallbackSummon（弹窗消失前不重复触发） */
  let summonSignaled = false
  /** 本轮弹窗已经走过自动点击但失败/受冷却拦截，弹窗关闭前不再重复尝试 */
  let failedForCurrentModal = false
  /** 本轮弹窗上已经点过“恢复”：之后不能再说“软件未点击” */
  let clickedForCurrentModal = false
  let undrawnTimer: ReturnType<typeof setTimeout> | undefined
  /** 本轮弹窗从什么时候起因为页面不刷新在等 */
  let undrawnSince: number | undefined

  /** 页面没有在刷新，看到的位置可能是旧的：先不点，过一会再看；等太久了就交给人工 */
  const waitForDraw = (): void => {
    undrawnSince ??= now()
    const waitedMs = now() - undrawnSince
    if (waitedMs >= IDLE_MODAL_DEFAULTS.undrawnLimitMs) {
      escalate(`百应页面没有在刷新，等了 ${Math.round(waitedMs / 1000)} 秒，一次都没有点`, IDLE_MODAL_UNDRAWN_ALERT_MESSAGE)
      return
    }
    clearTimeout(undrawnTimer)
    undrawnTimer = setTimeout(() => {
      if (lastSnap && isLiveIdleModal(lastSnap)) void attemptAutoDismiss(lastSnap)
    }, IDLE_MODAL_DEFAULTS.undrawnRetryMs)
  }

  const safeLog = (entry: Omit<LogEntry, 'id' | 'at'>): void => {
    try {
      options.log?.(entry)
    } catch (e) {
      console.error('[idle-modal] 写日志出错:', e)
    }
  }

  /** fresh：又失败了一次，运营之前关掉过同一句也要重新提（第 22 条）；页面反复上报的不重复提 */
  const raiseBlockedAlert = (message: string, fresh = false): void => {
    if (!alerts) return
    if (!fresh && alertRaised && alertMessage === message) return
    alertRaised = true
    alertMessage = message
    engine.raiseAlert({ code: 'pageBlocked', feature: 'F5', message })
  }

  const clearModalState = (): void => {
    failedForCurrentModal = false
    clickedForCurrentModal = false
    undrawnSince = undefined
    if (alertRaised) {
      alertRaised = false
      alertMessage = ''
      engine.clearAlert('pageBlocked')
    }
    if (summonSignaled) {
      summonSignaled = false
      try {
        options.onResolved?.()
      } catch (e) {
        console.error('[idle-modal] onResolved 出错:', e)
      }
    }
  }

  const emitFallbackSummon = (message: string, detail?: string): void => {
    if (summonSignaled) return
    summonSignaled = true
    try {
      options.onFallbackSummon?.({
        reason: 'idleModal',
        message,
        at: now(),
        ...(detail ? { detail } : {})
      })
    } catch (e) {
      console.error('[idle-modal] onFallbackSummon 出错:', e)
    }
  }

  const escalate = (logDetail: string, blockedMessage: string): void => {
    if (disposed) return
    failedForCurrentModal = true
    safeLog({
      feature: 'F5',
      kind: 'alert',
      summary: '百应“长时间未操作”保护弹窗未能自动恢复，已暂停并切回原页',
      detail: logDetail
    })
    raiseBlockedAlert(blockedMessage, true)
    emitFallbackSummon(blockedMessage, logDetail)
  }

  const isLive = (snap: PageSnapshotEx): boolean => engine.getState().liveStartedAt !== undefined || snap.live === true
  const canAutoDismiss = (snap: PageSnapshotEx | undefined): boolean =>
    allowAutoClick && isLiveIdleModal(snap) && engine.getState().mode === 'running' && isLive(snap)

  async function attemptAutoDismiss(triggerSnap: PageSnapshotEx): Promise<void> {
    if (disposed || inFlight || failedForCurrentModal) return
    if (!canAutoDismiss(triggerSnap)) return

    const startedAt = now()
    if (startedAt - lastClickAt < cooldownMs) {
      const remainSec = Math.max(1, Math.ceil((cooldownMs - (startedAt - lastClickAt)) / 1000))
      // 还是同一个弹窗、上次没点掉，不能说成“再次弹出”
      escalate(`距离上次自动点击未满冷却时间（剩余约 ${remainSec} 秒），停止重复点击`, clickedForCurrentModal ? IDLE_MODAL_AUTO_FAIL_ALERT_MESSAGE : IDLE_MODAL_COOLDOWN_ALERT_MESSAGE)
      return
    }

    const controller = new AbortController()
    inFlight = controller
    const signal = controller.signal
    let clicked = false
    try {
      const fresh = await bridge.getSnapshot()
      if (signal.aborted || disposed) return
      lastSnap = fresh
      if (!isLiveIdleModal(fresh)) {
        clearModalState()
        return
      }
      if (!canAutoDismiss(fresh)) return

      const located = await bridge.locate({ type: 'idleProtectionResume', passive: true })
      if (signal.aborted || disposed) return
      if (located.undrawn) return waitForDraw()
      if (!located.found || !located.visible || located.disabled || !located.rect || located.text?.trim() !== '恢复') {
        escalate(
          `未定位到唯一可点击的“恢复”按钮（found=${located.found}，visible=${Boolean(located.visible)}，disabled=${Boolean(located.disabled)}）`,
          IDLE_MODAL_AUTO_FAIL_ALERT_MESSAGE
        )
        return
      }

      const rect = located.rect
      await bridge.clickAt(rect, signal, async () => {
        if (signal.aborted || disposed || engine.getState().mode !== 'running') {
          throw new ClickAbortedError()
        }
        const recheckSnap = await bridge.getSnapshot()
        if (signal.aborted || disposed) throw new ClickAbortedError()
        if (!isLiveIdleModal(recheckSnap)) throw new ClickAbortedError()
        const recheck = await bridge.locate({ type: 'idleProtectionResume', passive: true })
        const r = recheck.rect
        if (recheck.undrawn) {
          waitForDraw()
          throw new ClickAbortedError()
        }
        if (
          !recheck.found ||
          !recheck.visible ||
          recheck.disabled ||
          !r ||
          r.x !== rect.x ||
          r.y !== rect.y ||
          r.width !== rect.width ||
          r.height !== rect.height ||
          recheck.text?.trim() !== '恢复'
        ) {
          throw new Error('保护弹窗“恢复”按钮位置或状态已变化，未点击')
        }
        // 核对都过了，下一步就发鼠标事件
        lastClickAt = now()
      })
      lastClickAt = now()
      clicked = true
      clickedForCurrentModal = true

      const deadline = now() + verifyTimeoutMs
      let closed = false
      while (!signal.aborted && !disposed) {
        const after = await bridge.getSnapshot()
        if (signal.aborted || disposed) return
        lastSnap = after
        if (after.page === 'login' || !after.loggedIn) {
          escalate('点击“恢复”后页面进入登录状态，已交由人工处理', IDLE_MODAL_AUTO_FAIL_ALERT_MESSAGE)
          return
        }
        if (after.page === 'liveConsole' && !after.idleProtectionModal) {
          closed = true
          break
        }
        if (now() >= deadline) break
        await wait(Math.min(verifyPollMs, Math.max(10, deadline - now())), signal)
      }

      if (signal.aborted || disposed) return
      if (closed) {
        clearModalState()
        safeLog({
          feature: 'F5',
          kind: 'alert',
          summary: '已自动点击百应“长时间未操作”保护弹窗“恢复”并确认关闭',
          detail: `用时 ${Math.max(0, now() - startedAt)} 毫秒，保持运行中`
        })
        return
      }

      escalate(
        `已自动点击保护弹窗“恢复”，但回读 ${(verifyTimeoutMs / 1000).toFixed(1)} 秒后弹窗仍未关闭`,
        IDLE_MODAL_AUTO_FAIL_ALERT_MESSAGE
      )
    } catch (error) {
      if (signal.aborted || disposed || error instanceof ClickAbortedError) {
        if (!disposed && lastSnap && !isLiveIdleModal(lastSnap)) clearModalState()
        return
      }
      const msg = error instanceof Error ? error.message : String(error)
      escalate(
        clicked ? `点击保护弹窗“恢复”后回读异常：${msg}` : `自动点击保护弹窗“恢复”失败：${msg}`,
        IDLE_MODAL_AUTO_FAIL_ALERT_MESSAGE
      )
    } finally {
      if (inFlight === controller) inFlight = undefined
      // 半路被暂停：弹窗还在的话把告警补上。页面不再变化时不会有下一份读数来提醒（RD-0098）
      if (signal.aborted && !disposed && lastSnap) observe(lastSnap)
    }
  }

  const observe = (snap: PageSnapshotEx): void => {
    if (disposed) return
    lastSnap = snap
    if (!isLiveIdleModal(snap)) {
      if (inFlight) inFlight.abort()
      clearModalState()
      return
    }
    if (inFlight) return

    // 只读模式或明确关闭自动点击：保持 RD-0066 行为（告警 + 调出原页，零点击）
    if (!allowAutoClick) {
      raiseBlockedAlert(IDLE_MODAL_ALERT_MESSAGE)
      emitFallbackSummon(IDLE_MODAL_SUMMON_MESSAGE)
      return
    }

    // 这一轮已经试过、没成，告警里写了原因：弹窗关掉之前一直留着，不能被下面“软件未点击”那句换掉（RD-0098）
    if (failedForCurrentModal) return

    // 允许点击，但当前处于暂停态或未开播：严格遵守“暂停绝不点击”红线，仅发告警提醒
    if (!canAutoDismiss(snap)) {
      raiseBlockedAlert(
        clickedForCurrentModal ? IDLE_MODAL_CLICKED_PAUSED_ALERT_MESSAGE : isLive(snap) ? IDLE_MODAL_PAUSED_ALERT_MESSAGE : IDLE_MODAL_NOT_LIVE_ALERT_MESSAGE
      )
      return
    }

    void attemptAutoDismiss(snap)
  }

  const off = [
    bridge.onSnapshot(observe),
    engine.subscribe((state) => {
      if (disposed || state.mode === lastMode) return
      lastMode = state.mode
      if (state.mode !== 'running') {
        // 正在点的由收尾那一步补告警；在等页面刷新的，这里就把告警写上
        if (inFlight) inFlight.abort()
        else if (lastSnap) observe(lastSnap)
        return
      }
      // 运营从暂停点击控制台“恢复”进入运行态：若百应保护弹窗此刻仍在，立刻尝试自动点击“恢复”（受冷却保护）
      if (canAutoDismiss(lastSnap) && lastSnap && !inFlight) {
        failedForCurrentModal = false
        summonSignaled = false
        undrawnSince = undefined
        void attemptAutoDismiss(lastSnap)
      }
    })
  ]

  return {
    observe,
    dispose() {
      if (disposed) return
      disposed = true
      clearTimeout(undrawnTimer)
      inFlight?.abort()
      inFlight = undefined
      off.forEach((fn) => fn())
    }
  }
}
