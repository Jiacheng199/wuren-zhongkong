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
 * 货号素材（S 路）：要拿开播配置的商品表来对“几号链接是哪个商品 ID”（真实百应页面上常读不到商品 ID），所以入口最好再传
 *   getProducts: () => config.get().products
 * 不传也能用，只是只认页面上读到的商品 ID 和产品信息表里的商品名称。
 *
 * 这个功能不碰百应页面，只在本机播放，所以不走确认档；但跟着引擎的暂停走（见 controller.ts）。
 * 不录音：只处理识别出来的文字。
 */
import { join } from 'node:path'
import { app, BrowserWindow, dialog, ipcMain, safeStorage, type IpcMainInvokeEvent, type WebContents } from 'electron'
import type { Engine, LogStore } from '@shared/engine'
import { createMediaController } from './controller'
import { toLogInput } from './log'
import { transparencyProblem } from './look'
import { createObsSecretStore } from './obs/secret'
import { createObsService } from './obs/service'
import { createMediaFiles, MEDIA_DIR_NAME } from './files'
import { createPlayerWindow, createSettingsWindowOpener } from './mediaWindows'
import { startMediaServer, type MediaServer } from './server'
import { isSafeFileName } from './settings'
import type { SkuFallback } from './product/lookup'
import { createProductMediaService } from './product/service'
import { PRODUCT_DIR_NAME } from './product/tableStore'
import type { ProductColumnMap, ProductColumnField } from './product/types'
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
  /** 开播配置的商品表（货号素材用它把“几号链接”对到商品 ID）。建议传 () => config.get().products */
  getProducts?: () => ReadonlyArray<{ id: string; cartIndex: number }>
  /** 产品信息表里查不到时的兜底查询（以后接万里牛）；不传就是没有 */
  productFallback?: SkuFallback
}

export interface MediaCues {
  /** 喂一条语音识别结果 */
  pushAsrResult(result: CueAsrResult): void
  openPlayer(): void
  openSettings(): void
  getStatus(): MediaStatus
  /**
   * 回声保护期（只读，可以随时调，很便宜）：正在播放素材，或者播完后“播完后 N 秒内不触发”（默认 2 秒）之内为 true。
   * 给语音那边用：这段时间里麦克风收到的可能是素材自己的声音（比如视频里说了“讲解 3 号链接”），口令不要解析。
   */
  isEchoWindow(): boolean
  stop(): Promise<void>
}

const errText = (e: unknown): string => (e instanceof Error ? e.message : String(e))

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
  // 本机素材服务：media 文件夹里的文件，加上货号素材文件夹里扫描到的文件（只认扫描时起的随机名字，取的时候再核对一遍路径）
  const serverReady = startMediaServer((name) => files.resolve(name) ?? product.resolveToken(name))
    .then((s) => {
      server = s
    })
    .catch((e: unknown) => {
      engine.raiseAlert({ code: 'mediaPlayFailed', feature: 'F5', message: `素材播放服务没启动起来，素材播不了：${errText(e)}` })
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

  // 货号素材：产品信息表（启动时从缓存读进内存）、素材文件夹索引
  const product = createProductMediaService({
    dir: join(options.userDataDir, PRODUCT_DIR_NAME),
    getSettings: () => store.get().productMedia,
    getCues: () => store.get().cues,
    getContext: () => {
      const st = engine.getState()
      const ex = st.currentExplain
      return {
        explain: ex ? { cartIndex: ex.cartIndex, ...(ex.productId ? { productId: ex.productId } : {}), ...(ex.title ? { title: ex.title } : {}) } : undefined,
        ...(st.cart ? { cart: st.cart } : {}),
        ...(options.getProducts ? { products: options.getProducts() } : {})
      }
    },
    urlForToken: (token) => urlFor(token),
    ...(options.productFallback ? { fallback: options.productFallback } : {}),
    isLive: () => engine.getState().liveStartedAt !== undefined,
    onChange: () => controller?.notify()
  })
  /** 产品信息表列名认不出来时，等运营指定列的那个文件（只记主进程自己弹框选到的路径，界面传不进路径） */
  let pendingTable: string | undefined
  const columnsFrom = (raw: unknown): ProductColumnMap | undefined => {
    if (typeof raw !== 'object' || raw === null) return undefined
    const out: ProductColumnMap = {}
    for (const f of ['productId', 'spu', 'sku', 'title'] as ProductColumnField[]) {
      const v = (raw as Record<string, unknown>)[f]
      if (typeof v === 'string') out[f] = v.slice(0, 200)
    }
    return out
  }

  // OBS：一个连接对象 + 一份设置（以后每个直播间一份）。密码用系统加密存储单独存，不进 media-cues.json
  const obsSecret = createObsSecretStore({ dir: options.userDataDir, safeStorage })
  const obs = createObsService({
    getSettings: () => store.get().obs,
    secret: obsSecret,
    onChange: () => controller?.notify(),
    onReport: (r) => controller.onPlayerReport(r),
    onSwitchLog: (e) =>
      options.logStore?.append({ at: e.at, feature: 'F5', kind: 'mediaCue', summary: e.summary, status: e.ok ? 'succeeded' : 'failed', ...(e.detail ? { detail: e.detail } : {}) }),
    onAlert: (message) => engine.raiseAlert({ code: 'mediaPlayFailed', feature: 'F5', message })
  })
  const player = createPlayerWindow({
    statePath: join(options.userDataDir, 'media-player-window.json'),
    onReport: (r) => controller.onPlayerReport(r),
    onClosed: () => controller.onPlayerClosed(),
    onOpenChanged: () => controller?.notify(),
    openSettings: () => settingsWindow.open(),
    stop: () => controller.stop(),
    getLook: () => store.get().idleLook
  })

  controller = createMediaController({
    getSettings: () => store.get(),
    isPaused: () => engine.getState().mode !== 'running',
    // 有 OBS 目标的走 OBS 切场景，其余走播放窗口。停止两边都发（只有正在播的那边会处理）
    player: {
      play: (command) => (command.obs ? obs.play(command) : player.play(command)),
      stop: (playId) => {
        obs.stopPlay(playId)
        player.stop(playId)
      },
      isOpen: () => player.isOpen(),
      isAdjusting: () => player.isAdjusting()
    },
    obsStatus: () => obs.view(),
    product: {
      resolve: (type) => product.resolve(type),
      urlFor: (file) => product.urlFor(file),
      view: () => product.view()
    },
    resolveFile: (name) => files.resolve(name),
    urlFor,
    log: (e) => options.logStore?.append(toLogInput(e)),
    alert: (message) => engine.raiseAlert({ code: 'mediaPlayFailed', feature: 'F5', message }),
    transparencyProblem: () => {
      try {
        return transparencyProblem((app.getGPUFeatureStatus() as unknown as Record<string, string>)['gpu_compositing'])
      } catch {
        return undefined
      }
    },
    tts: () => {
      const t = tts()
      return { available: t.available, ...(t.reason ? { reason: t.reason } : {}) }
    },
    onStatus: (status) => push(MEDIA_IPC.status, status)
  })

  const syncEngine = (s: ReturnType<typeof engine.getState>): void => {
    controller.onEngineMode(s.mode)
    // 下播（开播时间变成没有、并持续 10 秒）时停止播放，见 controller.onLive
    controller.onLive(s.liveStartedAt !== undefined)
  }
  syncEngine(engine.getState())
  const unsubscribeEngine = engine.subscribe(syncEngine)
  let lookNow = store.get().idleLook
  let obsNow = JSON.stringify(store.get().obs)
  const unsubscribeStore = store.subscribe((s) => {
    // OBS 的开关、地址改了：重连
    if (JSON.stringify(s.obs) !== obsNow) {
      obsNow = JSON.stringify(s.obs)
      obs.restart()
    }
    // “没在播时的样子”改了：马上换（透明和不透明之间会重建播放窗口），不用重开软件
    if (s.idleLook !== lookNow) {
      lookNow = s.idleLook
      player.applyLook()
    }
    // 货号素材文件夹换了：重新扫描
    product.settingsChanged()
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
    },
    [MEDIA_IPC.adjustPlayer]: (_e, on) => {
      player.setAdjusting(on === true)
    },
    [MEDIA_IPC.obsTest]: (_e, url) => obs.test(typeof url === 'string' ? url : undefined),
    // 货号素材：产品信息表
    [MEDIA_IPC.productChooseTable]: async (e) => {
      const filters = [{ name: '表格（xlsx / csv）', extensions: ['xlsx', 'csv', 'txt'] }]
      const parent = parentOf(e)
      const picked = parent ? await dialog.showOpenDialog(parent, { properties: ['openFile'], filters }) : await dialog.showOpenDialog({ properties: ['openFile'], filters })
      if (picked.canceled || !picked.filePaths[0]) return { ok: false }
      const r = await product.importTable(picked.filePaths[0])
      pendingTable = r.needsMapping ? picked.filePaths[0] : undefined
      return r
    },
    [MEDIA_IPC.productApplyColumns]: async (_e, raw) => {
      const columns = columnsFrom(raw)
      if (!columns) return { ok: false, message: '参数不对' }
      if (pendingTable) {
        const r = await product.importTable(pendingTable, columns)
        if (r.ok) pendingTable = undefined
        return r
      }
      return product.reimport(columns)
    },
    [MEDIA_IPC.productReimport]: () => product.reimport(),
    [MEDIA_IPC.productChooseFolder]: async (e) => {
      const parent = parentOf(e)
      const opts = { properties: ['openDirectory' as const], title: '选货号素材总文件夹' }
      const picked = parent ? await dialog.showOpenDialog(parent, opts) : await dialog.showOpenDialog(opts)
      if (picked.canceled || !picked.filePaths[0]) return { ok: false }
      return { ok: true, folder: picked.filePaths[0] }
    },
    [MEDIA_IPC.productRescan]: () => product.rescan(),
    [MEDIA_IPC.productTest]: (_e, raw) => {
      const r = typeof raw === 'object' && raw !== null ? (raw as Record<string, unknown>) : {}
      return product.test({
        ...(typeof r['productId'] === 'string' ? { productId: r['productId'].slice(0, 64) } : {}),
        ...(typeof r['text'] === 'string' ? { text: r['text'].slice(0, 200) } : {})
      })
    },
    // 只写不读：界面只能填或清空密码，拿不到原文
    [MEDIA_IPC.obsSetPassword]: (_e, password) => {
      try {
        obs.setPassword(typeof password === 'string' ? password : '')
        return { ok: true }
      } catch (err) {
        return { ok: false, message: errText(err) }
      }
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

  // OBS：设置里打开了就连（本机连接、不计费，开着软件就连）
  obs.start()
  // 货号素材：选了文件夹就扫描一遍（异步，不卡启动）
  product.start()

  // 隐藏模式下启动时窗口建好但不显示（播视频时才显示）
  if (options.openPlayerOnStart !== false) player.open(store.get().idleLook !== 'hidden')

  return {
    pushAsrResult: (result) => controller.pushAsr(result),
    openPlayer: () => void player.open(true),
    openSettings: () => void settingsWindow.open(),
    getStatus: () => controller.getStatus(),
    isEchoWindow: () => controller.isEchoWindow(),
    async stop() {
      unsubscribeEngine()
      unsubscribeStore()
      controller.dispose()
      obs.stop()
      for (const channel of Object.keys(handlers)) ipcMain.removeHandler(channel)
      player.destroy()
      settingsWindow.destroy()
      await serverReady
      await server?.close()
    }
  }
}
