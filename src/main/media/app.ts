/**
 * 给主进程入口（src/main/index.ts，集成会话管）用的一行接入：
 *
 *   import { installMediaCues } from './media/app'
 *   // app.whenReady() 之后、引擎和日志建好以后：
 *   const media = installMediaCues({ engine, logStore, userDataDir: app.getPath('userData') })
 *   // 语音识别结果喂进来（中间结果和一句话说完的结果都喂）：
 *   voice = startVoiceForApp({ engine, getConfig, onEvent: (e) => { if (e.type === 'result') media.pushAsrResult(e.result) } })
 *   // 退出时：
 *   app.on('will-quit', () => void media.stop())
 *
 * 这个功能不碰百应页面，只在本机播放，所以不走确认档；但跟着引擎的暂停走（见 controller.ts）。
 * 不录音：只处理识别出来的文字。
 */
import { join } from 'node:path'
import { BrowserWindow, dialog, ipcMain, type IpcMainInvokeEvent, type WebContents } from 'electron'
import type { Engine, LogStore } from '@shared/engine'
import type { LogEntry } from '@shared/types'
import { createMediaController, type MediaLogEntry } from './controller'
import { createMediaFiles, MEDIA_DIR_NAME } from './files'
import { createPlayerWindow, createSettingsWindowOpener } from './mediaWindows'
import { startMediaServer, type MediaServer } from './server'
import { isSafeFileName } from './settings'
import { createMediaStore } from './store'
import type { CueAsrResult } from './trigger'
import { PREVIEW_TEXT, synthesizeSpeech, ttsConfigFromEnv, ttsKey } from './tts'
import { CUE_LIMITS, MEDIA_IPC, TTS_VOICES, type MediaStatus } from './types'

export interface InstallMediaOptions {
  engine: Pick<Engine, 'getState' | 'subscribe' | 'raiseAlert'>
  logStore?: Pick<LogStore, 'append'>
  userDataDir: string
  env?: Record<string, string | undefined>
  /** 启动时就打开播放窗口（直播伴侣要采集它），默认 true */
  openPlayerOnStart?: boolean
}

export interface MediaCues {
  /** 喂一条语音识别结果 */
  pushAsrResult(result: CueAsrResult): void
  openPlayer(): void
  openSettings(): void
  getStatus(): MediaStatus
  stop(): Promise<void>
}

const errText = (e: unknown): string => (e instanceof Error ? e.message : String(e))

/** 操作日志：LogEntry.kind 现在没有“播放素材”，先用 'mediaCue'（已在交接里提出要加进 src/shared/types.ts） */
export function toLogInput(e: MediaLogEntry): Omit<LogEntry, 'id' | 'at'> & { at: number } {
  const how = e.origin.type === 'voice' ? `语音“${e.origin.text}”命中“${e.origin.trigger}”` : '手动'
  const result = { succeeded: '播完', failed: '失败', blocked: '没播', cancelled: '中途停止' }[e.status]
  return {
    at: e.at,
    feature: 'F5',
    kind: 'mediaCue' as LogEntry['kind'],
    reason: e.origin.type === 'voice' ? { type: 'voice', text: e.origin.text, verb: e.origin.trigger } : { type: 'manual', by: 'operator' },
    summary: `播放素材“${e.name}”（${how}）：${result}`,
    status: e.status,
    ...(e.detail ? { detail: e.detail } : {})
  }
}

export function installMediaCues(options: InstallMediaOptions): MediaCues {
  const { engine } = options
  const env = options.env ?? process.env
  const files = createMediaFiles(join(options.userDataDir, MEDIA_DIR_NAME))
  const tts = () => ttsConfigFromEnv(env)
  const synthesize = async (text: string, voice: string): Promise<Uint8Array> => {
    const cfg = tts()
    if (!cfg.available || !cfg.apiKey) throw new Error(cfg.reason ?? '文字合成不可用')
    return synthesizeSpeech({ apiKey: cfg.apiKey, text, voice, model: cfg.model, url: cfg.url })
  }
  const store = createMediaStore({ dir: options.userDataDir, files, tts, synthesize })

  let server: MediaServer | undefined
  const serverReady = startMediaServer((name) => files.resolve(name))
    .then((s) => {
      server = s
    })
    .catch((e: unknown) => {
      engine.raiseAlert({ code: 'other', feature: 'F5', message: `素材播放服务没启动起来，素材播不了：${errText(e)}` })
    })
  const urlFor = (name: string): string => {
    if (!server) throw new Error('素材播放服务还没准备好')
    return server.urlFor(name)
  }

  // 订阅了状态的界面
  const subscribers = new Set<WebContents>()
  const push = (channel: string, payload: unknown): void => {
    for (const wc of subscribers) {
      if (wc.isDestroyed()) subscribers.delete(wc)
      else wc.send(channel, payload)
    }
  }

  const settingsWindow = createSettingsWindowOpener()
  // eslint-disable-next-line prefer-const
  let controller: ReturnType<typeof createMediaController>
  const player = createPlayerWindow({
    statePath: join(options.userDataDir, 'media-player-window.json'),
    onReport: (r) => controller.onPlayerReport(r),
    onClosed: () => controller.onPlayerClosed(),
    onOpenChanged: () => controller?.notify(),
    openSettings: () => settingsWindow.open(),
    stop: () => controller.stop()
  })

  controller = createMediaController({
    getSettings: () => store.get(),
    isPaused: () => engine.getState().mode !== 'running',
    player,
    resolveFile: (name) => files.resolve(name),
    urlFor,
    log: (e) => options.logStore?.append(toLogInput(e)),
    alert: (message) => engine.raiseAlert({ code: 'other', feature: 'F5', message }),
    tts: () => {
      const t = tts()
      return { available: t.available, ...(t.reason ? { reason: t.reason } : {}) }
    },
    onStatus: (status) => push(MEDIA_IPC.status, status)
  })

  controller.onEngineMode(engine.getState().mode)
  const unsubscribeEngine = engine.subscribe((s) => controller.onEngineMode(s.mode))
  const unsubscribeStore = store.subscribe((s) => {
    push(MEDIA_IPC.settingsChanged, s)
    controller.notify()
  })

  const parentOf = (e: IpcMainInvokeEvent): BrowserWindow | undefined => BrowserWindow.fromWebContents(e.sender) ?? undefined

  const handlers: Record<string, (e: IpcMainInvokeEvent, ...args: unknown[]) => unknown> = {
    [MEDIA_IPC.getSettings]: () => store.get(),
    [MEDIA_IPC.saveSettings]: (_e, raw) => store.save(raw),
    [MEDIA_IPC.chooseFile]: async (e, kind) => {
      const expect = kind === 'audio' || kind === 'video' ? kind : undefined
      const filters =
        expect === 'video'
          ? [{ name: '视频（mp4 / webm）', extensions: ['mp4', 'webm'] }]
          : expect === 'audio'
            ? [{ name: '音频（mp3 / wav / m4a）', extensions: ['mp3', 'wav', 'm4a'] }]
            : [{ name: '音频或视频', extensions: ['mp3', 'wav', 'm4a', 'mp4', 'webm'] }]
      const parent = parentOf(e)
      const picked = parent ? await dialog.showOpenDialog(parent, { properties: ['openFile'], filters }) : await dialog.showOpenDialog({ properties: ['openFile'], filters })
      if (picked.canceled || !picked.filePaths[0]) return { ok: false }
      return files.importFile(picked.filePaths[0], expect)
    },
    [MEDIA_IPC.play]: (_e, cueId) => (typeof cueId === 'string' ? controller.play(cueId) : { ok: false, message: '参数不对' }),
    [MEDIA_IPC.stop]: () => controller.stop(),
    [MEDIA_IPC.getStatus]: () => controller.getStatus(),
    [MEDIA_IPC.subscribe]: (e) => {
      const wc = e.sender
      if (!subscribers.has(wc)) {
        subscribers.add(wc)
        wc.once('destroyed', () => subscribers.delete(wc))
      }
      return controller.getStatus()
    },
    [MEDIA_IPC.listOutputs]: () => player.listOutputs(),
    [MEDIA_IPC.previewVoice]: async (_e, voice, text) => {
      const v = TTS_VOICES.find((x) => x.id === voice)
      if (!v) return { ok: false, message: '没有这个音色' }
      const t = (typeof text === 'string' && text.trim() ? text.trim() : PREVIEW_TEXT).slice(0, CUE_LIMITS.maxTtsChars)
      const cfg = tts()
      if (!cfg.available) return { ok: false, message: cfg.reason }
      try {
        await serverReady
        const name = `preview-${ttsKey(cfg.model, v.id, t)}.mp3`
        if (!files.resolve(name)) files.write(name, await synthesize(t, v.id))
        return { ok: true, url: urlFor(name) }
      } catch (err) {
        return { ok: false, message: errText(err) }
      }
    },
    [MEDIA_IPC.previewCue]: async (_e, file) => {
      if (typeof file !== 'string' || !isSafeFileName(file) || !files.resolve(file)) return { ok: false, message: '文件找不到了' }
      await serverReady
      try {
        return { ok: true, url: urlFor(file) }
      } catch (err) {
        return { ok: false, message: errText(err) }
      }
    },
    [MEDIA_IPC.openPlayer]: () => {
      player.open(true)
    },
    [MEDIA_IPC.openSettings]: () => {
      settingsWindow.open()
    }
  }
  for (const [channel, fn] of Object.entries(handlers)) {
    ipcMain.removeHandler(channel)
    ipcMain.handle(channel, async (e, ...args) => {
      try {
        return await fn(e, ...args)
      } catch (err) {
        console.error(`[media] ${channel} 出错:`, err)
        throw new Error(errText(err))
      }
    })
  }

  if (options.openPlayerOnStart !== false) player.open(true)

  return {
    pushAsrResult: (result) => controller.pushAsr(result),
    openPlayer: () => void player.open(true),
    openSettings: () => void settingsWindow.open(),
    getStatus: () => controller.getStatus(),
    async stop() {
      unsubscribeEngine()
      unsubscribeStore()
      controller.dispose()
      for (const channel of Object.keys(handlers)) ipcMain.removeHandler(channel)
      player.destroy()
      settingsWindow.destroy()
      await serverReady
      await server?.close()
    }
  }
}
