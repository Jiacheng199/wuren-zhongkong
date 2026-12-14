/**
 * 阿里云 OSS 的最小客户端：只有“整个写（PutObject）”“追加写（AppendObject）”和一个不带签名的 HEAD（查是不是公开可读）。
 * 签名用 V4（OSS4-HMAC-SHA256），自己用 node:crypto 算，不引入 ali-oss（它连带依赖有几 MB，我们只用两个接口）。
 * 阿里云对新开通的账号已经停用 V1 签名，所以只做 V4。
 *
 * 签名算法照官方 Go SDK（alibabacloud-oss-go-sdk-v2 的 signer/v4.go）：
 *   CanonicalRequest = 方法 \n 路径（/桶/对象，逐段编码）\n 查询串（按键排序，空值不带 =）\n 规范头（每行 name:value\n）\n 附加头（我们不用，空行）\n UNSIGNED-PAYLOAD
 *   StringToSign     = OSS4-HMAC-SHA256 \n 时间 \n 日期/地域/oss/aliyun_v4_request \n hex(sha256(CanonicalRequest))
 *   SigningKey       = HMAC("aliyun_v4"+Secret, 日期) → HMAC(地域) → HMAC("oss") → HMAC("aliyun_v4_request")
 *
 * 密钥只在算签名时用，不出现在任何返回值、错误信息里。只发 https，只发到 *.aliyuncs.com。
 */
import { createHash, createHmac } from 'node:crypto'

export interface OssCredentials {
  /** 例如 cn-hangzhou */
  region: string
  /** 例如 oss-cn-hangzhou.aliyuncs.com */
  endpoint: string
  bucket: string
  accessKeyId: string
  accessKeySecret: string
}

/** fetch 的最小形状（Electron 主进程和 Node 22 都有全局 fetch）；测试时换成假的 */
export interface FetchResponseLike {
  status: number
  headers: { get(name: string): string | null }
  text(): Promise<string>
}
export type FetchLike = (url: string, init: { method: string; headers: Record<string, string>; body?: Uint8Array; signal?: AbortSignal }) => Promise<FetchResponseLike>

export type OssFailureKind = 'network' | 'timeout' | 'auth' | 'denied' | 'notFound' | 'position' | 'notAppendable' | 'immutable' | 'clock' | 'server' | 'other'

export type OssResult =
  | { ok: true; status: number; /** 追加写成功后，下一次该从哪个位置接着写 */ nextPosition?: number }
  | { ok: false; kind: OssFailureKind; status?: number; code?: string; /** 给运营看的一句话，不含密钥 */ message: string; /** 位置对不上时，云端那个文件现在的长度 */ nextPosition?: number }

const REGION_RE = /^[a-z]{2}-[a-z0-9]+(-[a-z0-9]+)*$/

/**
 * 地域怎么填都认：cn-hangzhou / oss-cn-hangzhou / oss-cn-hangzhou.aliyuncs.com / https://桶名.oss-cn-hangzhou.aliyuncs.com/…
 * 内网域名（-internal）在直播电脑上用不了，按公网的算。
 */
export function parseEndpoint(raw: string): { ok: true; region: string; endpoint: string } | { ok: false; message: string } {
  const bad = { ok: false as const, message: '地域没认出来。请填桶所在的地域，例如 cn-hangzhou（在阿里云 OSS 控制台的桶概览里能看到 Endpoint）' }
  let text = raw.trim().toLowerCase()
  if (!text) return { ok: false, message: '还没填地域' }
  text = text.replace(/^[a-z]+:\/\//, '').replace(/[/?#].*$/, '')
  const labels = text.split('.').filter(Boolean)
  let region: string | undefined
  if (labels.length === 1) region = labels[0]!.replace(/^oss-/, '')
  else {
    if (!text.endsWith('.aliyuncs.com')) return { ok: false, message: '只支持阿里云 OSS：Endpoint 要以 aliyuncs.com 结尾，或者直接填地域（例如 cn-hangzhou）' }
    const label = labels.find((l) => l.startsWith('oss-'))
    if (!label) return bad
    region = label.slice(4)
  }
  region = region.replace(/-internal$/, '')
  if (!REGION_RE.test(region) || region === 'accelerate') return bad
  return { ok: true, region, endpoint: `oss-${region}.aliyuncs.com` }
}

/** RFC 3986：只有 A-Z a-z 0-9 - . _ ~ 不编码 */
export function uriEncode(text: string): string {
  return encodeURIComponent(text).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`)
}

/** 路径逐段编码，/ 不编码 */
export function encodePath(path: string): string {
  return path.split('/').map(uriEncode).join('/')
}

const pad = (n: number): string => String(n).padStart(2, '0')

/** 20231216T162057Z（UTC） */
export function ossDateTime(at: number): string {
  const d = new Date(at)
  return `${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}T${pad(d.getUTCHours())}${pad(d.getUTCMinutes())}${pad(d.getUTCSeconds())}Z`
}

export interface SignInput {
  method: string
  region: string
  /** 不签桶和对象时留空（本模块用不到） */
  bucket: string
  key: string
  /** 查询参数；空字符串的写成只有键（append） */
  query?: Record<string, string>
  /** 要发出去的请求头。x-oss-*、content-type、content-md5 会被签进去，别的头不签；必须已经带上 x-oss-date 和 x-oss-content-sha256 */
  headers: Record<string, string>
  accessKeyId: string
  accessKeySecret: string
  /** 和 x-oss-date 是同一个时间 */
  at: number
}

const hmac = (key: Buffer | string, data: string): Buffer => createHmac('sha256', key).update(data, 'utf8').digest()

export function canonicalQuery(query: Record<string, string> | undefined): string {
  if (!query) return ''
  return Object.entries(query)
    .map(([k, v]) => [uriEncode(k), uriEncode(v)] as const)
    .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
    .map(([k, v]) => (v === '' ? k : `${k}=${v}`))
    .join('&')
}

/** 返回 Authorization 头的值 */
export function signV4(input: SignInput): string {
  const dateTime = ossDateTime(input.at)
  const date = dateTime.slice(0, 8)
  const scope = `${date}/${input.region}/oss/aliyun_v4_request`

  const lower = new Map<string, string>()
  for (const [k, v] of Object.entries(input.headers)) lower.set(k.toLowerCase(), String(v).trim())
  const signedNames = [...lower.keys()].filter((name) => name.startsWith('x-oss-') || name === 'content-type' || name === 'content-md5').sort()
  const canonicalHeaders = signedNames.map((name) => `${name}:${lower.get(name)}\n`).join('')

  const uri = encodePath(`/${input.bucket}/${input.key}`)
  const canonicalRequest = [input.method.toUpperCase(), uri, canonicalQuery(input.query), canonicalHeaders, '', lower.get('x-oss-content-sha256') ?? 'UNSIGNED-PAYLOAD'].join('\n')
  const stringToSign = ['OSS4-HMAC-SHA256', dateTime, scope, createHash('sha256').update(canonicalRequest, 'utf8').digest('hex')].join('\n')

  const k1 = hmac(`aliyun_v4${input.accessKeySecret}`, date)
  const k2 = hmac(k1, input.region)
  const k3 = hmac(k2, 'oss')
  const k4 = hmac(k3, 'aliyun_v4_request')
  const signature = hmac(k4, stringToSign).toString('hex')

  return `OSS4-HMAC-SHA256 Credential=${input.accessKeyId}/${scope},Signature=${signature}`
}

/** 对象的地址：https://桶.地域域名/逐段编码的路径 */
export function objectUrl(creds: Pick<OssCredentials, 'bucket' | 'endpoint'>, key: string, query?: Record<string, string>): string {
  const q = canonicalQuery(query)
  return `https://${creds.bucket}.${creds.endpoint}/${encodePath(key)}${q ? `?${q}` : ''}`
}

const CODE_MESSAGES: Record<string, { kind: OssFailureKind; message: string }> = {
  InvalidAccessKeyId: { kind: 'auth', message: 'AccessKey ID 不对，或者这个子账号已经被停用' },
  SignatureDoesNotMatch: { kind: 'auth', message: 'AccessKey Secret 不对（签名没通过）' },
  AccessDenied: { kind: 'denied', message: '没有权限。检查这个子账号有没有这个桶的写入权限（oss:PutObject），以及地域是不是这个桶所在的地域' },
  NoSuchBucket: { kind: 'notFound', message: '找不到这个桶：桶名不对，或者它不在填的这个地域' },
  RequestTimeTooSkewed: { kind: 'clock', message: '这台电脑的时间不准（和阿里云差了 15 分钟以上），校准系统时间后再试' },
  PositionNotEqualToLength: { kind: 'position', message: '云端那个文件的长度和本机记的对不上' },
  ObjectNotAppendable: { kind: 'notAppendable', message: '云端已经有一个同名的普通文件，不能往后追加' },
  FileImmutable: { kind: 'immutable', message: '这个桶开了“合规保留”，不能追加写。请换一个没开保留策略的桶' },
  InvalidBucketName: { kind: 'notFound', message: '桶名不合规，请检查是不是填错了' }
}

function failureFrom(status: number, code: string | undefined, nextPosition: number | undefined): OssResult {
  const known = code ? CODE_MESSAGES[code] : undefined
  const base = { ok: false as const, status, ...(code ? { code } : {}), ...(nextPosition !== undefined ? { nextPosition } : {}) }
  if (known) return { ...base, kind: known.kind, message: known.message }
  if (status >= 500) return { ...base, kind: 'server', message: `阿里云那边暂时出错（HTTP ${status}），稍后会自动重试` }
  if (status === 403) return { ...base, kind: 'denied', message: `阿里云拒绝了这次请求（HTTP 403${code ? `，${code}` : ''}）` }
  if (status === 404) return { ...base, kind: 'notFound', message: `阿里云说找不到（HTTP 404${code ? `，${code}` : ''}）：检查桶名和地域` }
  return { ...base, kind: 'other', message: `阿里云返回了错误（HTTP ${status}${code ? `，${code}` : ''}）` }
}

function parsePosition(value: string | null): number | undefined {
  if (!value) return undefined
  const n = Number(value)
  return Number.isSafeInteger(n) && n >= 0 ? n : undefined
}

export interface OssClientOptions {
  fetch?: FetchLike
  now?: () => number
  /** 单次请求的超时，默认 20 秒 */
  timeoutMs?: number
}

export interface OssClient {
  /** 整个写一个对象（已有就覆盖） */
  put(creds: OssCredentials, key: string, body: Uint8Array, contentType: string): Promise<OssResult>
  /** 追加写：position 必须等于云端那个对象现在的长度（新对象是 0） */
  append(creds: OssCredentials, key: string, position: number, body: Uint8Array, contentType: string): Promise<OssResult>
  /** 不带签名去读这个对象的头：返回 HTTP 状态码；连不上返回 undefined。200 说明任何人都能读到它 */
  headAnonymous(creds: Pick<OssCredentials, 'bucket' | 'endpoint'>, key: string): Promise<number | undefined>
}

export function createOssClient(options: OssClientOptions = {}): OssClient {
  const doFetch: FetchLike = options.fetch ?? ((url, init) => (globalThis.fetch as unknown as FetchLike)(url, init))
  const now = options.now ?? (() => Date.now())
  const timeoutMs = options.timeoutMs ?? 20_000

  const send = async (url: string, init: { method: string; headers: Record<string, string>; body?: Uint8Array }): Promise<FetchResponseLike | { failed: 'network' | 'timeout' }> => {
    const ctl = new AbortController()
    let timedOut = false
    const timer = setTimeout(() => {
      timedOut = true
      ctl.abort()
    }, timeoutMs)
    try {
      return await doFetch(url, { ...init, signal: ctl.signal })
    } catch {
      return { failed: timedOut ? 'timeout' : 'network' }
    } finally {
      clearTimeout(timer)
    }
  }

  const signed = async (creds: OssCredentials, method: string, key: string, query: Record<string, string> | undefined, body: Uint8Array, contentType: string): Promise<OssResult> => {
    const at = now()
    const headers: Record<string, string> = {
      'content-type': contentType,
      'x-oss-date': ossDateTime(at),
      'x-oss-content-sha256': 'UNSIGNED-PAYLOAD'
    }
    headers['authorization'] = signV4({ method, region: creds.region, bucket: creds.bucket, key, query, headers, accessKeyId: creds.accessKeyId, accessKeySecret: creds.accessKeySecret, at })
    const res = await send(objectUrl(creds, key, query), { method, headers, body })
    if ('failed' in res) {
      return res.failed === 'timeout'
        ? { ok: false, kind: 'timeout', message: `上传超时（${Math.round(timeoutMs / 1000)} 秒没传完），检查网络` }
        : { ok: false, kind: 'network', message: '连不上阿里云 OSS，检查网络，以及地域有没有填对' }
    }
    const nextPosition = parsePosition(res.headers.get('x-oss-next-append-position'))
    if (res.status >= 200 && res.status < 300) return { ok: true, status: res.status, ...(nextPosition !== undefined ? { nextPosition } : {}) }
    let code: string | undefined
    try {
      // 只取错误码。错误正文里可能带签名用的原文，不往外传
      code = /<Code>([A-Za-z0-9.]+)<\/Code>/.exec(await res.text())?.[1]
    } catch {
      code = undefined
    }
    return failureFrom(res.status, code, nextPosition)
  }

  return {
    put: (creds, key, body, contentType) => signed(creds, 'PUT', key, undefined, body, contentType),
    append: (creds, key, position, body, contentType) => signed(creds, 'POST', key, { append: '', position: String(position) }, body, contentType),
    async headAnonymous(creds, key) {
      const res = await send(objectUrl(creds, key), { method: 'HEAD', headers: {} })
      return 'failed' in res ? undefined : res.status
    }
  }
}
