import { describe, expect, it } from 'vitest'
import type { ModelCall } from '../config/modelApi'
import { buildMediaJudgeMessages, createMediaJudge, parseMediaJudgeOutput } from './intentJudge'
import { fakeTimers } from './testkit'

const api = { url: 'https://dashscope.aliyuncs.com/compatible-mode/v1', model: 'qwen-flash', key: 'sk-secret-123' }
const input = { text: '帮这位宝宝备注加急', partial: false, context: ['欢迎新进来的宝宝', '这款是纯棉的'], cueName: '已备注加急', trigger: '备注加急' }

const reply = (content: string, status = 200) => async () => ({ ok: status < 300, status, text: async () => JSON.stringify({ choices: [{ message: { content } }] }) })

describe('发给模型的话', () => {
  it('只有这句话、之前几句、素材名、触发词；半句话标明还没说完', () => {
    const [sys, user] = buildMediaJudgeMessages({ ...input, partial: true })
    expect(sys!.content).toMatch(/只输出一行 JSON/)
    expect(user!.content).toBe('之前几句：\n- 欢迎新进来的宝宝\n- 这款是纯棉的\n这句话（还没说完）：帮这位宝宝备注加急\n素材：已备注加急\n命中的触发词：备注加急')
    expect(buildMediaJudgeMessages({ ...input, context: [] })[1]!.content).toMatch(/之前几句：（没有）/)
  })
  it('解析模型的回答：要 play 是布尔；容忍代码块', () => {
    expect(parseMediaJudgeOutput('{"play": true, "why": "在吩咐备注"}')).toEqual({ play: true, why: '在吩咐备注' })
    expect(parseMediaJudgeOutput('```json\n{"play": false}\n```')).toEqual({ play: false, why: '' })
    expect(parseMediaJudgeOutput('{"play": "yes"}')).toBeUndefined()
    expect(parseMediaJudgeOutput('要播')).toBeUndefined()
  })
})

describe('问模型', () => {
  it('答“播”/“不播”，带用时；请求是 OpenAI 兼容的 chat/completions，temperature 0，不开流式', async () => {
    let sent: { url: string; body: any; headers: Record<string, string> } | undefined
    const j = createMediaJudge({
      getModelApi: () => api,
      fetch: async (url, init) => {
        sent = { url, body: JSON.parse(init.body), headers: init.headers }
        return reply('{"play": false, "why": "在回答观众"}')()
      }
    })
    expect(await j.judge(input)).toMatchObject({ ok: true, play: false, why: '在回答观众' })
    expect(sent!.url).toBe('https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions')
    expect(sent!.body).toMatchObject({ model: 'qwen-flash', temperature: 0, stream: false })
    expect(sent!.headers['Authorization']).toBe('Bearer sk-secret-123')
  })
  it('没填接口：notConfigured，不发请求', async () => {
    let called = false
    const j = createMediaJudge({ getModelApi: () => undefined, fetch: async () => ((called = true), reply('{}')()) })
    expect(j.configured()).toBe(false)
    expect(await j.judge(input)).toMatchObject({ ok: false, kind: 'notConfigured' })
    expect(called).toBe(false)
  })
  it('超过 1.5 秒没答：timeout', async () => {
    const timers = fakeTimers()
    const j = createMediaJudge({ getModelApi: () => api, timers, fetch: () => new Promise(() => undefined) })
    const p = j.judge(input)
    timers.advance(1500)
    expect(await p).toMatchObject({ ok: false, kind: 'timeout' })
  })
  it('答没答上来都报给 onCall；被停掉的不报；不带密钥和主播的原话', async () => {
    const calls: ModelCall[] = []
    const timers = fakeTimers()
    const withFetch = (fetch: Parameters<typeof createMediaJudge>[0]['fetch']) => createMediaJudge({ getModelApi: () => ({ ...api, onCall: (c) => void calls.push(c) }), timers, fetch })
    await withFetch(reply('{"play": true}')).judge(input)
    await withFetch(async () => ({ ok: false, status: 402, text: async () => `no balance sk-secret-123 ${input.text}` })).judge(input)
    const slow = withFetch(() => new Promise(() => undefined)).judge(input)
    timers.advance(1500)
    await slow
    const ctrl = new AbortController()
    const stopped = withFetch(() => new Promise(() => undefined)).judge(input, ctrl.signal)
    ctrl.abort()
    await stopped
    expect(calls.map((c) => [c.feature, c.failure?.kind, c.failure?.status, c.failure?.limitMs])).toEqual([
      ['media', undefined, undefined, undefined],
      ['media', 'error', 402, 1500],
      ['media', 'timeout', undefined, 1500]
    ])
    for (const word of ['sk-secret-123', input.text]) expect(JSON.stringify(calls)).not.toContain(word)
  })
  it('HTTP 出错：error，报错文字里不带密钥', async () => {
    const j = createMediaJudge({ getModelApi: () => api, fetch: async () => ({ ok: false, status: 401, text: async () => 'invalid key sk-secret-123' }) })
    const r = await j.judge(input)
    expect(r).toMatchObject({ ok: false, kind: 'error' })
    expect(JSON.stringify(r)).not.toContain('sk-secret-123')
  })
  it('回答不合规：invalid', async () => {
    const j = createMediaJudge({ getModelApi: () => api, fetch: reply('我觉得要播') })
    expect(await j.judge(input)).toMatchObject({ ok: false, kind: 'invalid' })
  })
  it('被中止：aborted', async () => {
    const ctrl = new AbortController()
    const j = createMediaJudge({ getModelApi: () => api, fetch: () => new Promise(() => undefined) })
    const p = j.judge(input, ctrl.signal)
    ctrl.abort()
    expect(await p).toMatchObject({ ok: false, kind: 'aborted' })
  })
  it('用量：超时、被中止各记一次“没拿到用量”；报错的不记', async () => {
    const used: unknown[] = []
    const timers = fakeTimers()
    const judge = (fetch: Parameters<typeof createMediaJudge>[0]['fetch']) =>
      createMediaJudge({ getModelApi: () => ({ ...api, onUsage: (_m, usage, feature) => void used.push([usage, feature]) }), timers, fetch })
    const late = judge(() => new Promise(() => undefined)).judge(input)
    timers.advance(1500)
    await late
    const ctrl = new AbortController()
    const stopped = judge(() => new Promise(() => undefined)).judge(input, ctrl.signal)
    ctrl.abort()
    await stopped
    await judge(reply('busy', 503)).judge(input)
    expect(used).toEqual([[undefined, 'media'], [undefined, 'media']])
  })
})
