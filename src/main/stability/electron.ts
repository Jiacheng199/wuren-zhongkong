/**
 * 稳定性兜底里跟 electron 打交道的那一层：只做“把 electron 的接口接到 install.ts”，不放判断逻辑。
 *
 * 集成时在 src/main/index.ts 里这样接（详见汇报）：
 *
 *   const boot = bootStability({ getMainWindow: () => main })
 *   if (!boot.primary) app.quit()
 *   else {
 *     const logStore = createLogStore(...)
 *     const engine = createEngine({ logStore })
 *     installStability({ boot, engine, logStore, getMainWindow: () => main })
 *     ...
 *   }
 */
import { join } from 'node:path'
import { app, dialog, net, powerSaveBlocker } from 'electron'
import type { Engine, LogStore } from '@shared/engine'
import { installStabilityCore, type InstallStabilityOptions, type MainWindowLike, type StabilityHandle, type StabilityPlatform } from './install'
import { beginRun, type RunMarker } from './runMarker'
import { acquireSingleInstance } from './singleInstance'

export interface BootStabilityOptions {
  getMainWindow: () => MainWindowLike | undefined
  /**
   * 是否只允许开一个实例。默认：安装版开；开发版不开（多个会话的开发版共用一份用户数据目录，
   * 开了会互相挤掉，还会把用户正在用的窗口抢到前面）。开发时想试，设环境变量 WZK_SINGLE_INSTANCE=1。
   */
  singleInstance?: boolean
  /** 放运行标记的目录，默认 userData 下的 stability */
  dir?: string
}

export interface StabilityBoot {
  /** false：已经有一个实例在运行，调用方应当立刻 app.quit()，不要再做任何初始化 */
  primary: boolean
  /** 上次是不是异常退出 */
  crashed: boolean
  marker?: RunMarker
}

/**
 * 启动时最先调用（在设置好 userData 目录之后、建日志和引擎之前）：
 * 先抢“唯一实例”，抢到了再读写运行标记。
 */
export function bootStability(options: BootStabilityOptions): StabilityBoot {
  const single = options.singleInstance ?? (app.isPackaged || process.env['WZK_SINGLE_INSTANCE'] === '1')
  if (single && !acquireSingleInstance(app, () => options.getMainWindow()?.window)) {
    return { primary: false, crashed: false }
  }
  const marker = beginRun({ dir: options.dir ?? join(app.getPath('userData'), 'stability') })
  return { primary: true, crashed: marker.crashed, marker }
}

let stdioErrorGuardInstalled = false

/** 安全忽略 stdout/stderr 管道断开时的 EIO/EPIPE，模块级只注册一次避免 MaxListeners 警告 */
function installStdioErrorGuard(): void {
  if (stdioErrorGuardInstalled) return
  stdioErrorGuardInstalled = true
  for (const stream of [process.stdout, process.stderr]) {
    if (!stream || typeof stream.on !== 'function') continue
    stream.on('error', (error: NodeJS.ErrnoException) => {
      if (error?.code === 'EIO' || error?.code === 'EPIPE') return
      // 非 EIO/EPIPE 错误继续抛给主进程未捕获异常处理器，避免静默吞掉
      process.nextTick(() => {
        throw error
      })
    })
  }
}

export function createElectronPlatform(): StabilityPlatform {
  installStdioErrorGuard()
  return {
    whenReady: () => app.whenReady(),
    isOnline: () => net.isOnline(),
    preventSleep() {
      // prevent-display-sleep：不熄屏，同时也不让系统休眠、不挂起程序
      const id = powerSaveBlocker.start('prevent-display-sleep')
      return () => {
        if (powerSaveBlocker.isStarted(id)) powerSaveBlocker.stop(id)
      }
    },
    relaunch: () => app.relaunch(),
    exit: (code) => app.exit(code),
    showError: (title, message) => dialog.showErrorBox(title, message),
    onUncaughtException: (handler) => void process.on('uncaughtException', (error) => handler(error)),
    onUnhandledRejection: (handler) => void process.on('unhandledRejection', (reason) => handler(reason)),
    onRenderGone: (handler) => void app.on('render-process-gone', (_event, webContents, details) => handler(webContents, details)),
    onChildGone: (handler) => void app.on('child-process-gone', (_event, details) => handler(details)),
    onWillQuit: (handler) => void app.on('will-quit', handler)
  }
}

export interface InstallOptions extends Pick<InstallStabilityOptions, 'isReadOnlyPage' | 'network' | 'flashLookbackMs' | 'flashLogLimit' | 'maxRestarts'> {
  boot: StabilityBoot
  engine: Engine
  logStore: LogStore
  getMainWindow: () => MainWindowLike | undefined
}

export function installStability(options: InstallOptions): StabilityHandle {
  const { boot, ...rest } = options
  const marker = boot.marker ?? { crashed: false, recordCrash: () => 1, end: () => {} }
  return installStabilityCore({ ...rest, marker, platform: createElectronPlatform() })
}
