/**
 * AI 模型的接口设置：接口只有一份（地址、密钥），“回复评论”和“判断主播意思”各有各的模型名（CLAUDE.md 第 28 条）。
 * 地址、模型名明文存，密钥用系统加密存储（Electron safeStorage）加密后存，
 * 单独一个文件（默认 <userData>/model-api.json），不进 session-config.json。
 *
 * 密钥只写不读：getStatus、set 的返回值、抛出的错误、日志里都没有密钥；只有 getEffective、getConnection、getSecrets 带密钥，
 * 只给主进程用（发请求，和从文字里抹掉密钥）。
 *
 * 密钥可以借用“语音服务密钥”（阿里云百炼），但只借给百炼自己的地址：每次取用都重新核对主机名，不是就不借。
 *
 * 界面没填时退回环境变量（开发用）：WZK_LLM_URL、WZK_LLM_MODEL、WZK_LLM_KEY（地址是百炼的，密钥再退回 DASHSCOPE_API_KEY）。
 * 安装版不认这些环境变量：环境变量谁都能设，认了就可能把评论文字和密钥发到别处。
 */
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { IPC } from '@shared/ipc'
import type { UsageFeature } from '../admin/usage'
import type { ModelApiInput, ModelApiStatus, ModelApiTestResult, ModelHealth, ModelListResult, ModelPurpose, ModelUse } from '@shared/types'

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
  /** 取“语音服务密钥”。每次要用时才调，不缓存；没有返回 undefined */
  getAsrKey?: () => string | undefined
  /** 安装版：不认环境变量，也不允许 http 地址 */
  isPackaged?: boolean
  fileName?: string
  onUsage?: ModelApiEffective['onUsage']
  /** 每次用模型的结果（试一下的不算），给 modelHealth.ts 记 */
  onCall?: ModelApiEffective['onCall']
}

/** 问了模型一次的结果。只有用的哪个、多久、为什么没成，没有问了什么、答了什么，也没有密钥 */
export interface ModelCall {
  feature: ModelUse
  model: string
  url: string
  ms: number
  /** 没答上来的原因；没有就是答上来了 */
  failure?: ModelFailure
}
export interface ModelFailure {
  kind: 'timeout' | 'error' | 'invalid'
  /** 出错的原话（密钥已抹掉） */
  error: string
  /** 接口返回的 HTTP 状态；没有就是没连上 */
  status?: number
  /** 最多等多久（毫秒），超时才有 */
  limitMs?: number
  /** 起草评论回复时开着 DeepSeek 的“深度思考” */
  thinking?: true
}

export interface ModelApiEffective {
  thinking?: boolean
  testing?: boolean
  onCall?: (call: ModelCall) => void
  onUsage?: (model: string, usage: unknown, feature: UsageFeature, url: string) => void
  url: string
  model: string
  key: string
}

/** 接口的地址和密钥，不管模型名填没填（读模型列表用） */
export type ModelApiConnection = Pick<ModelApiEffective, 'url' | 'key'>

export interface ModelApiStore {
  getStatus(): ModelApiStatus
  /** 不合法时抛出一句给运营看的话（不含密钥） */
  set(input: ModelApiInput): ModelApiStatus
  /**
   * 这个用途现在该用的地址、模型名和密钥；没配好返回 undefined。不传按 reply；intent 没填模型名就用回复的。
   * 只给主进程里的模型客户端用，不要传给界面
   */
  getEffective(purpose?: ModelPurpose): ModelApiEffective | undefined
  /** 现在的地址和密钥；缺一样就是 undefined。不要传给界面 */
  getConnection(): ModelApiConnection | undefined
  /** 手上所有可能被用到的密钥原文（自己填的、语音服务的、环境变量里的），只用来从文字里抹掉它们 */
  getSecrets(): string[]
  subscribe(listener: (status: ModelApiStatus) => void): () => void
}

/** 存盘的样子。key 是 safeStorage 加密后的 base64 */
interface StoredFile {
  url: string
  model: string
  /** 判断主播意思用的模型；旧文件没有这一项 */
  intentModel?: string
  thinking?: true
  /** 借用语音服务密钥；旧文件没有这一项 */
  useAsrKey?: true
  key?: string
}

const MAX_URL = 500
/** 模型名最长多少个字；读模型列表时也按这个过滤 */
export const MAX_MODEL = 100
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

/** 阿里云百炼的接口主机名。只认这两个，多一个字都不算 */
const BAILIAN_HOSTS: readonly string[] = ['dashscope.aliyuncs.com', 'dashscope-intl.aliyuncs.com']

/** 这个地址是不是阿里云百炼的（https，主机名正好对上）。只有是，才可以把语音服务密钥发过去 */
export function isBailianUrl(raw: string): boolean {
  try {
    const u = new URL(raw.trim())
    return u.protocol === 'https:' && BAILIAN_HOSTS.includes(u.hostname)
  } catch {
    return false
  }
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
          const intentModel = typeof r.intentModel === 'string' ? r.intentModel.trim() : ''
          cache = {
            url: r.url,
            model: r.model,
            ...(intentModel ? { intentModel } : {}),
            ...(r.thinking === true ? { thinking: true } : {}),
            ...(r.useAsrKey === true ? { useAsrKey: true } : {}),
            ...(typeof r.key === 'string' && r.key ? { key: r.key } : {})
          }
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
  // 语音服务密钥只发给百炼：开发时用环境变量填的地址也一样
  const envKey = (): string => (env['WZK_LLM_KEY'] || (isBailianUrl(envUrl()) ? env['DASHSCOPE_API_KEY'] : '') || '').trim()

  const asrKey = (): string | undefined => {
    try {
      return options.getAsrKey?.()?.trim() || undefined
    } catch {
      return undefined
    }
  }
  /** 现在是不是在借语音服务密钥：选了借用，而且此刻的地址就是百炼的 */
  const borrowing = (stored: StoredFile): boolean => stored.useAsrKey === true && isBailianUrl(stored.url)
  // 选了借用、但语音密钥没填：就是没有密钥，不悄悄换成以前自己填的那一份
  const savedKey = (stored: StoredFile): string | undefined => (borrowing(stored) ? asrKey() : decryptKey(stored))

  function getStatus(): ModelApiStatus {
    const stored = load()
    const canUseAsrKey = (url: string): boolean => isBailianUrl(url) && asrKey() !== undefined
    if (stored?.url) {
      return {
        url: stored.url,
        model: stored.model,
        ...(stored.intentModel ? { intentModel: stored.intentModel } : {}),
        ...(stored.thinking ? { thinking: true } : {}),
        useAsrKey: borrowing(stored),
        canUseAsrKey: canUseAsrKey(stored.url),
        hasKey: !!savedKey(stored),
        canStoreKey: canStoreKey(),
        source: 'saved'
      }
    }
    const fromEnv = !!envUrl() && !!envModel()
    return {
      url: fromEnv ? envUrl() : '',
      model: fromEnv ? envModel() : '',
      useAsrKey: false,
      canUseAsrKey: fromEnv && canUseAsrKey(envUrl()),
      hasKey: fromEnv && !!envKey(),
      canStoreKey: canStoreKey(),
      source: fromEnv ? 'env' : 'none'
    }
  }

  function getConnection(): ModelApiConnection | undefined {
    const stored = load()
    if (stored?.url) {
      const key = savedKey(stored)
      return key ? { url: stored.url, key } : undefined
    }
    return envUrl() && envModel() && envKey() ? { url: envUrl(), key: envKey() } : undefined
  }

  return {
    getStatus,
    set(input) {
      const url = typeof input?.url === 'string' ? input.url.trim() : ''
      const model = typeof input?.model === 'string' ? input.model.trim() : ''
      const key = typeof input?.key === 'string' ? input.key.trim() : undefined
      if (input?.key !== undefined && typeof input.key !== 'string') throw new Error('API Key 格式不对')
      if (input?.intentModel !== undefined && typeof input.intentModel !== 'string') throw new Error('模型名格式不对')
      if (input?.thinking !== undefined && typeof input.thinking !== 'boolean') throw new Error('深度思考设置格式不对')
      if (input?.useAsrKey !== undefined && typeof input.useAsrKey !== 'boolean') throw new Error('接口设置格式不对')

      // 地址、模型名、密钥都清空：清除界面里的设置（退回环境变量或没配）
      if (!url && !model && !key && !input?.intentModel?.trim() && !input?.useAsrKey) {
        save(null)
      } else {
        const urlProblem = checkModelApiUrl(url, isPackaged)
        if (urlProblem) throw new Error(urlProblem)
        // 模型名可以先空着：要先存地址和密钥，才读得到可用的模型列表
        const prev = load()
        const intentModel = (input.intentModel ?? prev?.intentModel ?? '').trim() // 不传 = 不改，空字符串 = 清除
        if (model.length > MAX_MODEL || intentModel.length > MAX_MODEL) throw new Error('模型名太长了')
        if (key && key.length > MAX_KEY) throw new Error('API Key 太长了，请检查有没有多粘贴了别的内容')
        if (input.useAsrKey && !isBailianUrl(url)) throw new Error('接口地址不是阿里云百炼的，不能用语音服务密钥，请另外填 API Key')
        // 没说要改时沿用原来的；但地址换成了别家就不再借用
        const useAsrKey = input.useAsrKey ?? (prev?.useAsrKey === true && isBailianUrl(url))
        const next: StoredFile = { url, model, ...(intentModel ? { intentModel } : {}), ...(useAsrKey ? { useAsrKey: true } : {}) }
        if (input.thinking ?? (prev?.url === url && prev.thinking)) next.thinking = true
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
    getEffective(purpose = 'reply') {
      const conn = getConnection()
      if (!conn) return undefined
      const stored = load()
      const models = stored?.url ? stored : { model: envModel(), intentModel: undefined }
      const model = (purpose === 'intent' && models.intentModel) || models.model
      if (!model) return undefined
      const api: ModelApiEffective = { ...conn, model }
      if (stored?.thinking) api.thinking = true
      if (options.onUsage) api.onUsage = options.onUsage
      if (options.onCall) api.onCall = options.onCall
      return api
    },
    getConnection,
    getSecrets() {
      const stored = load()
      const all = [stored ? decryptKey(stored) : undefined, asrKey(), env['WZK_LLM_KEY']?.trim(), env['DASHSCOPE_API_KEY']?.trim()]
      return [...new Set(all.filter((k): k is string => !!k))]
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
 * 注册五个通道：读状态、保存、按用途测试、读模型列表、最近答得怎么样。test、list、health 由外面注入（见 modelProbe.ts、modelHealth.ts）。
 * 返回给界面的东西里没有密钥。
 */
export function registerModelApiIpc(options: {
  ipcMain: IpcMainLike
  store: ModelApiStore
  test: (purpose: ModelPurpose) => Promise<ModelApiTestResult>
  list: () => Promise<ModelListResult>
  health?: () => ModelHealth
}): void {
  const { ipcMain, store, test, list } = options
  ipcMain.handle(IPC.getModelHealth, () => options.health?.() ?? {})
  ipcMain.handle(IPC.getModelApi, () => store.getStatus())
  ipcMain.handle(IPC.setModelApi, (_e, input: unknown) => {
    if (!input || typeof input !== 'object') throw new Error('接口设置格式不对')
    const r = input as Record<string, unknown>
    const clean: ModelApiInput = { url: typeof r.url === 'string' ? r.url : '', model: typeof r.model === 'string' ? r.model : '' }
    // 这几项类型不对时由 set 抛错
    if (r.intentModel !== undefined) clean.intentModel = r.intentModel as string
    if (r.thinking !== undefined) clean.thinking = r.thinking as boolean
    if (r.useAsrKey !== undefined) clean.useAsrKey = r.useAsrKey as boolean
    if (r.key !== undefined) clean.key = r.key as string
    return store.set(clean)
  })
  /**
   * 返回的文字万一带上了密钥原文（比如服务商把请求头回显在报错里），换成 ***。
   * 请求途中密钥可能被改掉，所以发请求前后的密钥都要抹。
   */
  const scrubber = (): ((text: string) => string) => {
    const before = store.getSecrets()
    return (text) => {
      // 长的先换：一个密钥正好是另一个的一部分时，不留下半截
      const keys = [...new Set([...before, ...store.getSecrets()])].filter((k) => k.length >= 4).sort((a, b) => b.length - a.length)
      return keys.reduce((t, k) => t.split(k).join('***'), text)
    }
  }
  const errorText = (e: unknown): string => (e instanceof Error ? e.message : String(e))
  ipcMain.handle(IPC.listModels, async (): Promise<ModelListResult> => {
    const scrub = scrubber()
    try {
      const r = await list()
      return { ok: r.ok, models: r.models.map(scrub), ...(r.message !== undefined ? { message: scrub(r.message) } : {}) }
    } catch (e) {
      return { ok: false, models: [], message: scrub(`没读到模型列表：${errorText(e)}`) }
    }
  })
  ipcMain.handle(IPC.testModelApi, async (_e, purpose: unknown): Promise<ModelApiTestResult> => {
    const scrub = scrubber()
    try {
      const r = await test(purpose === 'intent' ? 'intent' : 'reply')
      return { ...r, message: scrub(String(r.message ?? '')) }
    } catch (e) {
      return { ok: false, message: scrub(`测试没做成：${errorText(e)}`) }
    }
  })
}
