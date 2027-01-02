/**
 * 主进程一侧的页面桥：向页面里的预加载脚本提问（读页面、找元素），
 * 并用 webContents.sendInputEvent 按坐标发出真实的鼠标点击、滚轮和按键；
 * 回复评论要输入的整段文字用 webContents.insertText 送进有输入焦点的元素（理由见 ./reply 开头）。
 *
 * 不用 element.click()、不用远程调试端口、不改浏览器指纹。
 */
import type { WebContents } from 'electron'
import { PAGE_CHANNELS, PAGE_EVENTS, type LocateResult, type PageBridge, type PageComment, type PageRules, type Rect } from '@shared/adapter'
import {
  PAGE_CHANNELS_EX,
  PAGE_EVENTS_EX,
  PAGE_REPLY_CHANNEL,
  type CartView,
  type CartViewRequest,
  type ExpectClick,
  type FormState,
  type FrameBeat,
  type InputState,
  type LocateResultEx,
  type LocateTargetEx,
  type ManualActionPayload,
  type PageReadyPayload,
  type PageReply,
  type PageRequest,
  type PageSnapshotEx,
  type RuleVitals,
  type SetRulesResult
} from '../../preload/page/protocol'
import type { PageInventory } from '../../preload/page/probe'

/** 桥只用到 webContents 的这几样，写成最小接口方便测试 */
export interface PageWebContents {
  send(channel: string, ...args: unknown[]): void
  ipc: {
    on(channel: string, listener: (event: unknown, ...args: any[]) => void): unknown
    removeListener(channel: string, listener: (event: unknown, ...args: any[]) => void): unknown
  }
  sendInputEvent: WebContents['sendInputEvent']
  insertText: WebContents['insertText']
  getZoomFactor(): number
  isDestroyed(): boolean
}

export class ClickAbortedError extends Error {
  constructor() {
    super('已中止，没有再发出点击或按键')
    this.name = 'ClickAbortedError'
  }
}

/** 比 @shared/adapter 的 PageBridge 多出来的部分（建议集成时并进约定） */
export interface PageBridgeEx extends PageBridge {
  getSnapshot(): Promise<PageSnapshotEx>
  /** 找元素。比约定多带 hidden（covered = 被别的东西压着，offscreen = 不在屏幕里）和挡住它的东西的形状 */
  locate(target: LocateTargetEx & { passive?: boolean; before?: number; trackScroll?: boolean }): Promise<LocateResultEx>
  /** 读一个表单 / 弹窗（改价窗口是 'priceForm'）的状态 */
  readForm(key: string): Promise<FormState>
  /**
   * 用真实的键盘事件打字：每个字符发 按下、字符、抬起。字会进到页面上当前有输入焦点的元素里
   * （所以要先点一下输入框）。不直接改输入框的值。signal 中止后不再发任何按键。
   */
  typeText(text: string, signal?: AbortSignal): Promise<void>
  /** 按几下功能键（Backspace、Delete……）。signal 中止后不再发 */
  pressKey(key: string, times?: number, signal?: AbortSignal, check?: () => void | Promise<void>): Promise<void>
  /** 读一个单独的输入框（评论回复框是 'commentInput'）的状态 */
  readInput(key: string): Promise<InputState>
  /** 读评论列表，旧的在前、新的在后（回复评论后回读用；平时的新评论走 onComment） */
  readComments(): Promise<{ user: string; text: string }[]>
  /**
   * 从现在起留意页面上弹出来的平台提示 ms 毫秒（只读），之前记下的清掉。
   * 返回值用来读这一次留意到的文字，原样，过了时间也能读；又从头留意了就是 undefined，不会读到下一条回复的提示
   */
  watchTips(ms: number): Promise<() => Promise<string[] | undefined>>
  /**
   * 把一段文字一次送进页面上当前有输入焦点的元素（所以要先点一下输入框、确认焦点在它上面）。
   * 页面收到的是一次真实的输入事件，不产生按键事件；不直接改输入框的值。中文、表情符号都可以。
   * signal 中止后不再发。
   */
  insertText(text: string, signal?: AbortSignal): Promise<void>
  /** 按一下回车：按下、字符（\r）、抬起，和真实键盘一样。signal 中止后不再发 */
  pressEnter(signal?: AbortSignal, check?: () => Promise<void>): Promise<void>
  /** signal 中止后不会再发任何鼠标事件，并抛出 ClickAbortedError */
  clickAt(rect: Rect, signal?: AbortSignal, recheck?: () => Promise<void>): Promise<void>
  /**
   * 告诉页面“鼠标已经离开了”，让鼠标移上去才展开的菜单自己收起来（RD-0104）。不是点击，页面上什么都不会触发。
   * 原页藏起来以后收不到真的鼠标离开，菜单会一直开着。只能对藏着的原页用，要不要发由调用的地方判断。
   */
  leaveMouse?(): void
  /** 购物车列表现在画出了哪些行、能往哪边滚（虚拟列表：没画出来的行不存在） */
  cartView(options?: CartViewRequest): Promise<CartView>
  /**
   * 在 point（视口内的 CSS 像素）上发一次真实的滚轮事件。deltaY > 0 是往下滚（看后面的内容），单位是 CSS 像素。
   * 和点击一样由主进程用 sendInputEvent 发，页面收到的是普通的滚轮输入，页面自己的虚拟列表照常工作；
   * 预加载脚本不改 scrollTop。signal 中止后不再发，并抛出 ClickAbortedError。
   */
  scrollAt(point: { x: number; y: number }, deltaY: number, signal?: AbortSignal, allowed?: () => boolean): Promise<void>
  /**
   * 让页面自己把商品列表往下滚 deltaY 像素（负数往上），返回实际滚了多少。默认不用（见 ./seek 开头的说明），
   * 只有执行器的 seek.scriptFallback 打开、并且滚轮没反应时才会调。
   * 它只挪动列表的位置（和找元素时的 scrollIntoView 一样），不触发任何业务动作；点击仍然只由主进程按坐标发。
   */
  scrollCartBy(deltaY: number, signal?: AbortSignal, before?: number): Promise<number>
  /** 隐藏工作页返回可见前还原记录的横纵向滚动位置 */
  restoreScroll?(before?: number): Promise<number>
  /** 换一套规则并下发给页面；之后页面每次重新加载都会自动再发一次 */
  setRules(rules: PageRules): Promise<SetRulesResult>
  /** 换了规则就通知一声：浏览副本、独立后台页各有自己的页面桥，要跟着换 */
  onRules?(listener: (rules: PageRules) => void): () => void
  /** 用几套规则各读一遍当前页面，看各读得到多少（只读，不改页面正在用的规则） */
  tryRules(rules: PageRules[]): Promise<RuleVitals[]>
  onSnapshot(listener: (snapshot: PageSnapshotEx) => void): () => void
  onManualAction(listener: (action: ManualActionPayload) => void): () => void
  onReady(listener: (info: PageReadyPayload) => void): () => void
  /** 帧心跳：页面约每 2 秒报一次这段时间画了几帧（见 ./renderWatch） */
  onFrames(listener: (beat: FrameBeat) => void): () => void
  /** 页面探查（只读）。只在开发时用，见 ./probe */
  probe(): Promise<PageInventory>
  dispose(): void
}

export interface PageBridgeOptions {
  /** 页面规则。页面每次加载完（上报 ready）都会自动下发 */
  rules?: PageRules
  /** 向页面提问多久没回答就算失败，毫秒 */
  requestTimeoutMs?: number
  /** 规则有错时回调（规则写错的部分会被忽略） */
  onRuleErrors?: (errors: string[]) => void
}

export function createPageBridge(webContents: PageWebContents, options: PageBridgeOptions = {}): PageBridgeEx {
  const timeoutMs = options.requestTimeoutMs ?? 3000
  let rules = options.rules
  let seq = 0
  let disposed = false
  /** 第几次留意平台提示 */
  let tipWatch = 0
  const pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void; timer: ReturnType<typeof setTimeout> }>()
  const snapshotListeners = new Set<(s: PageSnapshotEx) => void>()
  const commentListeners = new Set<(c: PageComment) => void>()
  const manualListeners = new Set<(a: ManualActionPayload) => void>()
  const readyListeners = new Set<(i: PageReadyPayload) => void>()
  const frameListeners = new Set<(b: FrameBeat) => void>()
  const rulesListeners = new Set<(r: PageRules) => void>()

  function request<T>(channel: string, payload: unknown): Promise<T> {
    if (disposed || webContents.isDestroyed()) return Promise.reject(new Error('页面已经关闭'))
    const id = ++seq
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id)
        reject(new Error(`页面 ${timeoutMs} 毫秒内没有回答（${channel}）`))
      }, timeoutMs)
      pending.set(id, { resolve: resolve as (v: unknown) => void, reject, timer })
      const message: PageRequest = { id, payload }
      webContents.send(channel, message)
    })
  }

  const onReply = (_e: unknown, reply: PageReply): void => {
    const waiting = pending.get(reply?.id)
    if (!waiting) return
    pending.delete(reply.id)
    clearTimeout(waiting.timer)
    if (reply.ok) waiting.resolve(reply.result)
    else waiting.reject(new Error(reply.error))
  }

  async function pushRules(): Promise<SetRulesResult> {
    if (!rules) return { ok: true, errors: [] }
    const result = await request<SetRulesResult>(PAGE_CHANNELS.setRules, rules)
    if (!result.ok) options.onRuleErrors?.(result.errors)
    return result
  }

  /** 订阅的人出错（包括返回了一个失败的 Promise）不能影响别人，也不能变成没人接的错误 */
  const emit = <T>(listeners: Set<(v: T) => void>, value: T): void => {
    for (const l of [...listeners]) {
      try {
        const returned: unknown = l(value)
        if (returned && typeof (returned as Promise<unknown>).catch === 'function') (returned as Promise<unknown>).catch((e: unknown) => console.error('[page-bridge] 订阅回调出错:', e))
      } catch (e) {
        console.error('[page-bridge] 订阅回调出错:', e)
      }
    }
  }
  const onReady = (_e: unknown, info: PageReadyPayload): void => {
    // 页面重新加载后，之前下发的规则就没了：每次 ready 都重新下发
    void pushRules().catch(() => undefined)
    emit(readyListeners, info)
  }
  const onSnapshot = (_e: unknown, snap: PageSnapshotEx): void => emit(snapshotListeners, snap)
  const onComment = (_e: unknown, comment: PageComment): void => emit(commentListeners, comment)
  const onManual = (_e: unknown, action: ManualActionPayload): void => emit(manualListeners, action)
  const onFrames = (_e: unknown, beat: FrameBeat): void => emit(frameListeners, beat)

  const wiring: [string, (e: unknown, ...args: any[]) => void][] = [
    [PAGE_REPLY_CHANNEL, onReply],
    [PAGE_EVENTS.ready, onReady],
    [PAGE_EVENTS.snapshotChanged, onSnapshot],
    [PAGE_EVENTS.comment, onComment],
    [PAGE_EVENTS.manualAction, onManual],
    [PAGE_EVENTS_EX.frames, onFrames]
  ]
  for (const [channel, listener] of wiring) webContents.ipc.on(channel, listener)

  /** 先告诉页面“马上有 n 下软件发的按键”，页面就不会把它们当成运营按的 */
  const expectKeys = async (n: number): Promise<void> => {
    if (n <= 0) return
    const expect: ExpectClick = { x: 0, y: 0, keys: n }
    await request<boolean>(PAGE_CHANNELS_EX.expectClick, expect)
  }

  const subscribe = <T>(listeners: Set<(v: T) => void>, listener: (v: T) => void): (() => void) => {
    listeners.add(listener)
    return () => void listeners.delete(listener)
  }

  return {
    getSnapshot: () => request<PageSnapshotEx>(PAGE_CHANNELS.snapshot, null),
    locate: (target: LocateTargetEx & { passive?: boolean; before?: number; trackScroll?: boolean }) => request<LocateResultEx>(PAGE_CHANNELS.locate, target),
    readForm: (key: string) => request<FormState>(PAGE_CHANNELS_EX.readForm, key),
    readInput: (key: string) => request<InputState>(PAGE_CHANNELS_EX.readInput, key),
    readComments: () => request<{ user: string; text: string }[]>(PAGE_CHANNELS_EX.readComments, null),
    async watchTips(ms) {
      const mine = ++tipWatch
      await request<string[]>(PAGE_CHANNELS_EX.tips, { watchMs: ms })
      return async () => (mine === tipWatch ? request<string[]>(PAGE_CHANNELS_EX.tips, null) : undefined)
    },

    async insertText(text, signal) {
      if (signal?.aborted) throw new ClickAbortedError()
      if (disposed || webContents.isDestroyed()) throw new Error('页面已经关闭')
      await webContents.insertText(text)
    },

    async pressEnter(signal, check) {
      if (signal?.aborted) throw new ClickAbortedError()
      await expectKeys(1)
      if (!signal?.aborted) await check?.()
      if (signal?.aborted) throw new ClickAbortedError()
      if (disposed || webContents.isDestroyed()) throw new Error('页面已经关闭')
      webContents.sendInputEvent({ type: 'keyDown', keyCode: 'Enter' })
      webContents.sendInputEvent({ type: 'char', keyCode: '\r' })
      webContents.sendInputEvent({ type: 'keyUp', keyCode: 'Enter' })
    },

    async typeText(text, signal) {
      if (signal?.aborted) throw new ClickAbortedError()
      await expectKeys([...text].length)
      for (const ch of text) {
        if (signal?.aborted) throw new ClickAbortedError()
        if (disposed || webContents.isDestroyed()) throw new Error('页面已经关闭')
        webContents.sendInputEvent({ type: 'keyDown', keyCode: ch })
        webContents.sendInputEvent({ type: 'char', keyCode: ch })
        webContents.sendInputEvent({ type: 'keyUp', keyCode: ch })
      }
    },

    async pressKey(key, times = 1, signal, check) {
      if (signal?.aborted) throw new ClickAbortedError()
      await expectKeys(times)
      if (!signal?.aborted) await check?.()
      for (let i = 0; i < times; i++) {
        if (signal?.aborted) throw new ClickAbortedError()
        if (disposed || webContents.isDestroyed()) throw new Error('页面已经关闭')
        webContents.sendInputEvent({ type: 'keyDown', keyCode: key })
        webContents.sendInputEvent({ type: 'keyUp', keyCode: key })
      }
    },

    async clickAt(rect, signal, recheck) {
      if (signal?.aborted) throw new ClickAbortedError()
      const cssX = rect.x + rect.width / 2
      const cssY = rect.y + rect.height / 2
      // 先告诉页面“这个坐标马上有一次软件点击”，页面就不会把它当成运营手动点的
      const expect: ExpectClick = { x: cssX, y: cssY }
      await request<boolean>(PAGE_CHANNELS_EX.expectClick, expect)
      if (recheck && !signal?.aborted) await recheck()
      // 一键接管可能就发生在刚才等待的时候：发点击前最后再看一眼
      if (signal?.aborted) throw new ClickAbortedError()
      if (disposed || webContents.isDestroyed()) throw new Error('页面已经关闭')
      // sendInputEvent 的坐标要乘上页面缩放比例
      const zoom = webContents.getZoomFactor() || 1
      const x = Math.round(cssX * zoom)
      const y = Math.round(cssY * zoom)
      // 移动、按下、抬起连着发，中间不留可以被打断的空档（不会出现“按下了没抬起”）
      webContents.sendInputEvent({ type: 'mouseMove', x, y })
      webContents.sendInputEvent({ type: 'mouseDown', x, y, button: 'left', clickCount: 1 })
      webContents.sendInputEvent({ type: 'mouseUp', x, y, button: 'left', clickCount: 1 })
    },

    leaveMouse() {
      if (disposed || webContents.isDestroyed()) return
      // 坐标给在页面外面：页面以后重新排版时，不会又当成鼠标停在哪个东西上
      webContents.sendInputEvent({ type: 'mouseLeave', x: -1, y: -1 })
    },

    cartView: (options) => request<CartView>(PAGE_CHANNELS_EX.cartView, {
      passive: options?.passive === true,
      ...(options?.observeExplain === true ? { observeExplain: true } : {})
    }),

    async scrollAt(point, deltaY, signal, allowed) {
      if (signal?.aborted) throw new ClickAbortedError()
      // 先告诉页面“这个位置马上有一次软件发的滚轮”，页面就不会把它当成运营自己在滚
      const expect: ExpectClick = { x: point.x, y: point.y, wheel: true, deltaY }
      await request<boolean>(PAGE_CHANNELS_EX.expectClick, expect)
      if (signal?.aborted) throw new ClickAbortedError()
      if (disposed || webContents.isDestroyed()) throw new Error('页面已经关闭')
      // 登记滚轮期间运营可能已调回前台，发送前再核实一次。
      if (allowed && !allowed()) throw new ClickAbortedError()
      // 坐标和滚动量都要乘上页面缩放比例（sendInputEvent 用的不是 CSS 像素）
      const zoom = webContents.getZoomFactor() || 1
      webContents.sendInputEvent({
        type: 'mouseWheel',
        x: Math.round(point.x * zoom),
        y: Math.round(point.y * zoom),
        deltaX: 0,
        // Chromium 的约定：deltaY 为负是往下滚
        deltaY: -Math.round(deltaY * zoom),
        canScroll: true,
        // 按像素精确滚动，不要平滑滚动的动画（动画没结束就去读页面会读到半路的位置）
        hasPreciseScrollingDeltas: true
      })
    },

    async scrollCartBy(deltaY, signal, before) {
      if (signal?.aborted) throw new ClickAbortedError()
      return request<number>(PAGE_CHANNELS_EX.scrollCart, before ? { deltaY, before } : deltaY)
    },

    restoreScroll: (before) => request<number>(PAGE_CHANNELS_EX.restoreScroll, before ? { before } : null),

    setRules(next) {
      rules = next
      emit(rulesListeners, next)
      return pushRules()
    },
    onRules: (listener) => subscribe(rulesListeners, listener),
    tryRules: (list) => request<RuleVitals[]>(PAGE_CHANNELS_EX.tryRules, list),
    onSnapshot: (listener) => subscribe(snapshotListeners, listener),
    onComment: (listener) => subscribe(commentListeners, listener),
    onManualAction: (listener) => subscribe(manualListeners, listener),
    onReady: (listener) => subscribe(readyListeners, listener),
    onFrames: (listener) => subscribe(frameListeners, listener),
    probe: () => request<PageInventory>(PAGE_CHANNELS_EX.probe, null),

    dispose() {
      if (disposed) return
      disposed = true
      for (const [channel, listener] of wiring) webContents.ipc.removeListener(channel, listener)
      for (const [, waiting] of pending) {
        clearTimeout(waiting.timer)
        waiting.reject(new Error('页面桥已经关闭'))
      }
      pending.clear()
      snapshotListeners.clear()
      commentListeners.clear()
      manualListeners.clear()
      readyListeners.clear()
      frameListeners.clear()
      rulesListeners.clear()
    }
  }
}
