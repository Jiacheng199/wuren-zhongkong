/**
 * 评论助手（F4）：只读评论 → 归类 → 找高频问题 → 给建议回复 → 标红敏感评论。
 *
 * 硬性规则：
 * - 评论只读。这里没有任何“发评论、回复、拉黑、点页面”的能力，只产出给人看的状态。
 * - 隐私：分析用的评论只在内存里，只留最近 retentionMs；不写操作日志、不打印。
 *   每场的评论记录交给 recorder（本机 CSV，保存 90 天，沿用已有的备份设置）。
 * - 建议回复先查标准答案库，命中了就只用标准答案；没命中才问大模型，大模型的建议一律标“需人工核对”。
 */
import type { PageComment } from '@shared/adapter'
import { CONSOLE_COMMENTS_KEEP, type ConsoleComment, type ManualReplyResult } from '@shared/consoleComments'
import { cleanText } from '@shared/cleanText'
import { findStandardAnswer, matchAnswerByKeyword, notConfiguredSuggester } from './answers'
import type { CommentRecorder, RecordEntry } from './recorder'
import { CANCELLED_LABEL, DEFAULT_MAX_COMMENT_AGE_SEC, DEFAULT_REPLY_COOLDOWN_SEC, mentionName, riskyMention, type ReplyProposal, type ReplyProposer, type SharedSuggestion } from './replies'
import { classifyComment, compileFlags, extractCartIndexes, mergeRules, normalizeText, type FlagMatcher } from './rules'
import {
  CATEGORY_LABELS,
  type CommentAssistantState,
  type CommentCategory,
  type CommentRecordInfo,
  type CommentRules,
  type FlaggedComment,
  type HotQuestion,
  type ReplySuggester,
  type StandardAnswer,
  type SuggestedReply
} from './types'

export interface CommentAssistantOptions {
  /** 订阅页面评论，返回取消订阅的函数。接 PageBridge.onComment */
  onComment: (listener: (comment: PageComment) => void) => () => void
  /** 运营配置的标准答案库。每次算状态时都会读，改了配置马上生效 */
  getAnswers?: () => readonly StandardAnswer[] | undefined
  /** 归类和标红规则；只写一部分时其余用默认值 */
  getRules?: () => Partial<CommentRules> | undefined
  now?: () => number
  /** 大模型。默认是“没有配置”，不发任何网络请求 */
  suggester?: ReplySuggester
  /** 多长时间内被问到 hotThreshold 次算高频。默认 1 分钟 */
  hotWindowMs?: number
  /** 默认 3：1 分钟内 3 个不同的人问 */
  hotThreshold?: number
  /** 高频问题多久没人再问就撤下。默认 2 分钟 */
  staleMs?: number
  /** 评论在内存里最多留多久。默认 5 分钟，不会短于 staleMs 和 hotWindowMs */
  retentionMs?: number
  /** 内存里最多留多少条评论。默认 1000 */
  maxComments?: number
  /** 状态里最多给几个高频问题。默认 5 */
  maxHot?: number
  /** 状态里最多给几条标红评论。默认 5 */
  maxFlagged?: number
  /** 标红评论在状态里留多久。默认 3 分钟 */
  flaggedTtlMs?: number
  /** 定时刷新（撤下过期问题）的间隔。默认 1 秒；0 表示不开定时器，由调用方调 refresh() */
  tickMs?: number
  /** 大模型多久没回就放弃这一次。默认 8 秒 */
  suggestTimeoutMs?: number
  /** 每场评论记录（createCommentRecorder）。不给就不记录 */
  recorder?: CommentRecorderPort
  /** 建议回复（createReplyProposer）。不给就只在提词屏显示标准答案，不向引擎提请求 */
  replier?: ReplyProposer
  /**
   * 首批评论：评论助手建好后第一次收到评论起这么长时间内到的，都算“软件启动时页面上已经有的”，不提回复。
   * 页面一加载会把列表里现有的评论一次报上来，所以默认 3 秒。
   */
  initialBatchMs?: number
  /** 评论助手刚建好的这段时间里到的评论也算首批。默认 5 秒 */
  startupGraceMs?: number
  /** 出错时回调。只给错误本身，不带评论内容 */
  onError?: (error: unknown) => void
}

/** 评论助手用到的记录器接口 */
export type CommentRecorderPort = Pick<CommentRecorder, 'record' | 'getInfo' | 'setClassifier'>

/** 页面上可能读到的评论类型（问询 / 粉丝 / 求讲解）；读不到就没有 */
type PageCommentEx = PageComment & { type?: unknown; self?: unknown; appended?: boolean; history?: boolean }

export interface CommentAssistant {
  getState(): CommentAssistantState
  /** 状态一变就通知，返回取消订阅的函数 */
  subscribe(listener: (state: CommentAssistantState) => void): () => void
  /** 最近的观众评论，带原话和昵称，新的在前。只给控制台，不并进 getState（那份会广播给所有界面） */
  getFeed(): ConsoleComment[]
  subscribeFeed(listener: (rows: ConsoleComment[]) => void): () => void
  /** 运营在控制台手动回复一条；等到发完、回读完才返回 */
  replyManually(input: unknown): Promise<ManualReplyResult>
  /** 立刻按当前时间重算一次（定时器也会调） */
  refresh(): void
  /** 停止接收评论、停掉定时器、清空内存里的评论 */
  stop(): void
}

interface StoredComment {
  id: string
  at: number
  user: string
  text: string
  asker: string
  category: CommentCategory
  cartIndex?: number
  /** 分组键；归不了类的评论没有 */
  key?: string
  reasons: string[]
  shared?: SharedSuggestion
}

interface HotEntry {
  since: number
}

/** 控制台列表里的一条 */
interface FeedRow {
  id: string
  row: RecordEntry
  /** 在 replyFirstSeen 里的键：手动回过就记进去，页面再报一遍也不自动回 */
  key?: string
  proposal?: ReplyProposal
  /** 手动回复在引擎里的动作 */
  manualId?: string
}
/** 控制台只列 30 条，多留一些：写到一半被新评论挤下去的，照样能发 */
const FEED_MEMORY = 300

type LlmEntry = { status: 'pending' } | { status: 'done'; text: string | null }

const MAX_SAMPLE_CHARS = 40
const MAX_LLM_REPLY_CHARS = 80
const MAX_LLM_INFLIGHT = 2

function groupKey(category: CommentCategory, cartIndex: number | undefined, answerId?: string): string {
  const base = cartIndex !== undefined ? `${category}#${cartIndex}` : category
  return answerId ? `${base}@${answerId}` : base
}

function clip(text: string, max: number): string {
  const t = text.trim().replace(/\s+/g, ' ')
  return t.length > max ? `${t.slice(0, max - 1)}…` : t
}

export function createCommentAssistant(options: CommentAssistantOptions): CommentAssistant {
  if (options.replier?.classifier) options.recorder?.setClassifier?.(options.replier.classifier)
  const now = options.now ?? Date.now
  const suggester = options.suggester ?? notConfiguredSuggester
  const hotWindowMs = options.hotWindowMs ?? 60_000
  const hotThreshold = Math.max(1, options.hotThreshold ?? 3)
  const staleMs = options.staleMs ?? 120_000
  const retentionMs = Math.max(options.retentionMs ?? 300_000, staleMs, hotWindowMs)
  const maxComments = options.maxComments ?? 1000
  const maxHot = options.maxHot ?? 5
  const maxFlagged = options.maxFlagged ?? 5
  const flaggedTtlMs = Math.min(options.flaggedTtlMs ?? 180_000, retentionMs)
  const tickMs = options.tickMs ?? 1000
  const suggestTimeoutMs = options.suggestTimeoutMs ?? 8000

  const report = (error: unknown): void => {
    try {
      options.onError?.(error)
    } catch {
      // 回调自己出错也不能拖垮助手
    }
  }

  let comments: StoredComment[] = []
  const seenIds = new Set<string>()
  const createdAt = now()
  const initialBatchMs = options.initialBatchMs ?? 3000
  const startupGraceMs = options.startupGraceMs ?? 5000
  let firstCommentAt: number | undefined
  // 平台编号稳定时按编号判重。无编号又无法证实是追加时，沿用首次看到的资格。
  const replyFirstSeen = new Map<string, { at: number; skip?: string }>()
  const activity: RecordEntry[] = []
  let feed: FeedRow[] = []
  let feedSeq = 0
  let feedSignature = '[]'
  const feedListeners = new Set<(rows: ConsoleComment[]) => void>()
  let sessionPath: string | undefined
  const REPLY_MEMORY_MAX = 20_000
  const hot = new Map<string, HotEntry>()
  const llm = new Map<string, LlmEntry>()
  let llmInflight = 0
  const listeners = new Set<(state: CommentAssistantState) => void>()
  let stopped = false

  let rulesSource: Partial<CommentRules> | undefined | null = null
  let rules: CommentRules = mergeRules()
  let flagMatcher: FlagMatcher = compileFlags(rules.flags)

  const currentRules = (): void => {
    let next: Partial<CommentRules> | undefined
    try {
      next = options.getRules?.()
    } catch (error) {
      report(error)
      return
    }
    if (next === rulesSource) return
    rulesSource = next
    rules = mergeRules(next)
    flagMatcher = compileFlags(rules.flags)
  }

  const answers = (): readonly StandardAnswer[] => {
    try {
      return options.getAnswers?.() ?? []
    } catch (error) {
      report(error)
      return []
    }
  }

  const emptyState = (at: number): CommentAssistantState => ({
    updatedAt: at,
    hot: [],
    flagged: [],
    recentCount: 0,
    suggesterConfigured: suggester.configured,
    record: null,
    replyModel: replyModelStatus()
  })

  const replyModelStatus = (): CommentAssistantState['replyModel'] => {
    try {
      return options.replier?.modelStatus() ?? 'unused'
    } catch (error) {
      report(error)
      return 'unused'
    }
  }

  const recordInfo = (): CommentRecordInfo | null => {
    try {
      const info = options.recorder?.getInfo() ?? null
      return info ? { ...info } : null
    } catch (error) {
      report(error)
      return null
    }
  }

  const syncSession = (): CommentRecordInfo | null => {
    const record = recordInfo()
    if (record?.path !== sessionPath) {
      if (sessionPath) firstCommentAt = undefined
      sessionPath = record?.path
      activity.length = 0
      feed = []
      replyFirstSeen.clear()
    }
    return record
  }

  const feedView = (): ConsoleComment[] =>
    feed.slice(0, CONSOLE_COMMENTS_KEEP).map(({ id, row, manualId }) => {
      const reply = row.reply?.getStatus()
      const status = reply?.label ?? row.skipReason ?? '原因待查'
      const user = cleanText(row.user, 30)
      const mention = mentionName(row.user)
      const replied = status.startsWith('已发送')
      return {
        id,
        at: row.at,
        ...(user ? { user } : {}),
        text: cleanText(row.text, 200),
        status: replied ? status.replace('已发送', '已回复') : status,
        ...(replied ? { replied: true as const } : {}),
        ...(mention ? { mention } : {}),
        ...(mention && riskyMention(mention) ? { mentionRisky: true as const } : {}),
        ...(manualId && reply?.why ? { problem: reply.why } : {})
      }
    })

  const pushFeed = (): void => {
    const rows = feedView()
    const next = JSON.stringify(rows)
    if (next === feedSignature) return
    feedSignature = next
    for (const listener of [...feedListeners]) {
      try {
        listener(rows)
      } catch (error) {
        report(error)
      }
    }
  }

  let state: CommentAssistantState = emptyState(now())
  let signature = ''

  const askLlm = (key: string, question: Omit<HotQuestion, 'reply'>, texts: string[]): void => {
    if (!suggester.configured || llm.has(key) || llmInflight >= MAX_LLM_INFLIGHT) return
    llm.set(key, { status: 'pending' })
    llmInflight++
    let timer: ReturnType<typeof setTimeout> | undefined
    const timeout = new Promise<null>((resolve) => {
      timer = setTimeout(() => resolve(null), suggestTimeoutMs)
    })
    const request = Promise.resolve()
      .then(() =>
        suggester.suggest({
          category: question.category,
          categoryLabel: question.categoryLabel,
          cartIndex: question.cartIndex,
          questions: texts
        })
      )
    void Promise.race([request, timeout])
      .then(
        (text) => (typeof text === 'string' && text.trim() !== '' ? clip(text, MAX_LLM_REPLY_CHARS) : null),
        (error: unknown) => {
          report(error)
          return null
        }
      )
      .then((text) => {
        if (timer) clearTimeout(timer)
        llmInflight--
        // 问题已经撤下了，就不要再记
        if (stopped || llm.get(key)?.status !== 'pending') return
        llm.set(key, { status: 'done', text })
        recompute()
      })
      .catch(report)
  }

  const buildReply = (q: Omit<HotQuestion, 'reply'>, texts: string[], all: readonly StandardAnswer[], shared?: SharedSuggestion): SuggestedReply | undefined => {
    if (shared && !shared.stillValid()) return
    const std = shared?.answer ?? findStandardAnswer({ category: q.category, cartIndex: q.cartIndex, texts }, all)
    // 命中标准答案就只用标准答案，绝不再拿大模型的
    if (std) return { text: std.answer.trim(), source: 'standard', answerId: std.id, needsReview: false }
    const entry = llm.get(q.key)
    if (entry?.status === 'done' && entry.text) return { text: entry.text, source: 'llm', needsReview: true }
    if (!entry) askLlm(q.key, q, texts)
    return undefined
  }

  const recompute = (): void => {
    if (stopped) return
    const t = now()
    // 过期的评论从内存里删掉
    const cutoff = t - retentionMs
    if (comments.length > 0 && (comments[0]!.at < cutoff || comments.length > maxComments)) {
      comments = comments.filter((c) => c.at >= cutoff).slice(-maxComments)
      seenIds.clear()
      for (const c of comments) seenIds.add(c.id)
    }

    // 按分组键收集：不同的人、窗口里不同的人、最近一条
    const groups = new Map<string, StoredComment[]>()
    for (const c of comments) {
      if (!c.key) continue
      let list = groups.get(c.key)
      if (!list) groups.set(c.key, (list = []))
      list.push(c)
    }

    const all = answers()
    const hotList: HotQuestion[] = []
    for (const [key, list] of groups) {
      const last = list[list.length - 1]!
      const askers = new Set(list.map((c) => c.asker))
      const recentAskers = new Set(list.filter((c) => c.at > t - hotWindowMs).map((c) => c.asker))
      let entry = hot.get(key)
      if (!entry && recentAskers.size >= hotThreshold) hot.set(key, (entry = { since: t }))
      if (!entry) continue
      if (t - last.at >= staleMs) continue // 下面统一撤下
      const base: Omit<HotQuestion, 'reply'> = {
        key,
        category: last.category,
        categoryLabel: CATEGORY_LABELS[last.category],
        ...(last.cartIndex !== undefined ? { cartIndex: last.cartIndex } : {}),
        sample: clip(last.text, MAX_SAMPLE_CHARS),
        askers: askers.size,
        hotSince: entry.since,
        lastAskedAt: last.at
      }
      const texts = list
        .slice(-5)
        .reverse()
        .map((c) => c.text)
      const reply = buildReply(base, texts, all, last.shared)
      hotList.push(reply ? { ...base, reply } : base)
    }

    // 一段时间没人再问：撤下，并忘掉它的大模型建议
    const alive = new Set(hotList.map((q) => q.key))
    for (const key of [...hot.keys()]) {
      if (!alive.has(key)) {
        hot.delete(key)
        llm.delete(key)
      }
    }

    hotList.sort((a, b) => b.askers - a.askers || b.lastAskedAt - a.lastAskedAt)

    const flagged: FlaggedComment[] = []
    const flaggedSeen = new Set<string>()
    for (let i = comments.length - 1; i >= 0 && flagged.length < maxFlagged; i--) {
      const c = comments[i]!
      if (c.at < t - flaggedTtlMs) break
      if (c.reasons.length === 0) continue
      const dedupe = `${c.asker}\u0000${normalizeText(c.text)}`
      if (flaggedSeen.has(dedupe)) continue
      flaggedSeen.add(dedupe)
      flagged.push({ id: c.id, at: c.at, user: c.user, text: c.text, reasons: c.reasons })
    }

    const next: CommentAssistantState = {
      updatedAt: t,
      hot: hotList.slice(0, maxHot),
      flagged,
      recentCount: comments.length,
      suggesterConfigured: suggester.configured,
      record: syncSession(),
      activity: activity.map((e) => ({
        at: e.at,
        status: e.reply?.getStatus()?.label ?? e.skipReason ?? '原因待查'
      })),
      replyModel: replyModelStatus()
    }
    pushFeed()
    const nextSignature = JSON.stringify({ ...next, updatedAt: 0 })
    state = next
    if (nextSignature === signature) return
    signature = nextSignature
    for (const listener of [...listeners]) {
      try {
        listener(next)
      } catch (error) {
        report(error)
      }
    }
  }

  const ingest = (comment: PageCommentEx): void => {
    if (stopped || !comment || typeof comment.text !== 'string') return
    const text = comment.text.trim()
    if (text === '') return
    const id = String(comment.id ?? '')
    if (id && seenIds.has(id)) return
    currentRules()
    const user = typeof comment.user === 'string' ? comment.user.trim() : ''
    const all = answers()
    // 软件自己发出去的回复（或账号自己的评论）：只记录，不归类、不进高频、不再触发回复
    let own = comment.self === true
    if (!own && options.replier) {
      try {
        own = options.replier.isOwn(text, all)
      } catch (error) {
        report(error)
      }
    }
    const asked = own ? undefined : extractCartIndexes(text)
    const reasons = own ? [] : flagMatcher(text)
    let shared: SharedSuggestion | undefined
    if (!own && !comment.history && !reasons.length) {
      try {
        shared = options.replier?.hotAnswer?.(text)
      } catch (error) {
        report(error)
      }
    }
    const cartIndex = shared?.answer.cartIndex ?? asked?.indexes[0]
    let category: CommentCategory = own ? 'other' : classifyComment(text, rules)
    let key: string | undefined
    if (own) {
      key = undefined
    } else if (category !== 'other') {
      key = groupKey(category, cartIndex)
    } else {
      // 归不了类，但命中了运营写的标准答案关键词：按那条答案分组
      const hit = shared?.answer ?? matchAnswerByKeyword(text, all, cartIndex)
      if (hit) {
        category = hit.category ?? 'other'
        key = category === 'other' ? groupKey('other', cartIndex, hit.id) : groupKey(category, cartIndex)
      }
    }
    const stored: StoredComment = {
      id: id || `${now()}-${comments.length}`,
      at: now(),
      user,
      text,
      // 没有昵称时按内容算人：同样的话只算一次
      asker: user ? `u:${user}` : `t:${normalizeText(text)}`,
      category,
      ...(cartIndex !== undefined ? { cartIndex } : {}),
      ...(key ? { key } : {}),
      reasons, shared
    }
    const countComment = (): void => {
      // 运营翻出来的旧评论不是刚刚说的：不进高频问题、标红和近期条数
      if (comment.history) return
      comments.push(stored)
      seenIds.add(stored.id)
    }

    const entry: RecordEntry = {
      at: Number.isFinite(comment.at) ? comment.at : stored.at,
      ...(comment.messageId ? { messageId: comment.messageId } : {}),
      ...(comment.snapshotIndex !== undefined ? { snapshotIndex: comment.snapshotIndex } : {}),
      ...(comment.appended ? { appended: true } : {}),
      ...(comment.history ? { history: true } : {}),
      user, text,
      ...(typeof comment.type === 'string' && comment.type.trim() !== '' ? { type: comment.type.trim() } : {}),
      category,
      reasons: stored.reasons,
      ...(own ? { own: true } : {})
    }

    // 重启后首屏可能全部被记录器去重，保护期要从看到首屏算起。
    syncSession()
    if (!own) firstCommentAt ??= stored.at
    const initial = stored.at - createdAt < startupGraceMs || stored.at - (firstCommentAt ?? stored.at) < initialBatchMs

    const accepted = (row: RecordEntry, opening: boolean): void => {
      if (stopped) return
      if (opening) countComment()
      const replier = options.replier
      if (own || !replier) return
      try {
        if (opening) syncSession()
        activity.unshift(row)
        activity.length = Math.min(activity.length, 5)
        // 运营翻出来的旧评论不是刚刚说的，不排到最上面
        const item: FeedRow | undefined = comment.history ? undefined : { id: `c${++feedSeq}`, row }
        if (item) feed = [item, ...feed].slice(0, FEED_MEMORY)
        const fallback = `text:${normalizeText(user)}\u0000${normalizeText(text)}`
        const key = comment.messageId ? `id:${comment.messageId}` : fallback
        if (item) item.key = key
        let seen = replyFirstSeen.get(key)
        const snapshot = opening || comment.snapshotIndex !== undefined
        const appended = !comment.messageId && comment.appended && !snapshot
        if (!seen || appended) {
          const protection = initial ? '首批评论，仅记录' : snapshot ? '页面重读，仅记录' : undefined
          seen = { at: Math.min(stored.at, row.at), skip: replier.inactiveReason() ?? protection }
          replyFirstSeen.set(key, seen)
          // 重连时若丢了平台编号，仍保护曾经读到的旧行。
          if (comment.messageId) replyFirstSeen.set(fallback, seen)
          while (replyFirstSeen.size > REPLY_MEMORY_MAX) replyFirstSeen.delete(replyFirstSeen.keys().next().value!)
        } else if (seen.skip) {
          // 首次读到时的“已暂停”等状态不能冒充此刻的状态。
          row.skipReason = '疑似重复评论，仅记录'
          return
        }
        if (seen.skip || snapshot) {
          row.skipReason = seen.skip ?? '页面重读，仅记录'
          return
        }
        const replyRules = rules.reply
        const proposal = replier.consider(
          {
            text, user, category, cartIndex, cartUnsure: asked?.unsure === true, firstSeenAt: seen.at, flagged: stored.reasons.length > 0,
            onSkip: (reason) => { row.skipReason = reason }
          },
          all,
          {
            answerCooldownMs: (replyRules?.answerCooldownSec ?? DEFAULT_REPLY_COOLDOWN_SEC) * 1000,
            userCooldownMs: (replyRules?.userCooldownSec ?? DEFAULT_REPLY_COOLDOWN_SEC) * 1000,
            requireQuestion: replyRules?.requireQuestion !== false,
            ignoreNicknames: Array.isArray(replyRules?.ignoreNicknames) ? replyRules.ignoreNicknames.filter((n): n is string => typeof n === 'string') : [],
            maxCommentAgeMs:
              (typeof replyRules?.maxCommentAgeSec === 'number' && replyRules.maxCommentAgeSec > 0 ? replyRules.maxCommentAgeSec : DEFAULT_MAX_COMMENT_AGE_SEC) * 1000
          }
        )
        if (proposal) {
          seen.skip = '相同评论已处理'
          if (item) item.proposal = proposal
          row.reply = {
            get text() { return proposal.text() },
            getStatus: () => proposal.status(),
            ...(proposal.byModel ? { byModel: true } : {})
          }
        }
      } catch (error) {
        row.skipReason = '回复判断异常，原因待查'
        report(error)
      }
    }
    if (options.recorder) {
      try {
        // 重放行不能抬高提词屏计数，开场排队的行等确认后再计入。
        if (options.recorder.record(entry, accepted)) return
      } catch (error) {
        report(error)
      }
    } else accepted(entry, false)
    countComment()
    recompute()
  }

  const replyManually = async (input: unknown): Promise<ManualReplyResult> => {
    const { id, text, mention } = (input && typeof input === 'object' ? input : {}) as Record<string, unknown>
    if (typeof id !== 'string' || typeof text !== 'string' || !options.replier) return { ok: false, message: '没发成，重新点一次“回复”' }
    const item = feed.find((f) => f.id === id)
    if (!item) return { ok: false, message: '这条评论已经不在了（下播了，或者太早），没有发' }
    const replier = options.replier
    const { row, manualId, proposal, key } = item
    const last = manualId ? replier.statusOf(manualId) : undefined
    if (last && !last.final && !last.checking) return { ok: false, message: '这条正在发，等结果出来' }
    const started = replier.replyManually({ comment: row.text, user: row.user, text, mention: mention === true, ...(proposal ? { proposal } : {}) })
    if (!started.ok) return started
    item.manualId = started.actionId
    const seen = key !== undefined ? replyFirstSeen.get(key) : undefined
    if (seen) seen.skip = '运营已手动回复'
    // 摘要、列表和评论记录都改看手动回复的进展
    row.reply = {
      text: started.text,
      getStatus: () => {
        const s = replier.statusOf(started.actionId)
        // 发到一半被接管：可能已经按了回车，不能只写“已取消”
        return s && { ...s, label: s.label === CANCELLED_LABEL ? '发到一半被暂停，有没有发出去请到百应看一眼' : `${s.label}（运营手动）` }
      }
    }
    recompute()
    const result = await started.done
    recompute()
    return result
  }

  const safeIngest = (comment: PageComment): void => {
    try {
      ingest(comment)
    } catch (error) {
      report(error)
    }
  }

  const unsubscribe = options.onComment(safeIngest)
  const timer = tickMs > 0 ? setInterval(() => {
    try {
      recompute()
    } catch (error) {
      report(error)
    }
  }, tickMs) : undefined
  ;(timer as { unref?: () => void } | undefined)?.unref?.()

  return {
    getState: () => state,
    subscribe(listener) {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    getFeed: feedView,
    subscribeFeed(listener) {
      feedListeners.add(listener)
      return () => {
        feedListeners.delete(listener)
      }
    },
    replyManually,
    refresh: () => {
      try {
        recompute()
      } catch (error) {
        report(error)
      }
    },
    stop() {
      if (stopped) return
      try {
        unsubscribe()
        options.replier?.stop()
      } catch (error) {
        report(error)
      }
      if (timer) clearInterval(timer)
      stopped = true
      comments = []
      seenIds.clear()
      activity.length = 0
      feed = []
      replyFirstSeen.clear()
      hot.clear()
      llm.clear()
      state = emptyState(now())
      signature = ''
      listeners.clear()
      feedListeners.clear()
    }
  }
}
