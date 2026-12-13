/**
 * 升级地址从哪里来，按顺序：
 * 1. 环境变量 WZK_UPDATE_URL（调试用）
 * 2. 用户数据目录里的 update.json（Windows 上是 %APPDATA%\无人中控台\update.json），例如：
 *    { "url": "https://example.com/wuren-zhongkong/", "headers": { "Referer": "..." } }
 *    - 只写 headers 不写 url：用打进安装包的地址，加上这些请求头
 *    - { "disabled": true }：这台电脑不检查升级
 * 3. 打进安装包的地址：打包时的 UPDATE_BASE_URL，由 electron-builder 写进 resources\app-update.yml
 *    （没配时那里是占位的 update.invalid，当作没有）
 * 都没有就返回 null：完全不检查升级。
 *
 * 访问令牌绝不打进安装包；如果升级服务器要令牌，就写在每台电脑自己的 update.json 里。
 * 只接受 https：升级包没有代码签名，只靠 latest.yml 里的校验值，明文 http 会被中途替换。
 */
export interface UpdateSource {
  /** 放 latest.yml 和安装包的目录地址，以 / 结尾 */
  url: string
  /** 请求升级服务器时带的请求头（可选） */
  headers?: Record<string, string>
  /** 地址从哪来的，写日志用 */
  from: 'env' | 'update.json' | 'baked'
}

export interface ResolveDeps {
  env: Record<string, string | undefined>
  /** 读 update.json 的内容；文件不存在返回 null */
  readConfigFile: () => string | null
  /** 读安装包里 resources\app-update.yml 的内容；文件不存在返回 null（开发版就没有） */
  readBakedConfig?: () => string | null
  warn?: (message: string) => void
}

/** 打包时没配升级地址，electron-builder.yml 里写的占位地址就用这个域名 */
const PLACEHOLDER_HOST_SUFFIX = '.invalid'

export function normalizeUrl(raw: unknown): string | null {
  if (typeof raw !== 'string') return null
  const trimmed = raw.trim()
  if (!trimmed) return null
  let url: URL
  try {
    url = new URL(trimmed)
  } catch {
    return null
  }
  if (url.protocol !== 'https:') return null
  if (url.hostname.endsWith(PLACEHOLDER_HOST_SUFFIX)) return null
  return url.href.endsWith('/') ? url.href : `${url.href}/`
}

function normalizeHeaders(raw: unknown): Record<string, string> | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const out: Record<string, string> = {}
  for (const [k, v] of Object.entries(raw)) if (typeof v === 'string' && k.trim()) out[k.trim()] = v
  return Object.keys(out).length ? out : undefined
}

/** 从 app-update.yml 里取 url 这一行（electron-builder 生成的，格式固定，不用整套 YAML 解析） */
export function parseBakedUrl(yml: string): string | null {
  const m = /^url:[ \t]*(.+?)[ \t]*$/m.exec(yml)
  if (!m) return null
  let value = m[1]!
  if ((value.startsWith("'") && value.endsWith("'")) || (value.startsWith('"') && value.endsWith('"'))) value = value.slice(1, -1)
  return normalizeUrl(value)
}

function safeRead(read: (() => string | null) | undefined, what: string, warn: (m: string) => void): string | null {
  if (!read) return null
  try {
    return read()
  } catch {
    warn(`读不了${what}`)
    return null
  }
}

export function resolveUpdateSource(deps: ResolveDeps): UpdateSource | null {
  const r = resolveUpdateSourceWithReason(deps)
  return 'source' in r ? r.source : null
}

/** 同 resolveUpdateSource，没有地址时说明原因（给界面显示“为什么不能在线升级”） */
export function resolveUpdateSourceWithReason(deps: ResolveDeps): { source: UpdateSource } | { reason: string } {
  const r = resolveInner(deps)
  return r ? (typeof r === 'string' ? { reason: r } : { source: r }) : { reason: '这个安装包没带升级地址（打包时没配 UPDATE_BASE_URL），这台电脑也没有配 update.json' }
}

function resolveInner(deps: ResolveDeps): UpdateSource | string | null {
  const warn = deps.warn ?? (() => {})

  // 1. 环境变量
  const fromEnv = deps.env['WZK_UPDATE_URL']
  if (fromEnv !== undefined && fromEnv.trim() !== '') {
    const url = normalizeUrl(fromEnv)
    if (url) return { url, from: 'env' }
    warn('WZK_UPDATE_URL 不是 https 地址，不检查升级')
    return '环境变量 WZK_UPDATE_URL 不是 https 地址'
  }

  // 2. update.json
  let headers: Record<string, string> | undefined
  const text = safeRead(deps.readConfigFile, ' update.json', warn)
  if (text !== null) {
    let parsed: unknown = null
    try {
      parsed = JSON.parse(text)
    } catch {
      warn('update.json 不是合法的 JSON，忽略它')
    }
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const obj = parsed as { url?: unknown; headers?: unknown; disabled?: unknown }
      if (obj.disabled === true) {
        warn('update.json 里写了 disabled，这台电脑不检查升级')
        return '这台电脑的 update.json 里关掉了在线升级（disabled）'
      }
      headers = normalizeHeaders(obj.headers)
      if (obj.url !== undefined && obj.url !== '') {
        const url = normalizeUrl(obj.url)
        if (url) return headers ? { url, headers, from: 'update.json' } : { url, from: 'update.json' }
        warn('update.json 里的 url 不是 https 地址，改用安装包里的地址')
      }
    }
  }

  // 3. 打进安装包的地址
  const yml = safeRead(deps.readBakedConfig, '安装包里的 app-update.yml', warn)
  const baked = yml === null ? null : parseBakedUrl(yml)
  if (baked) return headers ? { url: baked, headers, from: 'baked' } : { url: baked, from: 'baked' }
  return null
}
