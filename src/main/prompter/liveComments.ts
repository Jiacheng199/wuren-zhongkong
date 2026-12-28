/**
 * 实时评论（RD-0090）：把页面上读到的评论攒成“最近这些条”推给提词屏。纯逻辑，不依赖 electron。
 *
 * 评论和昵称只留在内存里、只交给 onChange：这里不打印、不记日志，出错也不往外抛（主进程没人接的异常会触发一键接管）。
 */
import type { PageComment } from '@shared/adapter'
import { DEFAULT_PROMPTER_SCREEN, LIVE_COMMENTS_KEEP, type LiveCommentsState } from '@shared/prompterScreen'

/** 两次推送至少隔这么久 */
const PUSH_GAP_MS = 250
/** 开播时间往后挪了这么多才算新的一场，和 executor/wire.ts 的 NEW_SESSION_MS 一致 */
const NEW_SESSION_MS = 3 * 60_000
/** 页面刷新后首屏可能分几批画出来，这段时间内后到的几批也按重读核对 */
const REREAD_MS = 3000
const TEXT_MAX = 200
const USER_MAX = 30

export interface LiveCommentFeed {
  getState(): LiveCommentsState
  setConfig(config: { enabled: boolean; showUser: boolean }): void
  ingest(comment: PageComment): void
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

interface Occurrences {
  total: number
  unidentified: number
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

/**
 * 认出“同一条又报了一遍”。做法和 comments/recorder.ts 的 accept 一致：
 * 有消息编号按编号；没有编号时，只在整屏重读期间按“昵称 + 文字”核对出现过几次，每次最多抵消一条，
 * 平常追加的一律算新的（不同的人、同一个人隔一会儿发同样的字都要显示）。
 */
function createSeenComments(now: () => number) {
  const ids = new Set<string>()
  const counts = new Map<string, Occurrences>()
  /** 正在重读：每种发言还剩几条旧的没对上 */
  let replay: Map<string, Occurrences> | undefined
  let replayAt = 0
  /** 重读前的最后一条。重读到它之前，尾部新出现的不一定是新评论 */
  let tail: string | undefined
  let last: string | undefined

  const remember = (key: string, id: string | undefined): void => {
    const count = counts.get(key) ?? { total: 0, unidentified: 0 }
    count.total++
    if (id) ids.add(id)
    else count.unidentified++
    counts.set(key, count)
    last = key
  }

  return {
    remember,
    /** 是新评论返回 true（并记住），是旧的返回 false */
    accept(key: string, id: string | undefined, comment: PageComment & { appended?: unknown }): boolean {
      if (comment.snapshotIndex === 0) {
        replay = counts.size ? new Map() : undefined
        replayAt = now()
        tail = last
      }
      if (comment.appended === true && (tail === undefined || now() - replayAt >= REREAD_MS)) replay = undefined
      const known = id !== undefined && ids.has(id)
      if (replay) {
        const left = replay.get(key) ?? { ...(counts.get(key) ?? { total: 0, unidentified: 0 }) }
        replay.set(key, left)
        // 编号不同的不合并；旧的那条当时没有编号，重读时可以补认一个
        if (left.total > 0 && (!id || known || left.unidentified > 0)) {
          left.total--
          if (key === tail && left.total === 0) tail = undefined
          if (id && !known) {
            left.unidentified--
            counts.get(key)!.unidentified--
            ids.add(id)
          }
          return false
        }
        if (comment.snapshotIndex === undefined && !known) replay = undefined
      }
      if (known) return false
      tail = undefined
      remember(key, id)
      return true
    }
  }
}

export function createLiveCommentFeed(options: LiveCommentFeedOptions): LiveCommentFeed {
  const now = options.now ?? Date.now
  const timers = options.timers ?? {
    setTimeout: (fn: () => void, ms: number) => setTimeout(fn, ms),
    clearTimeout: (handle: unknown) => clearTimeout(handle as ReturnType<typeof setTimeout>)
  }

  let { enabled, showUser } = DEFAULT_PROMPTER_SCREEN.liveComments
  let liveAt: number | undefined
  /** 没在直播时也先攒着（不给提词屏）：软件启动时首屏评论可能比开播时间先到 */
  let rows: Row[] = []
  let seen = createSeenComments(now)
  /** 页面的编号刷新后会从头来，自己编 */
  let seq = 0
  let disposed = false

  const reset = (kept: Row[] = []): void => {
    rows = kept
    seen = createSeenComments(now)
    for (const row of kept) seen.remember(keyOf(row), row.messageId)
  }

  const view = (): LiveCommentsState => ({
    enabled,
    live: liveAt !== undefined,
    comments: liveAt === undefined ? [] : rows.map(({ id, at, user, text }) => ({ id, at, ...(showUser && user ? { user } : {}), text }))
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
      if (!enabled) reset()
      changed()
    },

    ingest(comment) {
      if (disposed || !enabled || !comment) return
      const text = clean(comment.text, TEXT_MAX)
      if (!text) return
      const user = clean(comment.user, USER_MAX)
      const messageId = typeof comment.messageId === 'string' && comment.messageId ? comment.messageId : undefined
      if (!seen.accept(keyOf({ user, text }), messageId, comment)) return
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
