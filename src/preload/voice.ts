/**
 * 隐藏的麦克风采集窗口用的桥：window.wzkVoice。
 * 只负责把音频帧转给主进程，不保存任何音频。
 */
import { contextBridge, ipcRenderer } from 'electron'
import { VOICE_CHANNELS, type MicDevice } from '../main/voice/channels'

const api = {
  onStart(listener: (opts: { deviceId?: string }) => void): void {
    ipcRenderer.on(VOICE_CHANNELS.start, (_e, opts: { deviceId?: string }) => listener(opts ?? {}))
  },
  onStop(listener: () => void): void {
    ipcRenderer.on(VOICE_CHANNELS.stop, () => listener())
  },
  onListDevices(listener: (reqId: number) => void): void {
    ipcRenderer.on(VOICE_CHANNELS.listDevices, (_e, reqId: number) => listener(reqId))
  },
  sendDevices(reqId: number, devices: MicDevice[]): void {
    ipcRenderer.send(VOICE_CHANNELS.devices, reqId, devices)
  },
  sendFrame(pcm: ArrayBuffer): void {
    ipcRenderer.send(VOICE_CHANNELS.frame, pcm)
  },
  sendError(name: string, message: string): void {
    ipcRenderer.send(VOICE_CHANNELS.error, { name, message })
  },
  ready(): void {
    ipcRenderer.send(VOICE_CHANNELS.ready)
  }
}

export type WzkVoiceApi = typeof api

contextBridge.exposeInMainWorld('wzkVoice', api)
