import { beforeEach, describe, expect, it } from 'vitest'
import type { ModelUse } from '@shared/types'
import { createRedactor } from '../feedback/redact'
import type { ModelFailure } from './modelApi'
import { createModelHealth, describeFailure } from './modelHealth'

const KEY = 'sk-test-0123456789abcdef'
const URL = 'https://llm.example.test/v1'
const slow: ModelFailure = { kind: 'timeout', error: '超过 1500 毫秒没答', limitMs: 1500 }
const http = (status: number, detail = ''): ModelFailure => ({ kind: 'error', status, error: `HTTP ${status}${detail ? `：${detail}` : ''}` })

describe('没答上来的原因', () => {
  it.each<[string, ModelFailure, RegExp, RegExp]>([
    ['没按时答', slow, /等了 1\.5 秒还没答完（上限 1\.5 秒）/, /这个模型太慢，换个快的/],
    ['开着深度思考，没按时答', { ...slow, limitMs: 4000, thinking: true }, /等了 1\.5 秒还没答完（上限 4 秒）/, /^先关掉上面的“深度思考”，还慢再换个快的模型$/],
    ['401', http(401, 'invalid api key'), /密钥不对（HTTP 401）/, /换密钥/],
    ['403', http(403, 'Access to model denied'), /没有权限用这个模型（HTTP 403）/, /换个模型/],
    ['404', http(404, 'The model `x` does not exist'), /没有这个模型，或接口地址不对（HTTP 404）/, /检查模型名/],
    ['400 模型名不对', http(400, 'Model Not Exist'), /^没有这个模型（HTTP 400）/, /检查模型名/],
    ['200 里说模型名不对', http(200, '{"error":{"message":"The model x does not exist"}}'), /^没有这个模型（HTTP 200）/, /检查模型名/],
    // 和模型名无关的 400：不能让运营去改一个本来没错的模型名
    ['400 别的', http(400, 'This model only support stream mode, please enable the stream parameter'), /^服务商不认这个请求（HTTP 400）/, /^换个模型试试$/],
    ['400 模型要先思考', http(400, 'parameter.enable_thinking must be set to false for non-streaming calls'), /要先“思考”/, /不会先“思考”的模型/],
    ['400 只能思考', http(400, 'The value of the enable_thinking parameter is restricted to True.'), /要先“思考”/, /不会先“思考”的模型/],
    ['百炼内容审核', http(400, '{"error":{"code":"data_inspection_failed","message":"Input data may contain inappropriate content."}}'), /^这句话被服务商的内容审核拦了（HTTP 400）/, /^不用改设置$/],
    ['DeepSeek 内容审核', http(400, 'Content Exists Risk'), /^这句话被服务商的内容审核拦了/, /^不用改设置$/],
    ['402', http(402, 'Insufficient Balance'), /账户没钱或额度用完了（HTTP 402）/, /充值/],
    // 百炼：欠费是 400，免费额度用完是 403
    ['百炼欠费', http(400, 'Access denied, please make sure your account is in good standing.'), /账户没钱/, /充值/],
    ['百炼免费额度', http(403, '{"error":{"code":"AllocationQuota.FreeTierOnly","message":"The free tier of the model has been exhausted."}}'), /额度用完了/, /额度/],
    ['百炼停服', http(403, 'Service suspended due to unpaid fees'), /账户没钱/, /充值/],
    ['429', http(429), /请求太频繁，或额度用完了（HTTP 429）$/, /过几分钟/],
    ['503', http(503, 'overloaded'), /服务商那边出错了（HTTP 503）/, /等几分钟/],
    ['网络', { kind: 'error', error: 'fetch failed（ENOTFOUND）' }, /^连不上接口（ENOTFOUND）$/, /能不能上网/],
    ['说不清的网络错', { kind: 'error', error: 'fetch failed' }, /^连不上接口$/, /能不能上网/],
    ['密钥里有中文', { kind: 'error', error: 'Cannot convert argument to a ByteString because the character at index 7 has a value of 23494' }, /密钥里有空格、换行或中文/, /重新粘贴/],
    ['回答不合要求', { kind: 'invalid', error: '模型的回答不合规（不是要求的 JSON）' }, /有回应，但回答用不了/, /换个模型/],
    // 地址填错一段，指到网页或别的接口：有回应，但不是模型在答。换模型没用，要改地址
    ['回的是网页', { kind: 'invalid', error: '接口返回的不是 JSON' }, /有回应，但回答用不了：接口返回的不是 JSON/, /^检查“模型接口”里的地址/],
    ['回的不是模型的格式', { kind: 'invalid', error: '接口返回的格式不对（没有 choices[0].message.content）' }, /有回应/, /^检查“模型接口”里的地址/],
    ['只思考没答', { kind: 'invalid', error: '模型只顾着“思考”，没给出答案' }, /思考/, /不会先“思考”的模型/]
  ])('%s', (_name, failure, why, fix) => {
    const r = describeFailure(failure, 1500)
    expect(r.why).toMatch(why)
    expect(r.fix).toMatch(fix)
  })

  it('服务商的原话：只取说明那一段，截短，没抹全的密钥也换掉，网页不要', () => {
    const detail = `{"error":{"type":"auth","message":"Incorrect API key provided: ${KEY}, ends with ****cdef. ${'x'.repeat(200)}`
    const { why } = describeFailure(http(401, detail), 0)
    expect(why).toContain('服务商说：“Incorrect API key provided: ***')
    expect(why).not.toMatch(/sk-|cdef/)
    expect(why.length).toBeLessThan(120)
    expect(describeFailure(http(502, '<html><body>Bad Gateway</body></html>'), 0).why).toBe('服务商那边出错了（HTTP 502）')
  })
})

describe('记最近答得怎么样、告警', () => {
  let now: number
  let api: { url: string; model: string; key: string; thinking?: boolean }
  let on: { explain: boolean; media: boolean }
  let alerts: [string, string | null][]
  let h: ReturnType<typeof createModelHealth>
  const call = (feature: ModelUse, failure?: ModelFailure, ms = failure?.limitMs ?? 700): void => {
    now += 10_000
    h.note({ feature, model: api.model, url: api.url, ms, ...(failure ? { failure } : {}) })
  }
  const times = (n: number, fn: () => void): void => Array.from({ length: n }).forEach(fn)
  const last = (): [string, string | null] | undefined => alerts.at(-1)

  beforeEach(() => {
    now = new Date(2026, 11, 29, 16, 40, 0).getTime()
    api = { url: URL, model: 'flash', key: KEY }
    on = { explain: true, media: true }
    alerts = []
    h = createModelHealth({ current: () => api, enabled: (use) => on[use], onAlert: (use, message) => void alerts.push([use, message]), now: () => now })
  })

  it('连着 3 次才告警，写模型名、原因、怎么办、现在怎么走；一直没好不重复刷；好了自己收掉', () => {
    times(2, () => call('explain', slow))
    expect(alerts).toEqual([])
    times(5, () => call('explain', slow))
    expect(alerts).toEqual([['explain', '判断讲解口令的模型（flash）：没按时答，等了 1.5 秒还没答完（上限 1.5 秒）。多半是这个模型太慢，换个快的。现在只按规则判断']])
    call('explain')
    expect(last()).toEqual(['explain', null])
    call('explain')
    expect(alerts).toHaveLength(2)
  })

  it('原因变了，告警跟着换；同一个原因服务商的话不一样，不来回刷', () => {
    times(3, () => call('explain', slow))
    call('explain', http(401, 'bad key, request 1'))
    expect(last()![1]).toContain('密钥不对（HTTP 401）')
    call('explain', http(401, 'bad key, request 2'))
    call('explain', { kind: 'error', error: 'fetch failed（ENOTFOUND）' })
    expect(last()![1]).toContain('连不上接口')
    expect(alerts).toHaveLength(3)
  })

  it('没有连着 3 次、但经常太慢：也告警；好到 10 次里最多 2 次才收', () => {
    times(2, () => {
      times(2, () => call('explain', slow))
      call('explain')
    })
    expect(alerts).toEqual([])
    call('explain', slow)
    expect(alerts).toEqual([['explain', '判断讲解口令的模型（flash）经常没按时答完。这个模型太慢，换个快的。没答完的那几次按规则判断']])
    times(6, () => call('explain'))
    expect(alerts).toHaveLength(1)
    times(2, () => call('explain'))
    expect(last()).toEqual(['explain', null])
  })

  it('断过一阵网、现在好了：直接收掉，不说成经常太慢', () => {
    times(8, () => call('explain', slow))
    call('explain')
    expect(alerts.map(([, m]) => m === null)).toEqual([false, true])
  })

  it.each([['每次连着 3 次', 'xxxo'.repeat(3)], ['有长有短', 'xxxoxxoxxxoxxxo']])('一阵一阵地没按时答完（%s）：恢复了也说经常太慢，不来回收掉又冒出来', (_name, seq) => {
    for (const c of seq) call('explain', c === 'x' ? slow : undefined)
    expect(last()).toEqual(['explain', '判断讲解口令的模型（flash）经常没按时答完。这个模型太慢，换个快的。没答完的那几次按规则判断'])
    const { oftenSlow, failStreak } = h.get().explain!
    expect({ oftenSlow, failStreak }).toEqual({ oftenSlow: true, failStreak: 0 })
    const before = alerts.length
    for (const c of 'xxxoxxxo') call('explain', c === 'x' ? slow : undefined)
    expect(alerts).toHaveLength(before)
    // 挂着“经常太慢”时换了别的原因，照样换
    times(3, () => call('explain', http(401)))
    expect(last()![1]).toContain('密钥不对')
  })

  it('这句话被服务商的内容审核拦了：记一次、写清楚，不算连着没答上来，不告警，也不盖掉真正的原因', () => {
    const blocked = http(400, 'Input data may contain inappropriate content.')
    times(5, () => call('explain', blocked))
    expect(alerts).toEqual([])
    expect(h.get().explain).toMatchObject({ failed: 5, failStreak: 0, lastFail: { fix: '不用改设置' } })
    times(3, () => call('explain', slow))
    call('explain', blocked)
    expect(alerts).toHaveLength(1)
    expect(h.get().explain).toMatchObject({ failed: 9, failStreak: 3, lastFail: { why: expect.stringContaining('没按时答') } })
  })

  it('播素材的分开记、分开告警，写明现在直接播；评论回复只记不告警（它有自己的告警）', () => {
    times(3, () => call('media', slow))
    times(5, () => call('reply', slow))
    call('explain')
    expect(alerts).toHaveLength(1)
    expect(alerts[0]![0]).toBe('media')
    expect(alerts[0]![1]).toMatch(/^判断播素材的模型（flash）.*现在说到触发词就直接播$/)
    expect(h.get().reply).toMatchObject({ failed: 5, failStreak: 5 })
  })

  it('换了模型或密钥：旧的收掉、从头记；路上回来的旧结果不算；没换就不动', () => {
    times(3, () => call('explain', slow))
    h.sync()
    expect(alerts).toHaveLength(1)
    api = { ...api, model: 'faster' }
    h.sync()
    expect(last()).toEqual(['explain', null])
    h.note({ feature: 'explain', model: 'flash', url: URL, ms: 1500, failure: slow })
    expect(h.get()).toEqual({})
    times(3, () => call('explain', http(401)))
    api = { ...api, key: 'sk-test-new' }
    h.sync()
    expect(last()).toEqual(['explain', null])
    expect(h.get()).toEqual({})
  })

  it('照着说的关掉“深度思考”：评论回复从头记，不再叫人关；判断口令不用思考，不受影响', () => {
    api = { ...api, thinking: true }
    call('reply', { ...slow, limitMs: 4000, thinking: true })
    times(3, () => call('explain', slow))
    expect(h.get().reply!.lastFail!.fix).toContain('深度思考')
    api = { ...api, thinking: false }
    h.sync()
    expect(h.get().reply).toBeUndefined()
    expect(h.get().explain!.failStreak).toBe(3)
    expect(alerts).toHaveLength(1)
    // 关之前发出去的那一条这时才超时，不算
    h.note({ feature: 'reply', model: api.model, url: URL, ms: 4000, failure: { ...slow, thinking: true } })
    expect(h.get().reply).toBeUndefined()
  })

  it('开关关掉、“试一下”通过：告警收掉，次数和最后一次的原因留着；还不行会再告警', () => {
    times(3, () => call('explain', slow))
    on.explain = false
    h.sync()
    expect(last()).toEqual(['explain', null])
    on.explain = true
    times(3, () => call('explain', slow))
    expect(alerts).toHaveLength(3)
    h.tested('intent', { ok: false, message: '没通', ms: 80 })
    h.tested('reply', { ok: true, message: '通了', ms: 80 })
    expect(alerts).toHaveLength(3)
    h.tested('intent', { ok: true, message: '通了', ms: 800 })
    expect(last()).toEqual(['explain', null])
    expect(h.get().explain).toMatchObject({ failed: 6, failStreak: 0, lastFail: { fix: '多半是这个模型太慢，换个快的' } })
    times(3, () => call('explain', slow))
    expect(alerts).toHaveLength(5)
  })

  it('回复评论的“试一下”：通过了只把它自己的连着次数归零；能通但超过直播时等的 4 秒，不算好了', () => {
    times(5, () => call('reply', { ...slow, limitMs: 4000 }))
    times(3, () => call('explain', slow))
    h.tested('reply', { ok: true, message: '通了，用时 6000 毫秒', ms: 6000 })
    expect(h.get().reply!.failStreak).toBe(5)
    h.tested('reply', { ok: true, message: '通了，用时 900 毫秒', ms: 900 })
    expect(h.get().reply).toMatchObject({ failed: 5, failStreak: 0 })
    expect(h.get().explain!.failStreak).toBe(3)
    expect(alerts).toHaveLength(1)
  })

  it('“试一下”碰巧快了一次：经常太慢的告警还在，要换个快的才收', () => {
    for (const c of 'xxoxxox') call('explain', c === 'x' ? slow : undefined)
    h.tested('intent', { ok: true, message: '通了', ms: 1200 })
    expect(alerts).toHaveLength(1)
    expect(h.get().explain).toMatchObject({ failStreak: 0, oftenSlow: true })
  })

  it('反馈里的一行：各用哪个模型、几次、多久、最后一次为什么；只写域名，不带密钥，去敏以后还读得出来', () => {
    call('reply', undefined, 1000)
    call('reply', undefined, 1500)
    times(12, () => call('explain', slow))
    const line = h.feedbackLine()
    expect(line).toBe(
      'AI 模型：评论 flash（llm.example.test），16:40:10 起答上来 2 次、没答上来 0 次，平均 1.3 秒，最近答上来 16:40:20；' +
        '讲解口令 flash（llm.example.test），16:40:30 起答上来 0 次、没答上来 12 次，到现在连着 12 次没答上来，最近没答上来 16:42:20：没按时答，等了 1.5 秒还没答完（上限 1.5 秒）；' +
        '播素材 flash（llm.example.test），还没用过'
    )
    expect(createRedactor([], [KEY]).text(line)).toBe(line)
    api = undefined as never
    expect(createModelHealth({ current: () => undefined, enabled: () => true, onAlert: () => undefined }).feedbackLine()).toBe('AI 模型：评论 没填好；讲解口令 没填好；播素材 没填好')
  })
})
