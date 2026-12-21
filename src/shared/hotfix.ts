/**
 * 阿里云 OSS Ed25519 签名热更新共享协议（RD-0065）。
 * 只包含公开验签公钥与脱敏状态类型，严禁包含任何私钥、AccessKey 或敏感凭据。
 */

/** 内置 Ed25519 公钥（对应本机受保护目录 hotfix-keys/ed25519-private.pem，私钥绝不入库） */
export const HOTFIX_PUBLIC_KEY_PEM = [
  '-----BEGIN PUBLIC KEY-----',
  'MCowBQYDK2VwAyEA4ZiaLOORhJEi6MYorh1yd6SINnCnS4xBSD0GuS8GP84=',
  '-----END PUBLIC KEY-----'
].join('\n')

export const HOTFIX_PUBLIC_KEY_FINGERPRINT = '8b21ea90ac6b6665'

/** 单次热更新包与清单的安全体积上限 */
export const HOTFIX_LIMITS = {
  manifestMaxBytes: 128 * 1024,
  rulesArtifactMaxBytes: 512 * 1024,
  uiBundleMaxBytes: 8 * 1024 * 1024,
  uiUncompressedMaxBytes: 24 * 1024 * 1024,
  uiMaxFiles: 120
} as const

export interface HotfixArtifactRef {
  /** 相对于 UPDATE_BASE_URL/hotfix/ 的纯相对路径，禁止绝对路径或 .. */
  path: string
  sha256: string
  size: number
  uncompressedMaxBytes?: number
}

export interface RulesHotfixManifest {
  schema: 1
  kind: 'rules'
  version: string
  publishedAt: string
  minAppVersion: string
  maxAppVersion?: string
  /** 生效分组：包含 'all' 表示全量，否则按门店/灰度分组匹配（如 'canary'、'shop-2'） */
  channels: string[]
  /** 置 true 时强制回退内置 BAIYING_RULES，便于一键紧急回滚 */
  rollbackToBuiltIn?: boolean
  artifact?: HotfixArtifactRef
  note?: string
}

export interface UiHotfixManifest {
  schema: 1
  kind: 'ui'
  version: string
  publishedAt: string
  minAppVersion: string
  maxAppVersion?: string
  channels: string[]
  /** 置 true 时强制回退内置 out/renderer，便于一键紧急回滚 */
  rollbackToBuiltIn?: boolean
  artifact?: HotfixArtifactRef
  /** 解压后每个纯静态前端文件的相对路径 -> SHA-256 校验值（严禁包含 main/preload） */
  files?: Record<string, string>
  note?: string
}

export type HotfixManifest = RulesHotfixManifest | UiHotfixManifest

export interface SignedHotfixEnvelope<T extends HotfixManifest = HotfixManifest> {
  manifest: T
  keyFingerprint: string
  /** 对 manifest 规范化 JSON（按键递归排序）的 Ed25519 base64 签名 */
  signature: string
}

export type HotfixTarget = 'rules' | 'ui' | 'all'

export interface HotfixTrackStatus {
  activeSource: 'builtin' | 'hotfix'
  activeVersion: string
  stagedVersion?: string
  lastCheckedAt?: number
  lastError?: string
  blacklistedCount?: number
}

export interface HotfixStatus {
  enabled: boolean
  channel: string
  /** 仅脱敏来源说明（不含 query/token） */
  sourceConfigured: boolean
  rules: HotfixTrackStatus
  ui: HotfixTrackStatus
  liveNow: boolean
}

export interface HotfixActionResult {
  ok: boolean
  message: string
  status?: HotfixStatus
}
