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
import { createLogStore } from './store'
import { createTimeline } from './timeline'
import { allUiWebContents, createMainWindow, openWindow, type MainWindow } from './windows'

const TAKEOVER_HOTKEY = 'F12'

/**
 * 用户数据目录里有内置浏览器的登录状态。各路开发版默认共用这一份登录（用户同意的）。
 * 需要隔离时（比如自动化测试），用环境变量 WZK_USER_DATA 指到别的目录。必须在 app ready 之前设置。
 */
const overrideUserData = process.env['WZK_USER_DATA']
if (overrideUserData) app.setPath('userData', overrideUserData)

const logStore = createLogStore({ dir: join(app.getPath('userData'), 'logs') })
// 上线版只有“提示”和“确认”两档：allowAuto 保持默认的 false
const engine = createEngine({ logStore })
const config = createConfigStore()
// 直播脚本：到点把动作交给引擎，并告诉引擎未来 5 分钟要做什么
const timeline = createTimeline({ engine, getConfig: () => config.get() })
let main: MainWindow | undefined

function broadcast(channel: string, payload: unknown): void {
  if (!main) return
  for (const wc of allUiWebContents(main)) if (!wc.isDestroyed()) wc.send(channel, payload)
}

function registerIpc(): void {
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

void app.whenReady().then(() => {
  registerIpc()
  logStore.prune()
  engine.setConfig(config.get())
  engine.subscribe((state) => broadcast(IPC.stateChanged, state))
  config.subscribe((next) => {
    engine.setConfig(next)
    broadcast(IPC.configChanged, next)
  })

  main = createMainWindow()
  timeline.start()
  main.window.on('closed', () => app.quit())

  // 一键接管：全局快捷键，软件不在前台也生效
  if (!globalShortcut.register(TAKEOVER_HOTKEY, () => engine.takeover('hotkey'))) {
    engine.raiseAlert({ code: 'other', feature: 'F5', message: `一键接管快捷键 ${TAKEOVER_HOTKEY} 被其他程序占用，请用控制台的按钮` })
  }
})

app.on('will-quit', () => {
  timeline.stop()
  globalShortcut.unregisterAll()
})
app.on('window-all-closed', () => app.quit())
