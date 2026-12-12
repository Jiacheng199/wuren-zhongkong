/**
 * 素材播放窗口和素材设置窗口用的桥（P 路）：
 * - window.wzkMedia：读写素材配置、播放 / 停止、订阅状态（两个窗口都有）
 * - window.wzkPlayer：播放窗口收指令、报播放结果
 * 只转发消息，不读写文件、不录音。
 */
import { contextBridge, ipcRenderer } from 'electron'
import { createMediaApi, createPlayerApi } from '../main/media/preloadApi'

contextBridge.exposeInMainWorld('wzkMedia', createMediaApi(ipcRenderer))
contextBridge.exposeInMainWorld('wzkPlayer', createPlayerApi(ipcRenderer))
