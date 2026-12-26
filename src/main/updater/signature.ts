/**
 * 局域网 HTTP 升级清单（latest.yml）的 Ed25519 数字签名与校验（RD-0071）。
 * 与热更新共用同一把内置 Ed25519 公钥（HOTFIX_PUBLIC_KEY_PEM），私钥仅存于办公室 Mac mini。
 * 只要升级源为局域网 HTTP，必须在下载安装前完成 latest.yml + latest.yml.sig 验签并核对版本号与 SHA-512。
 */
import { createHash, sign, verify } from 'node:crypto'
import { HOTFIX_PUBLIC_KEY_FINGERPRINT, HOTFIX_PUBLIC_KEY_PEM } from '@shared/hotfix'
import { manifest } from './policy'

const SHA256_RE = /^[0-9a-f]{64}$/i
const SHA512_B64_RE = /^[A-Za-z0-9+/]{86}==$/
const MAX_MANIFEST_BYTES = 64 * 1024

export interface SignedLatestYml {
  schema: 1
  keyFingerprint: string
  sha256: string
  signature: string
}

export interface VerifiedLatestManifest {
  version: string
  file: string
  sha512: string
}

function sha256Hex(data: Buffer | string): string {
  return createHash('sha256').update(data).digest('hex')
}

function keyFingerprintOf(publicKeyPem: string): string {
  return createHash('sha256').update(publicKeyPem.trim()).digest('hex').slice(0, 16)
}

/** 仅由 Mac mini 发布脚本或单元测试调用：对 latest.yml 原文字节签发 Ed25519 签名文件 */
export function signLatestYml(
  ymlText: string,
  privateKeyPem: string,
  keyFingerprint = HOTFIX_PUBLIC_KEY_FINGERPRINT
): SignedLatestYml {
  const payload = Buffer.from(ymlText, 'utf8')
  const signature = sign(null, payload, privateKeyPem).toString('base64')
  return {
    schema: 1,
    keyFingerprint,
    sha256: sha256Hex(payload),
    signature
  }
}

/** 使用内置 Ed25519 公钥严格校验 latest.yml 与 latest.yml.sig */
export function verifyLatestYmlSignature(
  ymlText: string,
  sigEnvelope: unknown,
  publicKeyPem = HOTFIX_PUBLIC_KEY_PEM
): { ok: true; manifest: VerifiedLatestManifest } | { ok: false; reason: string } {
  if (typeof ymlText !== 'string' || !ymlText.trim()) {
    return { ok: false, reason: 'latest.yml 内容为空' }
  }
  if (Buffer.byteLength(ymlText, 'utf8') > MAX_MANIFEST_BYTES) {
    return { ok: false, reason: 'latest.yml 体积超过安全上限' }
  }
  if (!sigEnvelope || typeof sigEnvelope !== 'object' || Array.isArray(sigEnvelope)) {
    return { ok: false, reason: '缺少有效的 latest.yml.sig 签名文件' }
  }
  const env = sigEnvelope as Record<string, unknown>
  if (env.schema !== 1) {
    return { ok: false, reason: '签名文件协议版本不匹配' }
  }
  if (typeof env.keyFingerprint !== 'string' || env.keyFingerprint !== keyFingerprintOf(publicKeyPem)) {
    return { ok: false, reason: '签名公钥指纹不匹配' }
  }
  if (typeof env.sha256 !== 'string' || !SHA256_RE.test(env.sha256)) {
    return { ok: false, reason: '签名文件缺少合法 SHA-256 摘要' }
  }
  if (typeof env.signature !== 'string' || !env.signature || env.signature.length > 256) {
    return { ok: false, reason: '签名文件缺少有效 Ed25519 签名' }
  }
  const payload = Buffer.from(ymlText, 'utf8')
  if (sha256Hex(payload) !== env.sha256.toLowerCase()) {
    return { ok: false, reason: 'latest.yml 哈希与签名摘要不一致' }
  }
  try {
    const sigBuf = Buffer.from(env.signature, 'base64')
    if (sigBuf.length !== 64) {
      return { ok: false, reason: 'Ed25519 签名长度异常' }
    }
    if (!verify(null, payload, publicKeyPem, sigBuf)) {
      return { ok: false, reason: 'Ed25519 数字签名校验失败' }
    }
  } catch {
    return { ok: false, reason: 'Ed25519 验签过程异常' }
  }
  const parsed = manifest(ymlText)
  if (!parsed.version || !parsed.file || !SHA512_B64_RE.test(parsed.sha512)) {
    return { ok: false, reason: 'latest.yml 缺少有效的 version、path 或 sha512 字段' }
  }
  return { ok: true, manifest: parsed }
}

/** 从局域网源拉取并验签 latest.yml + latest.yml.sig；失败时抛出 ERR_UPDATER_INVALID_SIGNATURE */
export async function verifyLanUpdateManifest(options: {
  sourceUrl: string
  headers?: Record<string, string>
  fetchText: (url: string, headers?: Record<string, string>, maxBytes?: number) => Promise<string>
  publicKeyPem?: string
}): Promise<VerifiedLatestManifest> {
  const base = options.sourceUrl.endsWith('/') ? options.sourceUrl : `${options.sourceUrl}/`
  const [ymlText, sigRaw] = await Promise.all([
    options.fetchText(`${base}latest.yml`, options.headers, MAX_MANIFEST_BYTES),
    options.fetchText(`${base}latest.yml.sig`, options.headers, MAX_MANIFEST_BYTES)
  ])
  let sigObj: unknown
  try {
    sigObj = JSON.parse(sigRaw)
  } catch {
    throw Object.assign(new Error('局域网更新签名文件（latest.yml.sig）JSON 解析失败'), { code: 'ERR_UPDATER_INVALID_SIGNATURE' })
  }
  const verified = verifyLatestYmlSignature(ymlText, sigObj, options.publicKeyPem)
  if (!verified.ok) {
    throw Object.assign(new Error(`局域网更新清单签名校验失败：${verified.reason}`), { code: 'ERR_UPDATER_INVALID_SIGNATURE' })
  }
  return verified.manifest
}
