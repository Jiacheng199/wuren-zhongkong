/**
 * 界面里用的 window.wzkMedia。预加载脚本（src/preload/player.ts）调 createMediaApi(ipcRenderer) 暴露出去。
 * 这里不引用 electron 的运行时代码，只要一个 ipcRenderer 形状的东西，所以以后要挂进开播配置窗口时，
 * 集成会话在 src/preload/console.ts 里加一行就行：
 *   contextBridge.exposeInMainWorld('wzkMedia', createMediaApi(ipcRenderer))
 */
import type { ProductMediaSettings, ProductSaveResult, ProductScanView, ProductTestRequest, ProductTestResult } from './product/types'
import { MEDIA_IPC, type ImportResult, type ObsTestResult, type MediaCueSettings, type MediaStatus, type OutputDevice, type PlayerCommandMessage, type PlayerReport, type SaveResult, type TtsVoiceId } from './types'

export interface IpcRendererLike {
  invoke(channel: string, ...args: unknown[]): Promise<unknown>
  send(channel: string, ...args: unknown[]): void
  on(channel: string, listener: (event: unknown, ...args: unknown[]) => void): unknown
  removeListener(channel: string, listener: (event: unknown, ...args: unknown[]) => void): unknown
}

export interface WzkMediaApi {
  getSettings(): Promise<MediaCueSettings>
  /** 保存（会合成文字素材，可能要一两秒） */
  saveSettings(settings: MediaCueSettings): Promise<SaveResult>
  onSettings(listener: (settings: MediaCueSettings) => void): () => void
  /** 弹出文件选择框，把选的文件复制进素材文件夹 */
  chooseFile(kind: 'audio' | 'video'): Promise<ImportResult>
  play(cueId: string): Promise<{ ok: boolean; message?: string }>
  stop(): Promise<void>
  getStatus(): Promise<MediaStatus>
  /** 订阅状态（正在播什么、暂停没有）；返回取消订阅的函数 */
  onStatus(listener: (status: MediaStatus) => void): () => void
  listOutputs(): Promise<OutputDevice[]>
  /** 试听音色（在本窗口播放，不进直播）；text 不填用一句示例 */
  previewVoice(voice: TtsVoiceId, text?: string): Promise<{ ok: boolean; url?: string; message?: string }>
  /** 试听已选的音频 / 视频文件（在本窗口播放，不进直播） */
  previewFile(file: string): Promise<{ ok: boolean; url?: string; message?: string }>
  openPlayer(): Promise<void>
  openSettings(): Promise<void>
  /** 调整播放窗口（透明、隐藏模式平时鼠标穿透，调整时才能拖动、右键）；false 锁回去 */
  adjustPlayer(on: boolean): Promise<void>
  /** 测试连 OBS：url 不填用已保存的地址；密码用已存的 */
  obsTest(url?: string): Promise<ObsTestResult>
  /** 填 OBS 密码（空字符串清空）。只写不读 */
  obsSetPassword(password: string): Promise<{ ok: boolean; message?: string }>
  // ---- 货号素材 ----
  /** 货号素材的设置（单独一份，不在 getSettings 里） */
  productGetSettings(): Promise<ProductMediaSettings>
  productSaveSettings(settings: ProductMediaSettings): Promise<ProductSaveResult>
  /** 货号素材的设置在别处保存了（要先 onStatus 订阅过才收得到） */
  onProductSettings(listener: (settings: ProductMediaSettings) => void): () => void
  /** 只导入运营从本机对话框选择的表，取消返回 false */
  productImportCatalog(): Promise<boolean>
  /** 弹出文件夹选择框；只返回路径，保存后才生效 */
  productChooseFolder(): Promise<{ ok: boolean; folder?: string }>
  /** 重新扫描已保存的素材总文件夹 */
  productRescan(): Promise<ProductScanView>
  /** 测试：查到什么货号、找到哪些素材（不播） */
  productTest(req: ProductTestRequest): Promise<ProductTestResult>
}

/** 播放窗口自己用的那一半 */
export interface WzkPlayerApi {
  onCommand(listener: (msg: PlayerCommandMessage) => void): void
  report(report: PlayerReport): void
  sendOutputs(reqId: number, devices: OutputDevice[]): void
  ready(): void
  contextMenu(): void
}

function on<T>(ipc: IpcRendererLike, channel: string, listener: (payload: T) => void): () => void {
  const handler = (_e: unknown, payload: unknown): void => listener(payload as T)
  ipc.on(channel, handler)
  return () => void ipc.removeListener(channel, handler)
}

export function createMediaApi(ipc: IpcRendererLike): WzkMediaApi {
  return {
    getSettings: () => ipc.invoke(MEDIA_IPC.getSettings) as Promise<MediaCueSettings>,
    saveSettings: (s) => ipc.invoke(MEDIA_IPC.saveSettings, s) as Promise<SaveResult>,
    onSettings: (l) => on(ipc, MEDIA_IPC.settingsChanged, l),
    chooseFile: (kind) => ipc.invoke(MEDIA_IPC.chooseFile, kind) as Promise<ImportResult>,
    play: (id) => ipc.invoke(MEDIA_IPC.play, id) as Promise<{ ok: boolean; message?: string }>,
    stop: () => ipc.invoke(MEDIA_IPC.stop) as Promise<void>,
    getStatus: () => ipc.invoke(MEDIA_IPC.getStatus) as Promise<MediaStatus>,
    onStatus: (l) => {
      const off = on(ipc, MEDIA_IPC.status, l)
      void (ipc.invoke(MEDIA_IPC.subscribe) as Promise<MediaStatus>).then(l, () => undefined)
      return off
    },
    listOutputs: () => ipc.invoke(MEDIA_IPC.listOutputs) as Promise<OutputDevice[]>,
    previewVoice: (voice, text) => ipc.invoke(MEDIA_IPC.previewVoice, voice, text) as Promise<{ ok: boolean; url?: string; message?: string }>,
    previewFile: (file) => ipc.invoke(MEDIA_IPC.previewCue, file) as Promise<{ ok: boolean; url?: string; message?: string }>,
    openPlayer: () => ipc.invoke(MEDIA_IPC.openPlayer) as Promise<void>,
    openSettings: () => ipc.invoke(MEDIA_IPC.openSettings) as Promise<void>,
    adjustPlayer: (on) => ipc.invoke(MEDIA_IPC.adjustPlayer, on === true) as Promise<void>,
    obsTest: (url) => ipc.invoke(MEDIA_IPC.obsTest, url) as Promise<ObsTestResult>,
    obsSetPassword: (password) => ipc.invoke(MEDIA_IPC.obsSetPassword, password) as Promise<{ ok: boolean; message?: string }>,
    productGetSettings: () => ipc.invoke(MEDIA_IPC.productGetSettings) as Promise<ProductMediaSettings>,
    productSaveSettings: (s) => ipc.invoke(MEDIA_IPC.productSaveSettings, s) as Promise<ProductSaveResult>,
    onProductSettings: (l) => on(ipc, MEDIA_IPC.productSettingsChanged, l),
    productImportCatalog: () => ipc.invoke(MEDIA_IPC.productImportCatalog) as Promise<boolean>,
    productChooseFolder: () => ipc.invoke(MEDIA_IPC.productChooseFolder) as Promise<{ ok: boolean; folder?: string }>,
    productRescan: () => ipc.invoke(MEDIA_IPC.productRescan) as Promise<ProductScanView>,
    productTest: (req) => ipc.invoke(MEDIA_IPC.productTest, req) as Promise<ProductTestResult>
  }
}

export function createPlayerApi(ipc: IpcRendererLike): WzkPlayerApi {
  return {
    onCommand: (l) => void on<PlayerCommandMessage>(ipc, MEDIA_IPC.playerCommand, l),
    report: (r) => ipc.send(MEDIA_IPC.playerReport, r),
    sendOutputs: (reqId, devices) => ipc.send(MEDIA_IPC.playerOutputs, reqId, devices),
    ready: () => ipc.send(MEDIA_IPC.playerReady),
    contextMenu: () => ipc.send(MEDIA_IPC.playerContextMenu)
  }
}
