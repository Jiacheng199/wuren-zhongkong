import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto'
import { isIPv4 } from 'node:net'

export const PORT = 18641
export const LIMIT = 512 * 1024
export const MAX_JPEG = 6 * 1024 * 1024
// 一次只传一张，JPEG 和加密信封各做一次 base64 编码。
export const IMAGE_LIMIT = 11 * 1024 * 1024
// 脱敏页面结构探针 JSON 加密信封上限（2 MB）
export const PROBE_LIMIT = 2 * 1024 * 1024
export type FeedbackImageReport = { id: string; index: number; count: number; jpeg: string }
export type ImageReceipt = 'sent' | 'waiting' | 'failed' | 'unknown'
/** Windows -> Mac 管理后台实时脱敏诊断快照（严禁包含账号/店铺/场次原值、URL query、商品名、评论/语音原文、密钥或主机名） */
export type LiveDiagnosticsWire = {
  collectedAt: number
  liveElapsedMin?: number | null
  readOnly: boolean
  pageRendering: 'ok' | 'stalled' | 'unknown'
  background?: {
    phase: string
    canEnterBrowse: boolean
    hasBrowseCopy: boolean
    probeStage?: string
    reason?: string
    missingFields?: ('account' | 'shop' | 'room')[]
  }
  cart: { known: number; total?: number | null; complete?: boolean }
  voice: { code: string; mic?: string }
  recentDiag: string[]
}
export type PageProbeReport = {
  nonce: string
  appVersion: string
  exportedAt: number
  filename: string
  payload: Record<string, unknown>
}
export type PageProbeReceipt = {
  status: 'saved' | 'failed'
  file?: string
  message?: string
}
export type AcceptanceRdWireItem = {
  rdId: string
  title: string
  type: string
  priority?: string
  status: string
  releaseVersions: string[]
  acceptanceCriteria: string
  latestResult?: { summary: string; updatedAt: string }
  stale?: 'old' | 'unreleased'
  updatedAt: string
}
export type AcceptanceCatalogWire = { rev: string; syncedAt: number; items: AcceptanceRdWireItem[] }
export type AcceptanceResultReport = {
  submissionId: string
  rdId: string
  outcome: 'passed' | 'failed' | 'retest'
  appVersion: string
  testedAt: number
  note: string
  feedbackId?: string
}
export type AcceptanceReceipt = {
  status: 'synced' | 'waiting' | 'failed'
  message?: string
  catalog?: AcceptanceCatalogWire
}
export function privateIP(ip: string) {
  return isIPv4(ip) && /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(ip)
}
export function pair(code: string) {
  const [ip, secret, extra] = code.trim().split('/')
  if (!ip || !privateIP(ip) || !secret || !/^[\w-]{43}$/.test(secret) || extra !== undefined) throw new Error('请粘贴 Mac 后台生成的完整配对码')
  const key = Buffer.from(secret, 'base64url')
  return { ip, key, id: createHash('sha256').update(key).digest('hex').slice(0, 32) }
}

// 每台电脑独立的 256 位密钥。双向认证消息绑定一次性挑战和方向，阻止重放与反射。
export function seal(key: Buffer, context: string, data: unknown) {
  const iv = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm', key, iv)
  cipher.setAAD(Buffer.from(context))
  const out = Buffer.concat([cipher.update(JSON.stringify(data)), cipher.final()])
  return Buffer.concat([iv, cipher.getAuthTag(), out]).toString('base64url')
}
export function unseal(key: Buffer, context: string, data: string) {
  const buf = Buffer.from(data, 'base64url')
  const decipher = createDecipheriv('aes-256-gcm', key, buf.subarray(0, 12))
  decipher.setAuthTag(buf.subarray(12, 28))
  decipher.setAAD(Buffer.from(context))
  return JSON.parse(Buffer.concat([decipher.update(buf.subarray(28)), decipher.final()]).toString())
}
