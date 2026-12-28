/**
 * 测试验收（RD-0061）：在主窗口「反馈」面板查看对应 RD、提交实际测试结果并经配对 Mac 后台安全同步飞书。
 *
 * 安全与隐私约束：
 * - Windows 端绝不存放飞书账号或写表凭据；
 * - 下发清单只含公开研发字段，不含内部路径、日志、人员 open_id 或群消息链接；
 * - 上行失败日志和截图复用现有反馈脱敏链路，默认不带口令原话。
 */
import type { FeedbackRecord, FeedbackSectionId } from './feedback'

export type AcceptanceOutcome = 'passed' | 'failed' | 'retest'

export type AcceptanceSyncStatus = 'synced' | 'pending' | 'failed' | 'localOnly'

export const ACCEPTANCE_NOTE_MAX = 1000

export const ACCEPTANCE_OUTCOME_LABELS: Record<AcceptanceOutcome, string> = {
  passed: '测试通过',
  failed: '测试失败',
  retest: '待复测'
}

export const RD_ID_PATTERN = /^RD-\d{4,6}$/

export function isValidRdId(value: unknown): value is string {
  return typeof value === 'string' && RD_ID_PATTERN.test(value.trim())
}

export function isValidAcceptanceOutcome(value: unknown): value is AcceptanceOutcome {
  return value === 'passed' || value === 'failed' || value === 'retest'
}

/** 不用再单独测的原因：old 发布早、之后又出了好几版；unreleased 一直没关联发布版本 */
export type AcceptanceStale = 'old' | 'unreleased'

/** 从 Mac 管理后台下发的脱敏 RD 验收条目 */
export interface AcceptanceRdItem {
  rdId: string
  title: string
  type: string
  priority?: string
  /** 飞书当前研发状态，如“待验证”“已完成” */
  status: string
  /** 该 RD 关联的发布版本列表，如 ["0.1.125", "0.1.126"] */
  releaseVersions: string[]
  /** 简明验收标准 */
  acceptanceCriteria: string
  /** 飞书中最近一条验收/实际测试摘要（脱敏） */
  latestResult?: {
    summary: string
    updatedAt: string
  }
  /** Mac 后台判定的“老验收”，软件里收进折叠组；飞书状态不变。旧版后台不带 */
  stale?: AcceptanceStale
  updatedAt: string
}

/** Mac 后台与客户端同步的验收清单快照 */
export interface AcceptanceCatalog {
  rev: string
  syncedAt: number
  items: AcceptanceRdItem[]
}

/** 运营在客户端提交的一条实际测试结果（本机保留 90 天，支持离线排队重发） */
export interface AcceptanceTestResult {
  submissionId: string
  rdId: string
  outcome: AcceptanceOutcome
  appVersion: string
  testedAt: number
  note: string
  /** 测试失败时若勾选附带日志/截图，关联生成的反馈编号 */
  feedbackId?: string
  syncStatus: AcceptanceSyncStatus
  syncedAt?: number
  syncError?: string
}

/** 主进程推给「反馈 → 测试验收」页签的完整状态 */
export interface AcceptanceState {
  appVersion: string
  paired: boolean
  adminOnline: boolean
  syncedAt?: number
  items: AcceptanceRdItem[]
  submissions: AcceptanceTestResult[]
}

/** 测试失败时可选联动的脱敏日志与截图载荷（复用反馈通道） */
export interface AcceptanceAttachFeedback {
  doing?: string
  happenedAt?: number
  imageIds: string[]
  sendGroupImages?: boolean
  previewId?: string
  sections: FeedbackSectionId[]
}

export interface AcceptanceSubmitInput {
  rdId: string
  outcome: AcceptanceOutcome
  note: string
  attachFeedback?: AcceptanceAttachFeedback
}

export interface AcceptanceSubmitResult {
  ok: boolean
  message?: string
  submission?: AcceptanceTestResult
  feedbackRecord?: FeedbackRecord
}
