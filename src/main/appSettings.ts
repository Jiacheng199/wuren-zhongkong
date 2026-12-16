/**
 * 这台电脑上的软件设置（2026-12-13 用户定）：
 * - 允许软件在百应页面上操作：默认关。关着时真实页面只读，不接执行器，所以不可能点击、输入、发送。
 * - 语音服务密钥（阿里云百炼，语音识别和文字合成共用）：用系统的加密存储保存在本机，只写不读。
 *
 * 页面开关和语音密钥重开生效，识别模型可在运行中单独切换。
 * 不进开播配置文件、不进日志；返回给界面的东西里没有密钥。
 */
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { ASR_MODELS, DEFAULT_ASR_MODEL, type AppSettingsInput, type AppSettingsStatus } from '@shared/types'

export interface SafeStorageLike {
  isEncryptionAvailable(): boolean
  encryptString(plain: string): Buffer
  decryptString(encrypted: Buffer): string
}

export interface AppSettingsOptions {
  /** 存盘目录；传函数时到第一次读写才取 */
  dir: string | (() => string)
  safeStorage: SafeStorageLike
  /** 这次启动时，环境变量里有没有语音密钥（开发用） */
  envHasAsrKey?: boolean
  envAsrModel?: string
  fileName?: string
}

export interface AppSettingsStore {
  getStatus(): AppSettingsStatus
  /** 不合法时抛出一句给运营看的话（不含密钥） */
  set(input: AppSettingsInput): AppSettingsStatus
  /** 保存的语音密钥原文；只给主进程启动语音模块用，不要传给界面 */
  getAsrKey(): string | undefined
  /** 记下这次启动实际生效的状态（之后再改设置，界面上会提示“重开后生效”） */
  markStarted(active: { pageActions: boolean; asrKey: 'saved' | 'env' | 'none'; pageWindow?: boolean }): void
  // 注：pageActions 是这次启动实际会不会操作页面（开发开关、假页面也算）；“要不要重开”按保存的开关比
}

interface StoredFile {
  asrModel?: string
  allowPageActions?: boolean
  /** 试验：百应页面放进独立窗口 */
  pageWindow?: boolean
  /** safeStorage 加密后的 base64 */
  asrKey?: string
}

const MAX_KEY = 500

export function createAppSettingsStore(options: AppSettingsOptions): AppSettingsStore {
  const dir = (): string => (typeof options.dir === 'function' ? options.dir() : options.dir)
  const file = (): string => join(dir(), options.fileName ?? 'app-settings.json')
  let cache: StoredFile | undefined
  let started: { pageActions: boolean; savedAllow: boolean; asrKey: 'saved' | 'env' | 'none'; pageWindow: boolean; savedPageWindow: boolean; savedKey: string | undefined } | undefined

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
          if (r['allowPageActions'] === true) cache.allowPageActions = true
          if (r['pageWindow'] === true) cache.pageWindow = true
          if (typeof r['asrModel'] === 'string' && ASR_MODELS.includes(r['asrModel'])) cache.asrModel = r['asrModel']
          if (typeof r['asrKey'] === 'string' && r['asrKey']) cache.asrKey = r['asrKey']
        }
      }
    } catch {
      // 文件坏了当作没设置过：默认只读、没有密钥
      cache = {}
    }
    return cache
  }

  const save = (next: StoredFile): void => {
    if (!next.allowPageActions && !next.asrKey && !next.pageWindow && !next.asrModel) {
      rmSync(file(), { force: true })
      cache = next
      return
    }
    mkdirSync(dir(), { recursive: true })
    const tmp = `${file()}.tmp`
    writeFileSync(tmp, JSON.stringify(next, null, 2), { encoding: 'utf8', mode: 0o600 })
    renameSync(tmp, file())
    cache = next
  }

  const getAsrKey = (): string | undefined => {
    const stored = load().asrKey
    if (!stored || !canStore()) return undefined
    try {
      const plain = options.safeStorage.decryptString(Buffer.from(stored, 'base64')).trim()
      return plain || undefined
    } catch {
      // 换了电脑或系统账号，解不开：当作没填
      return undefined
    }
  }

  const getStatus = (): AppSettingsStatus => {
    const stored = load()
    const hasAsrKey = getAsrKey() !== undefined
    const asrKeySource: AppSettingsStatus['asrKeySource'] = hasAsrKey ? 'saved' : options.envHasAsrKey ? 'env' : 'none'
    const allowPageActions = stored.allowPageActions === true
    const pageWindow = stored.pageWindow === true
    const needsRestart = started !== undefined && (started.savedAllow !== allowPageActions || started.asrKey !== asrKeySource || started.savedKey !== getAsrKey() || started.savedPageWindow !== pageWindow)
    return {
      allowPageActions,
      pageActionsActive: started?.pageActions ?? false,
      hasAsrKey,
      asrKeySource,
      asrModel: stored.asrModel || options.envAsrModel?.trim() || DEFAULT_ASR_MODEL,
      canStoreKey: canStore(),
      needsRestart,
      pageWindow,
      pageWindowActive: started?.pageWindow ?? false
    }
  }

  const set = (input: AppSettingsInput): AppSettingsStatus => {
    const next: StoredFile = { ...load() }
    if (input.asrModel !== undefined) {
      if (!ASR_MODELS.includes(input.asrModel)) throw new Error('请选择支持的实时语音识别模型')
      next.asrModel = input.asrModel
    }
    if (typeof input.allowPageActions === 'boolean') {
      if (input.allowPageActions) next.allowPageActions = true
      else delete next.allowPageActions
    }
    if (typeof input.pageWindow === 'boolean') {
      if (input.pageWindow) next.pageWindow = true
      else delete next.pageWindow
    }
    if (typeof input.asrKey === 'string') {
      const key = input.asrKey.trim()
      if (!key) delete next.asrKey
      else {
        if (key.length > MAX_KEY) throw new Error('密钥太长了，请检查是不是粘贴错了')
        if (/\s/.test(key)) throw new Error('密钥里不能有空格或换行，请检查是不是粘贴错了')
        if (!canStore()) throw new Error('这台电脑现在不能加密保存密钥，所以没有保存')
        next.asrKey = options.safeStorage.encryptString(key).toString('base64')
      }
    }
    save(next)
    return getStatus()
  }

  return {
    getStatus,
    set,
    getAsrKey,
    markStarted: (active) => {
      started = { pageActions: active.pageActions, asrKey: active.asrKey, pageWindow: active.pageWindow ?? false, savedAllow: load().allowPageActions === true, savedPageWindow: load().pageWindow === true, savedKey: getAsrKey() }
    }
  }
}
