import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { PageComment } from '@shared/adapter'
import type { ActionRecord, ActionRequest, ActionStatus, EngineState, SessionConfig } from '@shared/types'
import type { ExecResult } from '@shared/engine'
import { DEFAULT_LIMITS, DEFAULT_VOICE } from '@shared/types'
import { createEngine } from '../engine'
import { createCommentAssistant } from './assistant'
import { createReplyProposer, isIgnoredNickname, isSendableAnswer, mentionName, riskyMention, looksLikeQuestion, matchReplyAnswer, type ReplyEnginePort } from './replies'
import type { RecordEntry } from './recorder'
import type { CommentRules, StandardAnswer } from './types'

const SEC = 1000

function fakeEngine() {
  const state: Pick<EngineState, 'mode' | 'liveStartedAt' | 'pending' | 'recent'> = { mode: 'running', liveStartedAt: Date.now(), pending: [], recent: [] }
  const submitted: ActionRequest[] = []
  const listeners = new Set<(s: EngineState) => void>()
  let seq = 0
  const engine: ReplyEnginePort = {
    getState: () => state,
    submit(request) {
      submitted.push(request)
      const record: ActionRecord = { ...request, id: `a${seq++}`, createdAt: Date.now(), status: 'pendingConfirm', statusAt: Date.now() }
      state.pending = [...state.pending, record]
      return record
    },
    subscribe(l) {
      listeners.add(l)
      return () => listeners.delete(l)
    }
  }
  /** 引擎把某个请求处理完（发了 / 作废） */
  const settle = (id: string, status: ActionStatus): void => {
    const r = state.pending.find((x) => x.id === id)!
    state.pending = state.pending.filter((x) => x.id !== id)
    state.recent = [{ ...r, status }, ...state.recent]
    for (const l of listeners) l(state as EngineState)
  }
  return { engine, state, submitted, settle, listeners }
}

const ANSWERS: StandardAnswer[] = [
  { id: 'ship', category: 'shipping', keywords: ['发货', '几天到'], answer: '今天拍，48 小时内发货' },
  { id: 'size', category: 'size', answer: '按平时的码数拍' },
  { id: 'p3', category: 'price', cartIndex: 3, keywords: ['多少钱', '什么价'], answer: '3 号今天直播间价 99 元' },
  { id: 'bag', keywords: ['福袋怎么'], answer: '点左上角福袋，关注就能参与' }
]

function setup(
  config: Partial<NonNullable<SessionConfig['commentReply']>> = {},
  answers: StandardAnswer[] = ANSWERS,
  rules?: Partial<CommentRules>,
  // 默认关掉“首批评论”判断，方便测别的门槛；专门测首批时传 {}
  batch: { initialBatchMs?: number; startupGraceMs?: number } = { initialBatchMs: 0, startupGraceMs: 0 }
) {
  const fe = fakeEngine()
  let replyConfig: SessionConfig['commentReply'] = { enabled: true, level: 'confirm', minIntervalSec: 30, maxPerSession: 60, ...config }
  const replier = createReplyProposer({ engine: fe.engine, getConfig: () => replyConfig, now: () => Date.now() })
  let listener: ((c: PageComment) => void) | undefined
  const records: RecordEntry[] = []
  let seq = 0
  const assistant = createCommentAssistant({
    onComment: (l) => {
      listener = l
      return () => undefined
    },
    getAnswers: () => answers,
    getRules: () => rules,
    replier,
    ...batch,
    recorder: {
      record(e, accepted) {
        accepted?.(e, false)
        records.push(e)
      },
      getInfo: () => null
    },
    now: () => Date.now()
  })
  const say = (user: string, text: string, extra: Record<string, unknown> = {}): void =>
    listener?.({ id: `c${seq++}`, at: Date.now(), user, text, ...extra } as PageComment)
  return {
    ...fe,
    assistant,
    say,
    records,
    setConfig: (c: SessionConfig['commentReply']) => {
      replyConfig = c
    }
  }
}

beforeEach(() => {
  vi.useFakeTimers()
  vi.setSystemTime(new Date('2026-12-13T20:00:00+08:00'))
})

afterEach(() => {
  vi.useRealTimers()
})

describe('匹配门槛', () => {
  const c = (text: string, extra: Partial<Parameters<typeof matchReplyAnswer>[0]> = {}) => ({ text, category: 'other' as const, flagged: false, ...extra })

  it('像问题、关键词命中、只有一条答案命中才算', () => {
    expect(matchReplyAnswer(c('什么时候发货？', { category: 'shipping' }), ANSWERS)?.id).toBe('ship')
    expect(matchReplyAnswer(c('福袋怎么参与'), ANSWERS)?.id).toBe('bag')
  })

  it('不像问题的不提', () => {
    expect(looksLikeQuestion('已经发货了，好评')).toBe(false)
    expect(matchReplyAnswer(c('已经发货了，好评', { category: 'shipping' }), ANSWERS)).toBeUndefined()
  })

  it('只按类别的答案不提', () => {
    expect(matchReplyAnswer(c('偏码吗', { category: 'size' }), ANSWERS)).toBeUndefined()
  })

  it('类别对不上不提', () => {
    expect(matchReplyAnswer(c('发货的快递能退吗', { category: 'afterSale' }), ANSWERS)).toBeUndefined()
  })

  it('链接号：答案的号要对上；评论问了具体的号、答案没写号的不提', () => {
    expect(matchReplyAnswer(c('3号多少钱', { category: 'price', cartIndex: 3 }), ANSWERS)?.id).toBe('p3')
    expect(matchReplyAnswer(c('5号多少钱', { category: 'price', cartIndex: 5 }), ANSWERS)).toBeUndefined()
    expect(matchReplyAnswer(c('2号几天到发货', { category: 'shipping', cartIndex: 2 }), ANSWERS)).toBeUndefined()
  })

  it('评论提到了某个号但认不准是几号：和提了号一样，没写号的通用答案不提；测试用的 * 照旧', () => {
    const generic: StandardAnswer[] = [{ id: 'all', keywords: ['多少钱'], answer: '今天直播间统一 99 元' }]
    expect(matchReplyAnswer(c('多少钱', { category: 'price' }), generic)?.id).toBe('all')
    expect(matchReplyAnswer(c('1.2号多少钱', { category: 'price', cartUnsure: true }), generic)).toBeUndefined()
    expect(matchReplyAnswer(c('1.2号', { cartUnsure: true }), [{ id: 'ok', keywords: ['*'], answer: '好的' }], false)?.id).toBe('ok')
  })

  it('两条不同的答案同样命中：拿不准，不提', () => {
    const answers: StandardAnswer[] = [
      { id: 'a', keywords: ['发货'], answer: '48 小时内发' },
      { id: 'b', keywords: ['几天到'], answer: '江浙沪两天到' }
    ]
    expect(matchReplyAnswer(c('发货几天到？'), answers)).toBeUndefined()
  })

  it('太长的、标红的不提；停用的、带联系方式的答案不提', () => {
    expect(matchReplyAnswer(c('发货吗'.padEnd(41, '啊')), ANSWERS)).toBeUndefined()
    expect(matchReplyAnswer(c('骗子什么时候发货', { flagged: true }), ANSWERS)).toBeUndefined()
    expect(matchReplyAnswer(c('什么时候发货'), [{ id: 'x', keywords: ['发货'], answer: '看主页', enabled: false }])).toBeUndefined()
    expect(isSendableAnswer('加微信问客服')).toBe(false)
    expect(isSendableAnswer('x'.repeat(101))).toBe(false)
  })
})

describe('认号码到提回复整条链', () => {
  const generic: StandardAnswer[] = [
    { id: 'price', keywords: ['多少钱'], answer: '今天直播间统一 99 元' },
    { id: 'open', keywords: ['怎么办'], answer: '刷新一下直播间再点' }
  ]
  const auto = (text: string) => {
    const s = setup({ level: 'auto' }, generic)
    s.say('测试用户A', text)
    return s.submitted.map((r) => r.replyText)
  }
  it.each(['1.2号多少钱', '一二号多少钱', '三三号多少钱', '1783号多少钱', '2号多少钱', '链接2多少钱', '第三双是什么皮，多少钱', '上一号多少钱'])('问的是具体某一个，不发通用答案：%s', (text) => {
    expect(auto(text)).toEqual([])
  })
  it.each(['多少钱', '第二双多少钱', '拍大一号多少钱', '我穿42号多少钱'])('没在问某个号，通用答案照发：%s', (text) => {
    expect(auto(text)).toEqual(['今天直播间统一 99 元'])
  })
  it('“链接一打开”不是 1 号链接', () => {
    expect(auto('点链接一打开就没了怎么办')).toEqual(['刷新一下直播间再点'])
  })
})

describe('提出建议回复', () => {
  it('匹配到标准答案：向引擎提 replyComment，原文、不带昵称', () => {
    const { say, submitted } = setup()
    say('测试用户A', '什么时候发货呀？')
    expect(submitted).toEqual([
      {
        kind: 'replyComment',
        feature: 'F4',
        level: 'confirm',
        reason: { type: 'comment', text: '什么时候发货呀？', answerId: 'ship' },
        replyText: '今天拍，48 小时内发货',
        replyBody: '今天拍，48 小时内发货',
        summary: '回复“什么时候发货呀？”：今天拍，48 小时内发货'
      }
    ])
  })

  it('summary 里问题和答案各取前 20 个字', () => {
    const { say, submitted } = setup({}, [{ id: 'long', keywords: ['发货'], answer: '一二三四五六七八九十一二三四五六七八九十多出来的' }])
    say('测试用户A', '请问一下这个什么时候能够发货呀我等着穿啊？')
    expect(submitted[0]!.summary).toBe('回复“请问一下这个什么时候能够发货呀我等着穿啊…”：一二三四五六七八九十一二三四五六七八九十…')
  })

  it('配置里打开了自动档就按自动档提（引擎会不会认由引擎定）', () => {
    const { say, submitted } = setup({ level: 'auto' })
    say('测试用户A', '几天到？')
    expect(submitted[0]!.level).toBe('auto')
  })

  it('没打开时不提，只在提词屏显示标准答案', () => {
    const { say, submitted, assistant } = setup({ enabled: false })
    for (const u of ['测试用户A', '测试用户B', '测试用户C']) say(u, '什么时候发货？')
    expect(submitted).toEqual([])
    expect(assistant.getState().hot[0]!.reply).toMatchObject({ source: 'standard', answerId: 'ship' })
  })

  it('没有配置 commentReply 时等于关闭', () => {
    const { say, submitted, setConfig } = setup()
    setConfig(undefined)
    say('测试用户A', '什么时候发货？')
    expect(submitted).toEqual([])
  })

  it('开播前、已暂停时不提', () => {
    const { say, submitted, state } = setup()
    state.liveStartedAt = undefined
    say('测试用户A', '什么时候发货？')
    state.liveStartedAt = Date.now()
    state.mode = 'paused'
    say('测试用户B', '几天到？')
    expect(submitted).toEqual([])
    state.mode = 'running'
    say('测试用户C', '几天到？')
    expect(submitted).toHaveLength(1)
  })
})

describe('节流', () => {
  it('前一条没处理完不提新的；处理完了再提别的', () => {
    const { say, submitted, settle } = setup()
    say('测试用户A', '什么时候发货？')
    say('测试用户B', '福袋怎么抢？')
    expect(submitted).toHaveLength(1)
    settle('a0', 'succeeded')
    say('测试用户B', '福袋怎么抢？')
    expect(submitted.map((r) => r.reason)).toEqual([expect.objectContaining({ answerId: 'ship' }), expect.objectContaining({ answerId: 'bag' })])
  })

  it('引擎里有别的回复请求在等确认，也不提', () => {
    const { say, submitted, state } = setup()
    state.pending = [{ kind: 'replyComment', id: 'x', status: 'pendingConfirm' } as ActionRecord]
    say('测试用户A', '什么时候发货？')
    expect(submitted).toEqual([])
  })

  it('同一条标准答案 120 秒内只提一次（作废了也算）', () => {
    const { say, submitted, settle } = setup()
    say('测试用户A', '什么时候发货？')
    settle('a0', 'expired')
    vi.advanceTimersByTime(119 * SEC)
    say('测试用户B', '几天到？')
    expect(submitted).toHaveLength(1)
    vi.advanceTimersByTime(2 * SEC)
    say('测试用户C', '几天到？')
    expect(submitted).toHaveLength(2)
  })

  it('间隔可以在规则里改', () => {
    const fe = fakeEngine()
    const replier = createReplyProposer({ engine: fe.engine, getConfig: () => ({ enabled: true, level: 'confirm', minIntervalSec: 30, maxPerSession: 60 }) })
    const cand = { text: '什么时候发货？', category: 'shipping' as const, flagged: false }
    replier.consider(cand, ANSWERS, 10 * SEC)
    fe.settle('a0', 'succeeded')
    vi.advanceTimersByTime(11 * SEC)
    expect(replier.consider(cand, ANSWERS, 10 * SEC)).not.toBeNull()
  })
})

describe('自己的评论不触发', () => {
  it('软件发出去的回复读回来：不再触发，也不进高频，记录里标出来', () => {
    const { say, submitted, settle, assistant, records } = setup()
    say('测试用户A', '什么时候发货？')
    settle('a0', 'succeeded')
    vi.advanceTimersByTime(200 * SEC)
    // 回复里正好也有“发货”这个关键词
    say('测试主播号', '今天拍，48 小时内发货')
    say('测试主播号', '今天拍，48 小时内发货')
    say('测试主播号', '今天拍，48 小时内发货')
    expect(submitted).toHaveLength(1)
    expect(assistant.getState().hot).toEqual([])
    expect(records[1]).toMatchObject({ own: true, reasons: [] })
  })

  it('页面认出是账号自己的评论（self），也不触发', () => {
    const { say, submitted } = setup()
    say('测试主播号', '什么时候发货？', { self: true })
    expect(submitted).toEqual([])
  })

  it('提出的回复带着进展交给评论记录', () => {
    const { say, records, settle } = setup()
    say('测试用户A', '什么时候发货？')
    const reply = records[0]!.reply!
    expect(reply.text).toBe('今天拍，48 小时内发货')
    expect(reply.getStatus()).toEqual({ label: '等运营确认', final: false })
    settle('a0', 'succeeded')
    expect(reply.getStatus()).toEqual({ label: '已发送', final: true })
  })
})

describe('@ 对应的观众', () => {
  const on = { mentionAuthor: true }

  it('回复文字是“@昵称 标准答案原文”；reason 和 summary 不带昵称；评论记录里是全文', () => {
    const { say, submitted, records } = setup(on)
    say('测试用户A', '什么时候发货？')
    expect(submitted[0]).toMatchObject({
      replyText: '@测试用户A 今天拍，48 小时内发货',
      reason: { type: 'comment', text: '什么时候发货？', answerId: 'ship' },
      summary: '回复“什么时候发货？”：今天拍，48 小时内发货'
    })
    expect(JSON.stringify(submitted[0]!.reason)).not.toContain('测试用户A')
    expect(submitted[0]!.summary).not.toContain('测试用户A')
    expect(records[0]!.reply!.text).toBe('@测试用户A 今天拍，48 小时内发货')
    // 日志和告警里写它，不写昵称
    expect(submitted[0]!.replyBody).toBe('今天拍，48 小时内发货')
  })

  it('RD-0104：昵称里有一长串数字的不带 @，直接发正文；别的昵称照旧', () => {
    for (const name of ['用户1234567890123', '用户12345', '小鹿1234567', '８８８８８８８号']) {
      expect([name, riskyMention(name)]).toEqual([name, true])
      const { say, submitted } = setup(on)
      say(name, '什么时候发货？')
      expect(submitted.map((r) => r.replyText)).toEqual(['今天拍，48 小时内发货'])
    }
    for (const name of ['用户甲', '用户1234', '小鹿123456', '2026年12月29', 'momo']) {
      expect([name, riskyMention(name)]).toEqual([name, false])
      const { say, submitted } = setup(on)
      say(name, '什么时候发货？')
      expect(submitted.map((r) => r.replyText)).toEqual([`@${name} 今天拍，48 小时内发货`])
    }
  })

  it('RD-0104：不带 @ 时没有写给谁，同一条答案按不带 @ 的规矩冷却；读回来认得出是自己发的', () => {
    const { say, submitted, settle, records } = setup(on)
    say('用户1234567890123', '什么时候发货？')
    settle('a0', 'succeeded')
    say('用户3210987654321', '什么时候发货？')
    expect(submitted).toHaveLength(1)
    say('测试主播号', '今天拍，48 小时内发货')
    expect(records.at(-1)!.own).toBe(true)
  })

  it('昵称清理：去换行、首尾空白、连续空白并一个、去掉 @', () => {
    expect(mentionName('  测试\n用户   @B ')).toBe('测试 用户 B')
    expect(mentionName('＠测试用户')).toBe('测试用户')
    expect(mentionName('   ')).toBeUndefined()
    expect(mentionName('@')).toBeUndefined()
    expect(mentionName(undefined)).toBeUndefined()
    expect(mentionName('一'.repeat(20))).toBe('一'.repeat(20))
    expect(mentionName('一'.repeat(21))).toBeUndefined()
    const { say, submitted } = setup(on)
    say('  测试\n用户  ', '什么时候发货？')
    expect(submitted[0]!.replyText).toBe('@测试 用户 今天拍，48 小时内发货')
  })

  it('读不到昵称、清理后为空、超过 20 个字：不提（不截断）', () => {
    const { say, submitted } = setup(on)
    say('', '什么时候发货？')
    say('@ ', '几天到？')
    say('一'.repeat(21), '什么时候发货？')
    expect(submitted).toEqual([])
  })

  it.each([true, false])('标准答案恰好 50 字时发完整正文，mentionAuthor=%s', (mentionAuthor) => {
    const answer = '好'.repeat(50)
    const { say, submitted } = setup({ mentionAuthor }, [{ id: 'long', keywords: ['发货'], answer }])
    say('测试用户', '什么时候发货？')
    expect(submitted.map((r) => r.replyText)).toEqual([answer])
  })

  it.each([51, 90, 100])('标准答案正文 %i 字时，无论是否带 @ 都不提交，并记录原因', (length) => {
    for (const mentionAuthor of [false, true]) {
      const answer = '好'.repeat(length)
      const { say, submitted, records } = setup({ mentionAuthor }, [{ id: 'long', keywords: ['发货'], answer }])
      say('一二三四五六七八九十', '什么时候发货？')
      expect(submitted).toHaveLength(0)
      expect(records[0]?.skipReason).toBe('回复超过 50 字')
    }
  })

  it('RD-0080：标准答案本身 <= 50 字但拼上 @昵称 超过 50 字时，去掉 @昵称 发送原文', () => {
    const answer42 = '5号这款是加绒的，加绒款比普通款更保暖一些，平时穿运动鞋42码建议拍41码脚宽拍42'
    expect([...answer42].length).toBe(42)
    const { say, submitted } = setup(on, [{ id: 'a42', cartIndex: 5, keywords: ['加绒'], answer: answer42 }])
    say('你是一个大笨蛋', '5号加绒吗？')
    expect(submitted).toHaveLength(1)
    expect(submitted[0]!.replyText).toBe(answer42)
    expect([...submitted[0]!.replyText!].length).toBeLessThanOrEqual(50)
  })

  it('同一条答案按“答案 + 昵称”冷却：不同的人都能回', () => {
    const { say, submitted, settle } = setup(on)
    say('测试用户A', '什么时候发货？')
    settle('a0', 'succeeded')
    say('测试用户B', '什么时候发货？')
    expect(submitted.map((r) => r.replyText)).toEqual(['@测试用户A 今天拍，48 小时内发货', '@测试用户B 今天拍，48 小时内发货'])
  })

  it('同一个昵称 120 秒内只提一次（换了问题也一样）', () => {
    const { say, submitted, settle } = setup(on)
    say('测试用户A', '什么时候发货？')
    settle('a0', 'succeeded')
    say('测试用户A', '福袋怎么参与？')
    expect(submitted).toHaveLength(1)
    vi.advanceTimersByTime(121 * SEC)
    say('测试用户A', '福袋怎么抢？')
    expect(submitted).toHaveLength(2)
  })

  it('不开 @ 时同一条答案仍是 120 秒只提一次', () => {
    const { say, submitted, settle } = setup()
    say('测试用户A', '什么时候发货？')
    settle('a0', 'succeeded')
    say('测试用户B', '什么时候发货？')
    expect(submitted).toHaveLength(1)
  })

  it('软件发出去的“@昵称 答案”读回来：认出是自己的，不触发、不进高频', () => {
    const { say, submitted, settle, records, assistant } = setup(on)
    say('测试用户A', '什么时候发货？')
    settle('a0', 'succeeded')
    vi.advanceTimersByTime(200 * SEC)
    for (let i = 0; i < 3; i++) say('测试主播号', '@测试用户A 今天拍，48 小时内发货')
    // 10 分钟后不在“最近提过的”里了，也能按答案原文认出来
    vi.advanceTimersByTime(11 * 60 * SEC)
    say('测试主播号', '@测试用户C @测试用户D 今天拍，48 小时内发货')
    expect(submitted).toHaveLength(1)
    expect(records.slice(1).every((r) => r.own === true)).toBe(true)
    expect(assistant.getState().hot).toEqual([])
  })

  it('别人的评论里有 @、或者以“@某人 好的”开头：不回，免得来回触发', () => {
    const { say, submitted } = setup(on)
    say('测试用户A', '@测试主播号 什么时候发货？')
    say('测试用户B', '@测试用户C 好的，什么时候发货？')
    say('测试用户D', '什么时候发货＠测试主播号')
    expect(submitted).toEqual([])
  })

  it('测试用：规则里 requireQuestion 关掉后，不像问题的评论也能匹配', () => {
    const answers: StandardAnswer[] = [{ id: 'ok', keywords: ['测试'], answer: '好的' }]
    const strict = setup(on, answers)
    strict.say('测试用户A', '测试一下')
    expect(strict.submitted).toEqual([])
    const loose = setup(on, answers, { reply: { answerCooldownSec: 120, requireQuestion: false } })
    loose.say('测试用户A', '测试一下')
    expect(loose.submitted[0]!.replyText).toBe('@测试用户A 好的')
    // 自己发出的“@测试用户A 好的”读回来不会再触发
    loose.settle('a0', 'succeeded')
    loose.say('测试主播号', '@测试用户A 好的')
    expect(loose.submitted).toHaveLength(1)
  })
})

describe('测试用的放宽：任何评论都出卡片', () => {
  const loose = { reply: { requireQuestion: false } }
  const okAll: StandardAnswer = { id: 'ok', keywords: ['*'], answer: '好的' }

  it('requireQuestion 为 false、关键词写 *：不像提问的评论也提“@昵称 好的”', () => {
    const { say, submitted } = setup({ mentionAuthor: true }, [okAll], loose)
    say('测试用户A', '夏季的吧')
    expect(submitted[0]).toMatchObject({ replyText: '@测试用户A 好的', reason: { type: 'comment', text: '夏季的吧', answerId: 'ok' } })
  })

  it('requireQuestion 为 true（默认）时 * 不命中任何东西，问句也不命中', () => {
    const { say, submitted } = setup({ mentionAuthor: true }, [okAll])
    say('测试用户A', '夏季的吧')
    say('测试用户B', '什么时候发货？')
    expect(submitted).toEqual([])
  })

  it('有别的答案按关键词命中时用别的；* 不算冲突', () => {
    const { say, submitted, settle } = setup({ mentionAuthor: true }, [okAll, ...ANSWERS], loose)
    say('测试用户A', '什么时候发货')
    expect(submitted[0]!.replyText).toBe('@测试用户A 今天拍，48 小时内发货')
    settle('a0', 'succeeded')
    say('测试用户B', '好看')
    expect(submitted[1]!.replyText).toBe('@测试用户B 好的')
  })

  it('两条不同的 * 答案：拿不准，不提', () => {
    const { say, submitted } = setup({ mentionAuthor: true }, [okAll, { id: 'ok2', keywords: ['*'], answer: '收到' }], loose)
    say('测试用户A', '好看')
    expect(submitted).toEqual([])
  })

  it('其余门槛不变：超过 40 字、标红、带 @、问具体链接号、读不到昵称都不提', () => {
    const { say, submitted } = setup({ mentionAuthor: true }, [okAll], loose)
    say('测试用户A', '好'.repeat(41))
    say('测试用户B', '骗子')
    say('测试用户C', '@测试用户D 好看')
    say('', '好看')
    expect(submitted).toEqual([])
  })

  it('节流照旧：同一个昵称 120 秒只提一次', () => {
    const { say, submitted, settle } = setup({ mentionAuthor: true }, [okAll], loose)
    say('测试用户A', '好看')
    settle('a0', 'succeeded')
    say('测试用户A', '夏季的吧')
    expect(submitted).toHaveLength(1)
    say('测试用户B', '夏季的吧')
    expect(submitted).toHaveLength(2)
  })

  it('* 不影响提词屏的标准答案和分组', () => {
    const { say, assistant } = setup({}, [okAll], loose)
    for (const u of ['测试用户A', '测试用户B', '测试用户C']) say(u, '偏码吗')
    expect(assistant.getState().hot[0]!.reply).toBeUndefined()
  })
})

describe('忽略名单', () => {
  it('名单里的昵称（店铺自己的账号）只记录，不提回复；比对前两边都清理', () => {
    const rules = { reply: { requireQuestion: false, ignoreNicknames: [' 测试 店铺号 ', '易***'] } }
    const { say, submitted, records } = setup({ mentionAuthor: true }, [{ id: 'ok', keywords: ['*'], answer: '好的' }], rules)
    say('测试\n店铺号', '欢迎来到直播间')
    say('@易***', '是橡胶大底哦')
    expect(submitted).toEqual([])
    expect(records).toHaveLength(2)
    say('测试用户A', '是橡胶大底哦')
    expect(submitted).toHaveLength(1)
  })

  it('isIgnoredNickname', () => {
    expect(isIgnoredNickname('测试 店铺号', ['测试  店铺号'])).toBe(true)
    expect(isIgnoredNickname('测试店铺号', ['测试 店铺号'])).toBe(false)
    expect(isIgnoredNickname('', [''])).toBe(false)
    expect(isIgnoredNickname('测试用户A', undefined)).toBe(false)
  })
})

describe('自动直接发与操作摘要', () => {
  it('经过实际引擎的零秒自动发、限速、单场上限和回读失败都有结果', async () => {
    const execute = vi.fn()
      .mockResolvedValueOnce({ ok: true, verified: true })
      .mockResolvedValueOnce({ ok: true, verified: false, detail: '回读没看到回复原文' })
      .mockResolvedValueOnce({ ok: false, verified: false, detail: '测试昵称的回复框不可用' })
    const engine = createEngine({ executor: { execute } })
    const config: SessionConfig = {
      products: [], voice: DEFAULT_VOICE, timeline: [], levels: { F1: 'confirm', F2: 'confirm', F3: 'confirm' },
      limits: { ...DEFAULT_LIMITS, autoCountdownSec: 0 },
      commentReply: { enabled: true, level: 'auto', minIntervalSec: 10, maxPerSession: 3 }
    }
    engine.setConfig(config)
    engine.reportPage({ liveStartedAt: Date.now() })
    engine.resume()
    const replier = createReplyProposer({ engine, getConfig: () => config.commentReply })
    const ask = (id: string) => replier.consider(
      { user: id, text: '包邮吗', category: 'other', flagged: false },
      [{ id, keywords: ['包邮'], answer: id + '号包邮' }], 0
    )!
    const first = ask('一')
    await vi.advanceTimersByTimeAsync(0)
    expect(first.status()?.label).toBe('已发送')
    expect(ask('二').status()?.label).toBe('未到发送间隔')
    await vi.advanceTimersByTimeAsync(11 * SEC)
    const second = ask('三')
    await vi.advanceTimersByTimeAsync(0)
    expect(second.status()?.label).toBe('发送后未能确认')
    await vi.advanceTimersByTimeAsync(11 * SEC)
    const third = ask('四')
    await vi.advanceTimersByTimeAsync(0)
    expect(third.status()?.label).toBe('发送失败')
    expect(ask('五').status()?.label).toBe('连续失败，回复已停用')
    engine.takeover('button')
    engine.resume()
    expect(ask('六').status()?.label).toBe('达到单场回复上限')
    expect(execute).toHaveBeenCalledTimes(3)
    replier.stop()
  })

  it('RD-0104：上一条按了回车、还在接着看：不挡新来的评论，照常提回复', async () => {
    const results: ExecResult[] = [{ ok: true, verified: false, detail: '不确定有没有发出去，再接着看 15 秒', later: () => new Promise(() => undefined) }]
    const engine = createEngine({ executor: { execute: async () => results.shift() ?? { ok: true, verified: true } } })
    const config: SessionConfig = {
      products: [], voice: DEFAULT_VOICE, timeline: [], levels: { F1: 'confirm', F2: 'confirm', F3: 'confirm' },
      limits: { ...DEFAULT_LIMITS, autoCountdownSec: 0 },
      commentReply: { enabled: true, level: 'auto', minIntervalSec: 10, maxPerSession: 60 }
    }
    engine.setConfig(config)
    engine.reportPage({ liveStartedAt: Date.now() })
    engine.resume()
    const replier = createReplyProposer({ engine, getConfig: () => config.commentReply })
    const skipped: string[] = []
    const ask = (id: string) => replier.consider(
      { user: id, text: '包邮吗', category: 'other', flagged: false, onSkip: (why) => skipped.push(why) },
      [{ id, keywords: ['包邮'], answer: id + '号包邮' }], 0
    )
    const first = ask('一')
    await vi.advanceTimersByTimeAsync(11 * SEC)
    expect(first?.status()).toMatchObject({ label: '发送后未能确认，还在接着看', final: false, checking: true })
    const second = ask('二')
    await vi.advanceTimersByTimeAsync(0)
    expect(skipped).toEqual([])
    expect(second?.status()?.label).toBe('已发送')
    replier.stop()
  })

  it('摘要最多保留五条，答案冷却和过期分开显示', () => {
    const { say, submitted, assistant, settle } = setup()
    say('甲', '什么时候发货？')
    settle('a0', 'succeeded')
    for (let i = 0; i < 10; i++) say('乙' + i, '几天到？')
    say('丙', '福袋怎么领取？', { at: Date.now() - 61 * SEC })
    const activity = assistant.getState().activity!
    expect(activity).toHaveLength(5)
    expect(activity[0]?.status).toBe('评论已过时')
    expect(activity[1]?.status).toBe('标准答案冷却中')
    expect(submitted).toHaveLength(1)
  })
})

describe('旧评论不提回复', () => {
  it('首屏保护只拦旧消息。同一人再次提问，按平台编号只回新的一条', () => {
    const { say, submitted, settle, assistant, records } = setup({ level: 'auto' }, ANSWERS, undefined, {})
    const ask = (messageId: string) => say('测试用户A', '什么时候发货？', { messageId })
    ask('old')
    vi.advanceTimersByTime(6 * SEC)
    ask('new')
    expect(submitted).toHaveLength(1)
    expect(records[0]?.skipReason).toContain('首批')
    settle('a0', 'succeeded')
    vi.advanceTimersByTime(130 * SEC)
    ask('old')
    ask('new')
    expect(submitted).toHaveLength(1)
    expect(assistant.getState().activity?.some((a) => a.status === '已发送')).toBe(true)
  })

  it('没有编号的同文增量需有追加证据，重连整屏或仅上报编号不同不会补发', () => {
    const { say, submitted, records } = setup({ level: 'auto' }, ANSWERS, undefined, {})
    say('甲', '什么时候发货？', { snapshotIndex: 0 })
    vi.advanceTimersByTime(6 * SEC)
    say('甲', '什么时候发货？', { snapshotIndex: 0 })
    say('甲', '什么时候发货？')
    expect(submitted).toHaveLength(0)
    expect(records.at(-1)?.skipReason).toBe('疑似重复评论，仅记录')
    say('甲', '什么时候发货？', { appended: true })
    expect(submitted).toHaveLength(1)
  })

  it('未命中、暂停、安全检查都能查到原因，摘要不含评论和昵称', () => {
    const { say, state, assistant, submitted, records } = setup({ level: 'auto' })
    say('测试用户A', '可以刻字吗')
    say('测试用户B', '@某人 什么时候发货？')
    state.mode = 'paused'
    say('测试用户C', '什么时候发货？')
    const activity = assistant.getState().activity
    expect(activity?.map((a) => a.status)).toEqual(['已暂停', '评论含 @，不自动回复', '未命中可用的标准答案'])
    expect(records.map((r) => r.skipReason)).toEqual(activity?.map((a) => a.status).reverse())
    expect(JSON.stringify(activity)).not.toMatch(/测试用户|某人|刻字|发货/)
    expect(submitted).toHaveLength(0)
  })

  const okAll: StandardAnswer = { id: 'ok', keywords: ['*'], answer: '好的' }
  const loose = { reply: { requireQuestion: false } }

  it('软件启动时页面上已有的那一批：只记录、照常进提词屏，不提回复', () => {
    const { say, submitted, records, assistant } = setup({ mentionAuthor: true }, ANSWERS, undefined, {})
    vi.advanceTimersByTime(20 * SEC)
    // 页面加载后把列表里现有的评论一次报上来
    for (const u of ['测试用户A', '测试用户B', '测试用户C']) say(u, '什么时候发货？')
    vi.advanceTimersByTime(2 * SEC)
    say('测试用户D', '几天到？')
    expect(submitted).toEqual([])
    expect(records).toHaveLength(4)
    expect(assistant.getState().hot[0]).toMatchObject({ category: 'shipping', askers: 4 })
    // 首批过后新到的才提
    vi.advanceTimersByTime(2 * SEC)
    say('测试用户E', '几天到？')
    expect(submitted).toHaveLength(1)
  })

  it('评论助手刚建好的几秒里到的也算首批', () => {
    const { say, submitted } = setup({}, ANSWERS, undefined, {})
    vi.advanceTimersByTime(4 * SEC)
    say('测试用户A', '什么时候发货？')
    expect(submitted).toEqual([])
  })

  it('页面换规则 / 重新加载后用新的 id 再报一遍旧评论：恢复运行后也不提（11 分钟前那条的情况）', () => {
    const { say, submitted, state } = setup({ mentionAuthor: true }, [okAll], loose, {})
    state.mode = 'paused'
    vi.advanceTimersByTime(10 * SEC)
    say('测试用户A', '2')
    vi.advanceTimersByTime(4 * 60 * SEC)
    state.mode = 'running'
    say('测试用户A', '2')
    expect(submitted).toEqual([])
    // 真正新到的照常提
    say('测试用户B', '3')
    expect(submitted[0]!.replyText).toBe('@测试用户B 好的')
  })

  it('暂停期间到的评论，恢复后页面再报一遍（哪怕还没过 60 秒）也不补提', () => {
    const { say, submitted, state } = setup({ mentionAuthor: true }, [okAll], loose)
    state.mode = 'paused'
    say('测试用户A', '在吗')
    vi.advanceTimersByTime(5 * SEC)
    state.mode = 'running'
    say('测试用户A', '在吗')
    expect(submitted).toEqual([])
  })

  it('没开播时到的评论，开播后也不补提', () => {
    const { say, submitted, state } = setup({ mentionAuthor: true }, [okAll], loose)
    state.liveStartedAt = undefined
    say('测试用户A', '开播了吗')
    state.liveStartedAt = Date.now()
    say('测试用户A', '开播了吗')
    expect(submitted).toEqual([])
  })

  it('因为上一张卡片没处理完没提的评论：超过 60 秒再报上来不提；60 秒内可以', () => {
    const { say, submitted, settle } = setup({ mentionAuthor: true }, [okAll], loose)
    say('测试用户A', '一')
    say('测试用户B', '二')
    say('测试用户C', '三')
    expect(submitted).toHaveLength(1)
    vi.advanceTimersByTime(30 * SEC)
    settle('a0', 'expired')
    say('测试用户B', '二')
    expect(submitted.map((r) => r.replyText)).toEqual(['@测试用户A 好的', '@测试用户B 好的'])
    settle('a1', 'succeeded')
    vi.advanceTimersByTime(31 * SEC)
    say('测试用户C', '三')
    expect(submitted).toHaveLength(2)
  })

  it('时间保险可以在规则里改', () => {
    const { say, submitted, settle } = setup({ mentionAuthor: true }, [okAll], { reply: { requireQuestion: false, maxCommentAgeSec: 10 } })
    say('测试用户A', '一')
    say('测试用户B', '二')
    settle('a0', 'succeeded')
    vi.advanceTimersByTime(11 * SEC)
    say('测试用户B', '二')
    expect(submitted).toHaveLength(1)
  })

  it('不攒着补提：没有新评论时什么都不提', () => {
    const { say, submitted, settle } = setup({ mentionAuthor: true }, [okAll], loose)
    say('测试用户A', '一')
    say('测试用户B', '二')
    settle('a0', 'succeeded')
    vi.advanceTimersByTime(10 * 60 * SEC)
    expect(submitted).toHaveLength(1)
  })
})

describe('补充：同一条评论只提一次、测试模式不看序号', () => {
  const okAll: StandardAnswer = { id: 'ok', keywords: ['*'], answer: '好的' }
  const loose = { reply: { requireQuestion: false } }

  it('提过一次的评论，取消后过了冷却、页面再报上来也不再提（60 秒内也一样）', () => {
    const { say, submitted, settle } = setup({ mentionAuthor: true }, [okAll], loose)
    say('测试用户A', '2')
    settle('a0', 'cancelled')
    say('测试用户A', '2')
    vi.advanceTimersByTime(130 * SEC)
    say('测试用户A', '2')
    expect(submitted).toHaveLength(1)
  })

  it.each(['expired', 'blocked', 'succeeded', 'failed'] as const)('结果是 %s 也不再提', (status) => {
    const { say, submitted, settle } = setup({}, [okAll], { reply: { requireQuestion: false, answerCooldownSec: 1, userCooldownSec: 1 } })
    say('测试用户A', '2')
    settle('a0', status)
    vi.advanceTimersByTime(2 * SEC)
    say('测试用户A', '2')
    expect(submitted).toHaveLength(1)
  })

  it('测试模式下带序号的评论也用 * 的答案提', () => {
    const { say, submitted } = setup({ mentionAuthor: true }, [okAll], loose)
    say('测试用户A', '3号看下')
    expect(submitted[0]!.replyText).toBe('@测试用户A 好的')
  })

  it('* 答案自己写了号的，号仍要对上', () => {
    const { say, submitted } = setup({}, [{ id: 'ok3', keywords: ['*'], cartIndex: 3, answer: '3 号马上讲' }], loose)
    say('测试用户A', '5号看下')
    expect(submitted).toEqual([])
    say('测试用户B', '3号看下')
    expect(submitted[0]!.replyText).toBe('3 号马上讲')
  })

  it('正式模式（按关键词命中）规则不变：问了具体的号、答案没写号就不提', () => {
    const { say, submitted } = setup({}, ANSWERS, loose)
    say('测试用户A', '2号几天到发货')
    expect(submitted).toEqual([])
  })
})
