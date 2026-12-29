/** 提词屏的 OBS 画面、下单提示、当前商品资料和中控消息。 */
import { BrowserWindow, type IpcMain, type WebContents } from 'electron'
import type { CartItem } from '@shared/adapter'
import { PRODUCT_CARD_IPC } from '@shared/productCard'
import { PROMPTER_MESSAGE_IPC } from '@shared/prompterMessage'
import { DEFAULT_PROMPTER_SCREEN, PROMPTER_SCREEN_IPC, explainKey, productDetails, type PrompterScreenConfig, type PrompterScreenState } from '@shared/prompterScreen'
import type { EngineState } from '@shared/types'
import { STALE_EXPLAIN_MS } from '../comments/replies'
import { createObsPicture, type ObsReader } from './obsPicture'
import { createPrompterMessages, type PrompterMessagesOptions } from './messages'
import { createOrderAlertTracker } from './orderAlert'
import { createProductCards, type ProductCardsOptions } from './productCard'

export interface PrompterScreen {
  getState(): PrompterScreenState
  setConfig(config: PrompterScreenConfig | undefined): void
  setLive(liveStartedAt: number | undefined): void
  setScreenConnected(connected: boolean): void
  noteCart(cart: readonly CartItem[] | undefined): void
  /** resumed：大屏刚从“商品”切回“数据”后第一份读到数的快照 */
  ingestScreenSample(sample: unknown, sourceId: number, opts?: { resumed?: boolean; rowsStale?: boolean }): void
  /** 大屏换到另一场了 */
  screenRoomChanged(): void
  refreshProduct(): void
  obsChanged(): void
  /** 现在讲解的是哪一款：常驻资料和弹商品信息共用 */
  noteExplain(state: Pick<EngineState, 'currentExplain' | 'cart'>): void
  dispose(): void
}

export function installPrompterScreen(options: { ipcMain: Pick<IpcMain, 'handle' | 'on' | 'removeHandler' | 'removeListener'>; getObs(): ObsReader | undefined; pickCard: ProductCardsOptions['pick']; log?: PrompterMessagesOptions['log'] & ProductCardsOptions['log'] }): PrompterScreen {
  const { ipcMain } = options
  /** 只往订阅过的提词屏推 */
  const subscribers = new Set<WebContents>()
  const watchers = new Set<WebContents>()
  /** 收中控消息的界面：提词屏和控制台 */
  const messageViews = new Set<WebContents>()
  /** 收商品信息的界面：提词屏和控制台 */
  const cardViews = new Set<WebContents>()
  const send = (targets: Set<WebContents>, channel: string, payload: unknown): void => {
    for (const wc of targets) if (!wc.isDestroyed()) wc.send(channel, payload)
  }

  const orders = createOrderAlertTracker({ onChange: (s) => send(subscribers, PROMPTER_SCREEN_IPC.orders, s) })
  const obs = createObsPicture({
    getObs: options.getObs,
    onStatus: (s) => send(subscribers, PROMPTER_SCREEN_IPC.obsStatus, s),
    onFrame: (f) => send(watchers, PROMPTER_SCREEN_IPC.obsFrame, f)
  })

  const messages = createPrompterMessages({ onChange: (s) => send(messageViews, PROMPTER_MESSAGE_IPC.changed, s), ...(options.log ? { log: options.log } : {}) })

  const cards = createProductCards({ pick: options.pickCard, onChange: (s) => send(cardViews, PRODUCT_CARD_IPC.changed, s), ...(options.log ? { log: options.log } : {}) })

  let product: PrompterScreenState['product'] = null
  const forget = (wc: WebContents): void => {
    subscribers.delete(wc)
    if (!subscribers.size) product = null
    messageViews.delete(wc)
    cardViews.delete(wc)
    messages.setScreenOpen(subscribers.size > 0)
    cards.setScreenOpen(subscribers.size > 0)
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
  let lastExplain: EngineState['currentExplain']
  let lastCart: EngineState['cart']
  const readProduct = (): PrompterScreenState['product'] => {
    try {
      const picked = options.pickCard()
      if (!picked.ok) return null
      const { explain, content } = picked
      return {
        key: explainKey(explain),
        name: content.name,
        details: productDetails([...content.key, ...content.more]),
        ...(explain.unverifiedSince !== undefined ? { until: explain.unverifiedSince + STALE_EXPLAIN_MS } : {})
      }
    } catch {
      // 查不到就清空，不能留着上一款，也不能影响讲解。
      return null
    }
  }
  const refreshProduct = (): void => {
    if (!subscribers.size) return
    const next = readProduct()
    if (JSON.stringify(next) === JSON.stringify(product)) return
    product = next
    send(subscribers, PROMPTER_SCREEN_IPC.product, product)
  }
  const getState = (): PrompterScreenState => ({ orders: orders.getState(), product, obs: obs.getStatus() })

  ipcMain.handle(PROMPTER_SCREEN_IPC.subscribe, (e) => {
    track(e.sender)
    product = readProduct()
    subscribers.add(e.sender)
    // 只有提词屏会订阅，订阅了就是开着
    messages.setScreenOpen(true)
    cards.setScreenOpen(true)
    return getState()
  })
  ipcMain.handle(PROMPTER_MESSAGE_IPC.get, (e) => {
    track(e.sender)
    messageViews.add(e.sender)
    return messages.getState()
  })
  ipcMain.handle(PROMPTER_MESSAGE_IPC.send, (_e, input: unknown) => messages.send(input))
  ipcMain.handle(PROMPTER_MESSAGE_IPC.withdraw, (_e, id: unknown) => messages.withdraw(id))
  // 只认提词屏自己的回报
  const onShown = (e: Electron.IpcMainEvent, ids: unknown): void => {
    if (subscribers.has(e.sender)) messages.shown(ids)
  }
  ipcMain.on(PROMPTER_MESSAGE_IPC.shown, onShown)
  ipcMain.handle(PRODUCT_CARD_IPC.get, (e) => {
    track(e.sender)
    cardViews.add(e.sender)
    return cards.getState()
  })
  ipcMain.handle(PRODUCT_CARD_IPC.show, () => cards.show())
  ipcMain.handle(PRODUCT_CARD_IPC.hide, () => cards.hide())
  const onCardShown = (e: Electron.IpcMainEvent, id: unknown): void => {
    if (subscribers.has(e.sender)) cards.shown(id)
  }
  ipcMain.on(PRODUCT_CARD_IPC.shown, onCardShown)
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
      refreshProduct()
      obs.setConfig(c.obs)
      cards.setConfig(c.productCard)
    },
    setLive(at) {
      orders.setLive(at)
    },
    setScreenConnected: (connected) => orders.setConnected(connected),
    noteCart: orders.noteCart,
    ingestScreenSample: orders.ingest,
    screenRoomChanged: orders.newRoom,
    refreshProduct,
    obsChanged: () => obs.obsChanged(),
    noteExplain({ currentExplain, cart }) {
      // 引擎会频繁更新电平、人数。讲解和商品列表没变时不重查产品表。
      if (currentExplain !== lastExplain || cart !== lastCart) {
        lastExplain = currentExplain
        lastCart = cart
        refreshProduct()
      }
      cards.noteExplain(currentExplain)
    },
    dispose() {
      ipcMain.removeHandler(PROMPTER_SCREEN_IPC.subscribe)
      ipcMain.removeHandler(PROMPTER_SCREEN_IPC.obsSources)
      ipcMain.removeListener(PROMPTER_SCREEN_IPC.obsWatch, onWatch)
      ipcMain.removeListener(PROMPTER_SCREEN_IPC.toggleFullScreen, onToggle)
      for (const c of [PROMPTER_MESSAGE_IPC.get, PROMPTER_MESSAGE_IPC.send, PROMPTER_MESSAGE_IPC.withdraw]) ipcMain.removeHandler(c)
      ipcMain.removeListener(PROMPTER_MESSAGE_IPC.shown, onShown)
      for (const c of [PRODUCT_CARD_IPC.get, PRODUCT_CARD_IPC.show, PRODUCT_CARD_IPC.hide]) ipcMain.removeHandler(c)
      ipcMain.removeListener(PRODUCT_CARD_IPC.shown, onCardShown)
      messages.dispose()
      cards.dispose()
      obs.dispose()
      subscribers.clear()
      watchers.clear()
      messageViews.clear()
      cardViews.clear()
    }
  }
}
