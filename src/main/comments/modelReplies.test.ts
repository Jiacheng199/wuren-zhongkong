import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { PageComment } from '@shared/adapter'
import type { ActionRecord, ActionRequest, ActionStatus, EngineState, Product, SessionConfig } from '@shared/types'
import { createCommentAssistant } from './assistant'
import { createLimitedModel, type ReplyModel, type ReplyModelInput, type ReplyModelOutput } from './model'
import { createCommentRecorder, type RecordEntry } from './recorder'
import { readCommentHistory } from './history'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createReplyProposer, STALE_EXPLAIN_MS, validateModelReply, type ReplyContext } from './replies'
import { createModelSuggester } from './suggest'
import type { StandardAnswer } from './types'

const SEC = 1000

function fakeEngine() {
  const state: Pick<EngineState, 'mode' | 'liveStartedAt' | 'pending' | 'recent' | 'currentExplain'> = {
    mode: 'running',
    liveStartedAt: Date.now(),
    pending: [],
    recent: [],
    currentExplain: { cartIndex: 3, title: '测试小白鞋' }
  }
  const submitted: ActionRequest[] = []
  const listeners = new Set<(s: EngineState) => void>()
  let seq = 0
  return {
    state,
    submitted,
    takeoverAndResume() {
      for (const l of listeners) l({ ...state, mode: 'paused' } as EngineState)
      for (const l of listeners) l(state as EngineState)
    },
    engine: {
      getState: () => state,
      submit(request: ActionRequest): ActionRecord {
        submitted.push(request)
        const record: ActionRecord = { ...request, id: `a${seq++}`, createdAt: Date.now(), status: 'pendingConfirm', statusAt: Date.now() }
        state.pending = [...state.pending, record]
        return record
      },
      subscribe(l: (s: EngineState) => void) {
        listeners.add(l)
        return () => listeners.delete(l)
      }
    },
    settle(id: string, status: ActionStatus) {
      const r = state.pending.find((x) => x.id === id)!
      state.pending = state.pending.filter((x) => x.id !== id)
      state.recent = [{ ...r, status }, ...state.recent]
      for (const l of listeners) l(state as EngineState)
    }
  }
}

const PRODUCTS: Product[] = [{ id: 'p3', cartIndex: 3, title: '测试小白鞋', aliases: [], price: 99 }]
const ANSWERS: StandardAnswer[] = [{ id: 'ship', category: 'shipping', keywords: ['发货'], answer: '48 小时内发货' }]

type Reply = (input: ReplyModelInput) => ReplyModelOutput | Promise<ReplyModelOutput>

function setup(opts: { config?: Partial<NonNullable<SessionConfig['commentReply']>>; reply?: Reply; model?: ReplyModel; perMinute?: number; productsOnly?: boolean; context?: () => ReplyContext; answers?: StandardAnswer[] } = {}) {
  const fe = fakeEngine()
  const inputs: ReplyModelInput[] = []
  const reply: Reply = opts.reply ?? (() => ({ reply: true, text: '下单后 48 小时内发货' }))
  const raw: ReplyModel = opts.model ?? {
    configured: true,
    draft: async (input) => {
      inputs.push(input)
      return reply(input)
    }
  }
  const model = createLimitedModel(raw, { timeoutMs: 4000, ...(opts.perMinute ? { perMinute: opts.perMinute } : {}) })
  const config: SessionConfig['commentReply'] = { enabled: true, level: 'confirm', minIntervalSec: 30, maxPerSession: 60, mentionAuthor: true, source: 'model', ...opts.config }
  const replier = createReplyProposer({
    engine: fe.engine,
    getConfig: () => config,
    model,
    getContext: opts.context ?? (() => ({ knowledge: opts.productsOnly ? '' : '下单后 48 小时内发货，默认中通。', products: PRODUCTS }))
  })
  let listener: ((c: PageComment) => void) | undefined
  const records: RecordEntry[] = []
  let seq = 0
  const assistant = createCommentAssistant({
    onComment: (l) => {
      listener = l
      return () => undefined
    },
    getAnswers: () => opts.answers ?? (opts.productsOnly ? [] : ANSWERS),
    replier,
    recorder: {
      record(e, accepted) {
        accepted?.(e, false)
        records.push(e)
      },
      getInfo: () => null
    },
    initialBatchMs: 0,
    startupGraceMs: 0
  })
  const say = (user: string, text: string): void => listener?.({ id: `c${seq++}`, at: Date.now(), user, text })
  return { ...fe, assistant, say, records, inputs }
}

beforeEach(() => {
  vi.useFakeTimers()
  vi.setSystemTime(new Date('2026-12-13T20:00:00+08:00'))
})

afterEach(() => {
  vi.useRealTimers()
})

describe('模型起草回复', () => {
  it('每条观众评论交给模型；回复加“@昵称 ”，走确认档，byModel，没有 answerId', async () => {
    const { say, submitted, inputs } = setup()
    say('测试用户A', '什么时候到')
    expect(submitted).toEqual([])
    await vi.advanceTimersByTimeAsync(0)
    expect(submitted).toEqual([
      {
        kind: 'replyComment',
        feature: 'F4',
        level: 'confirm',
        reason: { type: 'comment', text: '什么时候到', byModel: true },
        replyText: '@测试用户A 下单后 48 小时内发货',
        replyBody: '下单后 48 小时内发货',
        summary: '回复“什么时候到”：下单后 48 小时内发货'
      }
    ])
    expect(inputs[0]).toMatchObject({
      comment: '什么时候到',
      knowledge: '下单后 48 小时内发货，默认中通。',
      answers: [{ answer: '48 小时内发货', keywords: ['发货'] }],
      products: [{ cartIndex: 3, title: '测试小白鞋', price: 99 }],
      currentExplain: { cartIndex: 3, title: '测试小白鞋' }
    })
  })

  it('RD-0104：昵称里有一长串数字的不带 @，50 个字都留给正文', async () => {
    const { say, submitted, inputs } = setup()
    say('用户1234567890123', '什么时候到')
    await vi.advanceTimersByTimeAsync(0)
    expect(submitted.map((r) => r.replyText)).toEqual(['下单后 48 小时内发货'])
    expect(inputs[0]).not.toHaveProperty('maxChars')
  })

  it('发给模型的东西里没有昵称', async () => {
    const { say, inputs } = setup()
    say('测试用户甲乙', '这个有加长款吗')
    await vi.advanceTimersByTimeAsync(0)
    expect(JSON.stringify(inputs)).not.toContain('测试用户甲乙')
  })

  it('RD-0080：@昵称（9 字）+ 42 字正文 = 51 字时，给模型传 maxChars=41 且不带昵称，超限时去掉 @昵称 发送完整正文', async () => {
    const body42 = '5号这款是加绒的，加绒款比普通款更保暖一些，平时穿运动鞋42码建议拍41码脚宽拍42'
    expect([...body42].length).toBe(42)
    expect([...'@你是一个大笨蛋 ' + body42].length).toBe(51)
    const { say, submitted, inputs, records } = setup({ reply: () => ({ reply: true, text: body42 }) })
    say('你是一个大笨蛋', '5号加绒吗')
    await vi.advanceTimersByTimeAsync(0)
    expect(inputs[0]!.maxChars).toBe(41)
    expect(JSON.stringify(inputs)).not.toContain('你是一个大笨蛋')
    expect(submitted).toHaveLength(1)
    expect(submitted[0]!.replyText).toBe(body42)
    expect([...submitted[0]!.replyText!].length).toBeLessThanOrEqual(50)
    expect(records[0]!.reply!.text).toBe(body42)
    expect(JSON.stringify(submitted[0]!.reason)).not.toContain('你是一个大笨蛋')
    expect(submitted[0]!.summary).not.toContain('你是一个大笨蛋')
  })

  it('RD-0080：@昵称 + 41 字正文正好 50 字时保留 @昵称', async () => {
    const body41 = '5号这款是加绒的，加绒款比普通款更保暖，平时穿运动鞋42码建议拍41码脚宽拍42。'
    expect([...body41].length).toBe(41)
    const { say, submitted, inputs } = setup({ reply: () => ({ reply: true, text: body41 }) })
    say('你是一个大笨蛋', '5号加绒吗')
    await vi.advanceTimersByTimeAsync(0)
    expect(inputs[0]!.maxChars).toBe(41)
    expect(submitted).toHaveLength(1)
    expect(submitted[0]!.replyText).toBe(`@你是一个大笨蛋 ${body41}`)
    expect([...submitted[0]!.replyText!].length).toBe(50)
  })

  it('RD-0080：模型正文自身超过 50 字时不截断直接拒发', async () => {
    const body51 = '5号这款包邮。新疆西藏等偏远地区需要补运费十五元，拍下后四十八小时内发中通快递，预计三到五天左右能到。'
    expect([...body51].length).toBe(51)
    const { say, submitted, records } = setup({ reply: () => ({ reply: true, text: body51 }) })
    say('测试用户A', '包邮吗')
    await vi.advanceTimersByTimeAsync(0)
    expect(submitted).toEqual([])
    expect(records[0]!.reply!.getStatus()).toEqual({ label: '回复超过 50 字', final: true })
  })

  it('RD-0080：20 字长昵称按剩余预算 28 字传给模型；超出 28 但 <=50 时去掉 @昵称 发送；21 字昵称仍拒发', async () => {
    const long20 = '一'.repeat(20)
    const body35 = '款'.repeat(35)
    const case1 = setup({ reply: () => ({ reply: true, text: body35 }) })
    case1.say(long20, '尺码怎么选')
    await vi.advanceTimersByTimeAsync(0)
    expect(case1.inputs[0]!.maxChars).toBe(28)
    expect(JSON.stringify(case1.inputs)).not.toContain(long20)
    expect(case1.submitted[0]!.replyText).toBe(body35)

    const body28 = '码'.repeat(28)
    const case2 = setup({ reply: () => ({ reply: true, text: body28 }) })
    case2.say(long20, '尺码怎么选')
    await vi.advanceTimersByTimeAsync(0)
    expect(case2.submitted[0]!.replyText).toBe(`@${long20} ${body28}`)
    expect([...case2.submitted[0]!.replyText!].length).toBe(50)

    const case3 = setup({ reply: () => ({ reply: true, text: '好的' }) })
    case3.say('一'.repeat(21), '尺码怎么选')
    await vi.advanceTimersByTimeAsync(0)
    expect(case3.inputs).toEqual([])
    expect(case3.submitted).toEqual([])
  })

  it('自动发送没有可供起草的资料时不请求模型，也不把判断归给模型', () => {
    const fe = fakeEngine()
    const draft = vi.fn()
    const replier = createReplyProposer({
      engine: fe.engine, model: { configured: true, draft, abortAll: vi.fn() },
      getConfig: () => ({ enabled: true, source: 'model', level: 'auto', minIntervalSec: 30, maxPerSession: 60 })
    })
    const onSkip = vi.fn()
    expect(replier.consider({ text: '几天到？', category: 'shipping', flagged: false, onSkip }, [], 0)).toBeNull()
    expect(onSkip).toHaveBeenCalledWith('没有可用的回复资料')
    expect(draft).not.toHaveBeenCalled()
    expect(fe.submitted).toEqual([])
    replier.stop()
  })

  it('模型判断不回（闲聊、刷屏、无意义、资料里没有）：不提', async () => {
    const { say, submitted, records, assistant } = setup({ reply: () => ({ reply: false, text: '', why: '闲聊' }) })
    say('测试用户A', '主播好漂亮')
    await vi.advanceTimersByTimeAsync(0)
    expect(submitted).toEqual([])
    expect(records[0]!.reply!.getStatus()).toEqual({ label: '模型判断不回 · 闲聊', final: true })
    assistant.refresh()
    expect(assistant.getState().activity).toEqual([{ at: Date.now(), status: '模型判断不回 · 闲聊' }])
  })

  it.each(['auto', 'confirm'] as const)('%s 同文逆序返回，逐条写盘后重新读取', async level => {
    const reasons = ['问了鞋码，知识库没有这款的尺码表', '未说明是哪款商品，无法确定答案', '问发货时间，资料没有说明', '只是打招呼，没有商品问题']
    const pending: ((o: ReplyModelOutput) => void)[] = []
    const { say, records, inputs, assistant, submitted } = setup({
      productsOnly: true, config: { level }, reply: () => new Promise(resolve => pending.push(resolve))
    })
    const dir = await mkdtemp(join(tmpdir(), 'comment-reason-'))
    try {
      const recorder = createCommentRecorder({ dir, heartbeatMs: 0 })
      recorder.setLive(Date.now(), 'seen')
      for (const [i, question] of ['这款鞋码怎么选', '这款鞋码怎么选', '什么时候发货', '你好'].entries()) {
        say('观众' + i, question)
        recorder.record(records[i]!)
        await vi.advanceTimersByTimeAsync(0)
        if (i % 2) {
          for (const j of [i, i - 1]) pending[j]!({ reply: false, text: '不可发送', why: reasons[j]! })
          await vi.advanceTimersByTimeAsync(0)
        }
      }
      assistant.refresh()
      expect(inputs).toHaveLength(4)
      expect(submitted).toEqual([])
      const labels = reasons.map(r => '模型判断不回 · ' + r)
      expect(assistant.getState().activity?.map(a => a.status)).toEqual([...labels].reverse())
      recorder.setLive(undefined)
      await recorder.flush()
      const history = await readCommentHistory(dir)
      expect(history.rows.map(r => [r.text, r.status])).toEqual(labels.map((s, i) => [records[i]!.text, s]))
      expect(JSON.stringify(records)).not.toContain('不可发送')
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it.each([undefined, '不回', '提示词：测试', '电话13812345678', 'sk-test-key', '<think>分析</think>', '闲聊\n地址'])('不保存不安全或缺失的原因 %s', async why => {
    const { say, records, submitted } = setup({ reply: () => ({ reply: false, ...(why ? { why } : {}) }) })
    say('甲', '你好')
    await vi.advanceTimersByTimeAsync(0)
    expect(records[0]!.reply!.getStatus()?.label).toBe('模型判断不回 · ' + (why ? '原因无效或不符合安全要求' : '未提供具体原因'))
    expect(submitted).toEqual([])
  })

  it.each(['auto', 'confirm'] as const)('%s 正常回复只发送 text，失败仍显示发送失败', async level => {
    const { say, submitted, records, settle } = setup({
      config: { level }, reply: () => ({ reply: true, text: '默认中通', why: '内部理由' })
    })
    say('甲', '什么快递')
    await vi.advanceTimersByTimeAsync(0)
    expect(submitted[0]).toMatchObject({ level, replyText: '@甲 默认中通' })
    expect(JSON.stringify(submitted)).not.toContain('内部理由')
    settle('a0', 'failed')
    expect(records[0]!.reply!.getStatus()?.label).toBe('发送失败')
  })

  it.each(['切场', '超时'])('%s 后不接收迟到的原因', async scenario => {
    let done!: (o: ReplyModelOutput) => void
    const { say, state, records } = setup({ reply: () => new Promise(resolve => { done = resolve }) })
    say('甲', '你好')
    await vi.advanceTimersByTimeAsync(0)
    if (scenario === '切场') state.liveStartedAt = Date.now() + 1
    else await vi.advanceTimersByTimeAsync(4100)
    done({ reply: false, why: '闲聊' })
    await vi.advanceTimersByTimeAsync(0)
    expect(records[0]!.reply!.getStatus()?.label).toBe(scenario === '切场' ? '接管或下播，已取消' : '模型回应超时')
  })

  it.each([
    ['太长', '好'.repeat(101)],
    ['空的', '   '],
    ['带链接', '详情看 https://example.test'],
    ['带微信', '加微信 abc12345 问'],
    ['带电话', '打 138 1234 5678'],
    ['极限词', '这是全网最低价'],
    ['自己加了 @', '@测试用户A 好的']
  ])('校验不过（%s）：不提', async (_name, text) => {
    expect(validateModelReply(text)).toBeUndefined()
    const { say, submitted } = setup({ reply: () => ({ reply: true, text }) })
    say('测试用户A', '在吗')
    await vi.advanceTimersByTimeAsync(0)
    expect(submitted).toEqual([])
  })

  it('校验会去掉首尾引号、换行', () => {
    expect(validateModelReply('“下单后\n48 小时内发货”')).toBe('下单后 48 小时内发货')
  })

  it('模型超时：不提、不重试', async () => {
    const draft = vi.fn(() => new Promise<ReplyModelOutput>(() => undefined))
    const { say, submitted, records } = setup({ model: { configured: true, draft } })
    say('测试用户A', '什么时候到')
    await vi.advanceTimersByTimeAsync(5 * SEC)
    expect(submitted).toEqual([])
    expect(draft).toHaveBeenCalledTimes(1)
    expect(records[0]!.reply!.getStatus()).toEqual({ final: true, label: '模型回应超时' })
  })

  it('模型出错：不提，错误接住', async () => {
    const { say, submitted } = setup({ model: { configured: true, draft: () => Promise.reject(new Error('网络错误')) } })
    say('测试用户A', '什么时候到')
    await vi.advanceTimersByTimeAsync(0)
    expect(submitted).toEqual([])
  })

  it('每分钟上限：超出的评论不问模型', async () => {
    const { say, inputs, settle, assistant } = setup({ perMinute: 2 })
    say('测试用户A', '一')
    await vi.advanceTimersByTimeAsync(0)
    settle('a0', 'succeeded')
    say('测试用户B', '二')
    say('测试用户C', '三')
    await vi.advanceTimersByTimeAsync(0)
    expect(inputs).toHaveLength(2)
    assistant.refresh()
    expect(assistant.getState().activity?.[0]?.status).toBe('达到模型每分钟请求上限')
  })

  it('起草中接管又恢复，迟到的模型结果不能触发自动发送', async () => {
    const { say, takeoverAndResume, assistant, submitted } = setup({ config: { level: 'auto' } })
    say('测试观众', '能开发票吗')
    takeoverAndResume()
    await vi.advanceTimersByTimeAsync(1000)
    expect(assistant.getState().activity?.[0]?.status).toBe('接管或下播，已取消')
    expect(submitted).toHaveLength(0)
  })

  it('模型回来时已经有别的回复在等确认：不提', async () => {
    let release: (() => void) | undefined
    const { say, submitted, state } = setup({
      reply: () =>
        new Promise((resolve) => {
          release = () => resolve({ reply: true, text: '好的' })
        })
    })
    say('测试用户A', '什么时候到')
    state.pending = [{ kind: 'replyComment', id: 'x', status: 'pendingConfirm' } as ActionRecord]
    release?.()
    await vi.advanceTimersByTimeAsync(0)
    expect(submitted).toEqual([])
  })

  it('已有待确认的回复时根本不问模型（省额度）；暂停、带 @、店铺账号也不问', async () => {
    const { say, inputs, state } = setup()
    state.pending = [{ kind: 'replyComment', id: 'x', status: 'pendingConfirm' } as ActionRecord]
    say('测试用户A', '一')
    state.pending = []
    state.mode = 'paused'
    say('测试用户B', '二')
    state.mode = 'running'
    say('测试用户C', '@测试主播号 三')
    await vi.advanceTimersByTimeAsync(0)
    expect(inputs).toEqual([])
  })

  it('同一个昵称 120 秒内只提一次；同一条评论只问一次', async () => {
    const { say, submitted, settle, inputs } = setup()
    say('测试用户A', '一')
    await vi.advanceTimersByTimeAsync(0)
    settle('a0', 'cancelled')
    say('测试用户A', '二')
    say('测试用户B', '一')
    await vi.advanceTimersByTimeAsync(0)
    expect(submitted.map((r) => r.replyText)).toEqual(['@测试用户A 下单后 48 小时内发货', '@测试用户B 下单后 48 小时内发货'])
    settle('a1', 'succeeded')
    say('测试用户B', '一')
    await vi.advanceTimersByTimeAsync(0)
    expect(inputs).toHaveLength(2)
  })

  it('评论记录里是带 @ 的全文，标“模型起草”', async () => {
    const { say, records } = setup()
    say('测试用户A', '什么时候到')
    await vi.advanceTimersByTimeAsync(0)
    expect(records[0]!.reply!.text).toBe('@测试用户A 下单后 48 小时内发货')
    expect(records[0]!.reply!.byModel).toBe(true)
  })

  it('软件发出去的回复读回来不再问模型', async () => {
    const { say, settle, inputs } = setup()
    say('测试用户A', '什么时候到')
    await vi.advanceTimersByTimeAsync(0)
    settle('a0', 'succeeded')
    say('测试主播号', '下单后 48 小时内发货')
    await vi.advanceTimersByTimeAsync(0)
    expect(inputs).toHaveLength(1)
  })

  it('source 是 model 但没配模型（没密钥）：一个请求都不发，也不提', async () => {
    const draft = vi.fn()
    const { say, submitted } = setup({ model: { configured: false, draft } })
    say('测试用户A', '什么时候发货？')
    await vi.advanceTimersByTimeAsync(0)
    expect(draft).not.toHaveBeenCalled()
    expect(submitted).toEqual([])
  })

  it("source 是 'answers'（默认）：不问模型，照旧按标准答案", async () => {
    const draft = vi.fn()
    const { say, submitted } = setup({ config: { source: 'answers' }, model: { configured: true, draft } })
    say('测试用户A', '什么时候发货？')
    await vi.advanceTimersByTimeAsync(0)
    expect(draft).not.toHaveBeenCalled()
    expect(submitted[0]).toMatchObject({ replyText: '@测试用户A 48 小时内发货', reason: { answerId: 'ship' } })
    expect(submitted[0]!.reason).not.toHaveProperty('byModel')
  })

  it('没写 source 等于 answers', async () => {
    const draft = vi.fn()
    const { say, submitted } = setup({ config: { source: undefined }, model: { configured: true, draft } })
    say('测试用户A', '什么时候发货？')
    await vi.advanceTimersByTimeAsync(0)
    expect(draft).not.toHaveBeenCalled()
    expect(submitted).toHaveLength(1)
  })
})

describe('按商品带上产品信息', () => {
  const FACTS = [{ label: '鞋面材料', value: '黑色 牛反绒；棕色 头层牛皮' }]
  const item = (cartIndex: number, extra: Partial<NonNullable<ReplyContext['products']>[number]> = {}) => ({ id: '', cartIndex, title: `页面标题${cartIndex}`, aliases: [], ...extra })
  const asked = async (s: ReturnType<typeof setup>, user: string, text: string): Promise<ReplyModelInput | undefined> => {
    const n = s.inputs.length
    s.say(user, text)
    await vi.advanceTimersByTimeAsync(0)
    return s.inputs[n]
  }

  it('讲解中的那一行滚出屏幕：3 分钟以内照用，超过就不当它是正在讲解，不拿它的资料去答', async () => {
    const s = setup({ context: () => ({ knowledge: '48 小时内发货', products: [item(3, { facts: FACTS }), item(5)] }), reply: () => ({ reply: false, why: '闲聊' }) })
    s.state.currentExplain = { cartIndex: 3, title: '页面标题3', unverifiedSince: Date.now() }
    expect(await asked(s, '甲', '这个什么材质')).toMatchObject({ products: [{ cartIndex: 3, facts: FACTS }], currentExplain: { cartIndex: 3 } })
    await vi.advanceTimersByTimeAsync(STALE_EXPLAIN_MS)
    expect(await asked(s, '乙', '这双什么材质')).toMatchObject({ products: [{ cartIndex: 3 }], currentExplain: { cartIndex: 3 } })
    await vi.advanceTimersByTimeAsync(1)
    const stale = await asked(s, '丙', '这款什么材质')
    expect(stale).toMatchObject({ products: [], productIndex: '3 号：页面标题3\n5 号：页面标题5' })
    expect(stale).not.toHaveProperty('currentExplain')
    // 点了号的不受影响；重新读到讲解行就恢复
    expect(await asked(s, '丁', '3号什么材质')).toMatchObject({ products: [{ cartIndex: 3, facts: FACTS }] })
    s.state.currentExplain = { cartIndex: 3, title: '页面标题3' }
    expect(await asked(s, '戊', '这鞋什么材质')).toMatchObject({ products: [{ cartIndex: 3 }], currentExplain: { cartIndex: 3 } })
  })

  it('自动发送：商品只有标题、没有别的资料，不问模型；挂上产品信息、有知识库或标准答案就问', async () => {
    const auto = (context: ReplyContext, answers: StandardAnswer[] = []) => setup({ config: { level: 'auto' }, context: () => context, answers, reply: () => ({ reply: false, why: '闲聊' }) })
    const bare = auto({ knowledge: ' ', products: [item(3), item(5, { facts: FACTS })] })
    for (const [i, text] of ['这个什么材质', '3号什么材质', '9号什么材质', '42号有吗'].entries()) {
      expect(await asked(bare, `观众${i}`, text)).toBeUndefined()
      expect(bare.records.at(-1)!.skipReason).toBe('没有可用的回复资料')
    }
    expect(await asked(bare, '观众甲', '5号什么材质')).toMatchObject({ products: [{ cartIndex: 5 }] })
    // 没在讲解，只给得出一份全是标题的简表：也不算有资料；有价格才算
    delete bare.state.currentExplain
    expect(await asked(bare, '观众乙', '什么材质')).toBeUndefined()
    const priced = auto({ products: [item(3, { price: 99 })] })
    delete priced.state.currentExplain
    expect(await asked(priced, '观众丙', '多少钱')).toMatchObject({ productIndex: '3 号：页面标题3，价格 99 元' })
    expect(await asked(auto({ knowledge: '48 小时内发货', products: [item(3)] }), '观众丁', '几天发货')).toBeDefined()
    expect(await asked(auto({ products: [item(3)] }, ANSWERS), '观众戊', '几天发货')).toBeDefined()
  })

  it('自动发送：只剩“不能说”的商品也不算有资料', async () => {
    const s = setup({ config: { level: 'auto' }, context: () => ({ products: [item(3, { knowledge: { avoid: '不能说纯羊毛' } })] }), answers: [] })
    expect(await asked(s, '甲', '3号什么材质')).toBeUndefined()
    expect(s.records.at(-1)!.skipReason).toBe('没有可用的回复资料')
  })

  it('确认档不受影响：只有标题也照样问模型，由运营看着办', async () => {
    const s = setup({ context: () => ({ products: [item(3)] }), answers: [], reply: () => ({ reply: false, why: '闲聊' }) })
    expect(await asked(s, '甲', '这个什么材质')).toMatchObject({ products: [{ cartIndex: 3, title: '页面标题3' }] })
  })

  it('用了产品信息，“不能说”、50 字上限、不回原因照旧管用', async () => {
    const context = (): ReplyContext => ({ knowledge: '不能说的话：真皮、全网第一', products: [item(3, { facts: FACTS, knowledge: { avoid: '不能说头层' } })] })
    const run = async (out: ReplyModelOutput) => {
      const s = setup({ context, reply: () => out, config: { mentionAuthor: false } })
      const input = await asked(s, '甲', '这个什么材质')
      return { input, sent: s.submitted[0]?.replyText, status: s.records[0]!.reply!.getStatus()!.label }
    }
    const good = await run({ reply: true, text: '3 号链接黑色鞋面是牛反绒' })
    expect(good).toMatchObject({ sent: '3 号链接黑色鞋面是牛反绒', status: '等运营确认' })
    expect(good.input!.avoid).toEqual(['真皮', '全网第一', '不能说头层'])
    for (const text of ['3 号链接是真 皮的', '3 号链接棕色是头层牛皮']) expect(await run({ reply: true, text })).toMatchObject({ sent: undefined, status: '模型起草的回复没通过检查' })
    expect(await run({ reply: true, text: '3 号链接黑色鞋面是牛反绒，'.repeat(4) })).toMatchObject({ sent: undefined, status: '回复超过 50 字' })
    expect(await run({ reply: false, why: '问内里，资料没有说明' })).toMatchObject({ sent: undefined, status: '模型判断不回 · 问内里，资料没有说明' })
  })

  it('操作日志里只有评论和回复，不带产品信息原文、商品 ID', async () => {
    const s = setup({ context: () => ({ products: [item(3, { id: '3800000000000000001', facts: [{ label: '卖点', value: '资料原文' }] })] }), reply: () => ({ reply: true, text: '3 号链接是牛反绒' }) })
    expect(JSON.stringify(await asked(s, '甲', '这个什么材质'))).not.toContain('3800000000000000001')
    expect(JSON.stringify(s.submitted)).not.toMatch(/资料原文|3800000000000000001/)
  })
})

describe('提词屏的建议回复共用模型', () => {
  it('问的是某个号时带上那个号的产品信息', async () => {
    const draft = vi.fn(async (_input: ReplyModelInput) => ({ reply: true, text: '5 号链接是牛反绒' }))
    const facts = [{ label: '鞋面材料', value: '牛反绒' }]
    const suggester = createModelSuggester({
      model: createLimitedModel({ configured: true, draft }),
      getContext: () => ({ products: [3, 5].map((n) => ({ id: '', cartIndex: n, title: `页面标题${n}`, aliases: [], facts })) }),
      getCurrentExplain: () => ({ cartIndex: 3 })
    })
    await suggester.suggest({ category: 'other', categoryLabel: '其他', cartIndex: 5, questions: ['链接5什么材质', '链接5是皮的吗'] })
    expect(draft.mock.calls[0]![0].products).toEqual([{ cartIndex: 5, title: '页面标题5', facts }])
  })

  it('高频问题没命中标准答案时问同一个模型，结果过校验', async () => {
    const draft = vi.fn(async () => ({ reply: true, text: '按平时码数拍就行' }))
    const model = createLimitedModel({ configured: true, draft })
    const suggester = createModelSuggester({ model, getContext: () => ({ knowledge: '尺码标准' }) })
    await expect(suggester.suggest({ category: 'size', categoryLabel: '尺码', questions: ['偏码吗', '偏码吗'] })).resolves.toBe('按平时码数拍就行')
    const bad = createModelSuggester({ model: createLimitedModel({ configured: true, draft: async () => ({ reply: true, text: '全网最低价' }) }) })
    await expect(bad.suggest({ category: 'price', categoryLabel: '价格', questions: ['多少钱'] })).resolves.toBeNull()
  })
})

describe('运营自己填的模型接口', () => {
  it('getModelApi：没配时状态是 notConfigured、一个请求都不发；填了就用，直播中改了下一次就用新的', async () => {
    const fe = fakeEngine()
    const calls: string[] = []
    const realFetch = globalThis.fetch
    globalThis.fetch = (async (url: string) => {
      calls.push(url)
      return new Response(JSON.stringify({ choices: [{ message: { content: '{"reply":true,"text":"好的"}' } }] }), { status: 200 })
    }) as typeof fetch
    try {
      let api: { url: string; model: string; key: string } | undefined
      const replier = createReplyProposer({
        engine: fe.engine,
        getConfig: () => ({ enabled: true, level: 'confirm', minIntervalSec: 30, maxPerSession: 60, source: 'model' }),
        getModelApi: () => api
      })
      let listener: ((c: PageComment) => void) | undefined
      const assistant = createCommentAssistant({
        onComment: (l) => {
          listener = l
          return () => undefined
        },
        replier,
        initialBatchMs: 0,
        startupGraceMs: 0
      })
      expect(assistant.getState().replyModel).toBe('notConfigured')
      listener?.({ id: '1', at: Date.now(), user: '测试用户A', text: '在吗' })
      await vi.advanceTimersByTimeAsync(0)
      expect(calls).toEqual([])
      api = { url: 'https://example.test/v1/', model: 'fake-flash', key: 'test-key' }
      assistant.refresh()
      expect(assistant.getState().replyModel).toBe('ready')
      listener?.({ id: '2', at: Date.now(), user: '测试用户B', text: '在吗' })
      await vi.advanceTimersByTimeAsync(0)
      expect(calls).toEqual(['https://example.test/v1/chat/completions'])
      expect(fe.submitted[0]!.replyText).toBe('好的')
      expect(replier.model).toBeDefined()
      assistant.stop()
    } finally {
      globalThis.fetch = realFetch
    }
  })

  it('回复没开或 source 不是 model：状态是 unused', () => {
    const fe = fakeEngine()
    const replier = createReplyProposer({ engine: fe.engine, getConfig: () => ({ enabled: true, level: 'confirm', minIntervalSec: 30, maxPerSession: 60 }), getModelApi: () => undefined })
    expect(replier.modelStatus()).toBe('unused')
  })
})
