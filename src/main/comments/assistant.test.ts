import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { PageComment } from '@shared/adapter'
import { createCommentAssistant, type CommentAssistantOptions } from './assistant'
import { COMMENT_IPC, wireCommentIpc } from './ipc'
import type { CommentAssistantState, ReplySuggester, StandardAnswer } from './types'

const SEC = 1000

function setup(opts: Partial<CommentAssistantOptions> = {}) {
  let listener: ((c: PageComment) => void) | undefined
  let unsubscribed = false
  let seq = 0
  const answers: StandardAnswer[] = []
  const errors: unknown[] = []
  const assistant = createCommentAssistant({
    onComment: (l) => {
      listener = l
      return () => {
        unsubscribed = true
      }
    },
    getAnswers: () => answers,
    now: () => Date.now(),
    onError: (e) => errors.push(e),
    ...opts
  })
  const states: CommentAssistantState[] = []
  assistant.subscribe((s) => states.push(s))
  const say = (user: string, text: string, id?: string): void => listener?.({ id: id ?? `c${seq++}`, at: Date.now(), user, text })
  return { assistant, say, answers, states, errors, isUnsubscribed: () => unsubscribed }
}

beforeEach(() => {
  vi.useFakeTimers()
  vi.setSystemTime(new Date('2026-12-13T20:00:00+08:00'))
})

afterEach(() => {
  vi.useRealTimers()
})

describe('高频问题', () => {
  it('1 分钟内 3 个不同的人问同一类，标为高频，状态马上更新', () => {
    const { assistant, say, states } = setup()
    say('小鹿', '偏码吗')
    vi.advanceTimersByTime(20 * SEC)
    say('阿泽', '尺码怎么选')
    expect(assistant.getState().hot).toEqual([])
    vi.advanceTimersByTime(20 * SEC)
    const before = states.length
    say('橙子', '160 穿几码')
    // 同步更新，远小于验收要求的 5 秒
    expect(states.length).toBe(before + 1)
    const [q] = assistant.getState().hot
    expect(q).toMatchObject({ category: 'size', categoryLabel: '尺码', askers: 3, sample: '160 穿几码' })
  })

  it('跨度超过 1 分钟的 3 次不算高频', () => {
    const { assistant, say } = setup()
    say('小鹿', '偏码吗')
    vi.advanceTimersByTime(35 * SEC)
    say('阿泽', '尺码怎么选')
    vi.advanceTimersByTime(30 * SEC)
    say('橙子', '160 穿几码')
    expect(assistant.getState().hot).toEqual([])
  })

  it('同一个人刷屏只算一次', () => {
    const { assistant, say } = setup()
    for (let i = 0; i < 10; i++) say('刷屏的人', '什么时候发货')
    say('小鹿', '什么时候发货')
    expect(assistant.getState().hot).toEqual([])
    say('阿泽', '几天发货')
    expect(assistant.getState().hot[0]).toMatchObject({ category: 'shipping', askers: 3 })
  })

  it('没有昵称时，同样的话只算一次', () => {
    const { assistant, say } = setup()
    say('', '包邮吗')
    say('', '包邮吗')
    say('', '包 邮 吗')
    expect(assistant.getState().hot).toEqual([])
  })

  it('同一条评论（同一个 id）重复上报只算一次', () => {
    const { assistant, say } = setup()
    say('小鹿', '包邮吗', 'x')
    say('小鹿', '包邮吗', 'x')
    expect(assistant.getState().recentCount).toBe(1)
  })

  it('不同链接号的价格问题分开算', () => {
    const { assistant, say } = setup()
    say('a', '3号多少钱')
    say('b', '5号多少钱')
    say('c', '3号什么价')
    expect(assistant.getState().hot).toEqual([])
    say('d', '3 号链接多少钱')
    expect(assistant.getState().hot).toHaveLength(1)
    expect(assistant.getState().hot[0]).toMatchObject({ key: 'price#3', cartIndex: 3, askers: 3 })
    // “二十三号”不算进 3 号；“链接 3”算
    say('e', '二十三号多少钱')
    say('f', '链接3多少钱')
    expect(assistant.getState().hot[0]).toMatchObject({ key: 'price#3', askers: 4 })
  })

  it('报自己鞋码的算同一类尺码问题，不按“42 号、40 号”拆成几组', () => {
    const { assistant, say } = setup()
    say('a', '我平时穿42号穿多大')
    say('b', '平时穿 40 号拍几码')
    say('c', '尺码怎么选')
    expect(assistant.getState().hot).toHaveLength(1)
    expect(assistant.getState().hot[0]).toMatchObject({ key: 'size', askers: 3 })
    expect(assistant.getState().hot[0]).not.toHaveProperty('cartIndex')
  })

  it('“其他”类不算高频', () => {
    const { assistant, say } = setup()
    say('a', '好看')
    say('b', '好看')
    say('c', '好看')
    expect(assistant.getState().hot).toEqual([])
  })

  it('按人数从多到少排', () => {
    const { assistant, say } = setup()
    for (const u of ['a', 'b', 'c']) say(u, '包邮吗')
    for (const u of ['d', 'e', 'f', 'g']) say(u, '偏码吗')
    expect(assistant.getState().hot.map((q) => q.category)).toEqual(['size', 'shipping'])
  })

  it('一段时间没人再问就撤下（定时器自己撤，不用等新评论）', () => {
    const { assistant, say, states } = setup()
    for (const u of ['a', 'b', 'c']) say(u, '包邮吗')
    vi.advanceTimersByTime(90 * SEC)
    // 1 分钟后又有人问：还挂着，人数累计
    say('d', '发什么快递')
    expect(assistant.getState().hot[0]).toMatchObject({ askers: 4 })
    vi.advanceTimersByTime(119 * SEC)
    expect(assistant.getState().hot).toHaveLength(1)
    vi.advanceTimersByTime(2 * SEC)
    expect(assistant.getState().hot).toEqual([])
    expect(states[states.length - 1]!.hot).toEqual([])
  })

  it('撤下后要重新凑够 1 分钟 3 人才再上', () => {
    const { assistant, say } = setup()
    for (const u of ['a', 'b', 'c']) say(u, '包邮吗')
    vi.advanceTimersByTime(130 * SEC)
    expect(assistant.getState().hot).toEqual([])
    say('d', '包邮吗')
    expect(assistant.getState().hot).toEqual([])
  })

  it('阈值和时间可以配置', () => {
    const { assistant, say } = setup({ hotThreshold: 2, staleMs: 10 * SEC })
    say('a', '包邮吗')
    say('b', '包邮吗')
    expect(assistant.getState().hot).toHaveLength(1)
    vi.advanceTimersByTime(11 * SEC)
    expect(assistant.getState().hot).toEqual([])
  })
})

describe('建议回复', () => {
  it('命中标准答案就用标准答案', () => {
    const { assistant, say, answers } = setup()
    answers.push({ id: 's1', category: 'shipping', answer: '今天拍明天发，默认中通' })
    for (const u of ['a', 'b', 'c']) say(u, '什么时候发货')
    expect(assistant.getState().hot[0]!.reply).toEqual({ text: '今天拍明天发，默认中通', source: 'standard', answerId: 's1', needsReview: false })
  })

  it('标准答案库改了，下一次刷新就生效', () => {
    const { assistant, say, answers } = setup()
    for (const u of ['a', 'b', 'c']) say(u, '什么时候发货')
    expect(assistant.getState().hot[0]!.reply).toBeUndefined()
    answers.push({ id: 's1', category: 'shipping', answer: '48 小时内发' })
    vi.advanceTimersByTime(SEC)
    expect(assistant.getState().hot[0]!.reply?.text).toBe('48 小时内发')
  })

  it('归不了类的评论命中标准答案关键词时，按那条答案分组', () => {
    const { assistant, say, answers } = setup()
    answers.push({ id: 'live', keywords: ['几点下播'], answer: '今晚 11 点下播' })
    for (const u of ['a', 'b', 'c']) say(u, '主播几点下播')
    const [q] = assistant.getState().hot
    expect(q).toMatchObject({ category: 'other', key: 'other@live' })
    expect(q!.reply).toMatchObject({ source: 'standard', answerId: 'live' })
  })

  it('默认没有大模型：不给建议，也不请求', () => {
    const { assistant, say } = setup()
    for (const u of ['a', 'b', 'c']) say(u, '偏码吗')
    expect(assistant.getState().suggesterConfigured).toBe(false)
    expect(assistant.getState().hot[0]!.reply).toBeUndefined()
  })

  it('没命中标准答案才问大模型，结果标“需人工核对”，不带昵称', async () => {
    const suggest = vi.fn<ReplySuggester['suggest']>().mockResolvedValue('按平时码数拍就行')
    const { assistant, say } = setup({ suggester: { configured: true, suggest } })
    for (const u of ['小鹿', '阿泽', '橙子']) say(u, '偏码吗')
    say('七七', '偏大还是偏小')
    await vi.advanceTimersByTimeAsync(0)
    // 同一类问题只问一次
    expect(suggest).toHaveBeenCalledTimes(1)
    const request = suggest.mock.calls[0]![0]
    expect(request).toMatchObject({ category: 'size', categoryLabel: '尺码', questions: ['偏码吗', '偏码吗', '偏码吗'] })
    expect(JSON.stringify(request)).not.toContain('小鹿')
    expect(assistant.getState().hot[0]!.reply).toEqual({ text: '按平时码数拍就行', source: 'llm', needsReview: true })
  })

  it('命中了标准答案就不问大模型；后来补了标准答案，标准答案顶掉大模型的', async () => {
    const suggest = vi.fn<ReplySuggester['suggest']>().mockResolvedValue('大模型说的')
    const { assistant, say, answers } = setup({ suggester: { configured: true, suggest } })
    answers.push({ id: 'ship', category: 'shipping', answer: '48 小时内发' })
    for (const u of ['a', 'b', 'c']) say(u, '什么时候发货')
    expect(suggest).not.toHaveBeenCalled()

    for (const u of ['a', 'b', 'c']) say(u, '偏码吗')
    await vi.advanceTimersByTimeAsync(0)
    const size = () => assistant.getState().hot.find((q) => q.category === 'size')!
    expect(size().reply?.source).toBe('llm')
    answers.push({ id: 'size', category: 'size', answer: '按平时码数' })
    vi.advanceTimersByTime(SEC)
    expect(size().reply).toMatchObject({ source: 'standard', text: '按平时码数' })
  })

  it('大模型出错或超时：不给建议，错误接住', async () => {
    const failing: ReplySuggester = { configured: true, suggest: () => Promise.reject(new Error('网络错误')) }
    const a = setup({ suggester: failing })
    for (const u of ['a', 'b', 'c']) a.say(u, '偏码吗')
    await vi.advanceTimersByTimeAsync(0)
    expect(a.assistant.getState().hot[0]!.reply).toBeUndefined()
    expect(a.errors).toHaveLength(1)
    a.assistant.stop()

    const hanging: ReplySuggester = { configured: true, suggest: () => new Promise(() => undefined) }
    const b = setup({ suggester: hanging, suggestTimeoutMs: 3 * SEC })
    for (const u of ['a', 'b', 'c']) b.say(u, '偏码吗')
    await vi.advanceTimersByTimeAsync(4 * SEC)
    expect(b.assistant.getState().hot[0]!.reply).toBeUndefined()
  })
})

describe('标红', () => {
  it('敏感评论标红，只是提示；同一个人同一句只出一条，新的在前', () => {
    const { assistant, say } = setup()
    say('黑粉', '骗子')
    say('黑粉', '骗子')
    say('路人', '什么时候发货')
    say('广告', '加vx领福利')
    const flagged = assistant.getState().flagged
    expect(flagged.map((f) => [f.user, f.text, f.reasons])).toEqual([
      ['广告', '加vx领福利', ['引流']],
      ['黑粉', '骗子', ['敏感词：骗子']]
    ])
  })

  it('敏感词表可以从配置读', () => {
    const { assistant, say } = setup({ getRules: () => ({ flags: [{ label: '竞品', words: ['隔壁家'] }] }) })
    say('a', '隔壁家便宜')
    say('b', '骗子')
    expect(assistant.getState().flagged.map((f) => f.reasons)).toEqual([['竞品：隔壁家']])
  })

  it('标红评论过一会儿就不再显示', () => {
    const { assistant, say } = setup()
    say('黑粉', '骗子')
    vi.advanceTimersByTime(181 * SEC)
    expect(assistant.getState().flagged).toEqual([])
  })
})

describe('隐私和稳定', () => {
  it('只保留最近 5 分钟的评论', () => {
    const { assistant, say } = setup()
    say('a', '好看')
    vi.advanceTimersByTime(200 * SEC)
    say('b', '好看')
    expect(assistant.getState().recentCount).toBe(2)
    vi.advanceTimersByTime(101 * SEC)
    expect(assistant.getState().recentCount).toBe(1)
  })

  it('条数有上限', () => {
    const { assistant, say } = setup({ maxComments: 10 })
    for (let i = 0; i < 30; i++) say(`u${i}`, '好看')
    expect(assistant.getState().recentCount).toBe(10)
  })

  it('状态没变不通知', () => {
    const { say, states } = setup()
    say('a', '好看')
    const n = states.length
    vi.advanceTimersByTime(5 * SEC)
    expect(states.length).toBe(n)
  })

  it('订阅者、配置读取出错都被接住，不影响别的订阅者', () => {
    const { assistant, say, errors } = setup({
      getAnswers: () => {
        throw new Error('配置坏了')
      }
    })
    assistant.subscribe(() => {
      throw new Error('界面坏了')
    })
    const got: CommentAssistantState[] = []
    assistant.subscribe((s) => got.push(s))
    for (const u of ['a', 'b', 'c']) say(u, '偏码吗')
    expect(got[got.length - 1]!.hot).toHaveLength(1)
    expect(errors.length).toBeGreaterThan(0)
  })

  it('坏数据不崩', () => {
    const { assistant, say } = setup()
    say('a', '')
    say('a', '   ')
    expect(assistant.getState().recentCount).toBe(0)
  })

  it('stop 之后取消订阅、清空内存、不再刷新', () => {
    const { assistant, say, isUnsubscribed } = setup()
    for (const u of ['a', 'b', 'c']) say(u, '偏码吗')
    assistant.stop()
    expect(isUnsubscribed()).toBe(true)
    expect(assistant.getState()).toMatchObject({ hot: [], flagged: [], recentCount: 0 })
    say('d', '偏码吗')
    expect(assistant.getState().recentCount).toBe(0)
    expect(vi.getTimerCount()).toBe(0)
  })
})

describe('IPC 接线', () => {
  it('注册取状态、状态变了广播，解除时清理', () => {
    const { assistant, say } = setup()
    const handlers = new Map<string, (...args: unknown[]) => unknown>()
    const sent: [string, unknown][] = []
    const unwire = wireCommentIpc({
      assistant,
      ipcMain: { handle: (c, h) => void handlers.set(c, h), removeHandler: (c) => void handlers.delete(c) },
      broadcast: (c, p) => void sent.push([c, p])
    })
    expect(handlers.get(COMMENT_IPC.getState)!()).toBe(assistant.getState())
    say('a', '好看')
    expect(sent).toHaveLength(1)
    expect(sent[0]![0]).toBe(COMMENT_IPC.stateChanged)
    unwire()
    expect(handlers.size).toBe(0)
    say('b', '好看')
    expect(sent).toHaveLength(1)
  })
})

describe('评论记录', () => {
  it('每条评论连同归类、标红、类型交给记录器；状态里带记录文件和条数', () => {
    const records: unknown[] = []
    let info: { path: string; count: number; failing: boolean } | null = null
    const { assistant, say } = setup({
      recorder: {
        record: (e) => {
          records.push(e)
        },
        getInfo: () => info
      }
    })
    say('测试用户A', '偏码吗')
    say('测试用户B', '骗子')
    expect(records).toEqual([
      { at: Date.now(), user: '测试用户A', text: '偏码吗', category: 'size', reasons: [] },
      { at: Date.now(), user: '测试用户B', text: '骗子', category: 'other', reasons: ['敏感词：骗子'] }
    ])
    expect(assistant.getState().record).toBeNull()
    info = { path: '/tmp/评论.csv', count: 2, failing: false }
    vi.advanceTimersByTime(1000)
    expect(assistant.getState().record).toEqual(info)
  })

  it('页面读到评论类型时一起记；记录器出错不影响助手', () => {
    let listener: ((c: unknown) => void) | undefined
    const records: { type?: string }[] = []
    const assistant = createCommentAssistant({
      onComment: (l) => {
        listener = l as (c: unknown) => void
        return () => undefined
      },
      recorder: {
        record: (e) => {
          records.push(e)
          if (e.text === '坏') throw new Error('记录器坏了')
        },
        getInfo: () => {
          throw new Error('记录器坏了')
        }
      },
      onError: () => undefined
    })
    listener?.({ id: '1', at: 0, user: '测试用户A', text: '求讲解 3 号', type: '求讲解' })
    listener?.({ id: '2', at: 0, user: '测试用户A', text: '坏' })
    expect(records.map((r) => r.type)).toEqual(['求讲解', undefined])
    expect(assistant.getState().recentCount).toBe(2)
    assistant.stop()
  })
})
