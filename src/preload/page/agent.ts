/**
 * 页面里的“代理”：回答主进程的提问（读页面、找元素），并在页面变化、来了新评论、
 * 运营手动点了按钮时主动上报。不依赖 electron，收发消息的方式由外面传进来，方便测试。
 * 全程不调用 element.click()，不改页面内容。
 */
import { PAGE_CHANNELS, PAGE_EVENTS, type PageRules } from '@shared/adapter'
import { createCommentTrail } from './commentTrail'
import type { Geometry } from './geometry'
import { probePage } from './probe'
import { PAGE_CHANNELS_EX, PAGE_EVENTS_EX, type CartViewRequest, type ExpectClick, type FrameBeat, type InputState, type LocateTargetEx, type ManualActionPayload, type PageCommentEx, type PageReadyPayload, type PageSnapshotEx } from './protocol'
import { RULE_KEYS } from './rules'
import { createPageReader, type PageReader, type RawComment } from './reader'
import { createTipWatch } from './tips'

export interface AgentTimers {
  setTimeout(fn: () => void, ms: number): unknown
  clearTimeout(handle: unknown): void
  now(): number
}

export interface PageAgentDeps {
  window: Window
  document: Document
  geometry: Geometry
  explainOnly?: boolean
  browseOnly?: boolean
  /** 向主进程单向上报 */
  send(channel: string, payload: unknown): void
  timers?: AgentTimers
  /** 页面变化后最多多久上报一次，毫秒 */
  throttleMs?: number
  /** 首屏、列表清空后重画可能分几批，这段时间内后到的几批也按整屏重读上报，毫秒，默认 3000 */
  rereadMs?: number
  /** 这次点击是不是真实的鼠标点击（默认看 event.isTrusted；脚本触发的点击不算运营操作） */
  isRealClick?: (event: MouseEvent) => boolean
  /** 数帧用的 requestAnimationFrame（默认用页面的；测试时传假的）。传 null 就不发帧心跳 */
  animationFrame?: ((callback: () => void) => unknown) | null
  /** 帧心跳多久报一次，毫秒，默认 2000 */
  frameReportMs?: number
}

export interface PageAgent {
  /** 处理主进程发来的一次提问，返回答案 */
  handle(channel: string, payload: unknown): unknown
  start(): void
  stop(): void
  /** 立刻检查一遍页面并上报变化（测试用；平时由页面变化触发） */
  flush(): void
  reader: PageReader
}

/** 软件发出的点击：坐标允许的误差（像素）和有效时间（毫秒） */
const EXPECT_TOLERANCE_PX = 4
const EXPECT_WINDOW_MS = 2000
/** 软件登记的滚轮多久之内有效（一次滚轮可能分成几个事件到；页面不出画面时滚轮会晚到） */
const EXPECT_WHEEL_WINDOW_MS = 3000
/** 算“运营自己在动页面”的事件 */
const OPERATOR_INPUT_EVENTS = ['wheel', 'mousedown', 'touchstart', 'keydown'] as const
/** 运营动过评论列表之后这段时间里整屏换掉，算他翻到了别处 */
const SCROLLBACK_MS = 3000
/** 动过之后这段时间里，旧评论那头多出来的行算翻出来的。滚到顶再去加载历史，网络慢时要等一会儿 */
const BROWSE_MS = 30_000
/** 两次检查页面之间至少隔这么久，让页面一次更新里的多处改动先落定 */
const SETTLE_MS = 50

/**
 * 评论列表前后两次读数的对比：返回 next 里从第几条开始是新的。
 * 列表会从头部丢掉旧评论、在尾部加新评论，所以找“prev 的尾巴 = next 的开头”最长的重合。
 */
export function firstNewComment(prev: string[], next: string[]): number {
  for (let skip = 0; skip <= prev.length; skip++) {
    const overlap = prev.length - skip
    if (overlap > next.length) continue
    let same = true
    for (let i = 0; i < overlap; i++) {
      if (prev[skip + i] !== next[i]) {
        same = false
        break
      }
    }
    if (same) return overlap
  }
  return 0
}

export function createPageAgent(deps: PageAgentDeps): PageAgent {
  const { window: win, document: doc, send } = deps
  const timers: AgentTimers = deps.timers ?? {
    setTimeout: (fn, ms) => win.setTimeout(fn, ms),
    clearTimeout: (h) => win.clearTimeout(h as number),
    now: () => Date.now()
  }
  const throttleMs = deps.throttleMs ?? 400
  const rereadMs = deps.rereadMs ?? 3000
  const isRealClick = deps.isRealClick ?? ((e: MouseEvent) => e.isTrusted)
  const newReader = (): PageReader => createPageReader({ document: doc, href: () => win.location.href, geometry: deps.geometry, now: timers.now })
  const reader = newReader()
  const tips = createTipWatch({ document: doc, rendered: deps.geometry.rendered, now: timers.now, rows: reader.listRows })

  let observer: MutationObserver | undefined
  let timer: unknown
  let lastFlushAt = -Infinity
  let lastSnapshotKey: string | undefined
  let lastComments: string[] = []
  let commentList: Element | undefined
  let lastCommentRows: Element[] = []
  let previousRows = new WeakMap<Element, string>()
  let previousBodies: string[] = []
  /** 上一次从空列表开始画、或整块重画的时刻 */
  let rereadAt = -Infinity
  // 虚拟列表上下滚动可能重建全部节点。只缓存近期的整屏顺序，跨重连由记录器核对。
  const screens = new Set<string>()
  const trail = createCommentTrail()
  /** 没人翻时顶上接连多出行几次，底下多出行就归零。到 2 次才算新评论从顶上来；真实百应从底下来（12-12 的页面清单里从 7 条加到 42 条，开头两行一直没变） */
  let topRuns = 0
  /** 运营上一次在评论列表上滚轮、按下鼠标的时刻，当时列表滚到哪儿；是不是还按着（拖滚动条） */
  let listTouchedAt = -Infinity
  let listTouchedTop = 0
  let listHeld = false
  /** 运营跳到了没读过的一段 */
  let adrift = false
  /** 评论行少了、没有多出来的，少之前有几行；0 = 没少过 */
  let rowsBeforeCut = 0
  function resetComments(): void {
    lastCommentRows = []
    adrift = false
    rowsBeforeCut = 0
    lastComments = []
    previousBodies = []
    previousRows = new WeakMap()
    screens.clear()
    trail.clear()
    commentList = undefined
  }
  let commentSeq = 0
  let expected: (ExpectClick & { until: number })[] = []
  /** 软件登记过的滚轮：这个位置、这段时间里的滚轮事件是软件发的 */
  let expectedWheels: (ExpectClick & { until: number; remaining: number })[] = []
  /** 软件登记过的按键：还有几下没到、登记到什么时候作废 */
  let expectedKeys = { remaining: 0, until: 0 }
  /** 运营上一次自己动页面（滚轮、按下鼠标、触摸、按键盘）的时间，一共动过几次 */
  let lastOperatorInputAt: number | undefined
  let operatorInputCount = 0
  /** 软件最近一次登记的点击（排查误记用，不影响判断） */
  let lastExpected: (ExpectClick & { at: number }) | undefined
  let started = false
  /** 帧心跳：这段时间画了几帧、上次报的时刻、定时器 */
  let frames = 0
  let lastBeatAt = 0
  let beatTimer: unknown
  const animationFrame = deps.animationFrame === undefined ? (typeof win.requestAnimationFrame === 'function' ? (cb: () => void) => win.requestAnimationFrame(cb) : null) : deps.animationFrame
  const frameReportMs = Math.max(200, deps.frameReportMs ?? 2000)

  /** 每画一帧数一下，再约下一帧。页面不刷新时这个回调就不来了 */
  function onFrame(): void {
    if (!started) return
    frames++
    animationFrame?.(onFrame)
  }

  /** 定时把这段时间的帧数报给主进程。用的是定时器，页面不刷新时照样会报（报 0） */
  function beat(): void {
    beatTimer = undefined
    if (!started) return
    const at = timers.now()
    const payload: FrameBeat = { frames, ms: Math.max(0, at - lastBeatAt), visible: doc.visibilityState !== 'hidden', at }
    frames = 0
    lastBeatAt = at
    send(PAGE_EVENTS_EX.frames, payload)
    beatTimer = timers.setTimeout(beat, frameReportMs)
  }

  const commentKey = (c: RawComment): string => c.messageId ? `id:${c.messageId}` : `${c.user}\u0000${c.text}`

  function listScrollTop(): number {
    let top = 0
    for (let el = commentList; el; el = el.parentElement ?? undefined) top += el.scrollTop
    return top
  }

  function readComments(): void {
    let nodes: Element[] = []
    const comments = reader.readComments((rows) => {
      nodes = rows
      if (rows.length) commentList = rows.at(-1)!.parentElement ?? undefined
    })
    const priorNodes = lastCommentRows
    lastCommentRows = nodes
    const tail = priorNodes.length ? nodes.indexOf(priorNodes.at(-1)!) : -1
    const keys = comments.map(commentKey)
    const bodies = comments.map((c) => JSON.stringify([c.user, c.text]))
    const retained = nodes.map((node, i) => {
      const seen = previousRows.get(node) === keys[i]
      previousRows.set(node, keys[i]!)
      return seen
    })
    let from = firstNewComment(lastComments, keys)
    // 页面也可能从顶部插入评论；只在反方向的重合更长时按从下到上读取新增部分。
    const top = from < Math.min(keys.length, lastComments.length) ? firstNewComment(keys, lastComments) : 0
    // 满屏都是相同的发言时，列表前移了几行只能靠上一屏末行的位置辨认。
    if (tail >= 0 && tail + 1 < from && keys[tail] === lastComments.at(-1)) from = tail + 1
    const previous = lastComments
    lastComments = keys
    const priorBodies = previousBodies
    previousBodies = bodies
    const same = nodes.length === priorNodes.length && retained.every(Boolean) && nodes.every((node, i) => node === priorNodes[i])
    if (same) return
    const scrolling = listHeld || timers.now() - listTouchedAt < SCROLLBACK_MS
    const browsing = listHeld || timers.now() - listTouchedAt < BROWSE_MS
    // 少了行、没多出来，第一行也没动：没人翻就是删掉了。运营刚动过列表的，也可能是往上翻了一点，等他没动、底下又接上新行时才算删掉。
    const cut = nodes.length > 0 && nodes.length < priorNodes.length && nodes[0] === priorNodes[0] && retained.every(Boolean)
    if (cut) rowsBeforeCut ||= previous.length
    if (rowsBeforeCut && !(cut && scrolling)) {
      if (!scrolling && (cut || priorNodes.every((node, i) => node === nodes[i]))) trail.replace(rowsBeforeCut, cut ? keys : previous)
      rowsBeforeCut = 0
    }
    const moved = cut ? 0 : top > from ? top - keys.length : from ? previous.length - from : undefined
    const place = keys.length ? trail.move(keys, moved, scrolling, !retained.some(Boolean)) : undefined
    adrift = place?.adrift === true
    const newestOnTop = topRuns >= 2
    /** 没读过的行有几条在来新评论的那头，几条在另一头 */
    const newer = (newestOnTop ? place?.above : place?.below) ?? 0
    const older = (newestOnTop ? place?.below : place?.above) ?? 0
    // 从空白开始画，或整块换成了行数更少、又不是往前走的一屏：可能分几批画，后几批也会接在上一批末行后面，那是旧评论，不算追加。
    const follows = place && (scrolling || (newer > 0 && !older))
    if (keys.length && (!previous.length || (!follows && keys.length < previous.length && !retained.some(Boolean)))) rereadAt = timers.now()
    const rereading = timers.now() - rereadAt < rereadMs
    /** 跳过去的那段比动手翻的时候更靠近新评论那头：是翻走这会儿新来的，不是旧的 */
    const ahead = adrift && (newestOnTop ? listScrollTop() < listTouchedTop : listScrollTop() > listTouchedTop)
    /** 翻出来的、以前没读到过的旧评论有几行 */
    const history = adrift ? (ahead ? 0 : keys.length) : browsing ? older : 0
    if (!browsing && !rereading && place && !place.above !== !place.below) topRuns = place.below ? 0 : topRuns + 1
    // 只有上一屏末行仍在原处、逐行重合，才把无消息编号的同文当成新追加。
    const appended = !rereading && !history && !adrift && top <= from && tail >= 0 && tail + 1 === from && keys[tail] === previous.at(-1)
    const fresh = top > from ? comments.slice(0, comments.length - top).reverse() : comments.slice(from)
    if (!fresh.length || retained.every(Boolean)) return
    // 编号晚到、消失，或多条不同发言整屏换号而内容和位置完全未变。单条换号仍以新编号为准。
    const sameBodies = bodies.length === priorBodies.length && bodies.every((body, i) => body === priorBodies[i])
    const renumbered = sameBodies && !appended && (
      keys.every((key, i) => key === previous[i] || !key.startsWith('id:') || !previous[i]?.startsWith('id:')) ||
      (new Set(bodies).size > 1 && keys.every((key, i) => key !== previous[i]))
    )
    const signature = JSON.stringify(keys)
    // 滚动的步幅会变化。节点全被替换时，用相邻两行确认新露出的整段是否已在旧屏中出现。
    let revisited = screens.has(signature)
    if (!revisited && !retained.some(Boolean) && Math.max(top, from) >= 2) {
      const edge = top > from ? keys.slice(0, fresh.length + 2) : keys.slice(from - 2)
      const sequence = JSON.stringify(edge).slice(1, -1)
      revisited = new Set(edge).size > 1 && [...screens].some((screen) => screen.includes(sequence))
    }
    screens.add(signature)
    if (screens.size > 64) screens.delete(screens.values().next().value!)
    if (renumbered || (revisited && !appended)) return
    // 翻回了读过的地方
    if (place && !adrift && !place.above && !place.below && !rereading) return
    // 重挂时首尾可能碰巧重合。其余行若也能与消失的行匹配，按整屏重读处理。
    let snapshot = rereading || history > 0 || adrift || (from === 0 && top === 0)
    if (!snapshot && !appended) {
      const missing = top > from ? previous.slice(top) : previous.slice(0, previous.length - from)
      const removed = new Set(missing)
      if (fresh.some((row) => removed.has(commentKey(row)))) {
        if (keys.length === previous.length && JSON.stringify([...keys].sort()) === JSON.stringify([...previous].sort())) return
        snapshot = true
      }
    }
    // 混有无编号的新行时需保留整屏，记录器才能核对同文出现的次数。
    const reported = snapshot
      ? comments.some((c, i) => !retained[i] && !c.messageId) ? comments : comments.filter((_, i) => !retained[i])
      : fresh.filter((_, n) => {
          const i = top > from ? comments.length - top - 1 - n : from + n
          return !retained[i] && (!place || i < place.above || i >= comments.length - place.below)
        })
    // 翻出来的旧评论放在最后报：同一个人说过几次同样的话是按次数抵消的，先抵掉屏上读过的，多出来的才是翻出来的。
    const rows = history && !newestOnTop ? [...reported.slice(history), ...reported.slice(0, history)] : reported
    for (const [i, row] of rows.entries()) {
      const at = timers.now()
      const comment: PageCommentEx = {
        id: `${at.toString(36)}-${(commentSeq++).toString(36)}`,
        at,
        ...row,
        ...(appended ? { appended: true } : {}),
        ...(snapshot ? { snapshotIndex: i } : {}),
        ...(i >= rows.length - history ? { history: true } : {})
      }
      send(PAGE_EVENTS.comment, comment)
    }
  }

  let disconnected = false
  const network = (event: Event) => {
    disconnected = event.type === 'offline'
    flush()
  }
  function snapshot(s = reader.snapshot()) {
    if (disconnected) s.offline = true
    if (!deps.browseOnly) return s
    // 浏览副本只回报身份和状态，不把它的商品目录或评论交给业务层。
    const current = s.cart.find(r => r.explaining)?.productId
    const { at, url, page, loggedIn, live, offline, liveIdentity, observedIdentity } = s
    const missing = s.missing.includes('rules') ? ['rules'] : []
    return { at, url, page, loggedIn, live, offline, liveIdentity, observedIdentity,
      cart: [], grants: [], missing, browsing: true, currentProduct: current }
  }

  function reportSnapshot(observed?: PageSnapshotEx) {
    const snap = snapshot(observed)
    // “已开播时长”每秒都变，不算页面变化，否则每秒都要上报一次
    const key = JSON.stringify({ ...snap, at: 0, liveElapsedSec: undefined })
    if (key !== lastSnapshotKey) {
      lastSnapshotKey = key
      send(PAGE_EVENTS.snapshotChanged, snap)
    }
    return snap
  }

  function flush(): void {
    if (timer !== undefined) {
      timers.clearTimeout(timer)
      timer = undefined
    }
    lastFlushAt = timers.now()
    if (!reader.hasRules()) return

    const snap = reportSnapshot()
    if (snap.page !== 'liveConsole' || !snap.live) {
      resetComments()
      return
    }
    if (!deps.explainOnly && !deps.browseOnly) readComments()
  }

  /** 节流：一阵连续的页面变化只检查一次；两次检查至少隔 throttleMs */
  function schedule(): void {
    if (timer !== undefined) return
    const wait = Math.max(SETTLE_MS, lastFlushAt + throttleMs - timers.now())
    timer = timers.setTimeout(() => {
      timer = undefined
      flush()
    }, wait)
  }

  const near = (x: ExpectClick, e: { clientX: number; clientY: number }): boolean => Math.abs(x.x - e.clientX) <= EXPECT_TOLERANCE_PX && Math.abs(x.y - e.clientY) <= EXPECT_TOLERANCE_PX

  /** 运营自己在动页面：滚轮、按下鼠标、触摸。软件登记过的那几下不算 */
  function onOperatorInput(event: Event): void {
    if (!isRealClick(event as MouseEvent)) return
    const at = timers.now()
    if (event.type === 'wheel') {
      expectedWheels = expectedWheels.filter((x) => x.until >= at)
      // 软件登记过的滚轮：位置对、方向对、滚动量没超过登记的（留一倍的余量，缩放时数值可能不一样）。
      // 一次滚轮可能分成几个事件到：每到一个就从登记的量里扣掉，扣完这条登记就作废
      const wheel = event as WheelEvent
      const dy = Number(wheel.deltaY) || 0
      const i = expectedWheels.findIndex((x) => near(x, wheel) && dy !== 0 && Math.sign(dy) === Math.sign(x.remaining) && Math.abs(dy) <= Math.abs(x.remaining) * 2 + 2)
      if (i >= 0) {
        const entry = expectedWheels[i]!
        const left = entry.remaining - dy
        if (Math.sign(left) !== Math.sign(entry.remaining) || Math.abs(left) <= 1) expectedWheels.splice(i, 1)
        else entry.remaining = left
        return
      }
    } else if (event.type === 'mousedown') {
      // 软件点击的那一下按下：登记还在（要等 click 事件才用掉）
      if (expected.some((x) => x.until >= at && near(x, event as MouseEvent))) return
      // 按下就让后台停手。原有的手动操作记录仍在 click 时写一次。
      if (!deps.explainOnly && (event.target as Node)?.nodeType === 1) {
        const action = reader.classify(event.target as Element)
        if (action?.kind === 'explain' || action?.kind === 'explainPop') send(PAGE_EVENTS_EX.explainIntent, null)
      }
    } else if (event.type === 'keydown') {
      // 软件登记过的按键：到一下扣一下
      if (expectedKeys.remaining > 0 && expectedKeys.until >= at) {
        expectedKeys.remaining--
        return
      }
      // 运营自己在评论回复框里按了回车 = 手动发了一条评论
      const key = event as KeyboardEvent
      const target = event.target
      if (key.key === 'Enter' && !key.shiftKey && !key.isComposing && target && (target as Node).nodeType === 1 && reader.isInput(target as Element, RULE_KEYS.commentInput)) {
        if (String((target as HTMLTextAreaElement).value ?? '').trim() !== '') send(PAGE_EVENTS.manualAction, { kind: 'replyComment', text: '回车', at } satisfies ManualActionPayload)
      }
    }
    const target = event.target as Node | null
    if (commentList && target?.nodeType && (target.contains(commentList) || commentList.contains(target))) {
      listTouchedAt = at
      if (event.type === 'mousedown') listHeld = true
      if (!adrift) listTouchedTop = listScrollTop()
    }
    lastOperatorInputAt = at
    operatorInputCount++
  }

  /** 松开了鼠标。有时收不到 mouseup（比如拖动了选中的文字），鼠标再动、又没按着时也算 */
  function onRelease(event: Event): void {
    if (!listHeld || (event.type === 'mousemove' && (event as MouseEvent).buttons)) return
    listHeld = false
    listTouchedAt = timers.now()
  }

  function onClick(event: Event): void {
    const e = event as MouseEvent
    if (!isRealClick(e)) return
    const at = timers.now()
    expected = expected.filter((x) => x.until >= at)
    const i = expected.findIndex((x) => Math.abs(x.x - e.clientX) <= EXPECT_TOLERANCE_PX && Math.abs(x.y - e.clientY) <= EXPECT_TOLERANCE_PX)
    if (i >= 0) {
      // 这是软件刚发出的那一下点击：用掉这条登记，不算运营操作
      expected.splice(i, 1)
      return
    }
    const target = e.target
    if (!target || (target as Node).nodeType !== 1) return
    const what = reader.classify(target as Element)
    if (!what) return
    const payload: ManualActionPayload = { ...what, at }
    if (lastExpected) {
      payload.sinceSoftwareClickMs = at - lastExpected.at
      payload.softwareClickDistancePx = Math.round(Math.hypot(lastExpected.x - e.clientX, lastExpected.y - e.clientY))
    }
    send(PAGE_EVENTS.manualAction, deps.browseOnly ? { kind: payload.kind, at, text: '人工操作' } : payload)
  }

  function sendReady(): void {
    const payload: PageReadyPayload = { url: win.location.href, title: deps.browseOnly ? '' : doc.title }
    send(PAGE_EVENTS.ready, payload)
  }

  return {
    reader,
    flush,
    handle(channel, payload) {
      if (deps.browseOnly && channel !== PAGE_CHANNELS.setRules && channel !== PAGE_CHANNELS.snapshot) throw Error('浏览页不接受执行请求')
      switch (channel) {
        case PAGE_CHANNELS.setRules: {
          const result = reader.setRules(payload as PageRules)
          lastSnapshotKey = undefined
          resetComments()
          if (started) schedule()
          return result
        }
        case PAGE_CHANNELS.snapshot:
          return snapshot()
        case PAGE_CHANNELS.locate: {
          const req = payload as LocateTargetEx & { passive?: boolean; before?: number; trackScroll?: boolean }
          const expired = req.before !== undefined && Date.now() >= Number(req.before)
          const passive = req.passive === true || expired
          return reader.locate(req, passive, { trackScroll: !passive && req.trackScroll === true })
        }
        case PAGE_CHANNELS_EX.expectClick: {
          const p = payload as ExpectClick
          if (p.keys !== undefined) {
            const at = timers.now()
            const left = expectedKeys.until >= at ? expectedKeys.remaining : 0
            expectedKeys = { remaining: left + Math.max(0, Math.floor(Number(p.keys) || 0)), until: at + EXPECT_WINDOW_MS }
            return true
          }
          if (p.wheel) {
            expectedWheels.push({ x: p.x, y: p.y, until: timers.now() + EXPECT_WHEEL_WINDOW_MS, remaining: Number(p.deltaY) || 0 })
            return true
          }
          expected.push({ x: p.x, y: p.y, until: timers.now() + EXPECT_WINDOW_MS })
          lastExpected = { x: p.x, y: p.y, at: timers.now() }
          return true
        }
        case PAGE_CHANNELS_EX.readForm:
          return reader.readForm(String(payload))
        case PAGE_CHANNELS_EX.readInput:
          return { ...reader.readInput(String(payload)), operatorInputCount } satisfies InputState
        case PAGE_CHANNELS_EX.readComments:
          return reader.readComments()
        case PAGE_CHANNELS_EX.tips: {
          const watchMs = Number((payload as { watchMs?: number } | null)?.watchMs) || 0
          if (watchMs > 0) tips.start(watchMs)
          return tips.read()
        }
        case PAGE_CHANNELS_EX.scrollCart:
          if (payload && typeof payload === 'object' && 'before' in payload && 'deltaY' in payload) {
            return Date.now() < Number(payload.before) ? reader.scrollCart(Number(payload.deltaY), true) : 0
          }
          return reader.scrollCart(Number(payload))
        case PAGE_CHANNELS_EX.restoreScroll: {
          const before = payload && typeof payload === 'object' && 'before' in payload ? Number((payload as { before?: number }).before) : undefined
          if (before !== undefined && Date.now() >= before) return 0
          return reader.restoreScroll()
        }
        case PAGE_CHANNELS_EX.cartView: {
          const req = payload as CartViewRequest | null
          const passive = req?.passive === true
          const view = reader.cartView(passive, passive && req?.observeExplain === true ? reportSnapshot : undefined)
          return { ...view, ...(lastOperatorInputAt !== undefined ? { operatorInputAgoMs: Math.max(0, timers.now() - lastOperatorInputAt) } : {}) }
        }
        case PAGE_CHANNELS_EX.tryRules:
          // 各用一个临时的读取器读同一刻的页面，正在用的规则不动
          return (payload as PageRules[]).map((rules) => {
            const trial = newReader()
            trial.setRules(rules)
            return trial.vitals()
          })
        case PAGE_CHANNELS_EX.probe:
          return { ...probePage(doc, win.location, deps.geometry), commentCount: reader.readComments().length }
        default:
          throw new Error(`不认识的通道：${channel}`)
      }
    },
    start() {
      if (started) return
      started = true
      observer = new (win as Window & typeof globalThis).MutationObserver((changes) => {
        schedule()
        tips.see(changes)
        // 评论滚出列表就读不到了，列表有新内容时不等下一次全页快照。
        const list = commentList
        if (list?.isConnected && changes.some((m) => m.type !== 'attributes' && list.contains(m.target))) readComments()
      })
      observer.observe(doc, { subtree: true, childList: true, characterData: true, attributes: true, attributeFilter: ['class', 'style', 'hidden', 'disabled', 'aria-disabled', 'value', 'data-comment-id', 'data-message-id', 'data-msg-id', 'aria-pressed', 'aria-selected', 'aria-sort', 'data-rbd-draggable-id', 'data-product-id', 'data-account-id', 'data-shop-id', 'data-room-id'] })
      // 捕获阶段、挂在 window 上：比页面自己的处理先收到，这时页面还没因为这次点击而变化
      win.addEventListener('input', schedule, true)
      win.addEventListener('offline', network)
      win.addEventListener('online', network)
      win.addEventListener('click', onClick, true)
      for (const type of OPERATOR_INPUT_EVENTS) win.addEventListener(type, onOperatorInput, { capture: true, passive: true })
      for (const type of ['mouseup', 'mousemove']) win.addEventListener(type, onRelease, { capture: true, passive: true })
      if (doc.readyState === 'loading') doc.addEventListener('DOMContentLoaded', sendReady, { once: true })
      else sendReady()
      if (animationFrame) {
        frames = 0
        lastBeatAt = timers.now()
        animationFrame(onFrame)
        beatTimer = timers.setTimeout(beat, frameReportMs)
      }
    },
    stop() {
      started = false
      observer?.disconnect()
      observer = undefined
      win.removeEventListener('input', schedule, true)
      win.removeEventListener('offline', network)
      win.removeEventListener('online', network)
      win.removeEventListener('click', onClick, true)
      for (const type of OPERATOR_INPUT_EVENTS) win.removeEventListener(type, onOperatorInput, { capture: true })
      for (const type of ['mouseup', 'mousemove']) win.removeEventListener(type, onRelease, { capture: true })
      if (timer !== undefined) timers.clearTimeout(timer)
      timer = undefined
      if (beatTimer !== undefined) timers.clearTimeout(beatTimer)
      beatTimer = undefined
    }
  }
}
