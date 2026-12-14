/**
 * 测试用的假东西：假的 OSS 服务（内存里，按真实的追加写规则应答）、假的加密存储。
 * 不连网；这里出现的桶名、密钥都是编的。
 */
import type { FetchLike, FetchResponseLike } from './oss'
import type { SafeStorageLike } from './settings'

export const TEST_SECRET = 'TestSecretValue0123456789abcdef'
export const TEST_KEY_ID = 'TESTKEYID0123456789'

/** 可逆的假加密：能看出存进文件的不是原文 */
export function fakeSafeStorage(available = true): SafeStorageLike {
  return {
    isEncryptionAvailable: () => available,
    encryptString: (plain) => Buffer.from(`enc:${Buffer.from(plain, 'utf8').toString('hex')}`, 'utf8'),
    decryptString: (buf) => {
      const text = buf.toString('utf8')
      if (!text.startsWith('enc:')) throw new Error('解不开')
      return Buffer.from(text.slice(4), 'hex').toString('utf8')
    }
  }
}

export interface FakeRequest {
  method: string
  url: string
  key: string
  query: string
  headers: Record<string, string>
  body: Buffer
}

export interface FakeOss {
  fetch: FetchLike
  /** 桶里的对象 */
  objects: Map<string, Buffer>
  /** 收到的全部请求（断网时的不算） */
  requests: FakeRequest[]
  /** 断网：所有请求都失败 */
  offline: boolean
  /** 公开可读：不带签名也读得到 */
  publicRead: boolean
  /** 接下来这么多次写入：服务端照常写进去，但回音丢了（客户端看到的是网络错误） */
  loseResponses: number
  /** 固定返回这个错误（HTTP 状态码 + 错误码），直到清掉 */
  failWith: { status: number; code: string } | undefined
  text(key: string): string
  keys(): string[]
}

function response(status: number, headers: Record<string, string> = {}, body = ''): FetchResponseLike {
  const lower = new Map(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]))
  return { status, headers: { get: (name) => lower.get(name.toLowerCase()) ?? null }, text: async () => body }
}

const errorXml = (code: string): string => `<?xml version="1.0" encoding="UTF-8"?><Error><Code>${code}</Code><Message>test</Message><StringToSign>should-not-leak</StringToSign></Error>`

export function createFakeOss(bucket = 'test-bucket', region = 'cn-test'): FakeOss {
  const host = `${bucket}.oss-${region}.aliyuncs.com`
  const appendable = new Set<string>()
  const oss: FakeOss = {
    objects: new Map(),
    requests: [],
    offline: false,
    publicRead: false,
    loseResponses: 0,
    failWith: undefined,
    text: (key) => oss.objects.get(key)?.toString('utf8') ?? '',
    keys: () => [...oss.objects.keys()].sort(),
    fetch: async (url, init) => {
      if (oss.offline) throw new Error('fetch failed')
      const u = new URL(url)
      if (u.protocol !== 'https:' || u.hostname !== host) throw new Error(`假 OSS 收到了发往别处的请求：${u.hostname}`)
      const key = decodeURIComponent(u.pathname.slice(1))
      const body = Buffer.from(init.body ?? new Uint8Array())
      const headers = Object.fromEntries(Object.entries(init.headers).map(([k, v]) => [k.toLowerCase(), v]))
      oss.requests.push({ method: init.method, url, key, query: u.search, headers, body })

      if (init.method === 'HEAD') {
        if (headers['authorization']) return response(oss.objects.has(key) ? 200 : 404)
        return response(oss.publicRead && oss.objects.has(key) ? 200 : 403)
      }
      if (!/^OSS4-HMAC-SHA256 Credential=/.test(headers['authorization'] ?? '')) return response(403, {}, errorXml('AccessDenied'))
      if (oss.failWith) return response(oss.failWith.status, {}, errorXml(oss.failWith.code))

      const lose = (): boolean => {
        if (oss.loseResponses <= 0) return false
        oss.loseResponses -= 1
        return true
      }
      if (init.method === 'PUT') {
        oss.objects.set(key, body)
        appendable.delete(key)
        if (lose()) throw new Error('fetch failed')
        return response(200)
      }
      if (init.method === 'POST' && u.searchParams.has('append')) {
        const existing = oss.objects.get(key)
        if (existing && !appendable.has(key)) return response(409, {}, errorXml('ObjectNotAppendable'))
        const length = existing?.length ?? 0
        const position = Number(u.searchParams.get('position'))
        if (position !== length) return response(409, { 'x-oss-next-append-position': String(length) }, errorXml('PositionNotEqualToLength'))
        oss.objects.set(key, Buffer.concat([existing ?? Buffer.alloc(0), body]))
        appendable.add(key)
        if (lose()) throw new Error('fetch failed')
        return response(200, { 'x-oss-next-append-position': String(length + body.length) })
      }
      return response(400, {}, errorXml('InvalidArgument'))
    }
  }
  return oss
}
