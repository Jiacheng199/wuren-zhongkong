/**
 * 把稳定性的几块逻辑接到引擎上。不 import electron：跟系统打交道的全部走 StabilityPlatform（真实实现在 electron.ts），
 * 所以这里可以用假对象和假时钟测试。
 */
import type { Engine, LogStore } from '@shared/engine'
import type { EngineState } from '@shared/types'
import { UI_LABEL, isOwnPageUrl, windowLabel } from '../backup/capture'
import { CLEAR_ON_RESUME, crashRecoveryAlert, flashCheckFailedAlert, flashNotRestoredAlert, offlineAlert, type AlertInput } from './alerts'
import { createCrashGuard, type CrashedPage, type RenderGoneDetails } from './crash'
import { findUnrestoredFlash, formatUnrestoredFlash, type FlashLogEntry, type UnrestoredFlash } from './flashCheck'
import { createKeepAwake } from './keepAwake'
import { createNetworkWatch, type NetworkWatchOptions } from './network'
import type { RunMarker } from './runMarker'
import type { FocusableWindow } from './singleInstance'

/** 跟系统 / electron 打交道的全部入口 */
export interface StabilityPlatform {
  whenReady(): Promise<unknown>
  /** net.isOnline() */
  isOnline(): boolean
  /** 阻止熄屏和休眠，返回“放开”的函数 */
  preventSleep(): () => void
  relaunch(): void
  exit(code: number): void
  showError(title: string, message: string): void
  onUncaughtException(handler: (error: unknown) => void): void
  onUnhandledRejection(handler: (reason: unknown) => void): void
  /** app 的 render-process-gone：任何一个页面 / 界面的进程没了 */
  onRenderGone(handler: (page: CrashedPage, details: RenderGoneDetails) => void): void
  /** app 的 child-process-gone：GPU 等子进程没了 */
  onChildGone(handler: (details: { type: string; reason: string; name?: string }) => void): void
  /** app 的 will-quit：正常退出 */
  onWillQuit(handler: () => void): void
}

/** src/main/windows.ts 里 MainWindow 的最小形状 */
export interface MainWindowLike {
  window: FocusableWindow
  page: { webContents: { id: number } }
  console: { webContents: { id: number } }
}

export interface InstallStabilityOptions {
  engine: Engine
  logStore: LogStore
  /** beginRun() 的结果（electron.ts 的 bootStability 会给） */
  marker: Pick<RunMarker, 'crashed' | 'recordCrash' | 'end'>
  platform: StabilityPlatform
  getMainWindow: () => MainWindowLike | undefined
  /** 只读、不参与执行的页面（直播大屏）：崩了只记日志，不暂停 */
  isReadOnlyPage?: (id: number) => boolean
  now?: () => number
  network?: Pick<NetworkWatchOptions, 'pollMs' | 'offlineConfirmMs' | 'onlineConfirmMs'>
  /** 改价未恢复：只看多久以内的改价（默认 48 小时），最多读多少条日志（默认 20000） */
  flashLookbackMs?: number
  flashLogLimit?: number
  /** 时间窗口内最多自动重启几次，默认 3 */
  maxRestarts?: number
}

export interface StabilityHandle {
  /** app ready 之后的那部分（断网检测、改价未恢复检查）做完了 */
  ready: Promise<void>
  isOffline(): boolean
  /** 上次是不是异常退出 */
  crashed: boolean
  /** 重新查一次改价未恢复（有就告警），返回查到的 */
  checkUnrestoredFlash(): UnrestoredFlash[]
  /** 系统要关机 / 注销时调用：这次算正常退出（集成时接主窗口的 session-end 事件） */
  markCleanExit(): void
  dispose(): void
}

export function installStabilityCore(options: InstallStabilityOptions): StabilityHandle {
  const { engine, logStore, marker, platform } = options
  const now = options.now ?? (() => Date.now())
  let disposed = false

  // ───────── 运营点“恢复”后，收掉本路发的告警（按专用的告警码清，不碰别的模块的） ─────────
  const raise = (alert: AlertInput): void => engine.raiseAlert(alert)
  const clearMine = (): void => {
    for (const code of CLEAR_ON_RESUME) engine.clearAlert(code)
    for (const key of guard.settled()) engine.clearAlert('renderGone', key)
  }

  // ───────── 崩溃 ─────────
  const labelOf = (page: CrashedPage): string => {
    const main = options.getMainWindow()
    if (main?.page.webContents.id === page.id) return '中控台页面'
    if (main?.console.webContents.id === page.id) return '控制台界面'
    // 几个窗口一起崩时分得清是哪个；别的网页不写网址
    const url = page.getURL?.() ?? ''
    return (isOwnPageUrl(url) && UI_LABEL[`界面 ${windowLabel(url)}`]) || '界面窗口'
  }
  const guard = createCrashGuard({
    engine: { takeover: (source) => engine.takeover(source), raiseAlert: raise },
    logStore,
    recordCrash: (reason) => marker.recordCrash(reason),
    relaunch: () => platform.relaunch(),
    exit: (code) => platform.exit(code),
    showError: (title, message) => platform.showError(title, message),
    labelOf,
    readOnlyPage: (page) => options.isReadOnlyPage?.(page.id) === true,
    now,
    maxRestarts: options.maxRestarts
  })
  platform.onUncaughtException(guard.onUncaughtException)
  platform.onUnhandledRejection(guard.onUnhandledRejection)
  platform.onRenderGone(guard.onRenderGone)
  platform.onChildGone(guard.onChildGone)

  // ───────── 上次异常退出 ─────────
  if (marker.crashed) {
    // 引擎启动时本来就是“已暂停”。现在的引擎在已暂停时不会改暂停原因（见汇报里对引擎的建议），这里照样调一次
    engine.takeover('crashRecovery')
    raise(crashRecoveryAlert())
  }

  // ───────── 断网 ─────────
  const watch = createNetworkWatch({
    ...options.network,
    now,
    isOnline: () => platform.isOnline(),
    onOffline: () => {
      engine.takeover('offline')
      engine.raiseAlert(offlineAlert())
    },
    onOnline: () => {
      // 只清告警，不恢复：必须由运营手动点“恢复”
      engine.clearAlert('offline')
      try {
        logStore.append({ feature: 'F5', kind: 'alert', summary: '网络已恢复（自动操作仍然暂停，等运营手动恢复）', detail: 'offline' })
      } catch {
        // 日志写不进去不影响别的
      }
    }
  })

  // ───────── 防休眠 + 盯着“恢复” ─────────
  const keepAwake = createKeepAwake(() => platform.preventSleep())
  let prevMode = engine.getState().mode
  const onState = (state: EngineState): void => {
    keepAwake.setLive(state.liveStartedAt !== undefined)
    if (state.mode === 'running' && prevMode === 'paused') {
      prevMode = 'running'
      if (watch.isOffline()) {
        // 网络还断着就点了“恢复”：马上再接管，告警留着
        engine.takeover('offline')
        engine.raiseAlert(offlineAlert())
        return
      }
      clearMine()
      return
    }
    prevMode = state.mode
  }
  keepAwake.setLive(engine.getState().liveStartedAt !== undefined)
  const unsubscribe = engine.subscribe(onState)

  // ───────── 改价未恢复 ─────────
  const checkUnrestoredFlash = (): UnrestoredFlash[] => {
    let items: UnrestoredFlash[] = []
    try {
      const entries = logStore.recent(options.flashLogLimit ?? 20_000) as FlashLogEntry[]
      items = findUnrestoredFlash(entries, { now: now(), lookbackMs: options.flashLookbackMs })
    } catch (error) {
      raise(flashCheckFailedAlert(error))
      return []
    }
    if (items.length > 0) raise(flashNotRestoredAlert(formatUnrestoredFlash(items, now())))
    return items
  }

  const dispose = (): void => {
    if (disposed) return
    disposed = true
    watch.stop()
    keepAwake.dispose()
    guard.dispose()
    unsubscribe()
  }

  platform.onWillQuit(() => {
    marker.end()
    dispose()
  })

  const ready = Promise.resolve(platform.whenReady()).then(() => {
    if (disposed) return
    checkUnrestoredFlash()
    watch.start()
  })

  return {
    ready,
    isOffline: () => watch.isOffline(),
    crashed: marker.crashed,
    checkUnrestoredFlash,
    markCleanExit: () => marker.end(),
    dispose
  }
}
