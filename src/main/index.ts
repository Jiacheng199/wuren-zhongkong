/**
 * 主进程入口：只做“把各模块接起来”这一件事。
 * 这个文件归集成会话管，各路开发不要改它（见 CLAUDE.md）。
 */
import { join } from 'node:path'
import { app, globalShortcut, ipcMain } from 'electron'
import { IPC, type WindowName } from '@shared/ipc'
import type { SessionConfig } from '@shared/types'
import { createConfigStore } from './config'
import { createEngine } from './engine'
import { BAIYING_RULES_DRAFT, MOCK_RULES, connectPageToEngine, createPageBridge, installPageAdapter } from './executor'
import { bootStability, installStability } from './stability'
import { createLogStore } from './store'
import { createTimeline } from './timeline'
import { startUpdater } from './updater'
import { startVoiceForApp } from './voice/app'
import { allUiWebContents, createMainWindow, openWindow, windowMode, type MainWindow } from './windows'

const TAKEOVER_HOTKEY = 'F12'
// 只该开发时生效的开关，在安装版里一律不认
const useMock = !app.isPackaged && process.env['WZK_MOCK'] === '1'
/**
 * 真实页面上默认只读、不点：页面规则还是草稿，真实页面上的点击只能由用户本人在测试号上试。
 * 用户要在测试号上试点击时，启动前设 WZK_ALLOW_REAL_CLICKS=1。假页面不受限制。
 */
const allowRealClicks = process.env['WZK_ALLOW_REAL_CLICKS'] === '1'

/**
 * 用户数据目录里有内置浏览器的登录状态。各路开发版默认共用这一份登录（用户同意的）。
 * 需要隔离时（比如自动化测试），用环境变量 WZK_USER_DATA 指到别的目录。必须在 app ready 之前设置。
 */
const overrideUserData = process.env['WZK_USER_DATA']
if (overrideUserData) app.setPath('userData', overrideUserData)

// 不抢前台的开发模式（WZK_WINDOW）：macOS 上不在程序坞里出现、不激活（只影响开发机；Windows 没有这个接口）
if (windowMode !== 'normal') app.dock?.hide()

// 正式版不开远程调试端口（别的程序能连进来操作已登录的店铺）
if (app.isPackaged && app.commandLine.hasSwitch('remote-debugging-port')) app.exit(1)

let main: MainWindow | undefined

// 稳定性：单实例（安装版）和“上次是不是异常退出”的判断，要在建日志和引擎之前
const boot = bootStability({ getMainWindow: () => main })
if (!boot.primary) app.exit(0)
else start()

function start(): void {
  const logStore = createLogStore({ dir: join(app.getPath('userData'), 'logs') })
  // 上线版只有“提示”和“确认”两档：allowAuto 保持默认的 false
  const engine = createEngine({ logStore, initialPausedBy: boot.crashed ? 'crashRecovery' : 'startup' })
  const config = createConfigStore()
  // 直播脚本：到点把动作交给引擎，并告诉引擎未来 5 分钟要做什么
  const timeline = createTimeline({ engine, getConfig: () => config.get() })
  // 断网接管、异常退出后保持暂停、页面崩溃后重新加载、改价未恢复检查、直播中防休眠
  const stability = installStability({ boot, engine, logStore, getMainWindow: () => main })
  let voice: ReturnType<typeof startVoiceForApp> = null

  const broadcast = (channel: string, payload: unknown): void => {
    if (!main) return
    for (const wc of allUiWebContents(main)) if (!wc.isDestroyed()) wc.send(channel, payload)
  }

  const registerIpc = (): void => {
    ipcMain.handle(IPC.getState, () => engine.getState())
    ipcMain.handle(IPC.takeover, () => engine.takeover('button'))
    ipcMain.handle(IPC.resume, () => engine.resume())
    ipcMain.handle(IPC.confirm, (_e, id: string) => engine.confirm(id))
    ipcMain.handle(IPC.cancel, (_e, id: string) => engine.cancel(id))
    ipcMain.handle(IPC.skipUpcoming, (_e, id: string) => engine.skipUpcoming(id))
    ipcMain.handle(IPC.getConfig, () => config.get())
    ipcMain.handle(IPC.setConfig, (_e, next: SessionConfig) => config.set(next))
    ipcMain.handle(IPC.importProducts, () => config.importProducts())
    ipcMain.handle(IPC.recentLogs, (_e, limit: number) => logStore.recent(Math.min(Math.max(Number(limit) || 20, 1), 500)))
    ipcMain.handle(IPC.openWindow, (_e, name: WindowName) => {
      openWindow(name)
    })
  }

  const installPage = (mainWindow: MainWindow): void => {
    const webContents = mainWindow.page.webContents
    if (useMock || allowRealClicks) {
      installPageAdapter({
        webContents,
        engine,
        rules: useMock ? MOCK_RULES : BAIYING_RULES_DRAFT,
        // 改价前核对：页面上这个序号的商品标题，要和本场商品表里的是同一个（排品对不上就不改）
        executor: { expectedTitle: (record) => config.get().products.find((p) => (record.productId !== undefined ? p.id === record.productId : p.cartIndex === record.cartIndex))?.title }
      })
      return
    }
    // 真实页面：只接“读”的一半（当前讲解、在线人数、登录是否失效），不接执行器，所以不可能点击
    const bridge = createPageBridge(webContents, { rules: BAIYING_RULES_DRAFT })
    connectPageToEngine(bridge, engine)
    void bridge.setRules(BAIYING_RULES_DRAFT).catch(() => undefined)
  }

  void app
    .whenReady()
    .then(() => {
      registerIpc()
      logStore.prune()
      engine.setConfig(config.get())
      engine.subscribe((state) => broadcast(IPC.stateChanged, state))
      config.subscribe((next) => {
        engine.setConfig(next)
        broadcast(IPC.configChanged, next)
      })

      main = createMainWindow()
      main.window.on('closed', () => app.quit())
      // Windows 关机 / 注销时不会走 will-quit，这次也算正常退出
      main.window.on('session-end', () => stability.markCleanExit())
      installPage(main)
      timeline.start()
      voice = startVoiceForApp({ engine, getConfig: () => config.get() })
      // 在线升级：只在安装版里、配了升级地址才启动；直播中绝不提示、不重启
      startUpdater({ isLive: () => engine.getState().liveStartedAt !== undefined, parent: () => main?.window })

      // 一键接管：全局快捷键，软件不在前台也生效。
      // 不抢前台的开发模式（WZK_WINDOW，自动化测试用）不注册：全局快捷键全系统只有一个程序能占，
      // 测试实例占了 F12，用户正在直播用的那个实例就接管不了了
      if (windowMode === 'normal' && !globalShortcut.register(TAKEOVER_HOTKEY, () => engine.takeover('hotkey'))) {
        engine.raiseAlert({ code: 'other', feature: 'F5', message: `一键接管快捷键 ${TAKEOVER_HOTKEY} 被其他程序占用，请用控制台的按钮` })
      }
    })
    .catch((error: unknown) => {
      console.error('[main] 启动失败:', error)
      app.exit(1)
    })

  app.on('will-quit', () => {
    timeline.stop()
    void Promise.resolve(voice?.stop()).catch(() => undefined)
    globalShortcut.unregisterAll()
  })
  app.on('window-all-closed', () => app.quit())
}
