/** 给控制台、配置页、提词屏用的桥：window.wzk */
import { contextBridge, ipcRenderer, type IpcRendererEvent } from 'electron'
import { IPC, type ConfigSection, type PanelState, type WzkApi } from '@shared/ipc'
import { CONSOLE_COMMENTS_IPC, type ConsoleComment } from '@shared/consoleComments'
import type { ProductMetricsState } from '@shared/productMetrics'
import type { LiveRoiView } from '@shared/liveRoi'
import type { EngineState, SessionConfig } from '@shared/types'
import type { CommentAssistantState } from '../main/comments/types'
import type { SelfCheckReport } from '../main/selfcheck/types'
import { createMediaApi } from '../main/media/preloadApi'
import { createBackupApi } from '../main/backup/preloadApi'
import { createFeedbackApi } from '../main/feedback/preloadApi'
import { createPrompterScreenApi } from '../main/prompter/preloadApi'

function on<T>(channel: string, listener: (payload: T) => void): () => void {
  const handler = (_e: IpcRendererEvent, payload: T): void => listener(payload)
  ipcRenderer.on(channel, handler)
  return () => ipcRenderer.removeListener(channel, handler)
}

const api: WzkApi = {
  getState: () => ipcRenderer.invoke(IPC.getState),
  onState: (listener) => on<EngineState>(IPC.stateChanged, listener),
  takeover: () => ipcRenderer.invoke(IPC.takeover),
  resume: () => ipcRenderer.invoke(IPC.resume),
  confirm: (id) => ipcRenderer.invoke(IPC.confirm, id),
  cancel: (id) => ipcRenderer.invoke(IPC.cancel, id),
  skipUpcoming: (id) => ipcRenderer.invoke(IPC.skipUpcoming, id),
  stopKeepExplain: () => ipcRenderer.invoke(IPC.stopKeepExplain),
  setLiveElapsedMinutes: (minutes) => ipcRenderer.invoke(IPC.setLiveElapsed, minutes),
  adminPair: (code) => ipcRenderer.invoke(IPC.adminPair, code),
  getModelApi: () => ipcRenderer.invoke(IPC.getModelApi),
  setModelApi: (input) => ipcRenderer.invoke(IPC.setModelApi, input),
  testModelApi: (purpose) => ipcRenderer.invoke(IPC.testModelApi, purpose),
  getModelHealth: () => ipcRenderer.invoke(IPC.getModelHealth),
  listModels: () => ipcRenderer.invoke(IPC.listModels),
  getModelUsage: () => ipcRenderer.invoke(IPC.getModelUsage),
  getAppSettings: () => ipcRenderer.invoke(IPC.getAppSettings),
  setAppSettings: (input) => ipcRenderer.invoke(IPC.setAppSettings, input),
  relaunchApp: () => ipcRenderer.invoke(IPC.relaunchApp),
  getUpdateInfo: () => ipcRenderer.invoke(IPC.getUpdateInfo),
  checkForUpdate: () => ipcRenderer.invoke(IPC.checkForUpdate),
  installUpdate: () => ipcRenderer.invoke(IPC.installUpdate),
  openTranscriptFolder: () => ipcRenderer.invoke(IPC.openTranscriptFolder),
  getPageWindowState: () => ipcRenderer.invoke(IPC.getPageWindowState),
  explainNow: (cartIndex) => ipcRenderer.invoke(IPC.explainNow, cartIndex),
  dismissAlert: (id) => ipcRenderer.invoke(IPC.dismissAlert, id),
  getCartRead: () => ipcRenderer.invoke(IPC.getCartRead),
  readAllCart: () => ipcRenderer.invoke(IPC.readAllCart),
  setPageSummoned: (summoned) => ipcRenderer.invoke(IPC.setPageSummoned, summoned),
  enterBackgroundBrowse: () => ipcRenderer.invoke(IPC.enterBackgroundBrowse),
  closeBackgroundBrowse: () => ipcRenderer.invoke(IPC.closeBackgroundBrowse),
  exportPageProbe: (options) => ipcRenderer.invoke(IPC.exportPageProbe, options),
  getHotfixStatus: () => ipcRenderer.invoke(IPC.getHotfixStatus),
  checkHotfix: () => ipcRenderer.invoke(IPC.checkHotfix),
  applyHotfix: (target) => ipcRenderer.invoke(IPC.applyHotfix, target),
  rollbackHotfix: (target) => ipcRenderer.invoke(IPC.rollbackHotfix, target),
  setHotfixChannel: (channel) => ipcRenderer.invoke(IPC.setHotfixChannel, channel),
  getConfig: () => ipcRenderer.invoke(IPC.getConfig),
  setConfig: (config) => ipcRenderer.invoke(IPC.setConfig, config),
  onConfig: (listener) => on<SessionConfig>(IPC.configChanged, listener),
  importProducts: () => ipcRenderer.invoke(IPC.importProducts),
  getSessionProducts: () => ipcRenderer.invoke(IPC.getSessionProducts),
  getProductTable: () => ipcRenderer.invoke(IPC.getProductTable),
  syncProductTable: () => ipcRenderer.invoke(IPC.syncProductTable),
  useProductTable: (origin) => ipcRenderer.invoke(IPC.useProductTable, origin),
  recentLogs: (limit) => ipcRenderer.invoke(IPC.recentLogs, limit),
  openWindow: (name, section, focus) => ipcRenderer.invoke(IPC.openWindow, name, section, focus),
  closeWindow: (name) => ipcRenderer.invoke(IPC.closeWindow, name),
  getPanels: () => ipcRenderer.invoke(IPC.getPanels),
  navigate: (page) => ipcRenderer.invoke(IPC.navigate, page),
  configSectionChanged: (section) => ipcRenderer.send(IPC.configSectionChanged, section),
  onPanels: (listener) => on<PanelState>(IPC.panelsChanged, listener),
  onUnsavedAsk: (listener) =>
    on<number>(IPC.unsavedAsk, (id) => {
      let message: string | null = null
      try {
        message = listener()
      } catch {
        // 问不出来就当没有，不卡住退出
      }
      ipcRenderer.send(IPC.unsavedAnswer, id, message)
    }),
  takeConfigSection: () => ipcRenderer.invoke(IPC.takeConfigSection),
  takeConfigFocus: () => ipcRenderer.invoke(IPC.takeConfigFocus),
  onConfigSection: (listener) => on<ConfigSection>(IPC.gotoConfigSection, listener),
  listRecaps: () => ipcRenderer.invoke(IPC.listRecaps),
  chooseReport: (id, kind) => ipcRenderer.invoke(IPC.chooseReport, id, kind),
  finishImport: (id, token, confirm) => ipcRenderer.invoke(IPC.finishImport, id, token, confirm),
  getRecap: (id) => ipcRenderer.invoke(IPC.getRecap, id),
  getCommentHistory: (file) => ipcRenderer.invoke(IPC.getCommentHistory, file),
  runSelfCheck: () => ipcRenderer.invoke(IPC.selfCheckRun),
  lastSelfCheck: () => ipcRenderer.invoke(IPC.selfCheckLast),
  onSelfCheck: (listener) => on<SelfCheckReport>(IPC.selfCheckChanged, listener),
  getComments: () => ipcRenderer.invoke(IPC.commentsGetState),
  onComments: (listener) => on<CommentAssistantState>(IPC.commentsChanged, listener),
  getConsoleComments: () => ipcRenderer.invoke(CONSOLE_COMMENTS_IPC.get),
  onConsoleComments: (listener) => on<ConsoleComment[]>(CONSOLE_COMMENTS_IPC.changed, listener),
  replyComment: (input) => ipcRenderer.invoke(CONSOLE_COMMENTS_IPC.reply, input),
  getLiveRoi: () => ipcRenderer.invoke(IPC.liveRoiGet),
  onLiveRoi: (listener) => on<LiveRoiView>(IPC.liveRoiChanged, listener),
  connectLiveRoi: (origin) => ipcRenderer.invoke(IPC.liveRoiConnect, origin),
  getProductMetrics: () => ipcRenderer.invoke(IPC.productMetricsGetState),
  onProductMetrics: (listener) => on<ProductMetricsState>(IPC.productMetricsChanged, listener),
  openLiveScreen: (variant, options) => ipcRenderer.invoke(IPC.openLiveScreen, variant, options)
}

contextBridge.exposeInMainWorld('wzk', api)
// 语音播素材：配置面板和快捷播放条用（播放、停止、读写素材条目）
contextBridge.exposeInMainWorld('wzkMedia', createMediaApi(ipcRenderer))
// 云端备份：设置面板和状态小组件用（密钥只写不读）
contextBridge.exposeInMainWorld('wzkBackup', createBackupApi(ipcRenderer))
// 反馈：反馈窗口和开播配置里的设置用（飞书群机器人地址只写不读）
contextBridge.exposeInMainWorld('wzkFeedback', createFeedbackApi(ipcRenderer))
// 提词屏：OBS 画面、下单提示、商品资料（只显示）
contextBridge.exposeInMainWorld('wzkPrompter', createPrompterScreenApi(ipcRenderer))
