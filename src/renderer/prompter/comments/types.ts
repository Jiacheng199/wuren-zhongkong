/**
 * 评论助手状态的类型（提词屏这边的拷贝）。
 * 原件在 src/main/comments/types.ts，两边由 src/main/comments/contract.test.ts 核对。
 * 集成会话把它挪进 src/shared/comments.ts 后，这个文件改成从 @shared 重新导出即可。
 */

export type CommentCategory = 'size' | 'shipping' | 'price' | 'discount' | 'afterSale' | 'other'

export interface SuggestedReply {
  text: string
  source: 'standard' | 'llm'
  answerId?: string
  needsReview: boolean
}

export interface HotQuestion {
  key: string
  category: CommentCategory
  categoryLabel: string
  cartIndex?: number
  sample: string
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

export interface CommentAssistantState {
  updatedAt: number
  hot: HotQuestion[]
  flagged: FlaggedComment[]
  recentCount: number
  suggesterConfigured: boolean
  record: CommentRecordInfo | null
  /** 模型起草回复：没在用 / 接口没配（运营要去填地址、模型名、密钥）/ 可以用 */
  replyModel: 'unused' | 'notConfigured' | 'ready'
}

/** 提词屏要的 window.wzk 方法（集成会话加进 WzkApi） */
export interface CommentsApi {
  getComments(): Promise<CommentAssistantState>
  onComments(listener: (state: CommentAssistantState) => void): () => void
}
