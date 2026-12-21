/**
 * 反馈（CLAUDE.md 第 27 条）：运营在软件里上报 bug、提需求。
 * 这里是主进程和界面之间的约定；界面通过 window.wzkFeedback 调用。
 */
import type { AcceptanceState, AcceptanceSubmitInput, AcceptanceSubmitResult } from './acceptance'

export type {
  AcceptanceAttachFeedback,
  AcceptanceCatalog,
  AcceptanceOutcome,
  AcceptanceRdItem,
  AcceptanceState,
  AcceptanceSubmitInput,
  AcceptanceSubmitResult,
  AcceptanceSyncStatus,
  AcceptanceTestResult
} from './acceptance'

export type FeedbackKind = 'bug' | 'idea'

/** 送去哪里：飞书群（机器人消息）、阿里云（和云端备份同一个私有位置，另放“反馈”目录） */
export type FeedbackChannel = 'feishu' | 'oss'

/** 自动带上的内容分成几块，运营可以逐块去掉。speech（口令原话）默认不带 */
export type FeedbackSectionId = 'basic' | 'alerts' | 'log' | 'errors' | 'speech'

/** 给操作人留出核对时间，超时必须重新展示后才能发。 */
export const PREVIEW_MAX_AGE_MS = 60_000
export type FeedbackLogKind = 'routine' | 'other' | 'error' | 'manual' | 'voice' | 'switch' | 'comment'

export interface FeedbackSection {
  id: FeedbackSectionId
  title: string
  /** 一句话说明里面有什么 */
  note: string
  /** 会带上的原文，已经过滤过。看到什么就发什么 */
  text: string
  defaultOn: boolean
  /** 与脱敏日志逐行对应，仅用于摘要取舍。 */
  logKinds?: (FeedbackLogKind | 'focus')[]
}

export interface FeedbackPreview {
  id: string
  /** 什么时候读的 */
  at: number
  happenedAt?: number
  sections: FeedbackSection[]
}

export interface FeedbackImage {
  id: string
  /** 小图，data: 地址，只给界面显示 */
  thumb: string
  bytes: number
}

export interface FeedbackInput {
  kind: FeedbackKind
  description: string
  /** 大概什么时候发生的（只有 bug 用） */
  happenedAt?: number
  /** 当时在做什么（只有 bug 用） */
  doing?: string
  imageIds: string[]
  /** 选图时已向提交人展示群内投递提示 */
  sendGroupImages?: boolean
  /** 带哪一份自动内容、带其中哪几块。主进程按 previewId 取当时给运营看的那份，不重新读 */
  previewId?: string
  sections: FeedbackSectionId[]
}

/**
 * sent 已送达；waiting 没送成，会自动再试；failed 没送成，要先处理（比如地址不对），不自动再试；
 * none 提交时这一处还没配置
 */
export type DeliveryStatus = 'sent' | 'waiting' | 'failed' | 'none'

export interface FeedbackDelivery {
  status: DeliveryStatus
  /** 最近一次尝试的时间 */
  at?: number
  /** 没送成的原因，给运营看，不含密钥 */
  message?: string
}

export interface FeedbackProgress {
  status: string
  progress: string
  releaseVersion: string | null
  updatedAt: string
}

export interface FeedbackRecord {
  id: string
  tracking?: FeedbackProgress
  kind: FeedbackKind
  createdAt: number
  happenedAt?: number
  doing?: string
  description: string
  imageCount: number
  /** 带上的自动内容的标题 */
  attached: string[]
  delivery: Record<FeedbackChannel, FeedbackDelivery>
  groupImages?: FeedbackDelivery & { sent: number }
  /** 正在发 */
  sending?: boolean
}

export interface FeedbackSettingsStatus {
  hasWebhook: boolean
  canStoreKey: boolean
  /** 云端备份的地域、桶名、密钥填全了，反馈就能往那里传（不用打开云端备份的开关） */
  ossReady: boolean
}

export interface FeedbackResult {
  ok: boolean
  message?: string
}

export const FEEDBACK_IPC = {
  preview: 'feedback:preview',
  pickImages: 'feedback:pickImages',
  pasteImage: 'feedback:pasteImage',
  removeImage: 'feedback:removeImage',
  submit: 'feedback:submit',
  list: 'feedback:list',
  retry: 'feedback:retry',
  text: 'feedback:text',
  export: 'feedback:export',
  getSettings: 'feedback:getSettings',
  setWebhook: 'feedback:setWebhook',
  testWebhook: 'feedback:testWebhook',
  /** 主进程 → 界面：送达状态变了，整份列表 */
  changed: 'feedback:changed',
  /** 测试验收（RD-0061）：获取验收清单与本机记录、提交结果、重试同步、复制文字、状态推送 */
  acceptanceList: 'feedback:acceptanceList',
  acceptanceSubmit: 'feedback:acceptanceSubmit',
  acceptanceRetry: 'feedback:acceptanceRetry',
  acceptanceText: 'feedback:acceptanceText',
  acceptanceChanged: 'feedback:acceptanceChanged'
} as const

export interface WzkFeedbackApi {
  /** 读一份会自动带上的内容给运营看。happenedAt 不填按“刚刚” */
  preview(happenedAt?: number): Promise<FeedbackPreview>
  /** 弹出选图框；message 是有图没收下的原因 */
  pickImages(): Promise<{ images: FeedbackImage[]; message?: string }>
  /** 从剪贴板取一张截图 */
  pasteImage(): Promise<{ images: FeedbackImage[]; message?: string }>
  removeImage(id: string): Promise<void>
  /** 先存本机再往外发；存好就返回，送达结果走 onChange。内容不合格时 ok 是 false */
  submit(input: FeedbackInput): Promise<FeedbackResult & { record?: FeedbackRecord }>
  list(): Promise<FeedbackRecord[]>
  /** 重新发送还没送到的那几处 */
  retry(id: string): Promise<FeedbackResult>
  /** 全文，复制用 */
  text(id: string): Promise<string>
  /** 选一个文件夹，把全文和截图存过去 */
  exportTo(id: string): Promise<FeedbackResult>
  onChange(listener: (records: FeedbackRecord[]) => void): () => void
  getSettings(): Promise<FeedbackSettingsStatus>
  /** 保存飞书群机器人的地址（只写不读）；空字符串 = 清除。不合格时 reject，错误是给运营看的话 */
  setWebhook(url: string): Promise<FeedbackSettingsStatus>
  /** 往飞书群发一条测试消息 */
  testWebhook(): Promise<FeedbackResult>
  /** 测试验收（RD-0061）：读取 RD 验收清单与本机已提交的实际测试结果 */
  getAcceptance(): Promise<AcceptanceState>
  /** 提交单条 RD 的实际测试结果（测试失败可选联动脱敏日志与截图） */
  submitAcceptance(input: AcceptanceSubmitInput): Promise<AcceptanceSubmitResult>
  /** 重试将未同步成功的测试结果发往配对 Mac 后台写入飞书 */
  retryAcceptance(submissionId: string): Promise<FeedbackResult>
  /** 生成脱敏可复制的测试结果文本（未配对 Mac 时兜底用） */
  acceptanceText(submissionId: string): Promise<string>
  /** 监听验收清单或同步状态变化 */
  onAcceptanceChange(listener: (state: AcceptanceState) => void): () => void
}
