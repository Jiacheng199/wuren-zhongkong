/**
 * 页面里的“代理”：回答主进程的提问（读页面、找元素），并在页面变化、来了新评论、
 * 运营手动点了按钮时主动上报。不依赖 electron，收发消息的方式由外面传进来，方便测试。
 * 全程不调用 element.click()，不改页面内容。
 */
import { PAGE_CHANNELS, PAGE_EVENTS, type PageComment, type PageRules } from '@shared/adapter'
import type { Geometry } from './geometry'
import { probePage } from './probe'
import { PAGE_CHANNELS_EX, type ExpectClick, type LocateTargetEx, type ManualActionPayload, type PageReadyPayload } from './protocol'
import { createPageReader, type PageReader, type RawComment } from './reader'

export interface AgentTimers {
  setTimeout(fn: () => void, ms: number): unknown
  clearTimeout(handle: unknown): void
  now(): number
}

export interface PageAgentDeps {
  window: Window
  document: Document
  geometry: Geometry
  /** 向主进程单向上报 */
  send(channel: string, payload: unknown): void
  timers?: AgentTimers
  /** 页面变化后最多多久上报一次，毫秒 */
  throttleMs?: number
  /** 这次点击是不是真实的鼠标点击（默认看 event.isTrusted；脚本触发的点击不算运营操作） */
  isRealClick?: (event: MouseEvent) => boolean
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
  const isRealClick = deps.isRealClick ?? ((e: MouseEvent) => e.isTrusted)
  const reader = createPageReader({ document: doc, href: () => win.location.href, geometry: deps.geometry, now: timers.now })

  let observer: MutationObserver | undefined
  let timer: unknown
  let lastFlushAt = -Infinity
  let lastSnapshotKey: string | undefined
  let lastComments: string[] = []
  let commentSeq = 0
  let expected: (ExpectClick & { until: number })[] = []
  /** 软件最近一次登记的点击（排查误记用，不影响判断） */
  let lastExpected: (ExpectClick & { at: number }) | undefined
  let started = false

  const commentKey = (c: RawComment): string => `${c.user}\u0000${c.text}`

  function flush(): void {
    if (timer !== undefined) {
      timers.clearTimeout(timer)
      timer = undefined
    }
    lastFlushAt = timers.now()
    if (!reader.hasRules()) return

    const snap = reader.snapshot()
    // “已开播时长”每秒都变，不算页面变化，否则每秒都要上报一次
    const key = JSON.stringify({ ...snap, at: 0, liveElapsedSec: undefined })
    if (key !== lastSnapshotKey) {
      lastSnapshotKey = key
      send(PAGE_EVENTS.snapshotChanged, snap)
    }

    if (snap.page !== 'liveConsole') {
      lastComments = []
      return
    }
    const comments = reader.readComments()
    const keys = comments.map(commentKey)
    const from = firstNewComment(lastComments, keys)
    lastComments = keys
    for (const c of comments.slice(from)) {
      const at = timers.now()
      const comment: PageComment = { id: `${at.toString(36)}-${(commentSeq++).toString(36)}`, at, user: c.user, text: c.text }
      send(PAGE_EVENTS.comment, comment)
    }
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
    send(PAGE_EVENTS.manualAction, payload)
  }

  function sendReady(): void {
    const payload: PageReadyPayload = { url: win.location.href, title: doc.title }
    send(PAGE_EVENTS.ready, payload)
  }

  return {
    reader,
    flush,
    handle(channel, payload) {
      switch (channel) {
        case PAGE_CHANNELS.setRules: {
          const result = reader.setRules(payload as PageRules)
          lastSnapshotKey = undefined
          lastComments = []
          if (started) schedule()
          return result
        }
        case PAGE_CHANNELS.snapshot:
          return reader.snapshot()
        case PAGE_CHANNELS.locate:
          return reader.locate(payload as LocateTargetEx)
        case PAGE_CHANNELS_EX.expectClick: {
          const p = payload as ExpectClick
          expected.push({ x: p.x, y: p.y, until: timers.now() + EXPECT_WINDOW_MS })
          lastExpected = { x: p.x, y: p.y, at: timers.now() }
          return true
        }
        case PAGE_CHANNELS_EX.readForm:
          return reader.readForm(String(payload))
        case PAGE_CHANNELS_EX.scrollCart:
          return reader.scrollCart(Number(payload))
        case PAGE_CHANNELS_EX.cartView:
          return reader.cartView((payload as { passive?: boolean } | null)?.passive === true)
        case PAGE_CHANNELS_EX.probe:
          return { ...probePage(doc, win.location, deps.geometry), commentCount: reader.readComments().length }
        default:
          throw new Error(`不认识的通道：${channel}`)
      }
    },
    start() {
      if (started) return
      started = true
      observer = new (win as Window & typeof globalThis).MutationObserver(() => schedule())
      observer.observe(doc, { subtree: true, childList: true, characterData: true, attributes: true, attributeFilter: ['class', 'style', 'hidden', 'disabled', 'aria-disabled', 'value'] })
      // 捕获阶段、挂在 window 上：比页面自己的处理先收到，这时页面还没因为这次点击而变化
      win.addEventListener('click', onClick, true)
      if (doc.readyState === 'loading') doc.addEventListener('DOMContentLoaded', sendReady, { once: true })
      else sendReady()
    },
    stop() {
      started = false
      observer?.disconnect()
      observer = undefined
      win.removeEventListener('click', onClick, true)
      if (timer !== undefined) timers.clearTimeout(timer)
      timer = undefined
    }
  }
}
