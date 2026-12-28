/**
 * 实时评论（RD-0090）：把页面上读到的评论攒成“最近这些条”推给提词屏。纯逻辑，不依赖 electron。
 *
 * 评论和昵称只留在内存里、只交给 onChange：这里不打印、不记日志，出错也不往外抛（主进程没人接的异常会触发一键接管）。
 */
import { DEFAULT_PROMPTER_SCREEN, LIVE_COMMENTS_KEEP, type LiveCommentsState } from '@shared/prompterScreen'
import type { PageCommentEx } from '../../preload/page/protocol'
import { createSeenComments } from '../comments/seen'

/** 两次推送至少隔这么久 */
const PUSH_GAP_MS = 250
/** 开播时间往后挪了这么多才算新的一场，和 executor/wire.ts 的 NEW_SESSION_MS 一致 */
const NEW_SESSION_MS = 3 * 60_000
/** 整屏重读一次报完，过了这么久还在核对，就会把同一个人再说的同样的话当成旧的 */
const REREAD_MS = 3000
const TEXT_MAX = 200
const USER_MAX = 30

export interface LiveCommentFeed {
  getState(): LiveCommentsState
  setConfig(config: { enabled: boolean; showUser: boolean }): void
  ingest(comment: PageCommentEx): void
  setLive(liveStartedAt: number | undefined): void
  dispose(): void
}

export interface LiveCommentFeedOptions {
  onChange(state: LiveCommentsState): void
  now?: () => number
  timers?: { setTimeout(fn: () => void, ms: number): unknown; clearTimeout(handle: unknown): void }
}

interface Row {
  id: string
  /** 软件收到的时间 */
  at: number
  user: string
  text: string
  messageId?: string
}

/** 评论和昵称是观众写的，不可信：去掉控制字符和会打乱排版方向的字符，按字数截断。不是字符串就当空的 */
export function clean(value: unknown, max: number): string {
  if (typeof value !== 'string') return ''
  const text = value
    .replace(/[\t\n\v\f\r\u2028\u2029]+/g, ' ')
    .replace(/[\p{Cc}\u202a-\u202e\u2066-\u2069]/gu, '')
    .trim()
  // 按字数而不是编码长度截，免得把表情切成两半
  return [...text.slice(0, max * 2)].slice(0, max).join('').trim()
}

const keyOf = (row: Pick<Row, 'user' | 'text'>): string => `${row.user}\u0000${row.text}`

export function createLiveCommentFeed(options: LiveCommentFeedOptions): LiveCommentFeed {
  const now = options.now ?? Date.now
  const timers = options.timers ?? {
    setTimeout: (fn: () => void, ms: number) => setTimeout(fn, ms),
    clearTimeout: (handle: unknown) => clearTimeout(handle as ReturnType<typeof setTimeout>)
  }

  let { enabled, showUser } = DEFAULT_PROMPTER_SCREEN.liveComments
  let liveAt: number | undefined
  /** 没在直播、开关关着时也先攒着（不给提词屏）：软件启动时首屏评论可能比开播时间先到；页面不会补报，中途打开时靠它接上 */
  let rows: Row[] = []
  let seen = createSeenComments({ rereadMs: REREAD_MS, now })
  /** 页面的编号刷新后会从头来，自己编 */
  let seq = 0
  let disposed = false

  const reset = (kept: Row[] = []): void => {
    rows = kept
    seen = createSeenComments({ rereadMs: REREAD_MS, now })
    for (const row of kept) seen.remember(keyOf(row), row.messageId)
  }

  const view = (): LiveCommentsState => ({
    enabled,
    live: liveAt !== undefined,
    comments: !enabled || liveAt === undefined ? [] : rows.map(({ id, at, user, text }) => ({ id, at, ...(showUser && user ? { user } : {}), text }))
  })

  let current = JSON.stringify(view())
  let dirty = false
  /** 刚推过，还没到下次能推的时候 */
  let cooling = false
  let timer: unknown

  const push = (): void => {
    dirty = false
    cooling = true
    timer = timers.setTimeout(() => {
      cooling = false
      if (dirty && !disposed) push()
    }, PUSH_GAP_MS)
    try {
      options.onChange(view())
    } catch {
      // 窗口正好关了之类的，不影响下一次；错误里可能带着评论，不打印
    }
  }

  /** 内容真的变了才推 */
  const changed = (): void => {
    const next = JSON.stringify(view())
    if (next === current) return
    current = next
    dirty = true
    if (!cooling) push()
  }

  return {
    getState: view,

    setConfig(config) {
      if (disposed) return
      enabled = config.enabled
      showUser = config.showUser
      changed()
    },

    ingest(comment) {
      if (disposed || !comment) return
      const text = clean(comment.text, TEXT_MAX)
      if (!text) return
      const user = clean(comment.user, USER_MAX)
      const messageId = typeof comment.messageId === 'string' && comment.messageId ? comment.messageId : undefined
      // 运营翻出来的旧评论只记住，不排到最新的位置
      if (!seen.accept(keyOf({ user, text }), messageId, comment) || comment.history) return
      rows.push({ id: `c${++seq}`, at: now(), user, text, ...(messageId ? { messageId } : {}) })
      if (rows.length > LIVE_COMMENTS_KEEP) rows.shift()
      changed()
    },

    setLive(liveStartedAt) {
      if (disposed) return
      const next = typeof liveStartedAt === 'number' && Number.isFinite(liveStartedAt) ? liveStartedAt : undefined
      const prev = liveAt
      // 引擎状态每次变化都会调到这里。启动时会先报几次“没开播”，首屏评论这时可能已经到了，不能清
      if (next === prev) return
      liveAt = next
      if (next === undefined) {
        reset()
      } else if (prev === undefined) {
        // 开播前很久收到的是上一场的
        const kept = rows.filter((row) => row.at >= next - NEW_SESSION_MS)
        if (kept.length !== rows.length) reset(kept)
      } else if (next - prev > NEW_SESSION_MS) {
        // 只看往后挪的：新的一场只会更晚，往前挪是运营校正了开播时间
        reset()
      }
      changed()
    },

    dispose() {
      disposed = true
      timers.clearTimeout(timer)
      dirty = false
      reset()
    }
  }
}
