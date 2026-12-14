import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { canonicalQuery, createOssClient, encodePath, objectUrl, ossDateTime, parseEndpoint, signV4, type FetchLike, type OssCredentials } from './oss'
import { TEST_KEY_ID, TEST_SECRET, createFakeOss } from './testkit'

const creds: OssCredentials = { region: 'cn-test', endpoint: 'oss-cn-test.aliyuncs.com', bucket: 'test-bucket', accessKeyId: TEST_KEY_ID, accessKeySecret: TEST_SECRET }

describe('V4 签名', () => {
  it('和官方 Go SDK 测试里的样例算出来一样', () => {
    // alibabacloud-oss-go-sdk-v2 的 signer 测试：ak / sk、cn-hangzhou、bucket、1234+-/123/1.txt、时间 1702743657
    const at = 1702743657 * 1000
    const headers = { 'x-oss-head1': 'value', abc: 'value', ZAbc: 'value', XYZ: 'value', 'content-type': 'text/plain', 'x-oss-content-sha256': 'UNSIGNED-PAYLOAD', 'x-oss-date': ossDateTime(at) }
    const query = { param1: 'value1', '+param1': 'value3', '|param1': 'value4', '+param2': '', '|param2': '', param2: '' }
    expect(signV4({ method: 'PUT', region: 'cn-hangzhou', bucket: 'bucket', key: '1234+-/123/1.txt', query, headers, accessKeyId: 'ak', accessKeySecret: 'sk', at })).toBe(
      'OSS4-HMAC-SHA256 Credential=ak/20231216/cn-hangzhou/oss/aliyun_v4_request,Signature=e21d18daa82167720f9b1047ae7e7f1ce7cb77a31e8203a7d5f4624fa0284afe'
    )
  })

  it('时间是 UTC 的紧凑写法', () => {
    expect(ossDateTime(1702743657 * 1000)).toBe('20231216T162057Z')
  })

  it('查询串按键排序，空值不带等号（追加写的 append&position=0）', () => {
    expect(canonicalQuery({ position: '0', append: '' })).toBe('append&position=0')
    expect(canonicalQuery(undefined)).toBe('')
  })

  it('中文路径逐段编码，斜杠不编码', () => {
    expect(encodePath('wzk-backup/2026-12-14/直播电脑/操作日志.jsonl')).toBe('wzk-backup/2026-12-14/%E7%9B%B4%E6%92%AD%E7%94%B5%E8%84%91/%E6%93%8D%E4%BD%9C%E6%97%A5%E5%BF%97.jsonl')
    expect(encodePath("a b/it's(1)*.txt")).toBe('a%20b/it%27s%281%29%2A.txt')
    expect(objectUrl(creds, 'a/场次信息.json')).toBe('https://test-bucket.oss-cn-test.aliyuncs.com/a/%E5%9C%BA%E6%AC%A1%E4%BF%A1%E6%81%AF.json')
  })
})

describe('地域怎么填都认', () => {
  it.each([
    ['cn-hangzhou', 'cn-hangzhou'],
    ['oss-cn-hangzhou', 'cn-hangzhou'],
    [' OSS-CN-Shanghai.aliyuncs.com ', 'cn-shanghai'],
    ['https://oss-cn-beijing.aliyuncs.com/', 'cn-beijing'],
    ['https://my-bucket.oss-ap-southeast-1.aliyuncs.com/some/dir', 'ap-southeast-1'],
    ['oss-cn-shenzhen-internal.aliyuncs.com', 'cn-shenzhen']
  ])('%s → %s', (raw, region) => {
    expect(parseEndpoint(raw)).toEqual({ ok: true, region, endpoint: `oss-${region}.aliyuncs.com` })
  })

  it.each(['', 'example.com', 'oss-cn-hangzhou.example.com', 'oss-accelerate.aliyuncs.com', '杭州', 'https://evil.test/oss-cn-hangzhou.aliyuncs.com'])('认不出来或不是阿里云的拒绝：%s', (raw) => {
    expect(parseEndpoint(raw).ok).toBe(false)
  })
})

describe('客户端', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-12-14T12:00:00Z'))
  })
  afterEach(() => vi.useRealTimers())

  it('追加写：发到桶的域名，带签名和位置；成功后告诉下一次的位置', async () => {
    const oss = createFakeOss()
    const client = createOssClient({ fetch: oss.fetch })
    const first = await client.append(creds, 'dir/操作日志.jsonl', 0, Buffer.from('a\n'), 'text/plain')
    expect(first).toEqual({ ok: true, status: 200, nextPosition: 2 })
    const second = await client.append(creds, 'dir/操作日志.jsonl', 2, Buffer.from('b\n'), 'text/plain')
    expect(second).toMatchObject({ ok: true, nextPosition: 4 })
    expect(oss.text('dir/操作日志.jsonl')).toBe('a\nb\n')
    const req = oss.requests[0]!
    expect(req.method).toBe('POST')
    expect(req.url).toBe('https://test-bucket.oss-cn-test.aliyuncs.com/dir/%E6%93%8D%E4%BD%9C%E6%97%A5%E5%BF%97.jsonl?append&position=0')
    expect(req.headers['authorization']).toMatch(/^OSS4-HMAC-SHA256 Credential=TESTKEYID0123456789\/20261214\/cn-test\/oss\/aliyun_v4_request,Signature=[0-9a-f]{64}$/)
    expect(req.headers['x-oss-date']).toBe('20261214T120000Z')
    expect(req.headers['x-oss-content-sha256']).toBe('UNSIGNED-PAYLOAD')
    // 密钥原文不出现在请求的任何地方
    expect(JSON.stringify(req.headers) + req.url).not.toContain(TEST_SECRET)
  })

  it('位置对不上：说明原因，并带回云端现在的长度', async () => {
    const oss = createFakeOss()
    const client = createOssClient({ fetch: oss.fetch })
    await client.append(creds, 'f.txt', 0, Buffer.from('12345'), 'text/plain')
    const r = await client.append(creds, 'f.txt', 0, Buffer.from('x'), 'text/plain')
    expect(r).toMatchObject({ ok: false, kind: 'position', status: 409, code: 'PositionNotEqualToLength', nextPosition: 5 })
    expect(oss.text('f.txt')).toBe('12345')
  })

  it('整个写过的文件不能追加', async () => {
    const oss = createFakeOss()
    const client = createOssClient({ fetch: oss.fetch })
    expect(await client.put(creds, 'f.json', Buffer.from('{}'), 'application/json')).toMatchObject({ ok: true })
    expect(await client.append(creds, 'f.json', 2, Buffer.from('x'), 'text/plain')).toMatchObject({ ok: false, kind: 'notAppendable' })
  })

  it.each([
    [403, 'InvalidAccessKeyId', 'auth', /AccessKey ID 不对/],
    [403, 'SignatureDoesNotMatch', 'auth', /AccessKey Secret 不对/],
    [403, 'AccessDenied', 'denied', /没有权限/],
    [404, 'NoSuchBucket', 'notFound', /找不到这个桶/],
    [403, 'RequestTimeTooSkewed', 'clock', /时间不准/],
    [409, 'FileImmutable', 'immutable', /合规保留/],
    [503, 'ServiceUnavailable', 'server', /稍后会自动重试/],
    [400, 'SomethingElse', 'other', /SomethingElse/]
  ])('错误 %s %s 翻成给运营看的话', async (status, code, kind, message) => {
    const oss = createFakeOss()
    oss.failWith = { status, code }
    const r = await createOssClient({ fetch: oss.fetch }).put(creds, 'f', Buffer.from('x'), 'text/plain')
    expect(r).toMatchObject({ ok: false, kind, status, code })
    if (!r.ok) {
      expect(r.message).toMatch(message)
      // 错误正文里的签名原文不往外带
      expect(JSON.stringify(r)).not.toContain('should-not-leak')
      expect(JSON.stringify(r)).not.toContain(TEST_SECRET)
    }
  })

  it('连不上：算网络错误', async () => {
    const oss = createFakeOss()
    oss.offline = true
    expect(await createOssClient({ fetch: oss.fetch }).put(creds, 'f', Buffer.from('x'), 'text/plain')).toMatchObject({ ok: false, kind: 'network' })
  })

  it('超时：到点掐断，算超时', async () => {
    const hang: FetchLike = (_url, init) => new Promise((_resolve, reject) => init.signal?.addEventListener('abort', () => reject(new Error('aborted'))))
    const p = createOssClient({ fetch: hang, timeoutMs: 5000 }).put(creds, 'f', Buffer.from('x'), 'text/plain')
    await vi.advanceTimersByTimeAsync(5000)
    expect(await p).toMatchObject({ ok: false, kind: 'timeout' })
  })

  it('不带签名去读：私有的读不到，公开可读的读得到', async () => {
    const oss = createFakeOss()
    const client = createOssClient({ fetch: oss.fetch })
    await client.put(creds, 'f', Buffer.from('x'), 'text/plain')
    expect(await client.headAnonymous(creds, 'f')).toBe(403)
    oss.publicRead = true
    expect(await client.headAnonymous(creds, 'f')).toBe(200)
    expect(oss.requests.at(-1)!.headers['authorization']).toBeUndefined()
    oss.offline = true
    expect(await client.headAnonymous(creds, 'f')).toBeUndefined()
  })
})
