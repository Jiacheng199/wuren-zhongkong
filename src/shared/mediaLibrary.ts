/** Mac 和直播电脑共用货号素材的扫描规则。清单里的 rel 只用于索引，不是缓存路径。 */
export const MEDIA_RULES = {
  maxScanFiles: 20_000,
  maxScanDepth: 4,
  exts: ['.mp4', '.webm', '.mp3', '.wav', '.m4a'] as readonly string[]
} as const

export const skipMediaName = (name: string): boolean =>
  name.startsWith('.') || name.startsWith('~$') || /^(\$recycle\.bin|system volume information|thumbs\.db|desktop\.ini)$/i.test(name)

export const MEDIA_CHUNK = 192 * 1024
export const MEDIA_PAGE = 48

export type MediaEntry = { rel: string; size: number; sha256: string }

export type MediaHead =
  | { state: 'ready'; rev: string; files: number; bytes: number }
  | { state: 'unset' | 'scanning' | 'unavailable' }

export type MediaRequest =
  | { op: 'watch'; cursor: string }
  | { op: 'page'; rev: string; offset: number }
  | { op: 'chunk'; rev: string; sha256: string; offset: number }

export type MediaReply =
  | { op: 'notice'; cursor: string; head: MediaHead }
  | { op: 'page'; entries: MediaEntry[] }
  | { op: 'chunk'; data: string }
  | { op: 'stale' }

export type MediaPeer = {
  id: string
  request?: (request: MediaRequest, signal: AbortSignal) => Promise<MediaReply>
  unsupported?: boolean
}

export type MediaSyncStatus =
  | { phase: 'local' | 'unpaired' | 'offline' | 'waiting' | 'checking' | 'ready' | 'unsupported'; files: number; bytes: number }
  | { phase: 'downloading'; files: number; bytes: number; done: number; total: number }
  | { phase: 'error'; files: number; bytes: number; error: string }

export type MediaReceiver = {
  setPeer(peer: MediaPeer | undefined): void
  status(): MediaSyncStatus
}

const mediaUtf8 = new TextEncoder()
const reservedMediaName = /^(?:con|prn|aux|nul|conin\$|conout\$|clock\$|(?:com|lpt)[1-9¹²³]) *(?:\.|$)/i

export function validMediaEntry(value: unknown): value is MediaEntry {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const { rel, size, sha256 } = value as Partial<MediaEntry>
  if (typeof size !== 'number' || !Number.isSafeInteger(size) || size <= 0) return false
  if (typeof sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(sha256)) return false
  if (typeof rel !== 'string' || rel.length > 4096 || mediaUtf8.encode(rel).length > 4096 || rel !== rel.normalize('NFC')) return false
  if (/[\\:*?"<>|\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u.test(rel)) return false
  const parts = rel.split('/')
  if (parts.length > MEDIA_RULES.maxScanDepth + 1) return false
  if (parts.some((part) => !part || skipMediaName(part) || /[\s.]$/.test(part) || reservedMediaName.test(part))) return false
  return MEDIA_RULES.exts.includes(rel.slice(rel.lastIndexOf('.')).toLowerCase())
}

export function checkMediaEntries(entries: readonly MediaEntry[]): number {
  if (!Array.isArray(entries)) throw new Error('货号素材清单格式错误')
  if (entries.length > MEDIA_RULES.maxScanFiles) throw new Error('货号素材文件数量超过上限')
  const names = new Set<string>()
  const sizes = new Map<string, number>()
  let bytes = 0
  for (const entry of entries) {
    if (!validMediaEntry(entry)) throw new Error('货号素材清单中的路径、大小或校验值无效')
    // 先转小写合并 ẞ 和 ß，再转大写合并希腊语的 ς 和 σ。
    const key = entry.rel.toLowerCase().toUpperCase().normalize('NFC')
    if (names.has(key)) throw new Error('货号素材文件名重复或大小写冲突')
    names.add(key)
    if (sizes.has(entry.sha256) && sizes.get(entry.sha256) !== entry.size) throw new Error('相同校验值的素材大小不一致')
    sizes.set(entry.sha256, entry.size)
    bytes += entry.size
    if (!Number.isSafeInteger(bytes)) throw new Error('货号素材总大小超过上限')
  }
  return bytes
}

/** 同步状态只发送这些固定文本，避免把系统错误里的路径或连接信息发给其他设备。 */
export const MEDIA_SYNC_ERRORS = {
  ENOSPC: '缓存空间不足，请清理磁盘后重试',
  EBADMSG: '素材校验失败，请重扫后重试',
  EACCES: '缓存目录不可用，请检查权限',
  EINVAL: '素材清单无效，请重扫后重试',
  source: '后台素材目录不可用，请在 Mac 检查文件夹',
  fallback: '同步失败，请检查连接后重试'
} as const

export function cleanMediaSyncStatus(value: unknown): MediaSyncStatus | undefined {
  if (!value || typeof value !== 'object') return
  const status = value as Partial<MediaSyncStatus>
  const { phase, files, bytes } = status
  const count = (n: unknown): n is number => typeof n === 'number' && Number.isSafeInteger(n) && n >= 0
  if (!count(files) || files > MEDIA_RULES.maxScanFiles || !count(bytes)) return
  if (phase === 'downloading') {
    const { done, total } = status
    if (!count(done) || !count(total) || done > total) return
    return { phase, files, bytes, done, total }
  }
  if (phase === 'error') {
    const error = Object.values(MEDIA_SYNC_ERRORS).find(message => message === status.error) ?? MEDIA_SYNC_ERRORS.fallback
    return { phase, files, bytes, error }
  }
  if (phase && ['local', 'unpaired', 'offline', 'waiting', 'checking', 'ready', 'unsupported'].includes(phase)) {
    return { phase, files, bytes }
  }
}
