/**
 * 反馈里跟 Electron 打交道的那一层：IPC、选图框、剪贴板、收集软件报错、系统信息。
 * 不碰百应页面，也不碰引擎（只读状态）。
 */
import { readFile } from 'node:fs/promises'
import * as os from 'node:os'
import { join } from 'node:path'
import { app, BaseWindow, BrowserWindow, clipboard, dialog, ipcMain, nativeImage, safeStorage, shell, webContents, type NativeImage, type OpenDialogOptions } from 'electron'
import { FEEDBACK_IPC, type FeedbackImage, type FeedbackSettingsStatus } from '@shared/feedback'
import type { EngineState, SessionConfig } from '@shared/types'
import { captureConsoleError, describeError, isOwnPageUrl, readConsoleMessage, windowLabel } from '../backup/capture'
import { createOssClient, type FetchLike } from '../backup/oss'
import type { BackupSettingsStore } from '../backup/settings'
import { readLogRange } from '../store'
import { createAcceptanceService, type AcceptanceRelay, type AcceptanceService } from './acceptance'
import type { FeishuFetch } from './feishu'
import { memoryLines, pushSample, summarizeMemory, type MemSample, type MemSummary } from './memoryLine'
import { buildSections, LOG_AFTER_MS, LOG_BEFORE_MS, type AppError } from './report'
import { createFeedbackService, MAX_IMAGES, type FeedbackService, type FeedbackServiceOptions } from './service'
import { createWebhookStore } from './settings'

const DAY = 24 * 60 * 60_000
const MAX_ERRORS = 50
const MAX_IMAGE_FILE = 30 * 1024 * 1024
/** 截图缩到这么大再存，直播中上传不占多少带宽。重新编码还能去掉照片里的拍摄地点这类信息 */
const MAX_SIDE = 1920
/** 内存走势：打开 3 分钟、界面都起来了先记一次，之后每 10 分钟一次 */
const MEM_FIRST_MS = 3 * 60_000
const MEM_EVERY_MS = 10 * 60_000
/** 自己的界面在内存那一行里的叫法，按 nameOf 的结果查（标签条的目录名带大写，nameOf 认成“界面 界面”） */
const UI_LABEL: Record<string, string> = {
  '界面 console': '控制台',
  '界面 navigation': '顶部导航',
  '界面 界面': '标签条',
  '界面 prompter': '提词屏',
  '界面 player': '播放窗口',
  '界面 voice': '麦克风采集',
  '界面 feedback': '反馈',
  '界面 config': '开播配置',
  '界面 media-config': '素材设置',
  '界面 recap': '复盘'
}

export interface InstallFeedbackOptions {
  useMock: boolean
  imageRelay: FeedbackServiceOptions['imageRelay']
  acceptanceRelay?: AcceptanceRelay
  readOnly: () => boolean
  getState: () => EngineState
  getConfig: () => SessionConfig
  /** 各模块状态，一行一条给人看的话 */
  getExtra: () => string[]
  /** 云端备份的设置：反馈用同一个位置，也用它的密钥 */
  backupSettings: () => BackupSettingsStore | undefined
  /** 别的模块的密钥原文，发出去之前抹掉 */
  extraSecrets: () => string[]
  broadcast: (channel: string, payload: unknown) => void
  /** 这个页面在内存那一行里叫什么，不写网址和标题；大屏固定叫“直播大屏”（走势里单独列）。不给或认不出就按 nameOf 叫 */
  pageLabel?: (wc: Electron.WebContents) => string | undefined
}

export interface FeedbackHandle
  extends Pick<FeedbackService, 'trackingIds' | 'updateTracking'>,
    Pick<AcceptanceService, 'catalogRev' | 'updateCatalog' | 'setPeerState'> {
  dispose(): void
}

/** 联调测试用：假页面模式下把请求都转到本机的一个假服务器，别处一律不发 */
function testSink(useMock: boolean): string | undefined {
  const url = !app.isPackaged && useMock ? process.env['WZK_FEEDBACK_SINK'] : undefined
  return url && /^http:\/\/127\.0\.0\.1:\d+$/.test(url) ? url : undefined
}

export function installFeedback(options: InstallFeedbackOptions): FeedbackHandle {
  const userData = app.getPath('userData')
  const webhook = createWebhookStore({ dir: userData, safeStorage })
  const sink = testSink(options.useMock)
  const send: typeof fetch = (url, init) => (sink ? fetch(`${sink}/?to=${encodeURIComponent(String(url))}`, init) : fetch(url, init))

  const ossTarget = (): ReturnType<Parameters<typeof createFeedbackService>[0]['ossTarget']> => {
    const settings = options.backupSettings()
    const creds = settings?.getCredentials()
    if (!settings || !creds) return undefined
    const { prefix, deviceName } = settings.getStatus()
    return { creds, prefix, device: deviceName }
  }
  const secrets = (): string[] => [webhook.get(), ...(options.backupSettings()?.getSecrets() ?? []), ...options.extraSecrets()].filter((s): s is string => Boolean(s))

  const errors: AppError[] = []
  const record = (where: string, message: string): void => {
    errors.push({ at: Date.now(), where, message: message.slice(0, 2000) })
    if (errors.length > MAX_ERRORS) errors.shift()
  }

  const readMemory = (): MemSummary =>
    summarizeMemory(
      app.getAppMetrics().map((m) => ({ pid: m.pid, type: m.serviceName || m.type, workingSetKB: m.memory.workingSetSize, privateKB: m.memory.privateBytes })),
      webContents.getAllWebContents().flatMap((wc) => {
        try {
          return [{ pid: wc.getOSProcessId(), label: options.pageLabel?.(wc) ?? UI_LABEL[nameOf(wc)] ?? nameOf(wc) }]
        } catch {
          // 页面正好在关：少认一个页面，不能让反馈交不了
          return []
        }
      })
    )
  const memTrend: MemSample[] = []
  const sampleMemory = (): void => {
    try {
      const { privateMB, sumMB, screenMB } = readMemory()
      pushSample(memTrend, { atMin: Math.round(process.uptime() / 60), mb: privateMB ?? sumMB, screenMB })
    } catch {
      // 少记一个点
    }
  }
  let memTimer = setTimeout(() => {
    sampleMemory()
    memTimer = setInterval(sampleMemory, MEM_EVERY_MS)
    memTimer.unref()
  }, MEM_FIRST_MS)
  memTimer.unref()

  const service: FeedbackService = createFeedbackService({
    dir: join(userData, 'feedback'),
    version: app.getVersion(),
    async collect(happenedAt, now) {
      const at = happenedAt ?? now
      return buildSections({
        now,
        ...(happenedAt !== undefined ? { happenedAt } : {}),
        version: app.getVersion(),
        system: `${os.version()} ${os.release()}（${os.arch()}）`,
        device: options.backupSettings()?.getStatus().deviceName ?? os.hostname(),
        readOnly: options.readOnly(),
        state: options.getState(),
        config: options.getConfig(),
        extra: [...options.getExtra(), ...memoryLines(readMemory(), memTrend, { freeGB: os.freemem() / 1024 ** 3, totalGB: os.totalmem() / 1024 ** 3 }), `软件已打开：${Math.round(process.uptime() / 60)} 分钟`],
        logs: await readLogRange(join(userData, 'logs'), at - LOG_BEFORE_MS - DAY, Math.min(now, at + LOG_AFTER_MS)),
        errors,
        secrets: secrets()
      })
    },
    webhook: () => webhook.get(),
    ...(!options.useMock && options.imageRelay ? { imageRelay: options.imageRelay } : {}),
    ossTarget,
    secrets,
    oss: createOssClient({ fetch: send as unknown as FetchLike }),
    fetch: send as unknown as FeishuFetch,
    online: !options.useMock || sink !== undefined,
    onChange: (records) => options.broadcast(FEEDBACK_IPC.changed, records)
  })

  // WZK_ACCEPTANCE_RELAY=1 仅在开发假页面模式下生效，便于 E2E 联调对着本机假 Mac 后台测试
  const allowAcceptanceRelay = !options.useMock || (!app.isPackaged && process.env['WZK_ACCEPTANCE_RELAY'] === '1')
  const acceptance: AcceptanceService = createAcceptanceService({
    dir: join(userData, 'feedback'),
    version: app.getVersion(),
    relay: allowAcceptanceRelay ? options.acceptanceRelay : undefined,
    submitFeedback: (input) => service.submit(input),
    secrets,
    onChange: (state) => options.broadcast(FEEDBACK_IPC.acceptanceChanged, state)
  })

  const accept = (image: NativeImage): FeedbackImage | undefined => {
    if (image.isEmpty()) return undefined
    const { width, height } = image.getSize()
    const scale = Math.min(1, MAX_SIDE / Math.max(width, height))
    const jpeg = (scale < 1 ? image.resize({ width: Math.round(width * scale), height: Math.round(height * scale) }) : image).toJPEG(82)
    const thumb = image.resize({ height: 120 }).toJPEG(70)
    return { id: service.addImage(jpeg), thumb: `data:image/jpeg;base64,${thumb.toString('base64')}`, bytes: jpeg.length }
  }
  const openDialog = async (e: Electron.IpcMainInvokeEvent, config: OpenDialogOptions): Promise<string[]> => {
    // 反馈在主窗口里（CLAUDE.md 第 31 条）：挂在主窗口上
    const parent = BrowserWindow.fromWebContents(e.sender) ?? BaseWindow.getFocusedWindow()
    const r = parent ? await dialog.showOpenDialog(parent, config) : await dialog.showOpenDialog(config)
    return r.canceled ? [] : r.filePaths
  }
  const settingsStatus = (): FeedbackSettingsStatus => ({ hasWebhook: webhook.has(), canStoreKey: webhook.canStore(), ossReady: ossTarget() !== undefined })
  const idOf = (id: unknown): string => (typeof id === 'string' ? id : '')

  ipcMain.handle(FEEDBACK_IPC.preview, (_e, at: unknown) => service.preview(typeof at === 'number' && Number.isFinite(at) ? Math.min(at, Date.now()) : undefined))
  ipcMain.handle(FEEDBACK_IPC.pickImages, async (e) => {
    const files = await openDialog(e, { title: '选截图', buttonLabel: '选这些', filters: [{ name: '图片', extensions: ['png', 'jpg', 'jpeg'] }], properties: ['openFile', 'multiSelections'] })
    const images: FeedbackImage[] = []
    let bad = 0
    for (const file of files.slice(0, MAX_IMAGES)) {
      const data = await readFile(file).catch(() => undefined)
      const image = data && data.length <= MAX_IMAGE_FILE ? accept(nativeImage.createFromBuffer(data)) : undefined
      if (image) images.push(image)
      else bad++
    }
    const notes = [bad > 0 ? `有 ${bad} 张读不了（只收 PNG、JPG，每张不超过 30 MB）` : '', files.length > MAX_IMAGES ? `一次最多 ${MAX_IMAGES} 张，多的没收` : ''].filter(Boolean)
    return { images, ...(notes.length > 0 ? { message: notes.join('；') } : {}) }
  })
  ipcMain.handle(FEEDBACK_IPC.pasteImage, async () => {
    const item = (await clipboard.read().catch(() => [])).find((i) => i.types.includes('image/png'))
    const blob = await item?.getType('image/png').catch(() => undefined)
    const image = blob && accept(nativeImage.createFromBuffer(Buffer.from(await blob.arrayBuffer())))
    return image ? { images: [image] } : { images: [], message: '剪贴板里没有截图。先截图（Win + Shift + S），再点“粘贴刚截的图”' }
  })
  ipcMain.handle(FEEDBACK_IPC.removeImage, (_e, id: unknown) => service.removeImage(idOf(id)))
  ipcMain.handle(FEEDBACK_IPC.submit, (_e, input: unknown) => service.submit(input))
  ipcMain.handle(FEEDBACK_IPC.list, () => service.list())
  ipcMain.handle(FEEDBACK_IPC.retry, (_e, id: unknown) => service.retry(idOf(id)))
  ipcMain.handle(FEEDBACK_IPC.text, (_e, id: unknown) => service.text(idOf(id)))
  ipcMain.handle(FEEDBACK_IPC.export, async (e, id: unknown) => {
    const [folder] = await openDialog(e, { title: '导出到哪个文件夹', buttonLabel: '导出到这里', properties: ['openDirectory', 'createDirectory'] })
    if (!folder) return { ok: false }
    try {
      const out = await service.exportTo(idOf(id), folder)
      shell.showItemInFolder(out)
      return { ok: true, message: `已导出到 ${out}` }
    } catch (error) {
      return { ok: false, message: `没导出成：${error instanceof Error ? error.message : String(error)}` }
    }
  })
  ipcMain.handle(FEEDBACK_IPC.getSettings, () => settingsStatus())
  ipcMain.handle(FEEDBACK_IPC.setWebhook, (_e, url: unknown) => {
    webhook.set(typeof url === 'string' ? url : '')
    return settingsStatus()
  })
  ipcMain.handle(FEEDBACK_IPC.testWebhook, () => service.testWebhook())
  ipcMain.handle(FEEDBACK_IPC.acceptanceList, () => acceptance.getState())
  ipcMain.handle(FEEDBACK_IPC.acceptanceSubmit, (_e, input: unknown) => acceptance.submit(input))
  ipcMain.handle(FEEDBACK_IPC.acceptanceRetry, (_e, id: unknown) => acceptance.retry(idOf(id)))
  ipcMain.handle(FEEDBACK_IPC.acceptanceText, (_e, id: unknown) => acceptance.formatText(idOf(id)))

  // 软件报错：只放内存里，运营提交 bug 时才带上。和云端备份听的是同一批事件，各记各的
  const restoreConsole = captureConsoleError(console, (e) => record('主进程', e.detail ?? e.message))
  const errorText = (e: unknown): string => {
    const { message, detail } = describeError(e)
    return detail ?? message
  }
  process.on('uncaughtExceptionMonitor', (e) => record('主进程异常', errorText(e)))
  process.on('unhandledRejection', (e) => record('主进程异常', errorText(e)))
  const devServer = process.env['ELECTRON_RENDERER_URL']
  const nameOf = (wc: Electron.WebContents): string => {
    const url = wc.isDestroyed() ? '' : wc.getURL()
    return isOwnPageUrl(url, devServer) && !url.includes('/mock/') ? `界面 ${windowLabel(url)}` : '百应页面'
  }
  const watch = (wc: Electron.WebContents): void => {
    ;(wc as unknown as { on(event: string, listener: (...args: unknown[]) => void): void }).on('console-message', (...args) => {
      const msg = readConsoleMessage(args)
      const where = nameOf(wc)
      // 百应页面自己打的内容不可控，不收
      if (msg.isError && where !== '百应页面') record(where, msg.message)
    })
  }
  for (const wc of webContents.getAllWebContents()) watch(wc)
  app.on('web-contents-created', (_e, wc) => watch(wc))
  app.on('render-process-gone', (_e, wc, d) => {
    if (d.reason !== 'clean-exit') record(nameOf(wc), `进程没了：${d.reason}（退出码 ${d.exitCode}）`)
  })

  service.start()
  acceptance.start()
  return {
    trackingIds: service.trackingIds,
    updateTracking: service.updateTracking,
    catalogRev: acceptance.catalogRev,
    updateCatalog: acceptance.updateCatalog,
    setPeerState: acceptance.setPeerState,
    dispose() {
      clearTimeout(memTimer)
      acceptance.stop()
      service.stop()
      restoreConsole()
    }
  }
}
