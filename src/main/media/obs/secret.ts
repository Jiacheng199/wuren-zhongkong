/**
 * OBS WebSocket 密码：用系统的加密存储（Electron safeStorage）保存在本机，只写不读。
 * 照 src/main/appSettings.ts 里语音密钥的做法：界面只能“填 / 清空”，只看得到“已填 / 没填”；
 * 不进素材配置文件（media-cues.json）、不进日志、不进仓库。
 * 文件里按连接 id 存（这次只有 'default' 一份），以后多个直播间各连一个 OBS 时各存各的。
 */
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

export interface SafeStorageLike {
  isEncryptionAvailable(): boolean
  encryptString(plain: string): Buffer
  decryptString(encrypted: Buffer): string
}

export interface ObsSecretStore {
  /** 能不能加密保存（不能时不保存，界面提示） */
  canStore(): boolean
  has(id?: string): boolean
  /** 填密码；空字符串等于清空。不合法时抛出一句给运营看的话（不含密码） */
  set(password: string, id?: string): void
  /** 密码原文：只给连接 OBS 用，不要传给界面、不要打日志 */
  get(id?: string): string | undefined
}

const MAX = 200

export function createObsSecretStore(options: { dir: string | (() => string); safeStorage: SafeStorageLike; fileName?: string }): ObsSecretStore {
  const file = (): string => join(typeof options.dir === 'function' ? options.dir() : options.dir, options.fileName ?? 'media-obs-secret.json')
  const canStore = (): boolean => {
    try {
      return options.safeStorage.isEncryptionAvailable()
    } catch {
      return false
    }
  }
  const load = (): Record<string, string> => {
    try {
      if (!existsSync(file())) return {}
      const r = JSON.parse(readFileSync(file(), 'utf8')) as { passwords?: Record<string, unknown> }
      const out: Record<string, string> = {}
      for (const [k, v] of Object.entries(r.passwords ?? {})) if (typeof v === 'string') out[k] = v
      return out
    } catch {
      return {}
    }
  }
  const save = (passwords: Record<string, string>): void => {
    if (Object.keys(passwords).length === 0) {
      rmSync(file(), { force: true })
      return
    }
    const dir = typeof options.dir === 'function' ? options.dir() : options.dir
    mkdirSync(dir, { recursive: true })
    const tmp = `${file()}.tmp`
    writeFileSync(tmp, JSON.stringify({ passwords }), { encoding: 'utf8', mode: 0o600 })
    renameSync(tmp, file())
  }
  const get = (id = 'default'): string | undefined => {
    const stored = load()[id]
    if (!stored || !canStore()) return undefined
    try {
      return options.safeStorage.decryptString(Buffer.from(stored, 'base64')) || undefined
    } catch {
      // 换了电脑或系统账号，解不开：当作没填
      return undefined
    }
  }
  return {
    canStore,
    has: (id) => get(id) !== undefined,
    get,
    set(password, id = 'default') {
      const all = load()
      if (!password) {
        delete all[id]
        save(all)
        return
      }
      if (password.length > MAX) throw new Error('密码太长了，请检查是不是粘贴错了')
      if (/[\r\n]/.test(password)) throw new Error('密码里不能有换行，请检查是不是粘贴错了')
      if (!canStore()) throw new Error('这台电脑现在不能加密保存密码，所以没有保存')
      all[id] = options.safeStorage.encryptString(password).toString('base64')
      save(all)
    }
  }
}
