/**
 * 控制台上看评论原话、手动回复（RD-0026），评论这一侧。引擎用真的，执行器用假的，假时钟。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { PageComment } from '@shared/adapter'
import { CONSOLE_COMMENTS_KEEP, type ConsoleComment } from '@shared/consoleComments'
import type { ExecResult } from '@shared/engine'
import { DEFAULT_LIMITS, DEFAULT_VOICE, type ActionRecord, type SessionConfig } from '@shared/types'
import { createEngine } from '../engine'
import { createMemoryLogStore } from '../store'
import { createCommentAssistant } from './assistant'
import { wireConsoleComments } from './ipc'
import { createLimitedModel, type ReplyModelOutput } from './model'
import type { RecordEntry } from './recorder'
import { createReplyProposer } from './replies'
import { createSeenComments } from './seen'

const SEC = 1000
type ReplyCfg = NonNullable<SessionConfig['commentReply']>

function setup(opts: { reply?: Partial<ReplyCfg>; draft?: () => Promise<ReplyModelOutput>; whyNotAct?: () => string | undefined; resume?: boolean } = {}) {
  const logStore = createMemoryLogStore()
  const engine = createEngine({ logStore, allowAuto: true })
  const config: SessionConfig = {
    products: [], voice: DEFAULT_VOICE, timeline: [], levels: { F1: 'confirm', F2: 'confirm', F3: 'confirm' }, limits: { ...DEFAULT_LIMITS },
    commentReply: { enabled: true, level: 'confirm', minIntervalSec: 10, maxPerSession: 60, ...opts.reply }
  }
  engine.setConfig(config)
  const sent: ActionRecord[] = []
  const results: ExecResult[] = []
  let page: ((c: PageComment) => void) | undefined
  let seq = 0
  const say = (user: string, text: string, extra: Record<string, unknown> = {}): void => page?.({ id: `p${seq++}`, at: Date.now(), user, text, appended: true, ...extra } as PageComment)
  engine.setExecutor({
    execute: (record) =>
      new Promise((resolve) =>
        setTimeout(() => {
          const res = results.shift() ?? { ok: true, verified: true }
          sent.push(record)
          // 真的发出去的，页面评论区会多一条
          if (res.ok) say('我的小店', record.replyText!)
          resolve(res)
        }, 500)
      )
  })
  engine.reportPage({ liveStartedAt: Date.now() - 600_000, liveStartSource: 'page' })
  if (opts.resume !== false) engine.resume()
  const replier = createReplyProposer({
    engine,
    getConfig: () => config.commentReply,
    ...(opts.draft ? { model: createLimitedModel({ configured: true, draft: opts.draft }) } : {}),
    ...(opts.whyNotAct ? { whyNotAct: opts.whyNotAct } : {})
  })
  const seen = createSeenComments()
  const records: RecordEntry[] = []
  let path: string | undefined = 'a.csv'
  const assistant = createCommentAssistant({
    onComment: (l) => {
      page = l
      return () => undefined
    },
    getAnswers: () => [{ id: 'ship', keywords: ['发货'], answer: '48 小时内发货' }],
    replier,
    // 和真的评论记录用同一个去重：刷新页面以后重读的不算新评论
    recorder: {
      record(e, accepted) {
        if (!seen.accept(`${e.user}\u0000${e.text}`, e.messageId, e)) return 'duplicate'
        accepted?.(e, false)
        records.push(e)
      },
      getInfo: () => (path ? { path, count: records.length, failing: false } : null)
    },
    initialBatchMs: 0,
    startupGraceMs: 0
  })
  const pushed: ConsoleComment[][] = []
  assistant.subscribeFeed((rows) => pushed.push(rows))
  const feed = (): ConsoleComment[] => assistant.getFeed()
  const row = (text: string): ConsoleComment => feed().find((r) => r.text === text)!
  const reply = (comment: string, text: string, mention = false) => assistant.replyManually({ id: row(comment).id, text, mention })
  const texts = (): (string | undefined)[] => sent.map((r) => r.replyText)
  return { engine, logStore, assistant, say, sent, texts, results, records, pushed, feed, row, reply, endSession: () => (path = undefined) }
}

const tick = (ms: number): Promise<unknown> => vi.advanceTimersByTimeAsync(ms)

beforeEach(() => {
  vi.useFakeTimers()
  vi.setSystemTime(new Date('2026-12-29T20:00:00+08:00'))
})
afterEach(() => vi.useRealTimers())

describe('控制台的评论列表', () => {
  it('时间、昵称、原话、处理结果，新的在上，最多 30 条；自己发的、翻出来的旧评论不列', async () => {
    const { say, feed, engine } = setup()
    for (let i = 0; i < CONSOLE_COMMENTS_KEEP + 5; i++) say(`观众${i}`, `留言${i}`)
    say('甲', '什么时候发货')
    say('老观众', '昨天说过的', { history: true, appended: false })
    expect(feed()).toHaveLength(CONSOLE_COMMENTS_KEEP)
    expect(feed()[0]).toMatchObject({ user: '甲', text: '什么时候发货', status: '等运营确认', at: Date.now(), mention: '甲' })
    expect(feed()[1]).toMatchObject({ user: `观众${CONSOLE_COMMENTS_KEEP + 4}`, status: '未识别为问题' })
    engine.confirm(engine.getState().pending[0]!.id)
    await tick(2000)
    expect(feed()[0]).toMatchObject({ text: '什么时候发货', status: '已回复', replied: true })
    expect(feed().some((r) => r.user === '我的小店' || r.user === '老观众')).toBe(false)
  })

  it('刷新百应页面整屏重读不重复；下播就清空；原话和昵称不进广播给所有界面的状态', () => {
    const { say, feed, assistant, endSession } = setup()
    say('甲', '有黑色吗')
    say('乙', '真皮的吗')
    say('甲', '有黑色吗', { appended: false, snapshotIndex: 0 })
    say('乙', '真皮的吗', { appended: false, snapshotIndex: 1 })
    say('丙', '跟高多少')
    expect(feed().map((r) => r.text)).toEqual(['跟高多少', '真皮的吗', '有黑色吗'])
    expect(JSON.stringify(assistant.getState().activity)).not.toMatch(/黑色|真皮|跟高|甲|乙|丙/)
    endSession()
    assistant.refresh()
    expect(feed()).toEqual([])
  })

  it('观众写的控制字符、会打乱排版的字符去掉；昵称太长的不能 @', () => {
    const { say, feed } = setup()
    say('坏\u202e人\n换行', '你\u0007好\u202e吗')
    say('一'.repeat(21), '第二条')
    expect(feed()[1]).toMatchObject({ user: '坏人 换行', text: '你好吗' })
    expect(feed()[0]!.mention).toBeUndefined()
  })

  it('只推给控制台：别的界面取不到、也发不了', async () => {
    const { assistant, say, sent } = setup()
    const handlers = new Map<string, (...args: unknown[]) => unknown>()
    const send = vi.fn()
    const console_ = { name: '控制台' }
    const off = wireConsoleComments({
      assistant,
      ipcMain: { handle: (c, h) => void handlers.set(c, h), removeHandler: (c) => void handlers.delete(c) },
      isConsole: (sender) => sender === console_,
      send
    })
    say('甲', '有黑色吗')
    expect(send).toHaveBeenLastCalledWith('consoleComments:changed', [expect.objectContaining({ text: '有黑色吗' })])
    const get = handlers.get('consoleComments:get')!
    const reply = handlers.get('consoleComments:reply')!
    expect(get({ sender: console_ })).toHaveLength(1)
    expect(get({ sender: {} })).toEqual([])
    const input = { id: assistant.getFeed()[0]!.id, text: '有的', mention: false }
    expect(await reply({ sender: {} }, input)).toMatchObject({ ok: false })
    for (const bad of [undefined, null, {}, { ...input, text: 1 }, { ...input, id: '不存在' }]) expect(await reply({ sender: console_ }, bad)).toMatchObject({ ok: false })
    await tick(2000)
    expect(sent).toEqual([])
    off()
    expect(handlers.size).toBe(0)
  })
})

describe('手动回复', () => {
  it('没起草回复的评论也能回：发出去、控制台写已回复、自己的回显不当成新评论，结果等回读完才给', async () => {
    const { say, reply, row, feed, texts, records, logStore } = setup({ reply: { enabled: false } })
    say('甲', '这双偏大吗')
    expect(row('这双偏大吗').status).toBe('评论回复未开启')
    const done = vi.fn()
    void reply('这双偏大吗', '  正常码\n放心拍 ', true).then(done)
    expect(row('这双偏大吗').status).toBe('发送中（运营手动）')
    await tick(400)
    expect(done).not.toHaveBeenCalled()
    await tick(200)
    expect(done).toHaveBeenCalledWith({ ok: true })
    expect(texts()).toEqual(['@甲 正常码 放心拍'])
    expect(row('这双偏大吗')).toMatchObject({ status: '已回复（运营手动）', replied: true })
    expect(feed()).toHaveLength(1)
    expect(records.at(-1)).toMatchObject({ user: '我的小店', own: true })
    // 日志写评论和回复，不写昵称
    const logs = JSON.stringify(logStore.recent(100))
    expect(logs).toContain('运营手动回复“这双偏大吗”：正常码 放心拍')
    expect(logs).not.toContain('甲')
  })

  it('连点两下只发一遍；结果出来前不收第二次', async () => {
    const { say, reply, texts } = setup()
    say('甲', '有黑色吗')
    const both = Promise.all([reply('有黑色吗', '有的'), reply('有黑色吗', '有的呀')])
    await tick(3000)
    expect(await both).toEqual([{ ok: true }, { ok: false, message: '这条正在发，等结果出来' }])
    expect(texts()).toEqual(['有的'])
  })

  it('空的、连 @昵称 超过 50 字的不发；昵称 @ 不了的说清楚', async () => {
    const { say, reply, sent } = setup()
    say('甲乙', '有黑色吗')
    say('长'.repeat(21), '有白色吗')
    expect(await reply('有黑色吗', ' \n ')).toEqual({ ok: false, message: '还没写内容' })
    // “@甲乙 ”占 4 个字
    expect(await reply('有黑色吗', '字'.repeat(47), true)).toEqual({ ok: false, message: '一共 51 个字，百应最多 50 个字' })
    expect((await reply('有白色吗', '有的', true)).message).toContain('昵称')
    expect(sent).toEqual([])
    const ok = reply('有黑色吗', '字'.repeat(46), true)
    await tick(1000)
    expect(await ok).toEqual({ ok: true })
  })

  it('已暂停、页面点不了时不发，说原因，原来在等确认的卡片不动', async () => {
    let why: string | undefined = '百应页面正在前面显示着'
    const { say, reply, row, sent, engine } = setup({ whyNotAct: () => why })
    say('甲', '什么时候发货')
    expect(await reply('什么时候发货', '今天就发')).toEqual({ ok: false, message: '百应页面正在前面显示着' })
    expect(row('什么时候发货').status).toBe('等运营确认')
    expect(engine.getState().pending).toHaveLength(1)
    why = undefined
    engine.takeover('button')
    expect(await reply('什么时候发货', '今天就发')).toEqual({ ok: false, message: '已暂停，先点恢复再发' })
    await tick(5000)
    expect(sent).toEqual([])
    expect(engine.getState().alerts).toEqual([])
  })

  it('发送途中一键接管：结果说清楚，不当成发出去了', async () => {
    const { say, reply, row, engine } = setup()
    say('甲', '有黑色吗')
    const done = reply('有黑色吗', '有的')
    await tick(100)
    engine.takeover('hotkey')
    await tick(100)
    expect(await done).toMatchObject({ ok: false, message: expect.stringContaining('一键接管') })
    expect(row('有黑色吗')).toMatchObject({ status: '发到一半被暂停，有没有发出去请到百应看一眼' })
    expect(row('有黑色吗').replied).toBeUndefined()
  })

  it.each(['confirm', 'auto'] as const)('同一条已经出了卡片（%s）：卡片作废，不会再发一遍', async (level) => {
    const { say, reply, texts, engine } = setup({ reply: { level } })
    say('甲', '什么时候发货')
    expect(engine.getState().pending).toHaveLength(1)
    void reply('什么时候发货', '今天就发')
    expect(engine.getState().pending).toEqual([])
    await tick(60 * SEC)
    expect(texts()).toEqual(['今天就发'])
  })

  it('模型还在起草：运营自己回了就不再提；同一位观众两分钟内也不再自动回', async () => {
    const waiting: ((out: ReplyModelOutput) => void)[] = []
    const draft = vi.fn(() => new Promise<ReplyModelOutput>((resolve) => waiting.push(resolve)))
    const { say, reply, texts, engine, row } = setup({ reply: { level: 'confirm', source: 'model' }, draft })
    say('甲', '这双偏大吗')
    await tick(0)
    expect(draft).toHaveBeenCalledTimes(1)
    void reply('这双偏大吗', '正常码')
    await tick(1000)
    waiting[0]!({ reply: true, text: '按平时的码拍' })
    await tick(1000)
    expect(engine.getState().pending).toEqual([])
    expect(row('这双偏大吗').status).toBe('已回复（运营手动）')
    // 页面又报一遍同一条、同一位观众接着问：都不问模型
    say('甲', '这双偏大吗')
    say('甲', '那有白色吗')
    await tick(0)
    expect(draft).toHaveBeenCalledTimes(1)
    expect(row('那有白色吗').status).toBe('观众回复冷却中')
    await tick(121 * SEC)
    say('甲', '几码合适')
    await tick(0)
    expect(draft).toHaveBeenCalledTimes(2)
    expect(texts()).toEqual(['正常码'])
  })

  it('观众没有昵称（没有冷却可挡）：起草到一半运营回了，模型回来也不出卡片', async () => {
    let answer!: (out: ReplyModelOutput) => void
    const { say, reply, engine, texts } = setup({ reply: { source: 'model' }, draft: () => new Promise((resolve) => (answer = resolve)) })
    say('', '这双偏大吗')
    await tick(0)
    void reply('这双偏大吗', '正常码')
    await tick(1000)
    answer({ reply: true, text: '按平时的码拍' })
    await tick(1000)
    expect(engine.getState().pending).toEqual([])
    expect(texts()).toEqual(['正常码'])
  })

  it('当时没起草、运营自己回了的评论，页面又报一遍也不起草', async () => {
    const draft = vi.fn(async (): Promise<ReplyModelOutput> => ({ reply: true, text: '按平时的码拍' }))
    const { say, reply, row, engine } = setup({ reply: { source: 'model' }, draft })
    say('乙', '几码合适')
    await tick(0)
    say('', '这双偏大吗')
    expect(row('这双偏大吗').status).toBe('上一条回复仍在处理')
    void reply('这双偏大吗', '正常码')
    engine.cancel(engine.getState().pending[0]!.id)
    await tick(2000)
    say('', '这双偏大吗', { appended: undefined })
    await tick(0)
    expect(row('这双偏大吗').status).toBe('疑似重复评论，仅记录')
    expect(draft).toHaveBeenCalledTimes(1)
  })

  it('手动回的话很短，后来观众说了一样的：照常列出来、照常处理，记录里不算软件发的', async () => {
    const { say, reply, row, feed, records } = setup()
    say('甲', '有黑色吗')
    void reply('有黑色吗', '有的')
    await tick(1000)
    expect(records.at(-1)).toMatchObject({ user: '我的小店', own: true })
    say('乙', '有的')
    expect(row('有的')).toMatchObject({ user: '乙', status: '未识别为问题' })
    expect(records.at(-1)!.own).toBeUndefined()
    expect(feed()).toHaveLength(2)
  })

  it('还没出结果时观众抢先说了一样的话：真的回显照样认得出，不当成观众的评论', async () => {
    const { say, reply, feed } = setup()
    say('甲', '有黑色吗')
    void reply('有黑色吗', '有的')
    say('乙', '有的')
    await tick(1000)
    expect(feed().some((r) => r.user === '我的小店')).toBe(false)
  })

  it('没读到回显的：30 秒内第一条一样的算自己发的，之后不算', async () => {
    const { say, reply, results, records, feed } = setup()
    say('甲', '有黑色吗')
    results.push({ ok: false, verified: false, detail: '按了回车，但回复框没有清空' }, { ok: false, verified: false, detail: '按了回车，但回复框没有清空' })
    void reply('有黑色吗', '有的')
    await tick(5000)
    say('我的小店', '有的')
    expect(records.at(-1)!.own).toBe(true)
    void reply('有黑色吗', '有的')
    await tick(31 * SEC)
    say('乙', '有的')
    expect(feed()[0]).toMatchObject({ user: '乙', text: '有的' })
  })

  it('列表里已经挤下去的评论，写到一半照样能发', async () => {
    const { say, row, assistant, texts, feed } = setup()
    say('甲', '有黑色吗')
    const { id } = row('有黑色吗')
    for (let i = 0; i < 100; i++) say(`观众${i}`, `留言${i}`)
    expect(feed().some((r) => r.id === id)).toBe(false)
    const done = assistant.replyManually({ id, text: '有的', mention: false })
    await tick(1000)
    expect(await done).toEqual({ ok: true })
    expect(texts()).toEqual(['有的'])
  })

  it('没能确认的说“没能确认”，不写成已回复；页面点不成的能马上再发', async () => {
    const { say, reply, row, results, texts } = setup()
    say('甲', '有黑色吗')
    say('乙', '真皮的吗')
    results.push({ ok: true, verified: false, detail: '已按回车，但没有读到，不确定有没有发出去' }, { ok: false, verified: false, detail: '页面上找不到评论回复框，没有发' })
    const a = reply('有黑色吗', '有的')
    await tick(2000)
    expect(await a).toMatchObject({ ok: false, message: expect.stringContaining('不确定有没有发出去') })
    expect(row('有黑色吗').status).toBe('发送后未能确认（运营手动）')
    const b = reply('真皮的吗', '是真皮')
    await tick(2000)
    expect(await b).toMatchObject({ ok: false, message: '页面上找不到评论回复框，没有发' })
    const again = reply('真皮的吗', '是真皮')
    await tick(2000)
    expect(await again).toEqual({ ok: true })
    expect(texts()).toEqual(['有的', '是真皮', '是真皮'])
  })

  it('RD-0104：按了回车没看到的，列表里先写还在接着看；后来看到了改成已回复，一直没有就写没发出去和原因', async () => {
    const { say, reply, row, results, records, assistant } = setup()
    const later = (last: ExecResult): ExecResult => ({
      ok: true, verified: false, detail: '5 秒内没有读到，不确定有没有发出去，再接着看 15 秒', later: () => new Promise((done) => setTimeout(() => done(last), 15 * SEC))
    })
    const seen = later({ ok: true, verified: true, detail: '已发送' })
    const never = later({ ok: false, verified: false, pressed: true, detail: '没发出去：一直没有。平台提示：发送太频繁' })
    results.push(seen, never)
    say('甲', '有黑色吗')
    say('乙', '真皮的吗')
    for (const [comment, text] of [['有黑色吗', '有的'], ['真皮的吗', '是真皮']] as const) {
      const done = reply(comment, text)
      await tick(2000)
      expect(await done).toEqual({ ok: false, tried: true, message: expect.stringContaining('再接着看 15 秒') })
      expect(row(comment)).toMatchObject({ status: '发送后未能确认，还在接着看（运营手动）', problem: expect.stringContaining('不确定有没有发出去') })
      // 还在看的时候评论记录先不写这一行
      expect(records.find((r) => r.text === comment)!.reply!.getStatus()!.final).toBe(false)
      await tick(16 * SEC)
    }
    expect(row('有黑色吗')).toMatchObject({ status: '已回复（运营手动）', replied: true })
    expect(row('有黑色吗').problem).toBeUndefined()
    expect(row('真皮的吗')).toMatchObject({ status: '没发出去，平台弹了提示（运营手动）', problem: '没发出去：一直没有。平台提示：发送太频繁' })
    expect(records.find((r) => r.text === '真皮的吗')!.reply!.getStatus()!.final).toBe(true)
    // 平台的原话只给控制台，不进广播给所有界面的状态
    expect(JSON.stringify(assistant.getState())).not.toContain('太频繁')
  })

  it.each([
    ['平台弹了提示说不让发', '没发出去：5 秒内没有读到。平台提示：网络异常，请稍后重试', '没发出去，平台弹了提示（运营手动）'],
    ['回复框 5 秒没清空', '按了回车，但 5 秒内回复框没有清空，评论可能没有发出去，请到百应评论区看一眼。回复框是空的', '发送后未能确认，还在接着看（运营手动）']
  ])('RD-0104：%s，后来又出现了：改成已回复；没有结论之前评论记录不写这一行', async (_name, detail, label) => {
    const { say, reply, row, results, records } = setup()
    results.push({ ok: false, verified: false, pressed: true, detail, later: () => new Promise((done) => setTimeout(() => done({ ok: true, verified: true, detail: '已发送' }), 15 * SEC)) })
    say('甲', '有黑色吗')
    const done = reply('有黑色吗', '有的')
    await tick(2000)
    expect(await done).toMatchObject({ ok: false, tried: true, message: detail })
    const status = () => records.find((r) => r.text === '有黑色吗')!.reply!.getStatus()!
    expect(row('有黑色吗')).toMatchObject({ status: label, problem: detail })
    expect(status().final).toBe(false)
    await tick(16 * SEC)
    expect(row('有黑色吗')).toMatchObject({ status: '已回复（运营手动）', replied: true })
    expect(row('有黑色吗').problem).toBeUndefined()
    expect(status()).toMatchObject({ label: '已发送（运营手动）', final: true })
  })

  it('RD-0104：还在接着看的时候可以换一句再回同一条评论；一字不差的那句先不让发', async () => {
    const { say, reply, results, texts } = setup()
    results.push({ ok: true, verified: false, detail: '不确定有没有发出去，再接着看 15 秒', later: () => new Promise(() => undefined) })
    say('甲', '有黑色吗')
    const first = reply('有黑色吗', '有的')
    await tick(2000)
    await first
    expect(await reply('有黑色吗', '有的')).toEqual({ ok: false, message: '这句刚发过，还在看有没有发出去，等结果出来再说' })
    const second = reply('有黑色吗', '有黑色的')
    await tick(2000)
    expect(await second).toEqual({ ok: true })
    expect(texts()).toEqual(['有的', '有黑色的'])
  })

  it('RD-0104：昵称里有一长串数字的标出来，界面上默认不带 @；运营硬要带也照发', async () => {
    const { say, row, reply, texts } = setup()
    say('用户1234567890123', '有黑色吗')
    say('甲', '真皮的吗')
    expect(row('有黑色吗')).toMatchObject({ mention: '用户1234567890123', mentionRisky: true })
    expect(row('真皮的吗')).not.toHaveProperty('mentionRisky')
    const done = reply('有黑色吗', '有的', true)
    await tick(2000)
    expect(await done).toEqual({ ok: true })
    expect(texts()).toEqual(['@用户1234567890123 有的'])
  })
})
