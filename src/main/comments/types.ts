/**
 * 评论助手（F4，L 路）的类型。
 *
 * 这些类型将来要挪进 src/shared/comments.ts（归集成会话管）。现在主进程用这一份，
 * 提词屏用 src/renderer/prompter/comments/types.ts 里的同一份拷贝，两边由 contract.test.ts 互相核对。
 *
 * 硬性规则：评论只读。不发评论、不回复、不拉黑、不点页面上任何东西；只给主播 / 运营看建议。
 * 隐私：评论内容和用户昵称不写操作日志；每场的评论记录 CSV 在本机保存 90 天，沿用已有的备份设置。
 */

import type { CommentHistory } from '@shared/recap'

/** 兼容旧的评论回看接口和没有回复状态的旧场次。 */
export interface ReviewedComments extends CommentHistory {
  rows: (CommentHistory['rows'][number] & { user?: string; type?: string; status?: string; category?: string })[]
  classification?: 'running' | 'complete' | 'partial' | 'failed' | 'unconfigured'
}

/** 评论类别：尺码、发货、价格、优惠、售后、其他 */
export type CommentCategory = 'size' | 'shipping' | 'price' | 'discount' | 'afterSale' | 'other'

export const CATEGORY_LABELS: Record<CommentCategory, string> = {
  size: '尺码',
  shipping: '发货',
  price: '价格',
  discount: '优惠',
  afterSale: '售后',
  other: '其他'
}

/** 归类和标红的规则。都是可序列化的数据，可以放进配置里改 */
export interface CommentRules {
  /** 按顺序判断，先命中的类别算数（所以“运费险”要排在“运费”前面：售后在发货前） */
  categories: { category: Exclude<CommentCategory, 'other'>; keywords: string[] }[]
  /** 标红规则：命中任一个词或正则就标红，label 是给人看的原因 */
  flags: { label: string; words?: string[]; patterns?: string[] }[]
  /**
   * 建议回复的节流和门槛。
   * answerCooldownSec：同一条标准答案多少秒内只提一次（打开 @ 昵称时按“答案 + 昵称”算），默认 120；
   * userCooldownSec：同一个昵称多少秒内只提一次，默认 120；
   * requireQuestion：评论要像个问题才提，默认 true（测试时可以关）。为 false 时答案关键词可以写 "*"（任何评论都命中，优先级最低）；
   * ignoreNicknames：这些昵称（店铺自己的账号）的评论只记录，不提回复；
   * maxCommentAgeSec：评论从第一次读到算起超过这么多秒就不再提回复，默认 60。
   * 都是可选的，没写的用默认值。
   */
  reply?: { answerCooldownSec?: number; userCooldownSec?: number; requireQuestion?: boolean; ignoreNicknames?: string[]; maxCommentAgeSec?: number }
}

/**
 * 运营配置的标准答案。
 * 命中方式：keywords 里任一个词出现在评论里；没写 keywords 的，按 category 命中整个类别。
 * cartIndex 写了就只用于问这个号的评论（“3 号多少钱”）。
 */
export interface StandardAnswer {
  id: string
  answer: string
  category?: CommentCategory
  keywords?: string[]
  cartIndex?: number
  /** 默认 true */
  enabled?: boolean
}

export type ReplySource = 'standard' | 'llm'

export interface SuggestedReply {
  text: string
  source: ReplySource
  /** source 为 standard 时是标准答案的 id */
  answerId?: string
  /** 大模型生成的一律为 true：要人看过再说 */
  needsReview: boolean
}

export interface HotQuestion {
  /** 分组键：类别 + 链接号（+ 命中的标准答案），同一个键算“同一类问题” */
  key: string
  category: CommentCategory
  categoryLabel: string
  cartIndex?: number
  /** 最近一条观众原话 */
  sample: string
  /** 最近一段时间里问过的不同观众人数（同一个人刷屏只算一次） */
  askers: number
  hotSince: number
  lastAskedAt: number
  reply?: SuggestedReply
}

export interface FlaggedComment {
  id: string
  at: number
  user: string
  text: string
  /** 命中的标红原因，例如“敏感词：骗子” */
  reasons: string[]
}

/** 本场评论记录文件（CSV）。控制台以后可以加“打开文件夹”按钮 */
export interface CommentRecordInfo {
  /** 文件的完整路径 */
  path: string
  /** 已经写进文件的条数 */
  count: number
  /** 现在写不进去（文件被 Excel 占用、磁盘满），评论攒在内存里等重试 */
  failing: boolean
}

/** 评论助手对外的全部状态。提词屏只读这一份 */
export interface CommentAssistantState {
  updatedAt: number
  /** 高频问题，按人数从多到少 */
  hot: HotQuestion[]
  /** 最近的标红评论，新的在前 */
  flagged: FlaggedComment[]
  /** 内存里还留着的评论条数（只是个数） */
  recentCount: number
  /** 本场最近五条观众评论，只带采集时间和处理结果。 */
  activity?: { at: number; status: string }[]
  /** 大模型有没有配置；没配置时没命中标准答案的问题就没有建议回复 */
  suggesterConfigured: boolean
  /** 本场评论记录；没开播、没接记录功能时为 null */
  record: CommentRecordInfo | null
  /** 模型起草回复：没在用 / 接口没配（运营要去填地址、模型名、密钥）/ 可以用 */
  replyModel: 'unused' | 'notConfigured' | 'ready'
}

/** 交给大模型的请求：只有问题原话，不带昵称 */
export interface ReplySuggestRequest {
  category: CommentCategory
  categoryLabel: string
  cartIndex?: number
  /** 同一类问题最近的几条原话 */
  questions: string[]
}

/** 大模型生成建议回复的接口。返回 null 表示不给建议 */
export interface ReplySuggester {
  readonly configured: boolean
  suggest(request: ReplySuggestRequest): Promise<string | null>
}
