/**
 * Electron 里的麦克风来源：开一个不显示的窗口（src/renderer/voice），在里面 getUserMedia 采集，
 * 每 100 毫秒把 16k 单声道 PCM 通过 IPC 交给主进程。音频不落盘。
 *
 * 以 Windows 10 及以上为准（开发机是 Mac，所以 Mac 上也能跑）：
 * - 采集窗口用单独的会话分区（voice-capture），只给它开“麦克风”权限，不影响百应页面和我们自己的界面。
 * - Windows 没有授权弹窗，但“设置 → 隐私和安全性 → 麦克风”可以整体关掉桌面应用的麦克风：
 *   开始前用 systemPreferences.getMediaAccessStatus 查一下，被关了就直接告诉运营去哪里打开。
 * - macOS 的授权弹窗只在开发机上走（askForMediaAccess 只在 darwin 上调用）。
 * - 选设备：先按 deviceId、再按设备名找（devices.ts）；找不到用系统默认设备并提醒。
 * - 采集只读麦克风，不改任何系统音频设置（默认设备、音量、独占模式都不碰）。
 * - 错误处理：主进程里没人接的异常会触发一键接管。IPC 回调里调监听者都接住错误；
 *   采集页加载失败或 10 秒没准备好，start / listDevices 返回的 Promise 被拒绝（由 createVoice 接住并告警），
 *   不会留下没人接的 Promise。
 */
import { join } from 'node:path'
import { app, BrowserWindow, ipcMain, session, systemPreferences, type IpcMainEvent } from 'electron'
import { MIC_STATUS_NAME, VOICE_CHANNELS, type MicDevice, type MicSource, type MicStatusReport } from './channels'
import { micErrorMessage, normalizeDevices, pickDevice } from './devices'

const PARTITION = 'voice-capture'
const READY_TIMEOUT_MS = 10_000

/** 挨个调监听者，谁出错都不影响别人，也不往外抛 */
function callAll<A extends unknown[]>(listeners: Iterable<(...args: A) => void>, ...args: A): void {
  for (const l of listeners) {
    try {
      l(...args)
    } catch (err) {
      console.error('[voice] 麦克风回调出错:', err)
    }
  }
}

export interface ElectronMicOptions {
  /** 是不是安装版，默认读 app.isPackaged。安装版一律从打包好的本地文件加载采集页 */
  isPackaged?: boolean
  env?: Record<string, string | undefined>
}

/** 采集页从哪里加载：只有开发版才认 ELECTRON_RENDERER_URL，安装版永远是本地文件 */
export function micPageSource(isPackaged: boolean, env: Record<string, string | undefined>): { url: string } | { file: string } {
  const devUrl = isPackaged ? undefined : env['ELECTRON_RENDERER_URL']
  return devUrl ? { url: `${devUrl}/voice/index.html` } : { file: join(__dirname, '../renderer/voice/index.html') }
}

export function createElectronMicSource(options: ElectronMicOptions = {}): MicSource {
  let win: BrowserWindow | null = null
  let ready: Promise<void> | null = null
  let reqSeq = 0
  const frameListeners = new Set<(pcm: Int16Array) => void>()
  const errorListeners = new Set<(message: string, kind?: 'fallback') => void>()
  const statusListeners = new Set<(report: MicStatusReport) => void>()
  const pendingDevices = new Map<number, (devices: MicDevice[]) => void>()

  const fromWin = (e: IpcMainEvent): boolean => !!win && !win.isDestroyed() && e.sender === win.webContents

  const onFrame = (e: IpcMainEvent, buf: ArrayBuffer | Uint8Array): void => {
    if (!fromWin(e)) return
    // IPC 收到的可能是 Buffer，起始位置不一定按 2 字节对齐，先拷一份
    const bytes = buf instanceof ArrayBuffer ? new Uint8Array(buf) : buf
    const copy = new Uint8Array(bytes.byteLength - (bytes.byteLength % 2))
    copy.set(bytes.subarray(0, copy.byteLength))
    const pcm = new Int16Array(copy.buffer)
    callAll(frameListeners, pcm)
  }
  const emitError = (message: string, kind?: 'fallback'): void => callAll(errorListeners, message, kind)
  const onError = (e: IpcMainEvent, err: { name?: string; message?: string } | string): void => {
    if (!fromWin(e)) return
    const { name = '', message = '' } = typeof err === 'string' ? { message: err } : err
    if (name === MIC_STATUS_NAME) {
      let report: MicStatusReport | undefined
      try {
        report = JSON.parse(message) as MicStatusReport
      } catch {
        report = undefined
      }
      if (report && typeof report === 'object' && typeof report.event === 'string') callAll(statusListeners, report)
      return
    }
    emitError(name === 'TrackEnded' || name === 'EnumerateError' ? message : micErrorMessage(name, message))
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
    let fail: (err: Error) => void = () => undefined
    const thisReady = new Promise<void>((resolve, reject) => {
      const done = (err?: Error): void => {
        clearTimeout(timer)
        ipcMain.removeListener(VOICE_CHANNELS.ready, onReady)
        if (!err) return resolve()
        reject(err)
        // 没准备好的窗口直接关掉，下次 start 重新开
        if (!thisWin.isDestroyed()) thisWin.destroy()
      }
      const onReady = (e: IpcMainEvent): void => {
        if (e.sender === thisWin.webContents) done()
      }
      const timer = setTimeout(() => done(new Error(`麦克风采集页 ${READY_TIMEOUT_MS / 1000} 秒没准备好`)), READY_TIMEOUT_MS)
      fail = done
      ipcMain.on(VOICE_CHANNELS.ready, onReady)
    })
    // 存起来的这份 Promise 挂一个空的 catch：拒绝由 await 它的调用方处理，这里不再算“没人接”
    thisReady.catch(() => undefined)
    ready = thisReady
    win.on('closed', () => {
      ipcMain.removeListener(VOICE_CHANNELS.frame, onFrame)
      ipcMain.removeListener(VOICE_CHANNELS.error, onError)
      ipcMain.removeListener(VOICE_CHANNELS.devices, onDevices)
      fail(new Error('麦克风采集窗口被关掉了'))
      if (win === thisWin) {
        win = null
        ready = null
      }
    })
    const source = micPageSource(options.isPackaged ?? app.isPackaged, options.env ?? process.env)
    const load = 'url' in source ? win.loadURL(source.url) : win.loadFile(source.file)
    load.catch((err: unknown) => fail(new Error(`麦克风采集页打不开：${err instanceof Error ? err.message : String(err)}`)))
    return thisReady
  }

  const rawDevices = async (): Promise<MicDevice[]> => {
      await ensureWindow()
      const reqId = ++reqSeq
      return new Promise<MicDevice[]>((resolve) => {
        pendingDevices.set(reqId, resolve)
        win?.webContents.send(VOICE_CHANNELS.listDevices, reqId)
        setTimeout(() => {
          if (pendingDevices.delete(reqId)) resolve([])
        }, 3000)
      })
  }

  /** 系统级麦克风开关。Windows 和 macOS 都有 getMediaAccessStatus；只有 macOS 会弹授权框 */
  const systemAllows = async (): Promise<boolean> => {
    if (process.platform !== 'win32' && process.platform !== 'darwin') return true
    const status = systemPreferences.getMediaAccessStatus('microphone')
    // Windows：只有隐私设置里明确关掉才是 'denied'；查不出来（'unknown'）就先试着打开，失败再按出错提示走
    if (process.platform === 'win32') return status !== 'denied'
    // macOS（只在开发机上）：没问过就弹系统授权框
    if (status === 'granted') return true
    if (status === 'not-determined') return systemPreferences.askForMediaAccess('microphone')
    return false
  }

  return {
    async listDevices() {
      return normalizeDevices(await rawDevices())
    },
    async start(choice = {}) {
      if (!(await systemAllows())) {
        emitError(micErrorMessage('NotAllowedError', '', process.platform))
        return
      }
      let deviceId: string | undefined
      if (choice.deviceId || choice.label) {
        const picked = pickDevice(await rawDevices(), choice)
        if (picked.fellBack) emitError(`找不到选中的麦克风“${choice.label ?? choice.deviceId}”，已改用系统默认麦克风，请确认是不是主播用的那个`, 'fallback')
        deviceId = picked.deviceId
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
    },
    onStatus(listener) {
      statusListeners.add(listener)
      return () => statusListeners.delete(listener)
    }
  }
}
