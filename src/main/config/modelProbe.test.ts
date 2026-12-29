import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ModelApiStatus } from '@shared/types'
import type { FetchLike } from '../comments/model'
import { INTENT_SYSTEM_PROMPT } from '../voice/intentJudge'
import type { ModelApiStore } from './modelApi'
import { LIST_MAX_MODELS, createModelProbe, fetchModelList, missingItem, modelsUrl, testIntentModel, type ListFetch } from './modelProbe'

const KEY = 'sk-test-0123456789abcdef'
const CONN = { url: 'https://a.example.com/v1', key: KEY }
const API = { ...CONN, model: 'm' }

afterEach(() => {
  vi.useRealTimers()
})

describe('modelsUrl', () => {
  it('填到 /v1 或完整的 /chat/completions 都行；只认 https', () => {
    expect(modelsUrl('https://a.example.com/v1')).toBe('https://a.example.com/v1/models')
    expect(modelsUrl(' https://a.example.com/v1// ')).toBe('https://a.example.com/v1/models')
    expect(modelsUrl('https://a.example.com/v1/chat/completions')).toBe('https://a.example.com/v1/models')
    expect(modelsUrl('https://a.example.com')).toBe('https://a.example.com/models')
    expect(modelsUrl('http://a.example.com/v1')).toBeUndefined()
    expect(modelsUrl('http://localhost:1/v1')).toBeUndefined()
    expect(modelsUrl('乱填')).toBeUndefined()
  })
})

describe('读模型列表', () => {
  const reply = (body: unknown, status = 200): ListFetch => async () => new Response(typeof body === 'string' ? body : JSON.stringify(body), { status })

  it('带密钥、不跟随跳转；去重、排序、去掉不像模型名的', async () => {
    const doFetch = vi.fn<ListFetch>(reply({ data: [{ id: 'b' }, { id: 'a' }, { id: ' b ' }, { id: '' }, { id: 3 }, null, {}, { id: 'x'.repeat(101) }, { id: 'a\nb' }] }))
    expect(await fetchModelList(CONN, { fetch: doFetch })).toEqual({ ok: true, models: ['a', 'b'] })
    const [url, init] = doFetch.mock.calls[0]!
    expect(url).toBe('https://a.example.com/v1/models')
    expect(init).toMatchObject({ method: 'GET', redirect: 'manual', headers: { Authorization: `Bearer ${KEY}` } })
  })

  it('不是 https 一个请求都不发', async () => {
    const doFetch = vi.fn<ListFetch>(reply({ data: [] }))
    expect(await fetchModelList({ url: 'http://a.example.com/v1', key: KEY }, { fetch: doFetch })).toMatchObject({ ok: false, message: expect.stringContaining('https://') })
    expect(doFetch).not.toHaveBeenCalled()
  })

  it('条数有上限', async () => {
    const r = await fetchModelList(CONN, { fetch: reply({ data: Array.from({ length: LIST_MAX_MODELS + 1 }, (_, i) => ({ id: `m${i}` })) }) })
    expect(r.ok).toBe(true)
    expect(r.models).toHaveLength(LIST_MAX_MODELS)
    expect(r.message).toContain('只列出前')
  })

  it('返回体太大就断开，不读完', async () => {
    let pulled = 0
    const cancel = vi.fn()
    const body = new ReadableStream<Uint8Array>({
      pull(c) {
        pulled++
        c.enqueue(new Uint8Array(1000))
      },
      cancel
    })
    const r = await fetchModelList(CONN, { fetch: async () => new Response(body), maxBytes: 5000 })
    expect(r).toMatchObject({ ok: false, models: [], message: expect.stringContaining('太大') })
    expect(pulled).toBeLessThan(10)
    expect(cancel).toHaveBeenCalled()
  })

  it.each([
    [401, '密钥不对'],
    [403, '密钥不对'],
    [404, '不支持读模型列表'],
    [405, '不支持读模型列表'],
    [302, '没有跟着走'],
    [429, '太频繁'],
    [500, 'HTTP 500']
  ])('HTTP %i 说清原因，不带服务器原文', async (status, text) => {
    const r = await fetchModelList(CONN, { fetch: reply(`bad key ${KEY}`, status) })
    expect(r).toMatchObject({ ok: false, models: [], message: expect.stringContaining(text) })
    expect(r.message).not.toContain('bad key')
  })

  it('格式不对、空列表：提示可以手填', async () => {
    for (const body of ['<html>', 'null', { models: [] }, { data: {} }, { data: [] }]) {
      expect(await fetchModelList(CONN, { fetch: reply(body) })).toMatchObject({ ok: false, models: [], message: expect.stringContaining('手填') })
    }
  })

  it('连不上：报错原文里的密钥不带出来', async () => {
    const r = await fetchModelList(CONN, { fetch: () => Promise.reject(new TypeError(`fetch failed Bearer ${KEY}`)) })
    expect(r).toEqual({ ok: false, models: [], message: '连不上接口，检查网络和接口地址' })
  })

  it('8 秒超时：不回应、只回了头不给内容，都会停', async () => {
    vi.useFakeTimers()
    for (const doFetch of [() => new Promise<Response>(() => undefined), async () => new Response(new ReadableStream())]) {
      let signal: AbortSignal | undefined
      const p = fetchModelList(CONN, {
        fetch: (_u, init) => {
          signal = init.signal
          return doFetch()
        }
      })
      await vi.advanceTimersByTimeAsync(7999)
      expect(signal?.aborted).toBe(false)
      await vi.advanceTimersByTimeAsync(1)
      expect(await p).toEqual({ ok: false, models: [], message: '超时：8 秒没有回应' })
      expect(signal?.aborted).toBe(true)
    }
  })

  it('真实的 fetch 遇到跳转：另一个地址收不到任何请求', async () => {
    const listen = (s: Server): Promise<number> => new Promise((ok) => s.listen(0, '127.0.0.1', () => ok((s.address() as AddressInfo).port)))
    const hits: string[] = []
    const other = createServer((req, res) => {
      hits.push(String(req.headers.authorization))
      res.end('{"data":[{"id":"x"}]}')
    })
    const otherPort = await listen(other)
    const first = createServer((_req, res) => res.writeHead(307, { Location: `http://127.0.0.1:${otherPort}/models` }).end())
    const firstPort = await listen(first)
    try {
      // 只把地址换成本机的，其余照真实参数
      const r = await fetchModelList(CONN, { fetch: (_u, init) => fetch(`http://127.0.0.1:${firstPort}/models`, init) })
      expect(r).toMatchObject({ ok: false, message: expect.stringContaining('没有跟着走') })
      expect(hits).toEqual([])
    } finally {
      first.close()
      other.close()
    }
  })
})

describe('测试“判断主播意思”', () => {
  const answer = (content: string): FetchLike => async () => ({ ok: true, status: 200, text: async () => JSON.stringify({ choices: [{ message: { content } }] }) })

  it('用真实提示词和现编的一句话；答对才算通过，写明用时', async () => {
    const doFetch = vi.fn<FetchLike>(answer('{"explain": true, "cartIndex": 3, "why": "要讲"}'))
    const r = await testIntentModel(API, { fetch: doFetch })
    expect(r.ok).toBe(true)
    expect(r.message).toMatch(/用时 \d+ 毫秒/)
    expect(r.message).toContain('按规则走')
    const body = JSON.parse(doFetch.mock.calls[0]![1].body) as { model: string; messages: { content: string }[] }
    expect(body.model).toBe('m')
    expect(body.messages[0]!.content).toBe(INTENT_SYSTEM_PROMPT)
    expect(body.messages[1]!.content).toContain('我们来看 3 号链接')
  })

  it('答错、回答不合规：不算通过', async () => {
    expect(await testIntentModel(API, { fetch: answer('{"explain": false, "why": "不讲"}') })).toMatchObject({ ok: false, message: expect.stringContaining('答错了') })
    expect(await testIntentModel(API, { fetch: answer('好的，我明白了') })).toMatchObject({ ok: false, message: expect.stringContaining('回答用不了') })
    const page = await testIntentModel(API, { fetch: async () => ({ ok: true, status: 200, text: async () => '<html></html>' }) })
    expect(page.message).toMatch(/回答用不了：接口返回的不是 JSON。检查“模型接口”里的地址/)
  })

  it('1.5 秒没答完就不算通过；多等一会儿，说清它到底用了多久', async () => {
    vi.useFakeTimers()
    const late: FetchLike = () => new Promise((resolve) => setTimeout(() => void answer('{"explain": true, "cartIndex": 3}')('', {} as never).then(resolve), 3200))
    const p = testIntentModel(API, { fetch: late })
    await vi.advanceTimersByTimeAsync(3200)
    const r = await p
    expect(r).toMatchObject({ ok: false, ms: 3200 })
    expect(r.message).toMatch(/^太慢：接口是通的，但用了 3200 毫秒，要在 1.5 秒内答完/)
    expect(r.message).toContain('按规则走')
  })

  it('等了 10 秒都没答：不硬说是哪一种', async () => {
    vi.useFakeTimers()
    const p = testIntentModel(API, { fetch: () => new Promise(() => undefined) })
    await vi.advanceTimersByTimeAsync(10_000)
    const r = await p
    expect(r.ok).toBe(false)
    expect(r.message).toContain('连不上，或者这个模型太慢')
  })

  it.each([
    [401, '密钥不对'],
    [402, '账户没钱或额度用完了'],
    [404, '没有这个模型，或接口地址不对'],
    [500, '服务商那边出错了']
  ])('HTTP %i 说清原因，密钥抹掉', async (status, text) => {
    const r = await testIntentModel(API, { fetch: async () => ({ ok: false, status, text: async () => `bad ${KEY}` }) })
    expect(r).toMatchObject({ ok: false, message: expect.stringContaining(text) })
    expect(r.message).not.toContain(KEY)
  })

  it('连不上', async () => {
    const r = await testIntentModel(API, { fetch: () => Promise.reject(new Error('ENOTFOUND')) })
    expect(r).toMatchObject({ ok: false, message: expect.stringContaining('连不上接口') })
  })
})

describe('createModelProbe', () => {
  const status = (s: Partial<ModelApiStatus>): ModelApiStatus => ({ url: CONN.url, model: 'r', hasKey: true, canStoreKey: true, source: 'saved', ...s })
  const storeOf = (s: ModelApiStatus, key = KEY): ModelApiStore => ({
    getStatus: () => s,
    set: () => s,
    getConnection: () => (s.url && s.hasKey ? { url: s.url, key } : undefined),
    getEffective: (p) => {
      const model = (p === 'intent' && s.intentModel) || s.model
      return s.url && s.hasKey && model ? { url: s.url, key, model } : undefined
    },
    getSecrets: () => [key],
    subscribe: () => () => undefined
  })

  it('没填好时说清缺哪一项', () => {
    expect(missingItem(status({ url: '' }), 'reply')).toContain('接口地址')
    expect(missingItem(status({ model: '', intentModel: 'i' }), 'reply')).toContain('“评论回复”用的模型名')
    expect(missingItem(status({ model: '', intentModel: 'i' }), 'intent')).toBeUndefined()
    expect(missingItem(status({ model: '' }), 'intent')).toContain('“判断口令和播素材”用的模型名')
    expect(missingItem(status({ model: '' }))).toBeUndefined()
    expect(missingItem(status({ hasKey: false }), 'reply')).toContain('API Key')
    expect(missingItem(status({ hasKey: false, useAsrKey: true }), 'reply')).toContain('语音服务密钥还没填')
  })

  it('没填好、密钥里混进了中文：一个请求都不发', async () => {
    const chatFetch = vi.fn<FetchLike>()
    const listFetch = vi.fn<ListFetch>()
    const noKey = createModelProbe({ store: storeOf(status({ hasKey: false })), chatFetch, listFetch })
    expect((await noKey.list()).message).toContain('API Key')
    expect((await noKey.test('reply')).message).toContain('API Key')
    const bad = createModelProbe({ store: storeOf(status({}), '密钥abc'), chatFetch, listFetch })
    expect((await bad.list()).message).toContain('重新粘贴')
    expect((await bad.test('intent')).message).toContain('重新粘贴')
    expect(chatFetch).not.toHaveBeenCalled()
    expect(listFetch).not.toHaveBeenCalled()
  })

  it('每个用途用自己的模型测试；没填模型名也能读列表', async () => {
    const models: string[] = []
    const chatFetch: FetchLike = async (_u, init) => {
      models.push((JSON.parse(init.body) as { model: string }).model)
      return { ok: true, status: 200, text: async () => JSON.stringify({ choices: [{ message: { content: '{"explain":true,"cartIndex":3}' } }] }) }
    }
    const p = createModelProbe({ store: storeOf(status({ intentModel: 'i' })), chatFetch })
    expect((await p.test('reply')).ok).toBe(true)
    expect((await p.test('intent')).ok).toBe(true)
    expect(models).toEqual(['r', 'i'])
    const l = createModelProbe({ store: storeOf(status({ model: '' })), listFetch: async () => new Response('{"data":[{"id":"z"}]}') })
    expect(await l.list()).toEqual({ ok: true, models: ['z'] })
  })
})
