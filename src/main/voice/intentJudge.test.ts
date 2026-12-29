import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { FetchLike } from '../comments/model'
import type { ModelCall } from '../config/modelApi'
import type { Timers } from './asr/types'
import { buildIntentMessages, createIntentJudge, parseIntentOutput, type IntentJudgeInput } from './intentJudge'

const timers: Timers = {
  now: () => Date.now(),
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (h) => clearTimeout(h as ReturnType<typeof setTimeout>)
}
const KEY = 'sk-test-ABCDEF123456'
const API = { url: 'https://llm.example.test/v1', model: 'flash', key: KEY }
const input: IntentJudgeInput = { text: '感谢下单，我们来看8号链接', context: ['欢迎来到直播间'], candidates: [8], current: 3, rule: { explain: true, cartIndex: 8 } }

const reply = (content: string, status = 200): ReturnType<FetchLike> =>
  Promise.resolve({ ok: status < 300, status, text: async () => (status < 300 ? JSON.stringify({ choices: [{ message: { content } }] }) : content) })

beforeEach(() => vi.useFakeTimers())
afterEach(() => vi.useRealTimers())

describe('parseIntentOutput', () => {
  it('合规的回答', () => {
    expect(parseIntentOutput('{"explain": true, "cartIndex": 8, "why": "主播要讲"}', [8])).toEqual({ explain: true, cartIndex: 8, why: '主播要讲' })
    expect(parseIntentOutput('```json\n{"explain": false, "why": "感谢下单"}\n```', [8])).toEqual({ explain: false, why: '感谢下单' })
    expect(parseIntentOutput('{"explain": true, "cartIndex": "8", "why": ""}', [8])).toEqual({ explain: true, cartIndex: 8, why: '' })
    // 不讲时，有的模型把号码写成字符串、0 或空的：意思一样清楚，不算答错
    expect(parseIntentOutput('{"explain": false, "cartIndex": "8", "why": "感谢"}', [8])).toEqual({ explain: false, cartIndex: 8, why: '感谢' })
    for (const n of ['0', '""', 'null']) expect(parseIntentOutput(`{"explain": false, "cartIndex": ${n}, "why": "感谢"}`, [8])).toEqual({ explain: false, why: '感谢' })
  })
  it('不合规：号码不在候选里、explain 不是布尔、不是 JSON', () => {
    expect(parseIntentOutput('{"explain": true, "cartIndex": 9, "why": "x"}', [8])).toBeUndefined()
    expect(parseIntentOutput('{"explain": true, "why": "x"}', [8])).toBeUndefined()
    expect(parseIntentOutput('{"explain": "true", "cartIndex": 8}', [8])).toBeUndefined()
    expect(parseIntentOutput('要讲 8 号', [8])).toBeUndefined()
    expect(parseIntentOutput('{explain: true', [8])).toBeUndefined()
    expect(parseIntentOutput('{"explain": false, "cartIndex": 99}', [8])).toBeUndefined()
  })
})

describe('createIntentJudge', () => {
  it('请求：OpenAI 兼容、temperature 0、不流式；发的内容不带密钥以外的敏感信息，密钥只在请求头', async () => {
    const fetch = vi.fn<FetchLike>(() => reply('{"explain": true, "cartIndex": 8, "why": "主播要讲"}'))
    const j = createIntentJudge({ getModelApi: () => API, fetch, timers })
    const out = await j.judge(input)
    expect(out).toMatchObject({ ok: true, explain: true, cartIndex: 8 })
    const [url, init] = fetch.mock.calls[0]!
    expect(url).toBe('https://llm.example.test/v1/chat/completions')
    expect(init.headers['Authorization']).toBe(`Bearer ${KEY}`)
    const body = JSON.parse(init.body) as Record<string, unknown>
    expect(body).toMatchObject({ model: 'flash', temperature: 0, stream: false, max_tokens: 80 })
    expect(init.body).not.toContain(KEY)
    expect(init.body).toContain('感谢下单，我们来看8号链接')
    expect(init.body).toContain('候选号码：8')
    expect(init.body).toContain('正在讲解：3 号')
  })

  it('提示词写明要区分的几种情况，并覆盖持续讲品与自问自答切品场景', () => {
    const sys = buildIntentMessages(input)[0]!.content
    for (const w of ['感谢下单', '确认或复述', '讲完、卖完', '顺口提到', '只输出一行 JSON', '正在讲解', '之前几句', '自问自答']) {
      expect(sys).toContain(w)
    }
  })

  it('超时：到点中止，返回 timeout（请求不理会中止也不会一直等）', async () => {
    const fetch = vi.fn<FetchLike>(() => new Promise(() => undefined))
    const j = createIntentJudge({ getModelApi: () => API, fetch, timers, timeoutMs: 1500 })
    const p = j.judge(input)
    await vi.advanceTimersByTimeAsync(1500)
    await expect(p).resolves.toMatchObject({ ok: false, kind: 'timeout' })
  })

  it('HTTP 出错、回显了密钥：报错文字里抹掉', async () => {
    const fetch = vi.fn<FetchLike>(() => reply(`invalid key ${KEY}`, 401))
    const out = await createIntentJudge({ getModelApi: () => API, fetch, timers }).judge(input)
    expect(out).toMatchObject({ ok: false, kind: 'error' })
    expect(JSON.stringify(out)).not.toContain(KEY)
    expect(JSON.stringify(out)).toContain('401')
  })

  it('模型答得不合规：invalid', async () => {
    const out = await createIntentJudge({ getModelApi: () => API, fetch: () => reply('{"explain": true, "cartIndex": 5}'), timers }).judge(input)
    expect(out).toMatchObject({ ok: false, kind: 'invalid' })
  })

  it('接口没填全：不发请求', async () => {
    const fetch = vi.fn<FetchLike>()
    const j = createIntentJudge({ getModelApi: () => ({ url: 'http://not-https.test', model: 'x', key: 'k' }), fetch, timers })
    expect(j.configured()).toBe(false)
    expect(await j.judge(input)).toMatchObject({ ok: false, kind: 'notConfigured' })
    expect(fetch).not.toHaveBeenCalled()
  })

  it('答没答上来都报给 onCall：带 HTTP 状态、用时、上限；不带密钥和主播的原话；被中止的不报', async () => {
    const calls: ModelCall[] = []
    const api = { ...API, onCall: (c: ModelCall) => void calls.push(c) }
    const judgeWith = (fetch: FetchLike, signal?: AbortSignal) => createIntentJudge({ getModelApi: () => api, fetch, timers }).judge(input, signal)
    await judgeWith(() => reply('{"explain": true, "cartIndex": 8, "why": "要讲"}'))
    await judgeWith(() => reply(`{"error":{"message":"bad ${KEY} in ${input.text} after ${input.context[0]}"}}`, 400))
    await judgeWith(() => Promise.reject(Object.assign(new TypeError('fetch failed'), { cause: { code: 'ENOTFOUND' } })))
    await judgeWith(() => reply('要讲 8 号'))
    const slow = judgeWith(() => new Promise(() => undefined))
    await vi.advanceTimersByTimeAsync(1500)
    await slow
    const ctrl = new AbortController()
    const dropped = judgeWith(() => new Promise(() => undefined), ctrl.signal)
    ctrl.abort()
    await dropped
    expect(calls.map((c) => [c.feature, c.model, c.failure?.kind, c.failure?.status])).toEqual([
      ['explain', 'flash', undefined, undefined],
      ['explain', 'flash', 'error', 400],
      ['explain', 'flash', 'error', undefined],
      ['explain', 'flash', 'invalid', undefined],
      ['explain', 'flash', 'timeout', undefined]
    ])
    expect(calls[2]!.failure!.error).toContain('ENOTFOUND')
    expect(calls[4]).toMatchObject({ ms: 1500, failure: { limitMs: 1500 } })
    for (const word of [KEY, input.text, input.context[0]!]) expect(JSON.stringify(calls)).not.toContain(word)
  })

  it('不让模型先“思考”：打开了“深度思考”也不用；只“思考”没给答案时说清楚', async () => {
    const sent: Record<string, unknown>[] = []
    const ask = (url: string, model: string) =>
      createIntentJudge({
        getModelApi: () => ({ url, model, key: KEY, thinking: true }),
        fetch: async (_u, init) => {
          sent.push(JSON.parse(init.body) as Record<string, unknown>)
          return { ok: true, status: 200, text: async () => JSON.stringify({ choices: [{ finish_reason: 'length', message: { content: '', reasoning_content: '主播说' } }] }) }
        },
        timers
      }).judge(input)
    const bailian = 'https://dashscope.aliyuncs.com/compatible-mode/v1'
    expect(await ask('https://api.deepseek.com', 'deepseek-flash')).toMatchObject({ ok: false, kind: 'invalid', error: expect.stringContaining('思考') })
    await ask(bailian, 'qwen3.6-flash')
    // 默认就不“思考”的、别家的接口：不多传参数，免得被拒收
    await ask(bailian, 'qwen-flash')
    await ask('https://llm.example.test/v1', 'qwen3.6-flash')
    expect(sent.map((b) => [b['thinking'], b['enable_thinking']])).toEqual([[{ type: 'disabled' }, undefined], [undefined, false], [undefined, undefined], [undefined, undefined]])
  })

  it('被外面中止：aborted', async () => {
    const ctrl = new AbortController()
    const j = createIntentJudge({ getModelApi: () => API, fetch: () => new Promise(() => undefined), timers })
    const p = j.judge(input, ctrl.signal)
    ctrl.abort()
    await expect(p).resolves.toMatchObject({ ok: false, kind: 'aborted' })
  })

  it('用量：超时、被后一句取代、回来的不是 JSON 各记一次“没拿到用量”；报错的、没发请求的不记', async () => {
    const used: unknown[] = []
    const ask = (fetch: FetchLike, signal?: AbortSignal) =>
      createIntentJudge({ getModelApi: () => ({ ...API, onUsage: (_m, usage, feature) => void used.push([usage, feature]) }), fetch, timers }).judge(input, signal)
    const never: FetchLike = () => new Promise(() => undefined)
    const lost = [undefined, 'explain']

    const late = ask(never)
    await vi.advanceTimersByTimeAsync(1500)
    expect(await late).toMatchObject({ kind: 'timeout' })
    expect(used).toEqual([lost])

    const ctrl = new AbortController()
    const replaced = ask(never, ctrl.signal)
    ctrl.abort()
    await replaced
    expect(used).toEqual([lost, lost])

    expect(await ask(async () => ({ ok: true, status: 200, text: async () => '<html>' }))).toMatchObject({ kind: 'invalid' })
    expect(used).toEqual([lost, lost, lost])

    await ask(() => reply('busy', 503))
    await ask(never, ctrl.signal) // 发之前就已经取消了
    expect(used).toHaveLength(3)
  })
})
