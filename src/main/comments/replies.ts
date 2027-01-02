/**
 * 建议回复（CLAUDE.md 第 9 条）：评论匹配到标准答案时，向引擎提一个 replyComment 请求。
 * 运营在控制台确认后，才由执行器（D 路）把文字发到评论区；确认、限频、单场上限、日志都在引擎（A 路）。
 * 这里只负责“提不提”，并且宁可不提，不要答非所问。
 *
 * 只有同时满足下面全部条件才提（匹配门槛）：
 * 1. 配置里 commentReply.enabled 为真；正在直播（liveStartedAt 有值）；引擎没有暂停。
 * 2. 评论像个问题：有问号，或有“吗、嘛、什么、怎么、多少、几、哪、有没有、能不能、可不可以、是不是、啥、咋、呢”之类的问法。
 * 3. 评论不长（不超过 40 个字）、没有被标红。
 * 4. 某条启用的标准答案写了关键词，并且关键词出现在评论里。只按类别（没写关键词）的答案永远不提，只在提词屏显示。
 * 5. 答案写了类别的，评论归到的类别必须相同（评论归不了类时，以关键词为准）。
 * 6. 链接号：答案写了号的，评论里必须是同一个号；评论里提了号（或者提了但认不准是几号）、答案没写号的，不提（问的是具体商品，通用答案可能答非所问）。
 * 7. 只有一条答案命中；两条不同的答案同样命中，说明拿不准，不提。
 * 8. 答案原文 1–50 字，不含链接、联系方式。
 * 9. 评论里没有 @（别人 @ 了我们、或者“@某人 好的”这种，都不回，免得来回触发）。
 * 10. 节流：同时最多 1 条在等确认 / 倒数 / 发送中的回复请求；同一条标准答案 answerCooldownSec 秒内只提一次（默认 120 秒），
 *     打开 @ 昵称时改成“同一条答案 + 同一个昵称”；另外同一个昵称 userCooldownSec 秒内只提一次（默认 120 秒）。
 * 11. 打开 @ 昵称（commentReply.mentionAuthor）时：昵称清理后（去换行、首尾空白、连续空白并成一个、去掉 @）不能为空、
 *     不超过 20 个字（不截断，免得 @ 错人）。“@昵称 答案”整段超过 50 字时只发正文。
 *     昵称里有一长串数字的（默认昵称“用户+13 位数字”这类）不带 @，直接发正文（RD-0104）：2026-12-29 有一条这样的
 *     回复框清空了、评论区没有，用户确认没发出去；推测是平台把长数字当成引流拦下了，没有证据。
 *
 * 12. 只回“引擎在运行时新到的评论”：软件启动（评论助手建好）时页面上已经有的那一批、暂停期间 / 没开播时到的评论，
 *     只记录不提，之后页面再报一遍也不补提；评论从第一次读到算起超过 reply.maxCommentAgeSec（默认 60 秒）也不再提。
 *     这些判断按“昵称 + 内容”记第一次读到的时间（页面重新加载或换规则时会用新的 id 再报一遍旧评论）。见 assistant.ts。
 *
 * 规则里 reply.requireQuestion 设成 false 可以去掉第 2 条（测试用，默认 true）。这时答案的关键词可以写 "*"，表示任何评论都命中：
 * "*" 优先级最低（有别的答案按关键词命中就用别的），也不算进第 7 条的冲突，也不看第 6 条里“评论问了具体的号”那半句；
 * requireQuestion 为 true 时 "*" 不命中任何东西。
 * 同一条评论（昵称 + 内容）只提一次，不管结果是发了、取消、过期还是被拦（见 assistant.ts）。
 * 规则里 reply.ignoreNicknames 列出的昵称（店铺自己的账号）发的评论只记录，不提回复；两边都按 @ 昵称的方式清理后比对。
 *
 * 软件自己发出去的回复，读回来时不能再触发：评论文字（去掉开头的 @昵称 后）和标准答案原文、或最近 10 分钟提过的回复原文一样，
 * 或者页面认出是账号自己的评论（PageComment 上的 self），就当作自己的回复，不匹配、不进高频统计。
 *
 * 运营在控制台手动回复一条（replyManually，RD-0026）：上面这些条件都不看，运营点“发送”就是确认；
 * 同一位观众的冷却也从这时算起，这条评论原来的卡片、正在起草的都作废。发出去的文字只认一次回显：手动回的话常常很短，
 * 像上面那样记 10 分钟，观众说一样的话就漏了。
 *
 * 隐私：reason 和 summary 会进操作日志，都不带昵称；只有要发出去的 replyText 里有“@昵称”。
 */
import { composeReply, type ManualReplyResult } from '@shared/consoleComments'
import type { Engine } from '@shared/engine'
import type { ReplySnapshot } from '@shared/replyBook'
import type { ActionRecord, ActionRequest, ActionStatus, EngineState, Product, SessionConfig } from '@shared/types'
import { buildModelInput, type ContextProduct } from './knowledge'
import { createClassifier, type ClassifyBatch } from './classification'
import { createLimitedModel, createOpenAiCompatibleModel, MAX_PLATFORM_REPLY_CHARS, type LimitedModel, type LimitedModelOptions, type ModelApi, type ReplyModelInput } from './model'
import { normalizeText } from './rules'
import { noReplyStatus } from './model'
import { productsFor } from './sessionProducts'
import { bookReply, replyTarget } from './replyBook'
import type { CommentCategory, StandardAnswer } from './types'

export type CommentReplyConfig = NonNullable<SessionConfig['commentReply']>

/** 评论助手用到的引擎接口 */
export interface ReplyEnginePort {
  getState(): Pick<EngineState, 'mode' | 'liveStartedAt' | 'pending' | 'recent' | 'currentExplain' | 'cart'>
  submit: Engine['submit']
  subscribe?(listener: (state: EngineState) => void): () => void
  replyByOperator?: Engine['replyByOperator']
}

export interface ReplyCandidate {
  text: string
  /** 这条评论第一次读到的时间；页面重新上报的旧评论用最早那次 */
  firstSeenAt?: number
  /** 页面读到的昵称（原样）。打开 @ 昵称时要用 */
  user?: string
  category: CommentCategory
  cartIndex?: number
  /** 评论提到了某个号，但认不准是几号 */
  cartUnsure?: boolean
  flagged: boolean
  /** 只传固定原因，不传昵称、评论或模型原文。 */
  onSkip?: (reason: string) => void
}

function skip(candidate: ReplyCandidate, reason: string): null {
  candidate.onSkip?.(reason)
  return null
}

export interface ReplyProposal {
  /** 标准答案的路子：引擎里的动作 id；模型起草的提交前为空 */
  readonly actionId: string
  /** 标准答案的 id；模型起草的为空 */
  answerId: string
  /** 要发的全文；模型起草的提交前为空 */
  readonly replyText: string
  /** 是模型起草的 */
  byModel: boolean
  /** 要发的全文（带 @昵称）；模型还没起草完或决定不回时为空 */
  text(): string
  /** 当前进展：模型起草中 / 模型判断不回 / 等运营确认 / 已发送…… */
  status(): ReplyStatus | undefined
  /** 运营自己回了：还在起草的不再提交 */
  drop(): void
}

export interface ManualReply {
  /** 观众的原话和昵称 */
  comment: string
  user: string
  text: string
  mention: boolean
  /** 软件为同一条评论提过的回复 */
  proposal?: ReplyProposal
}
export type ManualReplyStart = { ok: false; message: string } | { ok: true; actionId: string; text: string; done: Promise<ManualReplyResult> }

/** 节流和门槛参数（来自 CommentRules.reply）。只给一个数字时等于 answerCooldownMs */
export interface ReplyThrottle {
  answerCooldownMs: number
  /** 默认等于 answerCooldownMs */
  userCooldownMs?: number
  /** 默认 true */
  requireQuestion?: boolean
  /** 这些昵称的评论不提回复 */
  ignoreNicknames?: readonly string[]
  /** 评论从第一次读到算起，超过这么久就不再提回复。默认 60 秒 */
  maxCommentAgeMs?: number
}

export type ReplyModelStatus = 'unused' | 'notConfigured' | 'ready'

export interface ReplyStatus {
  label: string
  /** 已经有结果（发了、作废了、被拦了），评论记录可以写这一行了 */
  final: boolean
  /** 按过回车，正在接着看有没有出现：结果还会变，但不挡别的回复 */
  checking?: true
  /** 没发成的原因，原样；可能带页面上的文字，只给控制台看，不进摘要和评论记录 */
  why?: string
}

export interface SharedSuggestion {
  answer: StandardAnswer
  stillValid: () => boolean
}

export interface ReplyProposer {
  /** 是不是软件自己发出去的回复 */
  isOwn(text: string, answers: readonly StandardAnswer[]): boolean
  hotAnswer?(text: string): SharedSuggestion | undefined
  /** 现在能不能提回复：功能打开、正在直播、引擎在运行。评论第一次读到时不能提的，以后也不补提 */
  inactiveReason(): string | undefined
  /** 考虑要不要为这条评论提建议回复；提了返回提案 */
  consider(candidate: ReplyCandidate, answers: readonly StandardAnswer[], throttle: ReplyThrottle | number): ReplyProposal | null
  statusOf(actionId: string): ReplyStatus | undefined
  /** 运营手动回复一条。发不了时说明原因，什么都不动；收下了，done 等到回读完才有结果 */
  replyManually(reply: ManualReply): ManualReplyStart
  /** 模型的路子：没在用（回复没开或 source 不是 model）/ 接口没配 / 可以用 */
  modelStatus(): ReplyModelStatus
  /** 限流后的回复模型（给提词屏的建议回复共用）；没有时为 undefined */
  readonly model: LimitedModel | undefined
  /** 下播归类沿用当前的评论回复模型，不经过发言流程。 */
  classifier?(): ClassifyBatch | undefined
  stop(): void
}

export const DEFAULT_REPLY_COOLDOWN_SEC = 120
/** 交给模型的评论最长多少字 */
const MAX_MODEL_COMMENT_CHARS = 100
/** 模型起草的回复里不许出现的极限词（广告法） */
export const BANNED_REPLY_WORDS = [
  '最好', '最佳', '最优', '最强', '最低价', '最便宜', '最高级', '全网最', '史上', '第一', '唯一', '顶级', '顶尖', '极品',
  '国家级', '世界级', '绝对', '100%', '百分百', '百分之百', '万能', '根治', '永久', '独家', '首选', '王牌', '冠军'
]
export const DEFAULT_MAX_COMMENT_AGE_SEC = 60
export const MAX_MENTION_NAME_CHARS = 20
/** 拼上 @昵称 后留给正文的最小合理预算；低于此值时本条自动省略 @昵称 */
const MIN_MENTION_BODY_CHARS = 15
const MAX_REPLY_CHARS = 100
/** 关键词写 "*"：任何评论都命中（只在 requireQuestion 为 false 时认） */
export const WILDCARD = '*'
const MAX_QUESTION_CHARS = 40
/** 讲解中的那一行滚出屏幕、核对不到超过这么久，就不再当它是“正在讲解”：宁可不回，不拿别的商品的资料去答 */
export const STALE_EXPLAIN_MS = 3 * 60_000
const OWN_TEXT_MEMORY_MS = 10 * 60 * 1000
/** 手动回复出了结果、还没读到回显时，再等这么久 */
const MANUAL_ECHO_MS = 30_000

const QUESTION_PATTERN = /[?？]|吗|嘛|什么|怎么|多少|几|哪|有没有|能不能|可不可以|是不是|啥|咋|呢/
const CONTACT_PATTERN = /https?:|www\.|\.com|微信|vx|wx|qq|1[3-9]\d{9}/i

/** 评论列表里手动回复被叫停时要换一句说法，见 assistant.ts */
export const CANCELLED_LABEL = '已取消'

const STATUS_LABELS: Record<ActionStatus, string> = {
  hinted: '已提示',
  pendingConfirm: '等运营确认',
  countdown: '倒数中',
  executing: '发送中',
  succeeded: '已发送',
  failed: '发送失败',
  cancelled: CANCELLED_LABEL,
  expired: '没人确认，已作废',
  blocked: '被拦下'
}
const OPEN_STATUSES = new Set<ActionStatus>(['pendingConfirm', 'countdown', 'executing'])

export function looksLikeQuestion(text: string): boolean {
  return QUESTION_PATTERN.test(text)
}

/** 答案原文能不能直接发出去 */
export function isSendableAnswer(answer: string): boolean {
  const t = answer.trim()
  return t.length >= 1 && t.length <= 100 && !CONTACT_PATTERN.test(t)
}

/** @ 用的昵称：去换行、首尾空白、连续空白并成一个、去掉 @。不能用（空、太长）返回 undefined */
function cleanName(raw: string): string {
  return raw.replace(/[@＠]/g, '').replace(/\s+/g, ' ').trim()
}

export function mentionName(raw: string | undefined): string | undefined {
  if (typeof raw !== 'string') return undefined
  const name = cleanName(raw)
  // 按字（码点）数，和引擎的 100 字上限算法一致
  if (name === '' || [...name].length > MAX_MENTION_NAME_CHARS) return undefined
  return name
}

/** 昵称里有一长串数字：默认昵称“用户+一串数字”，或者连着 7 位以上数字。@ 了可能发不出去 */
export function riskyMention(name: string): boolean {
  return /^用户[0-9０-９]{5,}|[0-9０-９]{7,}/.test(name)
}

/** 去掉开头的“@昵称 ”（可能有好几个），用来认软件自己发的回复 */
function stripLeadingMentions(text: string): string {
  return text.replace(/^(\s*[@＠][^\s@＠]+(\s+|$))+/, '').trim()
}

/** 按匹配门槛找唯一的一条答案；拿不准返回 undefined */
export function matchReplyAnswer(candidate: ReplyCandidate, answers: readonly StandardAnswer[], requireQuestion = true): StandardAnswer | undefined {
  const text = candidate.text.trim()
  const reject = (reason: string): undefined => {
    candidate.onSkip?.(reason)
    return undefined
  }
  if (candidate.flagged) return reject('评论触发安全规则')
  if (text.length > MAX_QUESTION_CHARS) return reject('评论过长')
  if (/[@＠]/.test(text)) return reject('评论含 @，不自动回复')
  if (requireQuestion && !looksLikeQuestion(text)) return reject('未识别为问题')
  const norm = normalizeText(text)
  const basic = (a: StandardAnswer): boolean =>
    a.enabled !== false && isSendableAnswer(a.answer) && (a.category === undefined || candidate.category === 'other' || a.category === candidate.category)
  const fits = (a: StandardAnswer): boolean =>
    basic(a) && (a.cartIndex !== undefined ? a.cartIndex === candidate.cartIndex : candidate.cartIndex === undefined && !candidate.cartUnsure)
  // 测试模式的 "*" 答案不看“评论问了具体的号、答案没写号”这一条（答案自己写了号的仍要对上）
  const fitsWildcard = (a: StandardAnswer): boolean => basic(a) && (a.cartIndex === undefined || a.cartIndex === candidate.cartIndex)
  const hits: StandardAnswer[] = []
  const wildcards: StandardAnswer[] = []
  for (const a of answers) {
    const keywords = (a.keywords ?? []).map(normalizeText).filter(Boolean)
    if (fits(a) && keywords.some((k) => k !== WILDCARD && norm.includes(k))) hits.push(a)
    // "*" 只在不要求像问题时才认
    else if (!requireQuestion && keywords.includes(WILDCARD) && fitsWildcard(a)) wildcards.push(a)
  }
  // 按关键词命中的优先；“*”只在没有别的命中时才用，也不算冲突
  const pool = hits.length > 0 ? hits : wildcards
  // 同一段答案写了两条也不算冲突
  const distinct = new Set(pool.map((a) => normalizeText(a.answer)))
  if (distinct.size !== 1) return reject(distinct.size ? '命中多条不同答案' : '未命中可用的标准答案')
  return pool[0]
}

/**
 * 模型起草的回复能不能用：1–100 字、不含链接 / 联系方式 / 一长串数字、不含 @ 和极限词、不含知识库里“不能说”的词。
 * 能用返回整理过的文字（换行并成空格、去掉首尾引号），不能用返回 undefined。
 */
export function validateModelReply(raw: string | undefined, avoid: readonly string[] = []): string | undefined {
  if (typeof raw !== 'string') return undefined
  const text = raw
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^["“'‘]+|["”'’]+$/g, '')
    .trim()
  const chars = [...text].length
  if (chars < 1 || chars > MAX_REPLY_CHARS) return undefined
  if (CONTACT_PATTERN.test(text) || /[@＠<>]/.test(text) || /\d{7,}/.test(text.replace(/[\s-]/g, ''))) return undefined
  // “X 号链接”是允许的说法，所以这里不拦“链接”两个字（网址由上面的规则拦）
  if (/v信|威信|薇信|加v|私信|主页|扣扣|q群|电话|手机号/i.test(text)) return undefined
  const lower = text.toLowerCase()
  if (BANNED_REPLY_WORDS.some((w) => lower.includes(w.toLowerCase()))) return undefined
  // 知识库里“不能说”的词原样出现了也拦
  const norm = normalizeText(text)
  if (avoid.some((w) => w.trim().length >= 2 && norm.includes(normalizeText(w)))) return undefined
  return text
}

/** 昵称在不在忽略名单里（两边都按 @ 昵称的方式清理） */
export function isIgnoredNickname(user: string | undefined, ignore: readonly string[] | undefined): boolean {
  if (!ignore || ignore.length === 0 || typeof user !== 'string') return false
  const name = cleanName(user)
  if (name === '') return false
  return ignore.some((n) => typeof n === 'string' && cleanName(n) === name)
}

function clip(text: string, max: number): string {
  const t = text.trim().replace(/\s+/g, ' ')
  return t.length > max ? `${t.slice(0, max)}…` : t
}

export interface ReplyContext {
  /** 知识库（SessionConfig.comments.knowledge.text） */
  knowledge?: string
  /** 本场商品：页面上读到的列表，挂好产品信息（sessionProducts.ts） */
  products?: readonly (ContextProduct & { unverified?: true; pageId?: string })[]
  /** 共享库用原始手动表认别名和禁说词，商品换号后仍按页面商品 ID 核对 */
  manualProducts?: readonly Product[]
  /** 本场的商品列表读全了（没读全时没见过的号也可能是真链接） */
  productsComplete?: boolean
}

export function createReplyProposer(options: {
  engine: ReplyEnginePort
  getConfig: () => SessionConfig['commentReply'] | undefined
  /** source 为 'model' 时用：包好限流和超时的回复模型（createLimitedModel）。和 getModelApi 二选一 */
  model?: LimitedModel
  /**
   * 运营填的模型接口（OpenAI 兼容）：每次请求前取一次；返回 undefined = 没配，一个请求都不发。
   * 给了它（且没给 model）时，这里自己建一个限流后的客户端，可以从 proposer.model 拿去给提词屏的建议回复共用
   */
  getModelApi?: () => ModelApi | undefined
  /** 自己建客户端时的限流参数和告警 */
  modelLimits?: LimitedModelOptions
  /** 给模型的资料：知识库、本场商品表 */
  getContext?: () => ReplyContext | undefined
  /** 只返回已启用的共享库。没有时沿用本机资料。 */
  getReplyBook?: () => ReplySnapshot | undefined
  /** 百应页面这会儿为什么不能操作（在前面显示着、还在加载……）；能操作返回 undefined。手动回复发之前先问 */
  whyNotAct?: () => string | undefined
  now?: () => number
}): ReplyProposer {
  const { engine } = options
  const now = options.now ?? Date.now
  const model: LimitedModel | undefined =
    options.model ?? (options.getModelApi ? createLimitedModel(createOpenAiCompatibleModel({ getApi: options.getModelApi }), options.modelLimits) : undefined)
  const lastByAnswer = new Map<string, number>()
  const lastByUser = new Map<string, number>()
  const statuses = new Map<string, ReplyStatus>()
  // 引擎 detail 可能含评论、回复或页面原文，只有已知原因可进摘要和回看。
  function trackRecord(record: ActionRecord): void {
    const { id, status, detail = '' } = record
    let label = STATUS_LABELS[status]
    if (status === 'blocked') {
      if (detail.includes('单场上限')) label = '达到单场回复上限'
      else if (detail.includes('两次回复至少间隔')) label = '未到发送间隔'
      else if (detail.includes('同一段文字')) label = '重复回复已拦截'
      else if (detail.includes('手动操作')) label = '人工操作优先'
      else if (detail.includes('已停用')) label = '连续失败，回复已停用'
      else if (detail.includes('已暂停')) label = '已暂停'
      else if (detail.includes('没有打开')) label = '评论回复未开启'
      else if (detail.startsWith('回复资料')) label = '回复资料已变或无法核对'
      else label = '被拦下，原因待查'
    } else if (status === 'failed' && detail.startsWith('没发出去：')) {
      label = detail.includes('平台提示：') ? '没发出去，平台弹了提示' : '没发出去，原因不知道'
    } else if (status === 'failed' && record.checking) {
      label = '发送后未能确认，还在接着看'
    } else if (status === 'failed' && /不确定|没有确认|回读|没看到这条回复/.test(detail)) {
      label = '发送后未能确认'
    }
    statuses.set(id, {
      label,
      final: !OPEN_STATUSES.has(status) && !record.checking,
      ...(record.checking && { checking: true }),
      ...(status === 'failed' && detail && { why: detail })
    })
  }
  const sentTexts = new Map<string, number>()
  /** 手动回复的动作编号 → 发出去的全文。没出结果前一样的都算自己的（观众可能抢先说了同样的话），出了结果最多再认一条 */
  const echoes = new Map<string, { text: string; seen: boolean; until: number }>()
  let openId: string | undefined
  /** 手动回复在等的结果 */
  const waiting = new Map<string, (result: ManualReplyResult) => void>()
  const finish = (record: ActionRecord): void => {
    const done = waiting.get(record.id)
    if (!done || record.status === 'executing') return
    waiting.delete(record.id)
    const echo = echoes.get(record.id)
    if (echo?.seen) echoes.delete(record.id)
    else if (echo) echo.until = now() + MANUAL_ECHO_MS
    if (record.status === 'succeeded') return done({ ok: true })
    const why = record.detail ?? '没发成，再试一次'
    // 接管时停在哪一步不知道
    done({ ok: false, tried: true, message: record.status === 'cancelled' ? `${why}。有没有发出去，到百应评论区看一眼` : why })
  }

  const track = (records: readonly ActionRecord[]): void => {
    for (const r of records) {
      if (statuses.get(r.id)?.final === false) trackRecord(r)
      finish(r)
    }
  }
  const syncFrom = (state: Pick<EngineState, 'pending' | 'recent'>): void => {
    track(state.pending)
    track(state.recent)
  }
  // 接管后即便立刻恢复，也不能发送接管前仍在起草的回复。
  let generation = 0
  const unsubscribe = engine.subscribe?.((state) => {
    if (state.mode === 'paused' || state.liveStartedAt === undefined) generation++
    syncFrom(state)
  })

  const hasOpenRequest = (state: Pick<EngineState, 'pending'>): boolean => {
    if (state.pending.some((r) => r.kind === 'replyComment')) return true
    if (openId === undefined) return false
    const s = statuses.get(openId)
    if (s && !s.final && !s.checking) return true
    openId = undefined
    return false
  }

  function statusOf(actionId: string): ReplyStatus | undefined {
    return statuses.get(actionId)
  }

  function sourceFor(comment: string) {
    const snapshot = options.getReplyBook?.()
    if (!snapshot) return { stillValid: options.getReplyBook && (() => !options.getReplyBook?.()) }
    const target = replyTarget(comment, snapshot, options.getContext?.() ?? {}, engine.getState())
    if (!target) return null
    const { key } = target
    const stillValid = () => {
      try {
        const current = options.getReplyBook?.()
        return !!current && replyTarget(comment, current, options.getContext?.() ?? {}, engine.getState())?.key === key
      } catch {
        return false
      }
    }
    return { shared: bookReply(comment, snapshot, target), stillValid }
  }

  function sharedAnswer(candidate: ReplyCandidate, shared: ReturnType<typeof bookReply>, requireQuestion: boolean) {
    const question = { ...candidate, cartIndex: shared.cartIndex, cartUnsure: false }
    const answer = matchReplyAnswer(question, shared.answers, requireQuestion)
    if (answer && !validateModelReply(answer.answer, shared.built.avoid)) return skip(candidate, '标准答案没通过检查')
    return answer
  }

  /**
   * 模型起草：先过本地的关（评论不带 @、没标红、不太长；@ 昵称能用；同一个昵称的冷却），再异步问模型。
   * 模型回来后重新检查一遍（还在运行、没有别的待确认回复、评论没超时、昵称冷却），回复过本地校验才提给引擎。
   * 超时、出错、超了每分钟上限：不提、不重试。
   */
  function considerByModel(
    candidate: ReplyCandidate,
    answers: readonly StandardAnswer[],
    config: CommentReplyConfig,
    userCooldownMs: number,
    tooOld: () => boolean,
    { shared, stillValid }: NonNullable<ReturnType<typeof sourceFor>>
  ): ReplyProposal | null {
    if (!model?.configured) return skip(candidate, '回复模型未配置')
    const started = generation
    const live = engine.getState().liveStartedAt
    const comment = candidate.text.trim()
    if (candidate.flagged) return skip(candidate, '评论触发安全规则')
    if (comment === '' || [...comment].length > MAX_MODEL_COMMENT_CHARS) return skip(candidate, '评论长度不符合要求')
    if (/[@＠]/.test(comment)) return skip(candidate, '评论含 @，不自动回复')
    const name = mentionName(candidate.user)
    if (config.mentionAuthor === true && !name) return skip(candidate, '无法确认要提及的昵称')
    const mention = config.mentionAuthor === true && !riskyMention(name!)
    const prefix = mention ? `@${name} ` : ''
    const prefixLen = [...prefix].length
    const canMention = mention && MAX_PLATFORM_REPLY_CHARS - prefixLen >= MIN_MENTION_BODY_CHARS
    const bodyBudget = canMention ? MAX_PLATFORM_REPLY_CHARS - prefixLen : MAX_PLATFORM_REPLY_CHARS
    const userCooling = (): boolean => {
      const last = name !== undefined ? lastByUser.get(name) : undefined
      return last !== undefined && now() - last < userCooldownMs
    }
    if (userCooling()) return skip(candidate, '观众回复冷却中')

    let ctx: ReplyContext = {}
    if (!shared) {
      try {
        ctx = options.getContext?.() ?? {}
      } catch {
        ctx = {}
      }
    }
    const current = engine.getState().currentExplain
    const explain = current?.unverifiedSince !== undefined && now() - current.unverifiedSince > STALE_EXPLAIN_MS ? undefined : current
    // 按评论挑资料：只用评论文字，不带昵称、账号、店铺 ID；只把纯数字字数预算传给模型
    if (ctx.products) ctx = { ...ctx, products: productsFor(comment, ctx.products, explain?.cartIndex, ctx.productsComplete) }
    const built = shared?.built ?? buildModelInput(comment, answers, ctx, explain ? { cartIndex: explain.cartIndex, ...(explain.title ? { title: explain.title } : {}) } : undefined)
    const input: ReplyModelInput = bodyBudget < MAX_PLATFORM_REPLY_CHARS ? { ...built.input, maxChars: bodyBudget } : built.input
    if (shared && /[0-9０-９]{15,}/.test(JSON.stringify(input))) return skip(candidate, '资料含有长编号，不送模型')
    // 只有评论或讲解位置、没有任何可供起草的资料时，不让模型自行补全事实。
    // 只有标题、只有“不能说”也不算资料：页面上读到的商品都有标题，没挂上产品信息的也有。简表里除了标题只有价格
    const hasMaterial = !!input.knowledge.trim() || input.answers.length > 0 ||
      input.products.some((p) => !!p.facts?.length || p.price !== undefined || Object.entries(p.knowledge ?? {}).some(([key, v]) => key !== 'avoid' && !!v)) ||
      (!!input.productIndex && !!ctx.products?.some((p) => p.price !== undefined))
    if ((shared || config.level === 'auto') && !hasMaterial) return skip(candidate, '没有可用的回复资料')

    let text = ''
    let actionId = ''
    let dropped = false
    let local: ReplyStatus = { label: '模型起草中', final: false }
    const settle = (label: string): void => {
      local = { label, final: true }
    }
    const proposal: ReplyProposal = {
      get actionId() {
        return actionId
      },
      answerId: '',
      get replyText() {
        return text
      },
      byModel: true,
      text: () => text,
      status: () => (actionId ? statusOf(actionId) : local),
      drop: () => {
        dropped = true
      }
    }

    let failure = '模型没有回应，原因待查'
    void model
      .draft(input, (reason) => { failure = reason })
      .then((out) => {
        if (dropped) return settle('运营已手动回复')
        if (generation !== started || engine.getState().liveStartedAt !== live) return settle('接管或下播，已取消')
        if (!out) return settle(failure)
        if (out.invalid || typeof out.reply !== 'boolean') return settle('模型返回格式异常')
        if (!out.reply) return settle(noReplyStatus(out.why))
        if (stillValid && !stillValid()) return settle('回复资料已变，已取消')
        const body = validateModelReply(out.text, built.avoid)
        if (!body) return settle('模型起草的回复没通过检查')
        // 百应评论框硬上限 50 字：正文自身超限时拒发，不做截断以免丢失限制条件或尺码数字
        if ([...body].length > MAX_PLATFORM_REPLY_CHARS) return settle(`回复超过 ${MAX_PLATFORM_REPLY_CHARS} 字`)
        // 模型回来时重新检查：配置、运行状态、待确认的回复、评论有没有超时、昵称冷却
        const cfg = options.getConfig()
        const st = engine.getState()
        syncFrom(st)
        if (!cfg?.enabled || cfg.source !== 'model' || st.liveStartedAt === undefined || st.mode === 'paused') return settle('没有提出（已暂停或已关闭）')
        if (cfg.level === 'auto' && !hasMaterial) return settle('没有可用的回复资料')
        if (hasOpenRequest(st)) return settle('没有提出（已有待确认的回复）')
        if (tooOld()) return settle('没有提出（评论已过时）')
        if (userCooling()) return settle('没有提出（同一位观众刚回过）')
        const useMention = canMention && cfg.mentionAuthor === true
        const withMention = useMention ? `${prefix}${body}` : body
        // 模型偶发超出 bodyBudget 时，正文本身 <= 50 字则去掉 @昵称 直接发完整正文
        const full = [...withMention].length <= MAX_PLATFORM_REPLY_CHARS ? withMention : body
        const request: ActionRequest = {
          kind: 'replyComment',
          feature: 'F4',
          level: cfg.level === 'auto' ? 'auto' : 'confirm',
          // 不带昵称：reason 会进操作日志
          reason: { type: 'comment', text: comment, byModel: true },
          replyText: full,
          replyBody: body,
          // summary 也进日志：用不带 @ 的回复
          summary: `回复“${clip(comment, 20)}”：${clip(body, 20)}`
        }
        if (name !== undefined) lastByUser.set(name, now())
        sentTexts.set(normalizeText(full), now())
        sentTexts.set(normalizeText(body), now())
        text = full
        const record = engine.submit(request, stillValid)
        trackRecord(record)
        actionId = record.id
        if (OPEN_STATUSES.has(record.status)) openId = record.id
      })
      .catch(() => settle('模型起草出错'))
    return proposal
  }

  return {
    classifier: () => process.env['WZK_MOCK'] === '1' ? undefined : createClassifier(options.getModelApi?.()),
    hotAnswer(text) {
      if (!options.getReplyBook || text.length > MAX_QUESTION_CHARS || /[@＠]/.test(text)) return
      const source = sourceFor(text)
      if (!source?.shared) return
      const { shared, stillValid } = source
      const answer = sharedAnswer({ text, category: 'other', flagged: false }, shared, false)
      if (answer) return { answer, stillValid }
    },
    isOwn(text, answers) {
      const norm = normalizeText(text)
      if (norm === '') return false
      const bare = normalizeText(stripLeadingMentions(text))
      const t = now()
      for (const [sent, at] of sentTexts) {
        if (t - at > OWN_TEXT_MEMORY_MS) sentTexts.delete(sent)
        else if (sent === norm || sent === bare) return true
      }
      for (const [id, echo] of echoes) {
        if (t > echo.until) echoes.delete(id)
        else if (echo.text === norm) {
          if (echo.until === Infinity) echo.seen = true
          else echoes.delete(id)
          return true
        }
      }
      return bare !== '' && answers.some((a) => a.enabled !== false && normalizeText(a.answer) === bare)
    },

    inactiveReason() {
      const state = engine.getState()
      if (state.liveStartedAt === undefined) return '未开播'
      if (state.mode === 'paused') return '已暂停'
      if (!options.getConfig()?.enabled) return '评论回复未开启'
      return undefined
    },

    consider(candidate, answers, throttleIn) {
      const throttle: ReplyThrottle = typeof throttleIn === 'number' ? { answerCooldownMs: throttleIn } : throttleIn
      const userCooldownMs = throttle.userCooldownMs ?? throttle.answerCooldownMs
      const config = options.getConfig()
      if (!config?.enabled) return skip(candidate, '评论回复未开启')
      const state = engine.getState()
      if (state.liveStartedAt === undefined) return skip(candidate, '未开播')
      if (state.mode === 'paused') return skip(candidate, '已暂停')
      syncFrom(state)
      if (hasOpenRequest(state)) return skip(candidate, '上一条回复仍在处理')
      if (isIgnoredNickname(candidate.user, throttle.ignoreNicknames)) return skip(candidate, '已设置忽略该观众')
      // 时间保险：读到太久的评论不提（排着没提的也算了，不补提）
      const maxAge = throttle.maxCommentAgeMs ?? DEFAULT_MAX_COMMENT_AGE_SEC * 1000
      const tooOld = (): boolean => candidate.firstSeenAt !== undefined && now() - candidate.firstSeenAt > maxAge
      if (tooOld()) return skip(candidate, '评论已过时')
      const source = sourceFor(candidate.text.trim())
      if (!source) return skip(candidate, '无法核对评论所问的商品')
      if (config.source === 'model') return considerByModel(candidate, answers, config, userCooldownMs, tooOld, source)
      const { shared, stillValid } = source
      const requireQuestion = throttle.requireQuestion !== false
      const answer = shared ? sharedAnswer(candidate, shared, requireQuestion) : matchReplyAnswer(candidate, answers, requireQuestion)
      if (!answer) return null
      const name = mentionName(candidate.user)
      // 打开 @ 时读不到能用的昵称就不提；同一个昵称的节流在 @ 开不开时都算
      if (config.mentionAuthor === true && !name) return skip(candidate, '无法确认要提及的昵称')
      const mention = config.mentionAuthor === true && !riskyMention(name!)
      const t = now()
      const answerKey = mention ? `${answer.id}\u0000${name}` : answer.id
      const last = lastByAnswer.get(answerKey)
      if (last !== undefined && t - last < throttle.answerCooldownMs) return skip(candidate, '标准答案冷却中')
      const lastUser = name !== undefined ? lastByUser.get(name) : undefined
      if (lastUser !== undefined && t - lastUser < userCooldownMs) return skip(candidate, '观众回复冷却中')

      const answerText = answer.answer.trim()
      if ([...answerText].length > MAX_PLATFORM_REPLY_CHARS) return skip(candidate, `回复超过 ${MAX_PLATFORM_REPLY_CHARS} 字`)
      const withMention = mention ? `@${name} ${answerText}` : answerText
      const replyText = [...withMention].length <= MAX_PLATFORM_REPLY_CHARS ? withMention : answerText
      const request: ActionRequest = {
        kind: 'replyComment',
        feature: 'F4',
        level: config.level === 'auto' ? 'auto' : 'confirm',
        // 不带昵称：reason 会进操作日志
        reason: { type: 'comment', text: candidate.text.trim(), answerId: answer.id },
        replyText,
        replyBody: answerText,
        // summary 也进日志：用答案原文，不带“@昵称”
        summary: `回复“${clip(candidate.text, 20)}”：${clip(answerText, 20)}`
      }
      lastByAnswer.set(answerKey, t)
      if (name !== undefined) lastByUser.set(name, t)
      sentTexts.set(normalizeText(replyText), t)
      if (shared) sentTexts.set(normalizeText(answerText), t)
      const record = engine.submit(request, stillValid)
      trackRecord(record)
      if (OPEN_STATUSES.has(record.status)) openId = record.id
      const actionId = record.id
      return { actionId, answerId: answer.id, replyText, byModel: false, text: () => replyText, status: () => statusOf(actionId), drop: () => undefined }
    },

    replyManually({ comment, user, text, mention, proposal }) {
      const no = (message: string): ManualReplyStart => ({ ok: false, message })
      const name = mentionName(user)
      if (mention && !name) return no('这位观众的昵称 @ 不了，去掉“带 @昵称”再发')
      const { body, full, length } = composeReply(text, mention ? name : undefined)
      if (!body) return no('还没写内容')
      if (length > MAX_PLATFORM_REPLY_CHARS) return no(`一共 ${length} 个字，百应最多 ${MAX_PLATFORM_REPLY_CHARS} 个字`)
      if (!engine.replyByOperator) return no('这个版本还不能手动回复')
      const state = engine.getState()
      // 暂停、没开播、只读由引擎说
      const why = state.mode === 'running' && state.liveStartedAt !== undefined ? options.whyNotAct?.() : undefined
      if (why) return no(why)
      const accepted = engine.replyByOperator({
        comment,
        replyText: full,
        replyBody: body,
        summary: `运营手动回复“${clip(comment, 20)}”：${clip(body, 20)}`,
        ...(proposal?.actionId ? { replaces: proposal.actionId } : {})
      })
      if (!accepted.ok) return accepted
      proposal?.drop()
      const t = now()
      if (name !== undefined) lastByUser.set(name, t)
      const actionId = accepted.id
      echoes.set(actionId, { text: normalizeText(full), seen: false, until: Infinity })
      statuses.set(actionId, { label: STATUS_LABELS.executing, final: false })
      const done = new Promise<ManualReplyResult>((resolve) => waiting.set(actionId, resolve))
      // 没有要等的步骤时，这会儿可能已经有结果了
      syncFrom(engine.getState())
      return { ok: true, actionId, text: full, done }
    },

    statusOf,
    model,
    modelStatus() {
      const config = options.getConfig()
      if (!config?.enabled || config.source !== 'model') return 'unused'
      return model?.configured ? 'ready' : 'notConfigured'
    },

    stop() {
      generation++
      for (const done of waiting.values()) done({ ok: false, message: '软件正在退出' })
      waiting.clear()
      try {
        model?.abortAll()
        unsubscribe?.()
      } catch {
        // 引擎已经没了
      }
    }
  }
}
