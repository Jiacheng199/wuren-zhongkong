/**
 * 在线升级（M 路）。只在正式包里工作；没配升级地址就完全不检查。
 *
 * 集成会话在 src/main/index.ts 里这样接（app ready 之后）：
 *
 *   import { startUpdater } from './updater'
 *   startUpdater({ isLive: () => engine.getState().liveStartedAt !== undefined, parent: () => main?.window })
 *
 * 规则见 controller.ts：直播中绝不提示、不重启，有新版只在没开播时问。
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { app, dialog, type BaseWindow } from 'electron'
import { CancellationToken, autoUpdater } from 'electron-updater'
import { resolveUpdateSource } from './config'
import { createUpdateController, type UpdateController, type UpdaterBackend } from './controller'

export type { UpdateStatus } from './controller'

export interface StartUpdaterOptions {
  /** 现在是不是在直播（引擎状态里有 liveStartedAt） */
  isLive: () => boolean
  /** 提示框挂在哪个窗口上；不给就是独立的提示框 */
  parent?: () => BaseWindow | undefined
  log?: (message: string) => void
}

/** 返回 null 表示没启动升级（开发版，或者没配升级地址） */
export function startUpdater(options: StartUpdaterOptions): UpdateController | null {
  const log = options.log ?? ((m: string) => console.log('[updater]', m))
  if (!app.isPackaged) return null

  const source = resolveUpdateSource({
    env: process.env,
    readConfigFile: () => {
      try {
        return readFileSync(join(app.getPath('userData'), 'update.json'), 'utf8')
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null
        throw err
      }
    },
    // electron-builder 把打包时的 UPDATE_BASE_URL 写进这里（没配时是占位地址，当作没有）
    readBakedConfig: () => {
      try {
        return readFileSync(join(process.resourcesPath, 'app-update.yml'), 'utf8')
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null
        throw err
      }
    },
    warn: log
  })
  if (!source) {
    log('没配升级地址，不检查升级')
    return null
  }

  autoUpdater.autoDownload = false
  // 不在退出时偷偷安装：只有运营点了“现在安装”才装（防止直播中误关软件、重开时卡在安装）
  autoUpdater.autoInstallOnAppQuit = false
  autoUpdater.allowDowngrade = false
  autoUpdater.allowPrerelease = false
  autoUpdater.logger = { info: (m) => log(String(m)), warn: (m) => log(String(m)), error: (m) => log(String(m)) }
  autoUpdater.setFeedURL({ provider: 'generic', url: source.url })
  if (source.headers) autoUpdater.requestHeaders = source.headers

  const backend: UpdaterBackend = {
    async check() {
      const result = await autoUpdater.checkForUpdates()
      return result?.isUpdateAvailable ? { version: result.updateInfo.version } : null
    },
    async download(signal) {
      const token = new CancellationToken()
      signal.addEventListener('abort', () => token.cancel(), { once: true })
      await autoUpdater.downloadUpdate(token)
    },
    install() {
      // 静默安装（装到原来的目录），装完自动重新打开
      autoUpdater.quitAndInstall(true, true)
    }
  }

  const controller = createUpdateController({
    backend,
    isLive: options.isLive,
    log,
    async prompt(version, signal) {
      const parent = options.parent?.()
      const box = {
        type: 'info' as const,
        title: '无人中控台有新版本',
        message: `新版本 ${version} 已经下载好了。`,
        detail: '安装需要关掉软件，大约半分钟后自动重新打开。重新打开后是“已暂停”状态，内置浏览器的登录不受影响。\n\n直播中不要点“现在安装”。',
        buttons: ['现在安装', '以后再说'],
        defaultId: 1,
        cancelId: 1,
        noLink: true,
        signal
      }
      const { response } = parent && !parent.isDestroyed() ? await dialog.showMessageBox(parent, box) : await dialog.showMessageBox(box)
      return response === 0 ? 'install' : 'later'
    }
  })
  controller.start()
  log(`升级地址（来自 ${source.from}）：${source.url}`)
  return controller
}
