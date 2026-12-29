/** 自动带上的内容：过滤是不是有效，时间段、合并、默认带哪几块 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { DEFAULT_LIMITS, DEFAULT_VOICE, type EngineState, type LogEntry, type SessionConfig } from '@shared/types'
import type { FeedbackSectionId } from '@shared/feedback'
import { createEngine } from '../engine'
import { digestTips } from '../executor/replyTips'
import { toLogInput } from '../media/log'
import { createMemoryLogStore } from '../store'
import { createRedactor } from './redact'
import { buildSections, fullText, type ReportInput } from './report'
import { feishuBody } from './feishu'

const NOW = new Date(2026, 11, 16, 21, 0, 0).getTime()
const MIN = 60_000

it('高频续弹时关键操作、异常和评论诊断优先，群内摘要不改动原始预览', () => {
  const logs = [
    log({ kind: 'explain', summary: '切到七号', status: 'succeeded', reason: { type: 'voice', text: '口令隐私', verb: '讲解' } }),
    log({ kind: 'explainPop', status: 'failed', summary: '续弹失败' }),
    log({ kind: 'explain', summary: '人工五号', reason: { type: 'manual', by: 'operator' } }),
    log({ kind: 'replyComment', status: 'blocked', summary: '回复评论', detail: '间隔未到' }),
    ...Array.from({ length: 340 }, (_, i) => log({ kind: 'explainPop', status: i % 2 ? 'succeeded' : 'executing',
      reason: { type: 'keepExplain', cartIndex: 7, round: i }, summary: '续弹流水' + i })),
    ...Array.from({ length: 170 }, (_, i) => log({ kind: 'selfCheck', summary: '例行'.repeat(60) + i }))
  ]
  const parts = buildSections(input({ logs, errors: [{ at: NOW, where: '程序', message: '重要异常' }] })).filter(s => s.defaultOn)
  const head = { id: 'x', kind: 'bug' as const, description: 'TEST', imageCount: 0, createdAt: NOW, version: '1' }
  const local = fullText(head, parts)
  expect(local).toContain('切到七号')
  expect(local).toContain('续弹流水339')
  const body = feishuBody(head, parts, '本机')
  expect(Buffer.byteLength(body)).toBeLessThanOrEqual(18 * 1024)
  for (const t of ['切到七号', '续弹失败', '人工五号', '回复评论', '重要异常', '没放下', '合并']) expect(body).toContain(t)
  expect(body).not.toContain('口令隐私')
  expect(fullText(head, parts)).toEqual(local)
})

it('指定问题时间时，即使后续还有大量切品，也保留当时的切品、早先的错误和评论诊断', () => {
  const at = NOW - 10 * MIN
  const logs = [
    log({ at: at - MIN, kind: 'explain', status: 'failed', summary: '前次切品失败' }),
    log({ at: at - MIN, kind: 'replyComment', status: 'blocked', summary: '回复评论' }),
    log({ at, kind: 'explain', summary: '问题发生时切七号' }),
    ...Array.from({ length: 330 }, (_, i) => log({ at: at + i + 1, kind: 'explain', summary: '切换商品'.repeat(20) + i }))
  ]
  const parts = buildSections(input({ happenedAt: at, logs })).filter(s => s.id === 'log')
  const body = feishuBody({ id: 'x', kind: 'bug', description: 'TEST', imageCount: 0, createdAt: NOW, happenedAt: at, version: '1' }, parts, '本机')
  expect(Buffer.byteLength(body)).toBeLessThanOrEqual(18 * 1024)
  for (const t of ['前次切品失败', '回复评论', '问题发生时切七号', '33 条未选入', '没放下']) expect(body).toContain(t)
})

it('明确标注历史筛选窗口和实际记录起止，当前采集不读取未来日志', () => {
  const rows = [log({ kind: 'takeover', at: NOW - 5 * MIN, summary: '接管' }), log({ kind: 'resume', at: NOW + 1, summary: '未来' })]
  const sec = buildSections(input({ logs: rows })).find(s => s.id === 'log')!
  expect(sec.text).not.toContain('未来')
  expect(sec.note).toContain('20:55:00')
  const past = buildSections(input({ happenedAt: NOW - 60 * MIN, logs: rows })).find(s => s.id === 'log')!
  expect(past.note).toMatch(/19:30:00.*20:10:00/)
  expect(past.text).toBe('')
})
const config: SessionConfig = { products: [], voice: DEFAULT_VOICE, timeline: [], levels: { F1: 'confirm', F2: 'confirm', F3: 'confirm' }, limits: { ...DEFAULT_LIMITS } }
const state: EngineState = { mode: 'paused', pausedBy: 'button', liveStartedAt: NOW - 65 * MIN, levels: { F1: 'confirm', F2: 'auto', F3: 'off' }, upcoming: [], pending: [], recent: [], alerts: [], mic: { ok: true, level: 0, speaking: false } }

let seq = 0
const log = (e: Partial<LogEntry> & { summary: string }): LogEntry => ({ id: `l${seq++}`, at: NOW - MIN, feature: 'F2', kind: 'alert', ...e })
const input = (over: Partial<ReportInput> = {}): ReportInput => ({ now: NOW, version: '0.1.100', system: 'Windows 11', device: '直播一号机', readOnly: false, state, config, extra: [], logs: [], errors: [], secrets: [], ...over })
const texts = (over: Partial<ReportInput> = {}): Record<FeedbackSectionId, string> => Object.fromEntries(buildSections(input(over)).map((s) => [s.id, s.text])) as Record<FeedbackSectionId, string>
/** 默认会带上的全部文字 */
const byDefault = (over: Partial<ReportInput>): string => fullText({ id: 'x', kind: 'bug', createdAt: NOW, description: '问题', imageCount: 0, version: '1' }, buildSections(input(over)).filter((s) => s.defaultOn))

describe('过滤', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    vi.setSystemTime(NOW)
  })
  afterEach(() => vi.useRealTimers())

  it('引擎真的记下来的回复评论：评论、回复、@昵称一个字都不带，失败原因留着', async () => {
    const logStore = createMemoryLogStore()
    const engine = createEngine({ logStore })
    engine.setConfig({ ...config, commentReply: { enabled: true, level: 'confirm', minIntervalSec: 30, maxPerSession: 60 } })
    engine.setExecutor({ execute: () => Promise.resolve({ ok: false, verified: false, detail: '回复框里留着“@小鹿爱吃糖 亲，48 小时；内发货”，请手动删掉' }) })
    engine.resume()
    const r = engine.submit({
      kind: 'replyComment',
      feature: 'F4',
      level: 'confirm',
      replyText: '@小鹿爱吃糖 亲，48 小时；内发货',
      summary: '回复“我身高一六零穿几码”：亲，48 小时；内发货',
      reason: { type: 'comment', text: '我身高一六零穿几码' }
    })
    engine.confirm(r.id)
    await vi.advanceTimersByTimeAsync(2000)
    const logs = logStore.recent(100).reverse()
    // 先确认原始日志里确实有，测试才有意义
    expect(JSON.stringify(logs)).toContain('小鹿爱吃糖')
    expect(logs.some((e) => e.kind === 'alert' && e.summary.includes('一六零'))).toBe(true)

    const out = buildSections(input({ now: Date.now(), logs, state: { ...state, alerts: engine.getState().alerts } }))
    const all = JSON.stringify(out)
    for (const leaked of ['小鹿爱吃糖', '一六零', '内发货', '48 小时']) expect(all).not.toContain(leaked)
    expect(out.find((s) => s.id === 'log')!.text).toContain('回复评论｜失败')
    expect(out.find((s) => s.id === 'log')!.text).toContain('请手动删掉')
    expect(out.find((s) => s.id === 'alerts')!.text).toContain('回复评论')
  })

  it('运营手动回复：写明是手动的，评论、回复一个字都不带，短到两三个字的回复也不带', async () => {
    const logStore = createMemoryLogStore()
    const engine = createEngine({ logStore })
    engine.setConfig(config)
    engine.setExecutor({ execute: () => Promise.resolve({ ok: true, verified: false, detail: '已按回车，但没有读到“有的”，不确定有没有发出去' }) })
    engine.resume()
    engine.reportPage({ liveStartedAt: Date.now() })
    engine.replyByOperator({ comment: '有黑的吗', replyText: '@小鹿爱吃糖 有的', replyBody: '有的', summary: '运营手动回复“有黑的吗”：有的' })
    await vi.advanceTimersByTimeAsync(2000)
    const logs = logStore.recent(100).reverse()
    expect(logs.filter((e) => e.summary.includes('有黑的吗')).map((e) => e.kind)).toEqual(['replyComment', 'replyComment', 'alert'])

    const out = buildSections(input({ now: Date.now(), logs, state: { ...state, alerts: engine.getState().alerts } }))
    for (const leaked of ['小鹿爱吃糖', '有黑的', '有的']) expect(JSON.stringify(out)).not.toContain(leaked)
    expect(out.find((s) => s.id === 'log')!.text).toContain('回复评论｜运营手动回复｜失败')
    expect(out.find((s) => s.id === 'log')!.text).toContain('不确定有没有发出去')
    // 日志已经找不到的告警也认得出
    expect(texts({ state: { ...state, alerts: engine.getState().alerts } }).alerts).toMatch(/还在：运营手动回复评论（内容没带）$/)
  })

  it('RD-0104：没发出去的原因和平台提示带得出来，评论、回复、昵称还是不带；告警只有一行', async () => {
    const logStore = createMemoryLogStore()
    const engine = createEngine({ logStore })
    engine.setConfig({ ...config, commentReply: { enabled: true, level: 'confirm', minIntervalSec: 30, maxPerSession: 60 } })
    engine.setExecutor({ execute: () => Promise.resolve({ ok: false, verified: false, pressed: true, detail: '没发出去：5 秒内评论列表里没有读到“@小鹿爱吃糖 亲，48 小时…”。平台提示：发送太频繁，请稍后再试' }) })
    engine.resume()
    const r = engine.submit({ kind: 'replyComment', feature: 'F4', level: 'confirm', replyText: '@小鹿爱吃糖 亲，48 小时内发货', replyBody: '亲，48 小时内发货', summary: '回复“身高一六零穿几码”：亲，48 小时内发货', reason: { type: 'comment', text: '身高一六零穿几码' } })
    engine.confirm(r.id)
    await vi.advanceTimersByTimeAsync(2000)
    const logs = logStore.recent(100).reverse()
    expect(JSON.stringify([logs, engine.getState().alerts])).not.toContain('小鹿爱吃糖')
    const out = buildSections(input({ now: Date.now(), logs, state: { ...state, alerts: engine.getState().alerts } }))
    for (const leaked of ['一六零', '48 小时']) expect(JSON.stringify(out)).not.toContain(leaked)
    expect(out.find((s) => s.id === 'log')!.text).toContain('平台提示：发送太频繁，请稍后再试')
    expect(out.find((s) => s.id === 'alerts')!.text.split('\n')).toEqual([expect.stringMatching(/还在：回复评论：没发出去.*平台提示：发送太频繁，请稍后再试$/)])
  })

  it('平台提示里引用了别人的评论、被截短的回复：反馈里只留提示的意思，原文一个字都不带', async () => {
    const reply = '亲，这款按皮鞋码拍'
    const tips = digestTips(['评论“鞋子掉皮是不是假货”已被屏蔽', '回复"亲，这款按皮…"发送失败', '小明同学已下单 1 件'], `@小鹿爱吃糖 ${reply}`, reply, ['小鹿爱吃糖'])
    const logStore = createMemoryLogStore()
    const engine = createEngine({ logStore })
    engine.setConfig({ ...config, commentReply: { enabled: true, level: 'confirm', minIntervalSec: 30, maxPerSession: 60 } })
    engine.setExecutor({ execute: () => Promise.resolve({ ok: false, verified: false, pressed: true, detail: `没发出去：5 秒内没有读到${tips.text}` }) })
    engine.resume()
    const r = engine.submit({ kind: 'replyComment', feature: 'F4', level: 'confirm', replyText: `@小鹿爱吃糖 ${reply}`, replyBody: reply, summary: `回复“身高一六零穿几码”：${reply}`, reason: { type: 'comment', text: '身高一六零穿几码' } })
    engine.confirm(r.id)
    await vi.advanceTimersByTimeAsync(2000)
    const out = buildSections(input({ now: Date.now(), logs: logStore.recent(100).reverse(), state: { ...state, alerts: engine.getState().alerts } }))
    for (const leaked of ['掉皮', '假货', '皮鞋码', '这款按皮', '一六零', '小鹿', '小明']) expect(JSON.stringify(out)).not.toContain(leaked)
    for (const id of ['log', 'alerts']) expect(out.find((s) => s.id === id)!.text).toContain('平台提示：评论「…」已被屏蔽；回复「…」发送失败')
  })

  it('触发那条日志已经找不到的告警，也认得出是回复评论', () => {
    const alerts = [{ id: 'a', code: 'pageActionFailed' as const, at: NOW, message: '回复“这个“真皮”的吗”：是真皮哦：没发出去' }]
    expect(texts({ state: { ...state, alerts } }).alerts).toBe('21:00:00 还在：回复评论（内容没带）')
    const dismissed = log({ summary: '运营在控制台关掉了告警：回复“有没有黑色”：有的：没发出去' })
    expect(texts({ logs: [dismissed] }).alerts).not.toContain('黑色')
  })

  it('口令原话（可能念到昵称）默认不带，勾上才有；日志里只写“口令触发”', () => {
    const said = '欢迎大橙子小姐姐讲解3号链接'
    const media = { id: 'm', ...toLogInput({ at: NOW - MIN, cueId: 'c', name: '欢迎', kind: 'tts', origin: { type: 'voice', text: said, trigger: '欢迎' }, status: 'succeeded' }) } as LogEntry
    const logs = [
      log({ kind: 'explain', actionId: 'a1', cartIndex: 3, status: 'pendingConfirm', summary: '该切到 3 号了', reason: { type: 'voice', text: said, verb: '讲解', cartIndex: 3 } }),
      log({ kind: 'explain', actionId: 'a1', cartIndex: 3, status: 'succeeded', summary: '该切到 3 号了', reason: { type: 'voice', text: said, verb: '讲解', cartIndex: 3 } }),
      media
    ]
    expect(byDefault({ logs })).not.toContain('大橙子')
    const t = texts({ logs })
    expect(t.log).toContain('该切到 3 号了｜成功｜口令触发')
    expect(t.speech.split('\n')).toEqual([`20:59:00 “${said}”，3 号`, `20:59:00 “${said}”`])
    expect(buildSections(input({ logs })).find((s) => s.id === 'speech')!.defaultOn).toBe(false)
  })

  it('密钥：已知原文、长得像密钥的、飞书地址都抹掉', () => {
    const secrets = ['bucketSecretValue01']
    const hook = 'https://open.feishu.cn/open-apis/bot/v2/hook/0f9e8d7c-1111-2222-3333-444455556666'
    const raw = `bucketSecretValue01 sk-abcdefghijklmnop1234 LTAI5tAbCdEfGhIjKlMn Bearer abc.def.ghi123 Cookie: sid=abcdef123456 ${hook}`
    const errors = [{ at: NOW, where: '主进程', message: raw }]
    const out = byDefault({ secrets, errors, logs: [log({ summary: raw, detail: raw }), log({ kind: 'selfCheck', summary: raw, detail: raw })] })
    for (const leaked of ['bucketSecret', 'abcdefghijklmnop', '5tAbCdEf', 'abc.def', 'sid=', '0f9e8d7c', '444455556666']) expect(out).not.toContain(leaked)
  })

  it('播素材的模型判断：模型写的原因可能带昵称，不带出去', () => {
    const e = log({ kind: 'mediaCue', mediaJudge: 'skip', reason: { type: 'voice', text: '感谢小鱼（老粉）加急下单', verb: '加急' }, summary: '素材“加急”要不要播：模型判断不播（在感谢小鱼（老粉）下单），用时 420 毫秒，按模型不播', detail: '主播说：“感谢小鱼（老粉）加急下单”，命中触发词“加急”' })
    const out = createRedactor([e], []).entry(e)
    expect(JSON.stringify(out)).not.toContain('小鱼')
    expect(out.summary).toBe('素材“加急”要不要播：模型判断不播，用时 420 毫秒，按模型不播')
  })

  it('账号和店铺：网址只留域名，长数字、邮箱、用户名、长串标识抹掉；普通文字不动', () => {
    const r = createRedactor([], [])
    expect(r.text('页面地址：https://buyin.example.com/live/control?shop_id=123&uid=9，已打开')).toBe('页面地址：https://buyin.example.com/…，已打开')
    expect(r.text('店铺 7301234567890123456 手机 13800001111')).toBe('店铺 （编号） 手机 （编号）')
    expect(r.text('someone@example.com 在 C:\\Users\\张 三\\AppData\\x.json')).toBe('（邮箱） 在 C:\\Users\\***\\AppData\\x.json')
    expect(r.text('at f (file:///C:/Users/zhang/app/out/main/index.js:12:3)')).toBe('at f (file:///C:/Users/***/app/out/main/index.js:12:3)')
    expect(r.text('用户 MS4wLjABAAAAabcdefghijk1234567')).toBe('用户 （长串）')
    expect(r.text('3 号小白鞋 199 → 99 元，createSimulatedVerificationProvider')).toBe('3 号小白鞋 199 → 99 元，createSimulatedVerificationProvider')
  })
})

describe('带上哪些内容', () => {
  it('软件和运行状态写得清楚', () => {
    const t = texts({ readOnly: true, extra: ['语音：没启动'] }).basic
    expect(t).toContain('软件版本：0.1.100')
    expect(t).toContain('只读')
    expect(t).toContain('直播中，开播 65 分钟')
    expect(t).toContain('已暂停（控制台按钮）')
    expect(t).toContain('讲解 自动，改价 确认，福袋和券 已关闭，回复评论 关')
    expect(t).toContain('语音：没启动')
  })

  it('只带发生时间前 30 分钟到后 10 分钟的；太多时留最后 300 条', () => {
    const at = (m: number, summary: string): LogEntry => log({ at: NOW - m * MIN, kind: 'takeover', summary })
    const logs = [at(95, '太早'), at(85, '前面'), at(55, '后面'), at(45, '太晚')]
    const t = texts({ happenedAt: NOW - 60 * MIN, logs, errors: [{ at: NOW, where: '主进程', message: '后来的报错' }] })
    expect(t.log).toContain('前面')
    expect(t.log).toContain('后面')
    expect(t.log).not.toMatch(/太早|太晚/)
    expect(t.errors).toBe('')
    const many = Array.from({ length: 350 }, (_, i) => log({ kind: 'takeover', summary: `第${i}条` }))
    expect(texts({ logs: many }).log.split('\n')).toHaveLength(300)
    expect(texts({ logs: many }).log).toContain('第349条')
  })

  it('RD-0104：还挂着的告警日志里也有，只写“还在”那一行；挂着的时候文字改过也一样', () => {
    const alert = { id: 'a', code: 'verifyMismatch' as const, feature: 'F4' as const, at: NOW - 2 * MIN, message: '麦克风换过：没有声音' }
    const same = log({ feature: 'F4', at: NOW - 2 * MIN, summary: alert.message, detail: 'verifyMismatch' })
    const other = log({ at: NOW - 3 * MIN, summary: '断网了', detail: 'offline' })
    expect(texts({ logs: [other, same], state: { ...state, alerts: [alert] } }).alerts).toBe('20:58:00 还在：麦克风换过：没有声音\n20:57:00 断网了')
    const reworded = { ...alert, message: '麦克风换过：后来查清了，插头松了' }
    expect(texts({ logs: [other, same], state: { ...state, alerts: [reworded] } }).alerts).toBe('20:58:00 还在：麦克风换过：后来查清了，插头松了\n20:57:00 断网了')
    // 之前也出现过同样的：次数照写
    const earlier = log({ feature: 'F4', at: NOW - 9 * MIN, summary: alert.message, detail: 'verifyMismatch' })
    expect(texts({ logs: [earlier, same], state: { ...state, alerts: [alert] } }).alerts).toBe('20:58:00 还在：麦克风换过：没有声音（这段时间共 2 次，这是最后一次）')
  })

  it('同样的告警合成一行', () => {
    const logs = [1, 2, 3].map(() => log({ summary: '断网了' }))
    expect(texts({ logs }).alerts).toBe('20:59:00 断网了（这段时间共 3 次，这是最后一次）')
  })
})
