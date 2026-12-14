/**
 * 云端备份的设置，存在这台电脑上（用户数据目录的 backup-settings.json）。
 * 做法照 src/main/appSettings.ts 里的语音密钥：AccessKey ID 和 Secret 用系统的加密存储（safeStorage）加密后保存，
 * 只写不读——返回给界面的东西里没有密钥，只有“填没填”。不进开播配置文件、不进日志、不进仓库。
 * 改了马上生效，不用重开软件。
 */
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { parseEndpoint, type OssCredentials } from './oss'
import type { BackupSettingsInput, BackupSettingsStatus } from './types'

export interface SafeStorageLike {
  isEncryptionAvailable(): boolean
  encryptString(plain: string): Buffer
  decryptString(encrypted: Buffer): string
}

export interface BackupSettingsOptions {
  /** 存盘目录；传函数时到第一次读写才取（safeStorage 要等 app ready） */
  dir: string | (() => string)
  safeStorage: SafeStorageLike
  /** 这台电脑的名字（os.hostname()），没填设备名时用它 */
  hostName?: () => string
  /**
   * 公开可读的地址（放升级包的那个目录）。备份不能放进同一个桶：填了同一个桶就拒绝保存。
   * 例如 ['https://某个桶.oss-cn-hangzhou.aliyuncs.com/某个目录/']
   */
  publicUrls?: () => string[]
  fileName?: string
}

export interface BackupSettingsStore {
  getStatus(): BackupSettingsStatus
  /** 不合法时抛出一句给运营看的话（不含密钥） */
  set(input: BackupSettingsInput): BackupSettingsStatus
  /** 上传用的全套设置（含密钥原文）；没填全返回 undefined。只在主进程里用，不要传给界面、不要打日志 */
  getCredentials(): OssCredentials | undefined
  /** 现在保存着的密钥原文，给“从日志里抹掉密钥”用 */
  getSecrets(): string[]
}

interface StoredFile {
  enabled?: boolean
  region?: string
  bucket?: string
  prefix?: string
  deviceName?: string
  /** safeStorage 加密后的 base64 */
  accessKeyId?: string
  accessKeySecret?: string
}

export const DEFAULT_PREFIX = 'wzk-backup'
const MAX_KEY = 200
const BUCKET_RE = /^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/

/** 目录前缀：去掉首尾的 /，不允许 .. 和奇怪的字符 */
export function normalizePrefix(raw: string): string {
  const parts = raw
    .trim()
    .replace(/\\/g, '/')
    .split('/')
    .map((p) => p.trim())
    .filter(Boolean)
  if (parts.length === 0) return DEFAULT_PREFIX
  for (const p of parts) {
    if (p === '.' || p === '..') throw new Error('目录前缀里不能有 . 或 ..')
    if (/[\u0000-\u001f?#%*:"<>|]/.test(p)) throw new Error('目录前缀里有不能用的字符，只用字母、数字、中文、短横线和 /')
  }
  const out = parts.join('/')
  if (out.length > 200) throw new Error('目录前缀太长了')
  return out
}

/** 设备名用在云端目录里：只留字母、数字、中文、短横线、下划线 */
export function sanitizeDeviceName(raw: string): string {
  const cleaned = raw
    .trim()
    .replace(/[^\p{L}\p{N}_-]+/gu, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40)
  return cleaned || '未命名电脑'
}

export function createBackupSettingsStore(options: BackupSettingsOptions): BackupSettingsStore {
  const dir = (): string => (typeof options.dir === 'function' ? options.dir() : options.dir)
  const file = (): string => join(dir(), options.fileName ?? 'backup-settings.json')
  let cache: StoredFile | undefined

  const canStore = (): boolean => {
    try {
      return options.safeStorage.isEncryptionAvailable()
    } catch {
      return false
    }
  }

  const load = (): StoredFile => {
    if (cache) return cache
    cache = {}
    try {
      if (existsSync(file())) {
        const r = JSON.parse(readFileSync(file(), 'utf8')) as Record<string, unknown>
        if (r && typeof r === 'object') {
          if (r['enabled'] === true) cache.enabled = true
          for (const k of ['region', 'bucket', 'prefix', 'deviceName', 'accessKeyId', 'accessKeySecret'] as const) {
            const v = r[k]
            if (typeof v === 'string' && v) cache[k] = v
          }
        }
      }
    } catch {
      // 文件坏了当作没设置过：默认关、什么都没填
      cache = {}
    }
    return cache
  }

  const save = (next: StoredFile): void => {
    cache = next
    if (Object.keys(next).length === 0) {
      rmSync(file(), { force: true })
      return
    }
    mkdirSync(dir(), { recursive: true })
    const tmp = `${file()}.tmp`
    writeFileSync(tmp, JSON.stringify(next, null, 2), { encoding: 'utf8', mode: 0o600 })
    renameSync(tmp, file())
  }

  const decrypt = (stored: string | undefined): string | undefined => {
    if (!stored || !canStore()) return undefined
    try {
      const plain = options.safeStorage.decryptString(Buffer.from(stored, 'base64')).trim()
      return plain || undefined
    } catch {
      // 换了电脑或系统账号，解不开：当作没填
      return undefined
    }
  }

  const hostName = (): string => {
    try {
      return options.hostName?.() ?? ''
    } catch {
      return ''
    }
  }

  const getStatus = (): BackupSettingsStatus => {
    const s = load()
    const region = s.region ?? ''
    const hasAccessKeyId = decrypt(s.accessKeyId) !== undefined
    const hasAccessKeySecret = decrypt(s.accessKeySecret) !== undefined
    const configured = Boolean(region && s.bucket && hasAccessKeyId && hasAccessKeySecret)
    return {
      // 没填全就不算开着：不会有“开着但传不了”还不告诉运营的情况
      enabled: s.enabled === true,
      region,
      endpoint: region ? `oss-${region}.aliyuncs.com` : '',
      bucket: s.bucket ?? '',
      prefix: s.prefix ?? DEFAULT_PREFIX,
      deviceName: sanitizeDeviceName(s.deviceName ?? hostName()),
      deviceNameCustom: Boolean(s.deviceName),
      hasAccessKeyId,
      hasAccessKeySecret,
      canStoreKey: canStore(),
      configured
    }
  }

  const isPublicBucket = (bucket: string, region: string): boolean => {
    let urls: string[] = []
    try {
      urls = options.publicUrls?.() ?? []
    } catch {
      urls = []
    }
    const host = `${bucket}.oss-${region}.aliyuncs.com`
    return urls.some((u) => {
      try {
        const h = new URL(u).hostname.toLowerCase()
        // 同一个桶（不管走哪个域名后缀：加速、内网）都算
        return h === host || h.startsWith(`${bucket}.`)
      } catch {
        return false
      }
    })
  }

  const encryptKey = (label: string, raw: string): string => {
    const key = raw.trim()
    if (key.length > MAX_KEY) throw new Error(`${label} 太长了，请检查是不是粘贴错了`)
    if (/\s/.test(key)) throw new Error(`${label} 里不能有空格或换行，请检查是不是粘贴错了`)
    if (!canStore()) throw new Error('这台电脑现在不能加密保存密钥，所以没有保存')
    return options.safeStorage.encryptString(key).toString('base64')
  }

  const set = (input: BackupSettingsInput): BackupSettingsStatus => {
    const next: StoredFile = { ...load() }
    if (typeof input.endpoint === 'string') {
      if (!input.endpoint.trim()) delete next.region
      else {
        const parsed = parseEndpoint(input.endpoint)
        if (!parsed.ok) throw new Error(parsed.message)
        next.region = parsed.region
      }
    }
    if (typeof input.bucket === 'string') {
      const bucket = input.bucket.trim().toLowerCase()
      if (!bucket) delete next.bucket
      else {
        if (!BUCKET_RE.test(bucket)) throw new Error('桶名不对：只能有小写字母、数字和短横线，3 到 63 个字符。只填桶名，不带域名')
        next.bucket = bucket
      }
    }
    if (typeof input.prefix === 'string') {
      const prefix = normalizePrefix(input.prefix)
      if (prefix === DEFAULT_PREFIX) delete next.prefix
      else next.prefix = prefix
    }
    if (typeof input.deviceName === 'string') {
      if (!input.deviceName.trim()) delete next.deviceName
      else next.deviceName = sanitizeDeviceName(input.deviceName)
    }
    if (typeof input.accessKeyId === 'string') {
      if (!input.accessKeyId.trim()) delete next.accessKeyId
      else next.accessKeyId = encryptKey('AccessKey ID', input.accessKeyId)
    }
    if (typeof input.accessKeySecret === 'string') {
      if (!input.accessKeySecret.trim()) delete next.accessKeySecret
      else next.accessKeySecret = encryptKey('AccessKey Secret', input.accessKeySecret)
    }
    if (next.bucket && next.region && isPublicBucket(next.bucket, next.region)) {
      throw new Error('这个桶是放升级包的，里面的东西公开可读，不能用来放备份。请另建一个私有的桶')
    }
    if (typeof input.enabled === 'boolean') {
      if (input.enabled) next.enabled = true
      else delete next.enabled
    }
    if (next.enabled) {
      const filled = next.region && next.bucket && decrypt(next.accessKeyId) && decrypt(next.accessKeySecret)
      // 打开时必须已经填全；开着的时候把某一项清掉，开关跟着关掉
      if (!filled) {
        if (input.enabled === true) throw new Error('先把地域、桶名、AccessKey ID 和 AccessKey Secret 填好并保存，再打开云端备份')
        delete next.enabled
      }
    }
    save(next)
    return getStatus()
  }

  return {
    getStatus,
    set,
    getCredentials() {
      const s = load()
      const accessKeyId = decrypt(s.accessKeyId)
      const accessKeySecret = decrypt(s.accessKeySecret)
      if (!s.region || !s.bucket || !accessKeyId || !accessKeySecret) return undefined
      return { region: s.region, endpoint: `oss-${s.region}.aliyuncs.com`, bucket: s.bucket, accessKeyId, accessKeySecret }
    },
    getSecrets() {
      const s = load()
      return [decrypt(s.accessKeyId), decrypt(s.accessKeySecret)].filter((x): x is string => x !== undefined)
    }
  }
}
