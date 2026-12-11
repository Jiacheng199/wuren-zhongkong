/**
 * 升级地址从哪里来：
 * 1. 环境变量 WZK_UPDATE_URL（调试用）
 * 2. 用户数据目录里的 update.json（Windows 上是 %APPDATA%\无人中控台\update.json），例如：
 *    { "url": "https://example.com/wuren-zhongkong/", "headers": { "Authorization": "Bearer ..." } }
 * 都没有就返回 null：完全不检查升级。
 *
 * 访问令牌绝不打进安装包；如果升级服务器要令牌，就写在每台电脑自己的 update.json 里。
 * 只接受 https：升级包没有代码签名，只靠 latest.yml 里的校验值，明文 http 会被中途替换。
 */
export interface UpdateSource {
  /** 放 latest.yml 和安装包的目录地址，以 / 结尾 */
  url: string
  /** 请求升级服务器时带的请求头（可选，比如私有服务器要的令牌） */
  headers?: Record<string, string>
}

export interface ResolveDeps {
  env: Record<string, string | undefined>
  /** 读 update.json 的内容；文件不存在返回 null */
  readConfigFile: () => string | null
  warn?: (message: string) => void
}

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
  return url.href.endsWith('/') ? url.href : `${url.href}/`
}

function normalizeHeaders(raw: unknown): Record<string, string> | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const out: Record<string, string> = {}
  for (const [k, v] of Object.entries(raw)) if (typeof v === 'string' && k.trim()) out[k.trim()] = v
  return Object.keys(out).length ? out : undefined
}

export function resolveUpdateSource(deps: ResolveDeps): UpdateSource | null {
  const warn = deps.warn ?? (() => {})
  const fromEnv = deps.env['WZK_UPDATE_URL']
  if (fromEnv !== undefined && fromEnv.trim() !== '') {
    const url = normalizeUrl(fromEnv)
    if (url) return { url }
    warn('WZK_UPDATE_URL 不是 https 地址，不检查升级')
    return null
  }

  let text: string | null
  try {
    text = deps.readConfigFile()
  } catch {
    warn('读不了 update.json，不检查升级')
    return null
  }
  if (text === null) return null
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    warn('update.json 不是合法的 JSON，不检查升级')
    return null
  }
  if (!parsed || typeof parsed !== 'object') return null
  const obj = parsed as { url?: unknown; headers?: unknown }
  if (obj.url === undefined || obj.url === '') return null
  const url = normalizeUrl(obj.url)
  if (!url) {
    warn('update.json 里的 url 不是 https 地址，不检查升级')
    return null
  }
  const headers = normalizeHeaders(obj.headers)
  return headers ? { url, headers } : { url }
}
