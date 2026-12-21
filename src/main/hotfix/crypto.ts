/**
 * 热更新底层加密、签名校验、版本区间匹配、分组灰度与安全路径/解压工具。
 * 全部基于 Node 22 内置 node:crypto 与 node:zlib，零外部依赖。
 */
import { createHash, sign, verify } from 'node:crypto'
import { gunzipSync } from 'node:zlib'
import { HOTFIX_LIMITS, HOTFIX_PUBLIC_KEY_FINGERPRINT, HOTFIX_PUBLIC_KEY_PEM, type HotfixManifest, type SignedHotfixEnvelope } from '@shared/hotfix'

const VERSION_RE = /^(\d+)\.(\d+)\.(\d+)$/
const HOTFIX_VERSION_RE = /^[a-zA-Z0-9._-]{1,48}$/
const CHANNEL_RE = /^[a-zA-Z0-9_-]{1,32}$/
const SHA256_RE = /^[0-9a-f]{64}$/i
const ALLOWED_UI_EXT_RE = /\.(html|js|css|svg|json|woff2|png|ico)$/i
const ALLOWED_UI_ROOTS = new Set([
  'assets',
  'console',
  'config',
  'feedback',
  'recap',
  'navigation',
  'prompter',
  'media-config',
  'player',
  'voice',
  'webTabs'
])

/** 递归按键名升序序列化，确保签名与验签字节流完全确定性一致 */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value)
  if (Array.isArray(value)) return '[' + value.map((item) => canonicalJson(item)).join(',') + ']'
  const keys = Object.keys(value as Record<string, unknown>).sort()
  const parts: string[] = []
  for (const key of keys) {
    const v = (value as Record<string, unknown>)[key]
    if (v === undefined) continue
    parts.push(`${JSON.stringify(key)}:${canonicalJson(v)}`)
  }
  return '{' + parts.join(',') + '}'
}

export function sha256Hex(data: Buffer | string): string {
  return createHash('sha256').update(data).digest('hex')
}

export function publicKeyFingerprint(publicKeyPem: string): string {
  return createHash('sha256').update(publicKeyPem.trim()).digest('hex').slice(0, 16)
}

/** 仅由离线签名脚本或单元测试调用：使用 Ed25519 私钥对 manifest 签发信封 */
export function signManifest<T extends HotfixManifest>(
  manifest: T,
  privateKeyPem: string,
  keyFingerprint = HOTFIX_PUBLIC_KEY_FINGERPRINT
): SignedHotfixEnvelope<T> {
  const payload = Buffer.from(canonicalJson(manifest), 'utf8')
  const sig = sign(null, payload, privateKeyPem).toString('base64')
  return { manifest, keyFingerprint, signature: sig }
}

/** 使用内置（或测试注入）Ed25519 公钥严格验签 */
export function verifySignedEnvelope<T extends HotfixManifest>(
  envelope: unknown,
  expectedKind: T['kind'],
  publicKeyPem = HOTFIX_PUBLIC_KEY_PEM
): { ok: true; manifest: T } | { ok: false; reason: string } {
  if (!envelope || typeof envelope !== 'object' || Array.isArray(envelope)) {
    return { ok: false, reason: '清单信封格式无效' }
  }
  const env = envelope as Record<string, unknown>
  if (typeof env.signature !== 'string' || !env.signature || env.signature.length > 256) {
    return { ok: false, reason: '缺少有效数字签名' }
  }
  if (typeof env.keyFingerprint !== 'string' || env.keyFingerprint !== publicKeyFingerprint(publicKeyPem)) {
    return { ok: false, reason: '签名公钥指纹不匹配' }
  }
  const m = env.manifest as Record<string, unknown> | undefined
  if (!m || typeof m !== 'object' || Array.isArray(m)) {
    return { ok: false, reason: '清单正文缺失' }
  }
  if (m.schema !== 1 || m.kind !== expectedKind) {
    return { ok: false, reason: '清单协议版本或类型不匹配' }
  }
  if (typeof m.version !== 'string' || !HOTFIX_VERSION_RE.test(m.version)) {
    return { ok: false, reason: '热更新版本号格式无效' }
  }
  if (typeof m.minAppVersion !== 'string' || !VERSION_RE.test(m.minAppVersion)) {
    return { ok: false, reason: 'minAppVersion 格式无效' }
  }
  if (m.maxAppVersion !== undefined && (typeof m.maxAppVersion !== 'string' || !VERSION_RE.test(m.maxAppVersion))) {
    return { ok: false, reason: 'maxAppVersion 格式无效' }
  }
  if (!Array.isArray(m.channels) || m.channels.length === 0 || !m.channels.every((c) => typeof c === 'string' && CHANNEL_RE.test(c))) {
    return { ok: false, reason: '灰度分组字段无效' }
  }
  try {
    const payload = Buffer.from(canonicalJson(m), 'utf8')
    const sigBuf = Buffer.from(env.signature, 'base64')
    if (sigBuf.length !== 64) return { ok: false, reason: 'Ed25519 签名长度异常' }
    const ok = verify(null, payload, publicKeyPem, sigBuf)
    if (!ok) return { ok: false, reason: 'Ed25519 数字签名校验失败' }
  } catch {
    return { ok: false, reason: 'Ed25519 验签过程异常' }
  }
  return { ok: true, manifest: m as unknown as T }
}

export function compareSemver(a: string, b: string): number {
  const ma = VERSION_RE.exec(a)
  const mb = VERSION_RE.exec(b)
  if (!ma || !mb) return NaN
  for (let i = 1; i <= 3; i++) {
    const diff = Number(ma[i]) - Number(mb[i])
    if (diff !== 0) return diff
  }
  return 0
}

export function isAppVersionCompatible(appVersion: string, minAppVersion: string, maxAppVersion?: string): boolean {
  const low = compareSemver(appVersion, minAppVersion)
  if (!Number.isFinite(low) || low < 0) return false
  if (maxAppVersion !== undefined) {
    const high = compareSemver(appVersion, maxAppVersion)
    if (!Number.isFinite(high) || high > 0) return false
  }
  return true
}

export function sanitizeChannel(raw: unknown): string {
  if (typeof raw !== 'string') return 'stable'
  const trimmed = raw.trim()
  return CHANNEL_RE.test(trimmed) ? trimmed : 'stable'
}

export function matchesChannel(channels: readonly string[], currentChannel: string): boolean {
  return channels.includes('all') || channels.includes(currentChannel)
}

export function isValidSha256(raw: unknown): raw is string {
  return typeof raw === 'string' && SHA256_RE.test(raw)
}

/** 校验相对于 hotfix/ 目录的远程制品路径（禁止路径穿越、协议或查询参数） */
export function isSafeArtifactPath(raw: unknown): raw is string {
  if (typeof raw !== 'string' || !raw || raw.length > 160) return false
  if (raw.startsWith('/') || raw.includes('\\') || raw.includes('..') || raw.includes('?') || raw.includes('#') || raw.includes('://')) return false
  return /^[a-zA-Z0-9._-]+(?:\/[a-zA-Z0-9._-]+)*$/.test(raw)
}

/** 校验 UI 热更新包内的相对文件路径：只允许 renderer 白名单子目录与静态资源扩展名，严禁 main/preload */
export function isSafeUiRelativePath(raw: unknown): raw is string {
  if (typeof raw !== 'string' || !raw || raw.length > 200) return false
  if (raw.startsWith('/') || raw.includes('\\') || raw.includes('..') || raw.includes('\0')) return false
  if (!/^[a-zA-Z0-9._-]+(?:\/[a-zA-Z0-9._-]+)+$/.test(raw)) return false
  const topDir = raw.split('/')[0]!
  if (!ALLOWED_UI_ROOTS.has(topDir)) return false
  if (!ALLOWED_UI_EXT_RE.test(raw)) return false
  return true
}

/** 防解压炸弹的 gzip 解压（带严格输出字节上限） */
export function safeGunzip(compressed: Buffer, maxOutputBytes = HOTFIX_LIMITS.uiUncompressedMaxBytes): Buffer {
  const out = gunzipSync(compressed, { maxOutputLength: maxOutputBytes })
  if (out.byteLength > maxOutputBytes) throw new Error('热更新包解压后超过体积上限')
  return out
}
