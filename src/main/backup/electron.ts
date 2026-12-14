/**
 * 云端备份里跟 Electron 打交道的那一层：只做“把 Electron 的接口接到 backup.ts”，不放判断逻辑。
 *
 * 集成时在 src/main/index.ts 的 app.whenReady() 里这样接（详见交接说明）：
 *
 *   const cloud = installCloudBackup({
 *     engine, logStore, useMock,
 *     logDir: join(app.getPath('userData'), 'logs'),
 *     transcriptFile: () => transcript?.getInfo()?.path,
 *     commentFile: () => recorder?.getInfo()?.path,
 *     getConfig: () => config.get(),
 *     getModules: () => ({ ... }),
 *     extraSecrets: () => [...],
 *     broadcast,
 *     raiseAlert: (message) => engine.raiseAlert({ code: 'backupFailed', feature: 'F5', message }),
 *     clearAlert: () => engine.clearAlert('backupFailed')
 *   })
 *   config.subscribe(() => cloud.backup.noteConfigChanged())
 *   // will-quit 里：cloud.dispose()
 */
import * as os from 'node:os'
import { join } from 'node:path'
import { app, ipcMain, safeStorage, screen, webContents } from 'electron'
import type { Engine, LogStore } from '@shared/engine'
import { createCloudBackup, type CloudBackup } from './backup'
import { captureConsoleError, describeError, isOwnPageUrl, readConsoleMessage, windowLabel } from './capture'
import { registerBackupIpc } from './ipc'
import { createBackupSettingsStore, type BackupSettingsStore } from './settings'
import { BACKUP_IPC } from './types'

export interface InstallCloudBackupOptions {
  engine: Pick<Engine, 'getState' | 'subscribe'>
  /** 开关打开、关闭时往操作日志里记一条 */
  logStore?: Pick<LogStore, 'append'>
  /** 是不是假页面模式（index.ts 里的 useMock）。假页面模式下不备份、不连网 */
  useMock: boolean
  /** 操作日志目录 */
  logDir: string
  transcriptFile?: () => string | undefined
  commentFile?: () => string | undefined
  /** 本场配置 */
  getConfig?: () => unknown
  /** 各模块状态，每分钟记一次：语音识别连没连、页面刷新状态、是不是只读…… 由 index.ts 拼 */
  getModules?: () => Record<string, unknown>
  /** 别的模块的密钥原文（语音服务、回复模型），上传前从文字里抹掉 */
  extraSecrets?: () => string[]
  /** 公开可读的地址（升级包的目录）；备份不许填同一个桶 */
  publicUrls?: () => string[]
  /** 发给所有界面窗口（index.ts 里的 broadcast） */
  broadcast: (channel: string, payload: unknown) => void
  /** 出一条不打断的告警；不要暂停引擎 */
  raiseAlert?: (message: string) => void
  clearAlert?: () => void
}

export interface CloudBackupHandle {
  backup: CloudBackup
  settings: BackupSettingsStore
  /** 退出前调：把攒着的落盘、停定时器、还原 console.error */
  dispose(): void
}

/** 自动化测试里也不备份：联调测试、冒烟测试都会设这些环境变量 */
function inAutomatedTest(env: Record<string, string | undefined>): boolean {
  return Boolean(env['WZK_E2E'] || env['WZK_E2E_PIPE'] || env['WZK_SMOKE'] || env['VITEST'])
}

const mb = (bytes: number): number => Math.round((bytes / 1024 / 1024) * 10) / 10

export function installCloudBackup(options: InstallCloudBackupOptions): CloudBackupHandle {
  const userData = app.getPath('userData')
  const settings = createBackupSettingsStore({
    dir: userData,
    safeStorage,
    hostName: () => os.hostname(),
    ...(options.publicUrls ? { publicUrls: options.publicUrls } : {})
  })

  const backup = createCloudBackup({
    queueDir: join(userData, 'backup-queue'),
    settings,
    realPage: !options.useMock && !inAutomatedTest(process.env),
    sources: {
      logDir: options.logDir,
      ...(options.transcriptFile ? { transcriptFile: options.transcriptFile } : {}),
      ...(options.commentFile ? { commentFile: options.commentFile } : {})
    },
    ...(options.getConfig ? { getConfig: options.getConfig } : {}),
    ...(options.extraSecrets ? { extraSecrets: options.extraSecrets } : {}),
    appVersion: app.getVersion(),
    getEnvironment: () => ({
      系统: `${os.type()} ${os.release()}（${os.arch()}）`,
      系统版本: os.version(),
      内存GB: Math.round(os.totalmem() / 1024 / 1024 / 1024),
      处理器: `${os.cpus()[0]?.model ?? ''} × ${os.cpus().length}`,
      Electron: process.versions.electron,
      Chrome: process.versions.chrome,
      安装版: app.isPackaged,
      语言: app.getLocale(),
      屏幕: screen.getAllDisplays().map((d) => ({ 宽: d.size.width, 高: d.size.height, 缩放: d.scaleFactor, 主屏: d.id === screen.getPrimaryDisplay().id }))
    }),
    getRuntime: () => ({
      memory: {
        mainRssMB: mb(process.memoryUsage().rss),
        mainHeapMB: mb(process.memoryUsage().heapUsed),
        // 每个进程：类型、内存、CPU 占用
        processes: app.getAppMetrics().map((m) => ({ type: m.type, ...(m.name ? { name: m.name } : {}), memMB: mb(m.memory.workingSetSize * 1024), cpu: Math.round(m.cpu.percentCPUUsage * 10) / 10 })),
        freeGB: Math.round((os.freemem() / 1024 / 1024 / 1024) * 10) / 10
      },
      uptimeMin: Math.round(process.uptime() / 60),
      modules: options.getModules?.() ?? {}
    }),
    ...(options.raiseAlert ? { onAlert: options.raiseAlert } : {}),
    ...(options.clearAlert ? { onRecovered: options.clearAlert } : {})
  })

  registerBackupIpc({
    ipcMain,
    settings,
    backup,
    onSwitch: (enabled) =>
      options.logStore?.append({
        feature: 'F5',
        kind: 'alert',
        summary: enabled ? '已打开云端备份：开播后把运行记录、话术和评论的文字传到运营自己的阿里云 OSS' : '已关闭云端备份'
      })
  })
  backup.onChange((status) => options.broadcast(BACKUP_IPC.statusChanged, status))

  // 报错：主进程的 console.error、未捕获异常、没人接的 Promise 错误
  const restoreConsole = captureConsoleError(console, (e) => backup.recordError(e))
  // uncaughtExceptionMonitor 只是旁听，不改变“谁来处理这个异常”（稳定性那一路会接管并重启）
  process.on('uncaughtExceptionMonitor', (error) => backup.recordError({ source: 'main', level: 'uncaught', ...describeError(error), fatal: true }))
  // 稳定性那一路已经接了 unhandledRejection；这里多听一份只为了记下来
  process.on('unhandledRejection', (reason) => backup.recordError({ source: 'main', level: 'rejection', ...describeError(reason) }))

  const devServer = process.env['ELECTRON_RENDERER_URL']
  const urlOf = (wc: Electron.WebContents): string => {
    try {
      return wc.isDestroyed() ? '' : wc.getURL()
    } catch {
      return ''
    }
  }
  const whereOf = (wc: Electron.WebContents): { source: 'window' | 'page'; where: string } => {
    const url = urlOf(wc)
    return isOwnPageUrl(url, devServer) ? { source: 'window', where: windowLabel(url) } : { source: 'page', where: '百应页面' }
  }
  const watch = (wc: Electron.WebContents): void => {
    // 只收我们自己界面的报错；百应页面自己的 console 不收
    ;(wc as unknown as { on(event: string, listener: (...args: unknown[]) => void): void }).on('console-message', (...args: unknown[]) => {
      const msg = readConsoleMessage(args)
      if (!msg.isError || !isOwnPageUrl(urlOf(wc), devServer)) return
      backup.recordError({ source: 'window', level: 'error', where: windowLabel(urlOf(wc)), message: msg.message, ...(msg.where ? { detail: msg.where } : {}) })
    })
  }
  // 装的时候已经开着的窗口也要听；之后新开的窗口靠 web-contents-created
  for (const wc of webContents.getAllWebContents()) watch(wc)
  app.on('web-contents-created', (_e, wc) => watch(wc))
  app.on('render-process-gone', (_e, wc, details) => {
    if (details.reason === 'clean-exit') return
    backup.recordError({ ...whereOf(wc), level: 'crash', message: `进程没了：${details.reason}（退出码 ${details.exitCode}）`, fatal: true })
  })
  app.on('child-process-gone', (_e, details) => {
    if (details.reason === 'clean-exit') return
    backup.recordError({ source: 'main', level: 'crash', where: details.type, message: `子进程没了：${details.type}${details.name ? `（${details.name}）` : ''}，${details.reason}（退出码 ${details.exitCode}）` })
  })

  options.engine.subscribe((state) => backup.observe(state))
  backup.observe(options.engine.getState())
  backup.start()

  return {
    backup,
    settings,
    dispose() {
      backup.stop()
      restoreConsole()
    }
  }
}
