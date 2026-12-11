/**
 * Electron 里的麦克风来源：开一个不显示的窗口（src/renderer/voice），在里面 getUserMedia 采集，
 * 每 100 毫秒把 16k 单声道 PCM 通过 IPC 交给主进程。音频不落盘。
 *
 * 权限：
 * - 采集窗口用单独的会话分区（voice-capture），只给它开“麦克风”权限，不影响百应页面和我们自己的界面。
 * - macOS 第一次会弹系统的麦克风授权；打包时 Info.plist 要有 NSMicrophoneUsageDescription（交给打包那一路）。
 */
import { join } from 'node:path'
import { BrowserWindow, ipcMain, session, systemPreferences, type IpcMainEvent } from 'electron'
import { VOICE_CHANNELS, type MicDevice, type MicSource } from './channels'

const PARTITION = 'voice-capture'

export function createElectronMicSource(): MicSource {
  let win: BrowserWindow | null = null
  let ready: Promise<void> | null = null
  let reqSeq = 0
  const frameListeners = new Set<(pcm: Int16Array) => void>()
  const errorListeners = new Set<(message: string) => void>()
  const pendingDevices = new Map<number, (devices: MicDevice[]) => void>()

  const fromWin = (e: IpcMainEvent): boolean => !!win && !win.isDestroyed() && e.sender === win.webContents

  const onFrame = (e: IpcMainEvent, buf: ArrayBuffer | Uint8Array): void => {
    if (!fromWin(e)) return
    // IPC 收到的可能是 Buffer，起始位置不一定按 2 字节对齐，先拷一份
    const bytes = buf instanceof ArrayBuffer ? new Uint8Array(buf) : buf
    const copy = new Uint8Array(bytes.byteLength - (bytes.byteLength % 2))
    copy.set(bytes.subarray(0, copy.byteLength))
    const pcm = new Int16Array(copy.buffer)
    frameListeners.forEach((l) => l(pcm))
  }
  const onError = (e: IpcMainEvent, message: string): void => {
    if (fromWin(e)) errorListeners.forEach((l) => l(message))
  }
  const onDevices = (e: IpcMainEvent, reqId: number, devices: MicDevice[]): void => {
    if (!fromWin(e)) return
    pendingDevices.get(reqId)?.(devices)
    pendingDevices.delete(reqId)
  }

  const ensureWindow = (): Promise<void> => {
    if (win && !win.isDestroyed() && ready) return ready
    const ses = session.fromPartition(PARTITION)
    ses.setPermissionRequestHandler((_wc, permission, callback, details) => {
      const media = details as { mediaTypes?: string[] }
      callback(permission === 'media' && (media.mediaTypes ?? []).every((t) => t === 'audio'))
    })
    ses.setPermissionCheckHandler((_wc, permission) => permission === 'media')

    win = new BrowserWindow({
      show: false,
      width: 200,
      height: 100,
      webPreferences: {
        partition: PARTITION,
        preload: join(__dirname, '../preload/voice.js'),
        contextIsolation: true,
        sandbox: true,
        backgroundThrottling: false
      }
    })
    ipcMain.on(VOICE_CHANNELS.frame, onFrame)
    ipcMain.on(VOICE_CHANNELS.error, onError)
    ipcMain.on(VOICE_CHANNELS.devices, onDevices)
    const thisWin = win
    ready = new Promise<void>((resolve) => {
      const onReady = (e: IpcMainEvent): void => {
        if (e.sender !== thisWin.webContents) return
        ipcMain.removeListener(VOICE_CHANNELS.ready, onReady)
        resolve()
      }
      ipcMain.on(VOICE_CHANNELS.ready, onReady)
    })
    win.on('closed', () => {
      ipcMain.removeListener(VOICE_CHANNELS.frame, onFrame)
      ipcMain.removeListener(VOICE_CHANNELS.error, onError)
      ipcMain.removeListener(VOICE_CHANNELS.devices, onDevices)
      win = null
      ready = null
    })
    const devUrl = process.env['ELECTRON_RENDERER_URL']
    if (devUrl) void win.loadURL(`${devUrl}/voice/index.html`)
    else void win.loadFile(join(__dirname, '../renderer/voice/index.html'))
    return ready
  }

  return {
    async listDevices() {
      await ensureWindow()
      const reqId = ++reqSeq
      return new Promise<MicDevice[]>((resolve) => {
        pendingDevices.set(reqId, resolve)
        win?.webContents.send(VOICE_CHANNELS.listDevices, reqId)
        setTimeout(() => {
          if (pendingDevices.delete(reqId)) resolve([])
        }, 3000)
      })
    },
    async start(deviceId) {
      if (process.platform === 'darwin' && systemPreferences.getMediaAccessStatus('microphone') !== 'granted') {
        const granted = await systemPreferences.askForMediaAccess('microphone')
        if (!granted) {
          errorListeners.forEach((l) => l('系统没有给麦克风权限：请在“系统设置 → 隐私与安全性 → 麦克风”里打开'))
          return
        }
      }
      await ensureWindow()
      win?.webContents.send(VOICE_CHANNELS.start, { deviceId })
    },
    async stop() {
      if (win && !win.isDestroyed()) {
        win.webContents.send(VOICE_CHANNELS.stop)
        win.destroy()
      }
    },
    onFrame(listener) {
      frameListeners.add(listener)
      return () => frameListeners.delete(listener)
    },
    onError(listener) {
      errorListeners.add(listener)
      return () => errorListeners.delete(listener)
    }
  }
}
