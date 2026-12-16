/**
 * 回复模型的接口设置：地址、模型名明文存，密钥用系统加密存储（Electron safeStorage）加密后存，
 * 单独一个文件（默认 <userData>/model-api.json），不进 session-config.json。
 *
 * 密钥只写不读：getStatus、set 的返回值、抛出的错误、日志里都没有密钥；只有 getEffective 给主进程里发请求的模型客户端用。
 * 界面没填时退回环境变量（开发用）：WZK_LLM_URL、WZK_LLM_MODEL、WZK_LLM_KEY（密钥再退回 DASHSCOPE_API_KEY）。
 * 安装版不认这些环境变量：环境变量谁都能设，认了就可能把评论文字和密钥发到别处。
 */
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { IPC } from '@shared/ipc'
import type { ModelApiInput, ModelApiStatus, ModelApiTestResult, ModelListResult, ModelPurpose } from '@shared/types'

/** Electron safeStorage 用到的那几个方法；单元测试传假的 */
export interface SafeStorageLike {
  isEncryptionAvailable(): boolean
  encryptString(plain: string): Buffer
  decryptString(encrypted: Buffer): string
}

export type Env = Record<string, string | undefined>

export interface ModelApiStoreOptions {
  /** 存盘目录；传函数时到第一次读写才取 */
  dir: string | (() => string)
  safeStorage: SafeStorageLike
  env?: Env
  /** 安装版：不认环境变量，也不允许 http 地址 */
  isPackaged?: boolean
  fileName?: string
}

export interface ModelApiEffective {
  url: string
  model: string
  key: string
}

export interface ModelApiStore {
  getStatus(): ModelApiStatus
  /** 不合法时抛出一句给运营看的话（不含密钥） */
  set(input: ModelApiInput): ModelApiStatus
  /** 现在生效的地址、模型名和密钥；没配好返回 undefined。只给主进程里的模型客户端用，不要传给界面 */
  /** 这个用途该用的地址、模型名、密钥；没填好是 undefined。不传按 reply */
  getEffective(purpose?: ModelPurpose): ModelApiEffective | undefined
  subscribe(listener: (status: ModelApiStatus) => void): () => void
}

/** 存盘的样子。key 是 safeStorage 加密后的 base64 */
interface StoredFile {
  url: string
  model: string
  key?: string
}

const MAX_URL = 500
const MAX_MODEL = 100
const MAX_KEY = 500

/** 地址校验：https；开发版另外允许 http://localhost、http://127.0.0.1。不合法时返回给运营看的话 */
export function checkModelApiUrl(raw: string, isPackaged: boolean): string | undefined {
  const url = raw.trim()
  if (!url) return '没填接口地址'
  if (url.length > MAX_URL) return '接口地址太长了'
  let u: URL
  try {
    u = new URL(url)
  } catch {
    return '接口地址格式不对，要以 https:// 开头，例如 https://example.com/v1'
  }
  if (u.username || u.password) return '接口地址里不要带用户名和密码，密钥填在 API Key 里'
  if (u.protocol === 'https:') return undefined
  const local = u.hostname === 'localhost' || u.hostname === '127.0.0.1'
  if (u.protocol === 'http:' && local && !isPackaged) return undefined
  return '接口地址要以 https:// 开头（开发时可以用 http://localhost 或 http://127.0.0.1）'
}

export function createModelApiStore(options: ModelApiStoreOptions): ModelApiStore {
  const isPackaged = options.isPackaged ?? false
  const env: Env = isPackaged ? {} : (options.env ?? {})
  const listeners = new Set<(s: ModelApiStatus) => void>()
  let resolvedDir: string | undefined
  const dir = (): string => (resolvedDir ??= typeof options.dir === 'function' ? options.dir() : options.dir)
  const file = (): string => join(dir(), options.fileName ?? 'model-api.json')
  let cache: StoredFile | null | undefined

  const canStoreKey = (): boolean => {
    try {
      return options.safeStorage.isEncryptionAvailable()
    } catch {
      return false
    }
  }

  function load(): StoredFile | null {
    if (cache !== undefined) return cache
    cache = null
    try {
      if (!existsSync(file())) return cache
      const raw: unknown = JSON.parse(readFileSync(file(), 'utf8'))
      if (raw && typeof raw === 'object') {
        const r = raw as Record<string, unknown>
        if (typeof r.url === 'string' && typeof r.model === 'string') {
          cache = { url: r.url, model: r.model, ...(typeof r.key === 'string' && r.key ? { key: r.key } : {}) }
        }
      }
    } catch {
      // 文件坏了：当作没填，不影响启动（不打印内容，里面可能有加密后的密钥）
      cache = null
    }
    return cache
  }

  function save(next: StoredFile | null): void {
    cache = next
    if (!next) {
      try {
        if (existsSync(file())) unlinkSync(file())
      } catch {
        /* 删不掉也不影响 */
      }
      return
    }
    mkdirSync(dir(), { recursive: true })
    const tmp = `${file()}.tmp`
    const text = JSON.stringify(next, null, 2)
    writeFileSync(tmp, text, { encoding: 'utf8', mode: 0o600 })
    try {
      renameSync(tmp, file())
    } catch {
      // Windows 上目标文件被锁时退回直接覆盖写
      writeFileSync(file(), text, { encoding: 'utf8', mode: 0o600 })
      try {
        unlinkSync(tmp)
      } catch {
        /* 不影响 */
      }
    }
    try {
      chmodSync(file(), 0o600)
    } catch {
      /* Windows 上不支持也没关系 */
    }
  }

  function decryptKey(stored: StoredFile): string | undefined {
    if (!stored.key || !canStoreKey()) return undefined
    try {
      const key = options.safeStorage.decryptString(Buffer.from(stored.key, 'base64'))
      return key || undefined
    } catch {
      // 换了电脑、换了系统账号就解不开：当作没填密钥
      return undefined
    }
  }

  const envUrl = (): string => (env['WZK_LLM_URL'] ?? '').trim()
  const envModel = (): string => (env['WZK_LLM_MODEL'] ?? '').trim()
  const envKey = (): string => (env['WZK_LLM_KEY'] || env['DASHSCOPE_API_KEY'] || '').trim()

  function getStatus(): ModelApiStatus {
    const stored = load()
    if (stored && stored.url && stored.model) {
      return { url: stored.url, model: stored.model, hasKey: !!decryptKey(stored), canStoreKey: canStoreKey(), source: 'saved' }
    }
    if (envUrl() && envModel()) return { url: envUrl(), model: envModel(), hasKey: !!envKey(), canStoreKey: canStoreKey(), source: 'env' }
    return { url: '', model: '', hasKey: false, canStoreKey: canStoreKey(), source: 'none' }
  }

  return {
    getStatus,
    set(input) {
      const url = typeof input?.url === 'string' ? input.url.trim() : ''
      const model = typeof input?.model === 'string' ? input.model.trim() : ''
      const key = typeof input?.key === 'string' ? input.key.trim() : undefined
      if (input?.key !== undefined && typeof input.key !== 'string') throw new Error('API Key 格式不对')

      // 地址、模型名、密钥都清空：清除界面里的设置（退回环境变量或没配）
      if (!url && !model && (key === undefined || key === '')) {
        save(null)
      } else {
        const urlProblem = checkModelApiUrl(url, isPackaged)
        if (urlProblem) throw new Error(urlProblem)
        if (!model) throw new Error('没填模型名')
        if (model.length > MAX_MODEL) throw new Error('模型名太长了')
        if (key && key.length > MAX_KEY) throw new Error('API Key 太长了，请检查有没有多粘贴了别的内容')
        const prev = load()
        const next: StoredFile = { url, model }
        if (key === undefined) {
          if (prev?.key) next.key = prev.key // 不传 = 不改
        } else if (key && canStoreKey()) {
          next.key = options.safeStorage.encryptString(key).toString('base64')
        }
        // key 是空字符串 = 清除；这台电脑不能加密时不保存密钥（界面上已说明）
        save(next)
      }
      const status = getStatus()
      listeners.forEach((l) => l(status))
      return status
    },
    getEffective() {
      const stored = load()
      if (stored && stored.url && stored.model) {
        const key = decryptKey(stored)
        return key ? { url: stored.url, model: stored.model, key } : undefined
      }
      if (envUrl() && envModel() && envKey()) return { url: envUrl(), model: envModel(), key: envKey() }
      return undefined
    },
    subscribe(listener) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    }
  }
}

/** ipcMain 里用到的那一点 */
export interface IpcMainLike {
  handle(channel: string, listener: (event: unknown, ...args: unknown[]) => unknown): void
}

/**
 * 注册三个通道：读状态、保存、测试连接。test 由外面注入（真正发请求的是模型客户端）。
 * 返回给界面的只有状态，没有密钥。
 */
export function registerModelApiIpc(options: { ipcMain: IpcMainLike; store: ModelApiStore; test: () => Promise<ModelApiTestResult> }): void {
  const { ipcMain, store, test } = options
  ipcMain.handle(IPC.getModelApi, () => store.getStatus())
  ipcMain.handle(IPC.setModelApi, (_e, input: unknown) => {
    if (!input || typeof input !== 'object') throw new Error('接口设置格式不对')
    const r = input as Record<string, unknown>
    const clean: ModelApiInput = { url: typeof r.url === 'string' ? r.url : '', model: typeof r.model === 'string' ? r.model : '' }
    if (r.key !== undefined) {
      if (typeof r.key !== 'string') throw new Error('API Key 格式不对')
      clean.key = r.key
    }
    return store.set(clean)
  })
  // 返回的说明文字万一带上了密钥原文（比如服务商把请求头回显在报错里），换成 ***
  const scrub = (text: string): string => {
    const key = store.getEffective()?.key
    return key && key.length >= 4 ? text.split(key).join('***') : text
  }
  ipcMain.handle(IPC.listModels, (): ModelListResult => ({ ok: false, models: [], message: '还没做好' }))
  ipcMain.handle(IPC.testModelApi, async (): Promise<ModelApiTestResult> => {
    try {
      const r = await test()
      return { ...r, message: scrub(String(r.message ?? '')) }
    } catch (e) {
      return { ok: false, message: scrub(`测试没做成：${e instanceof Error ? e.message : String(e)}`) }
    }
  })
}
