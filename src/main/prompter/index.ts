/** 提词屏的 OBS 画面、下单提示、实时评论：装配和 IPC。各块的逻辑在同目录的三个文件里。 */
import { BrowserWindow, type IpcMain, type WebContents } from 'electron'
import type { PageComment } from '@shared/adapter'
import { DEFAULT_PROMPTER_SCREEN, PROMPTER_SCREEN_IPC, type PrompterScreenConfig, type PrompterScreenState } from '@shared/prompterScreen'
import { createLiveCommentFeed } from './liveComments'
import { createObsPicture, type ObsReader } from './obsPicture'
import { createOrderAlertTracker } from './orderAlert'

export interface PrompterScreen {
  getState(): PrompterScreenState
  setConfig(config: PrompterScreenConfig | undefined): void
  setLive(liveStartedAt: number | undefined): void
  setScreenConnected(connected: boolean): void
  ingestScreenSample(sample: unknown, sourceId: number): void
  ingestComment(comment: PageComment): void
  obsChanged(): void
  dispose(): void
}

export function installPrompterScreen(options: { ipcMain: Pick<IpcMain, 'handle' | 'on' | 'removeHandler' | 'removeListener'>; getObs(): ObsReader | undefined }): PrompterScreen {
  const { ipcMain } = options
  /** 只往订阅过的窗口推：评论带昵称，不广播给所有界面 */
  const subscribers = new Set<WebContents>()
  const watchers = new Set<WebContents>()
  const send = (targets: Set<WebContents>, channel: string, payload: unknown): void => {
    for (const wc of targets) if (!wc.isDestroyed()) wc.send(channel, payload)
  }

  const orders = createOrderAlertTracker({ onChange: (s) => send(subscribers, PROMPTER_SCREEN_IPC.orders, s) })
  const comments = createLiveCommentFeed({ onChange: (s) => send(subscribers, PROMPTER_SCREEN_IPC.comments, s) })
  const obs = createObsPicture({
    getObs: options.getObs,
    onStatus: (s) => send(subscribers, PROMPTER_SCREEN_IPC.obsStatus, s),
    onFrame: (f) => send(watchers, PROMPTER_SCREEN_IPC.obsFrame, f)
  })

  const forget = (wc: WebContents): void => {
    subscribers.delete(wc)
    if (watchers.delete(wc)) obs.setWatching(watchers.size > 0)
  }
  const known = new WeakSet<WebContents>()
  /** 窗口关了、重新加载了，都要重新订阅 */
  const track = (wc: WebContents): void => {
    if (known.has(wc)) return
    known.add(wc)
    wc.once('destroyed', () => forget(wc))
    wc.on('did-start-navigation', (e) => {
      if (e.isMainFrame && !e.isSameDocument) forget(wc)
    })
  }
  const getState = (): PrompterScreenState => ({ orders: orders.getState(), comments: comments.getState(), obs: obs.getStatus() })

  ipcMain.handle(PROMPTER_SCREEN_IPC.subscribe, (e) => {
    track(e.sender)
    subscribers.add(e.sender)
    return getState()
  })
  ipcMain.handle(PROMPTER_SCREEN_IPC.obsSources, () => obs.listSources())
  const onWatch = (e: Electron.IpcMainEvent, on: unknown): void => {
    track(e.sender)
    if (on === true) watchers.add(e.sender)
    else watchers.delete(e.sender)
    obs.setWatching(watchers.size > 0)
  }
  ipcMain.on(PROMPTER_SCREEN_IPC.obsWatch, onWatch)
  const onToggle = (e: Electron.IpcMainEvent): void => {
    const win = BrowserWindow.fromWebContents(e.sender)
    // 主窗口里的面板不是独立窗口，这里找不到，不会被切成全屏
    if (win && !win.isDestroyed()) win.setFullScreen(!win.isFullScreen())
  }
  ipcMain.on(PROMPTER_SCREEN_IPC.toggleFullScreen, onToggle)

  return {
    getState,
    setConfig(config) {
      const c = config ?? DEFAULT_PROMPTER_SCREEN
      orders.setEnabled(c.orderAlert.enabled)
      comments.setConfig(c.liveComments)
      obs.setConfig(c.obs)
    },
    setLive(at) {
      orders.setLive(at)
      comments.setLive(at)
    },
    setScreenConnected: (connected) => orders.setConnected(connected),
    ingestScreenSample: (sample, sourceId) => orders.ingest(sample, sourceId),
    ingestComment: (comment) => comments.ingest(comment),
    obsChanged: () => obs.obsChanged(),
    dispose() {
      ipcMain.removeHandler(PROMPTER_SCREEN_IPC.subscribe)
      ipcMain.removeHandler(PROMPTER_SCREEN_IPC.obsSources)
      ipcMain.removeListener(PROMPTER_SCREEN_IPC.obsWatch, onWatch)
      ipcMain.removeListener(PROMPTER_SCREEN_IPC.toggleFullScreen, onToggle)
      comments.dispose()
      obs.dispose()
      subscribers.clear()
      watchers.clear()
    }
  }
}
