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
    ['401', http(401, 'invalid api key'), /密钥不对（HTTP 401）/, /换密钥/],
    ['403', http(403, 'Access to model denied'), /没有权限用这个模型（HTTP 403）/, /换个模型/],
    ['404', http(404, 'The model `x` does not exist'), /没有这个模型，或接口地址不对（HTTP 404）/, /检查模型名/],
    ['400', http(400, 'Model Not Exist'), /多半是模型名不对（HTTP 400）/, /检查模型名/],
    ['402', http(402, 'Insufficient Balance'), /账户没钱或额度用完了（HTTP 402）/, /充值/],
    // 百炼：欠费是 400，免费额度用完是 403
    ['百炼欠费', http(400, 'Access denied, please make sure your account is in good standing.'), /账户没钱/, /充值/],
    ['百炼免费额度', http(403, '{"error":{"code":"AllocationQuota.FreeTierOnly","message":"The free tier of the model has been exhausted."}}'), /额度用完了/, /额度/],
    ['429', http(429), /请求太频繁，或额度用完了（HTTP 429）$/, /过几分钟/],
    ['503', http(503, 'overloaded'), /服务商那边出错了（HTTP 503）/, /等几分钟/],
    ['网络', { kind: 'error', error: 'fetch failed（ENOTFOUND）' }, /^连不上接口（ENOTFOUND）$/, /能不能上网/],
    ['说不清的网络错', { kind: 'error', error: 'fetch failed' }, /^连不上接口$/, /能不能上网/],
    ['密钥里有中文', { kind: 'error', error: 'Cannot convert argument to a ByteString because the character at index 7 has a value of 23494' }, /密钥里有空格、换行或中文/, /重新粘贴/],
    ['回答不合要求', { kind: 'invalid', error: '模型的回答不合规（不是要求的 JSON）' }, /有回应，但回答用不了/, /换个模型/],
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
  let api: { url: string; model: string; key: string }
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

  it('开关关掉、“试一下”通过：告警收掉，次数和最后一次的原因留着；还不行会再告警', () => {
    times(3, () => call('explain', slow))
    on.explain = false
    h.sync()
    expect(last()).toEqual(['explain', null])
    on.explain = true
    times(3, () => call('explain', slow))
    expect(alerts).toHaveLength(3)
    h.testPassed()
    expect(last()).toEqual(['explain', null])
    expect(h.get().explain).toMatchObject({ failed: 6, failStreak: 0, lastFail: { fix: '多半是这个模型太慢，换个快的' } })
    times(3, () => call('explain', slow))
    expect(alerts).toHaveLength(5)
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
