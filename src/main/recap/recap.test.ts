/** 复盘的汇总：操作日志用真的引擎跑出来，话术记录用真的记录器写出来，这样那两边改了说法这里会报错 */
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ExecResult } from '@shared/engine'
import type { RecapSession } from '@shared/recap'
import { DEFAULT_LIMITS, DEFAULT_VOICE, type AutomationLevel, type LogEntry, type Product, type SessionConfig } from '@shared/types'
import { createEngine } from '../engine'
import { createCommentRecorder } from '../comments/recorder'
import { readCommentHistory } from '../comments/history'
import { createLogStore, createMemoryLogStore } from '../store'
import { createTranscriptRecorder } from '../voice/transcript'
import { createRecapService } from './index'
import { buildRecap, latencyOf, pausedRanges } from './report'
import { parseTranscript } from './transcriptFile'
import { verifyBinding } from './binding'

const T0 = new Date(2026, 11, 13, 20, 0, 0).getTime()
const SEC = 1000
const MIN = 60 * SEC
const tick = (ms: number): Promise<unknown> => vi.advanceTimersByTimeAsync(ms)
const products: Product[] = [1, 2, 3].map((n) => ({ id: `p${n}`, cartIndex: n, title: `商品${n}`, aliases: [], price: 100 }))
const NO_SPEECH = parseTranscript([])

function setup(level: AutomationLevel, execMs = 1200) {
  const store = createMemoryLogStore()
  const results: ExecResult[] = []
  const engine = createEngine({ logStore: store, allowAuto: true })
  const config: SessionConfig = { products, voice: DEFAULT_VOICE, timeline: [], levels: { F1: 'confirm', F2: level, F3: 'confirm' }, limits: { ...DEFAULT_LIMITS, explainDedupeSec: 0 } }
  engine.setConfig(config)
  engine.setExecutor({ execute: () => new Promise((r) => setTimeout(() => r(results.shift() ?? { ok: true, verified: true }), execMs)) })
  engine.resume()
  const say = (n: number, text = `讲解${n}号链接`) =>
    engine.submit({ kind: 'explain', feature: 'F2', level: 'auto', cartIndex: n, summary: `该切到 ${n} 号了`, reason: { type: 'voice', text, verb: '讲解', cartIndex: n } })
  const session = (): RecapSession => ({ id: 'x', startedAt: T0, endedAt: Date.now(), state: 'ended' })
  const report = (transcript = NO_SPEECH) => buildRecap(session(), store.recent(5000).reverse(), transcript)
  return { engine, results, say, report, store }
}

beforeEach(() => {
  vi.useFakeTimers()
  vi.setSystemTime(T0)
})
afterEach(() => {
  vi.useRealTimers()
})

describe('口令的结果和延迟', () => {
  it('自己执行的算进“不用人点”的延迟；成功次数按商品数', async () => {
    const { say, report } = setup('auto')
    say(3)
    await tick(20 * SEC)
    say(2)
    await tick(20 * SEC)
    const r = report()
    expect(r.voice).toMatchObject({ total: 2, outcomes: { succeeded: 2 }, latencyDirect: { count: 2 } })
    expect(r.voice.latencyConfirmed).toBeUndefined()
    // 倒数 3 秒 + 执行 1.2 秒
    expect(r.voice.latencyDirect!.p50).toBeGreaterThanOrEqual(4200)
    expect(r.voice.latencyDirect!.p50).toBeLessThan(5000)
    expect(r.products).toEqual([{ cartIndex: 2, count: 1 }, { cartIndex: 3, count: 1 }])
    expect(r.operator.interventions).toBe(0)
  })

  it('用时从主播说出号码算起，不从交给引擎算：慢在前面也看得出来；操作日志里也写；旧日志没记就从交给引擎算', async () => {
    const { engine, say, report, store } = setup('auto')
    await tick(60 * SEC)
    engine.submit({ kind: 'explain', feature: 'F2', level: 'auto', cartIndex: 3, summary: '该切到 3 号了', reason: { type: 'voice', text: '下方3号链接', verb: '提到链接', cartIndex: 3, spokenAt: Date.now() - 40 * SEC } })
    await tick(20 * SEC)
    // 说出来 40 秒后才交给引擎 + 倒数 3 秒 + 执行 1.2 秒
    expect(report().voice.latencyDirect).toMatchObject({ count: 1, p50: 44_200 })
    expect(store.recent(50).find((l) => l.status === 'succeeded')?.detail).toContain('从说出号码算起 44.2 秒')
    say(2)
    await tick(20 * SEC)
    expect(report().voice.latencyDirect).toMatchObject({ count: 2, p50: 4200, max: 44_200 })
    expect(store.recent(50).filter((l) => l.detail?.includes('从说出号码算起'))).toHaveLength(1)
  })

  it('等人点的：确认、取消、没人点作废分开记，确认和取消算人工干预，取消算疑似误触发', async () => {
    const { engine, say, report } = setup('confirm')
    const a = say(1)
    await tick(2 * SEC)
    engine.confirm(a.id)
    await tick(5 * SEC)
    const b = say(2, '刚才说的2号链接')
    await tick(2 * SEC)
    engine.cancel(b.id)
    await tick(5 * SEC)
    say(3)
    await tick(2 * MIN)
    const r = report()
    expect(r.voice).toMatchObject({ total: 3, outcomes: { succeeded: 1, cancelled: 1, expired: 1 } })
    expect(r.voice.latencyDirect).toBeUndefined()
    expect(r.voice.latencyConfirmed!.p50).toBeGreaterThanOrEqual(3200)
    expect(r.operator).toMatchObject({ interventions: 2, confirms: 1, cancels: 1 })
    expect(r.suspects.wrong).toEqual([{ at: b.createdAt, elapsedMs: b.createdAt - T0, cartIndex: 2, text: '刚才说的2号链接', why: '出了卡片，运营点了取消' }])
    expect(r.suspects.missed).toEqual([])
  })

  it('主播改口、软件自己收回来的单独记：不算运营取消，也不算疑似误触发', async () => {
    const { engine, say, report } = setup('auto')
    const a = say(1)
    await tick(1 * SEC)
    engine.cancel(a.id, '倒数时收回（改口为 2 号）')
    say(2)
    await tick(20 * SEC)
    const r = report()
    expect(r.voice).toMatchObject({ total: 2, outcomes: { takenBack: 1, succeeded: 1 } })
    expect(r.operator).toMatchObject({ interventions: 0, cancels: 0 })
    expect(r.suspects).toEqual({ missed: [], wrong: [] })
  })

  it('点了没成功的列出来；被拦下的记原因', async () => {
    const { engine, results, say, report } = setup('auto')
    results.push({ ok: false, verified: false, message: '没找到按钮' } as ExecResult)
    say(3)
    await tick(20 * SEC)
    engine.takeover('hotkey')
    say(2)
    const r = report()
    expect(r.voice.outcomes).toEqual({ failed: 1, blocked: 1 })
    expect(r.voice.blockedReasons).toEqual([{ label: '已暂停，未执行', count: 1 }])
    expect(r.failures).toHaveLength(1)
    expect(r.failures[0]).toMatchObject({ summary: '该切到 3 号了' })
  })

  it('运营手动回复单独数：不算进软件的回复，不算人工干预里的确认、取消，讲过去以后紧接着回评论也不算疑似误触发', async () => {
    const { engine, results, say, report } = setup('auto')
    engine.reportPage({ liveStartedAt: T0 })
    engine.setConfig({ products, voice: DEFAULT_VOICE, timeline: [], levels: { F1: 'confirm', F2: 'auto', F3: 'confirm' }, limits: { ...DEFAULT_LIMITS }, commentReply: { enabled: true, level: 'confirm', minIntervalSec: 10, maxPerSession: 60 } })
    say(3)
    await tick(5 * SEC)
    const card = engine.submit({ kind: 'replyComment', feature: 'F4', level: 'confirm', replyText: '48 小时发货', summary: '回复“什么时候发货”', reason: { type: 'comment', text: '什么时候发货' } })
    const manual = (body: string, replaces?: string) => engine.replyByOperator({ comment: '什么时候发货', replyText: body, replyBody: body, summary: `运营手动回复：${body}`, ...(replaces ? { replaces } : {}) })
    manual('今天就发', card.id)
    await tick(3 * SEC)
    results.push({ ok: false, verified: false, detail: '没找到回复框' })
    manual('明天到')
    await tick(3 * SEC)
    const r = report()
    expect(r.voice.outcomes).toEqual({ succeeded: 1 })
    expect(r.suspects).toEqual({ missed: [], wrong: [] })
    expect(r.replies).toMatchObject({ proposed: 1, sent: 0, cancelled: 1, failed: 0 })
    expect(r.manualReplies).toEqual({ sent: 1, failed: 1 })
    expect(r.operator).toMatchObject({ interventions: 0, confirms: 0, cancels: 0 })
  })

  it('播素材：模型判断的记录不算播放；判成不播、等模型时被停的算没播', async () => {
    const { store, report } = setup('auto')
    const media = (e: Partial<LogEntry>): void => void store.append({ at: Date.now(), feature: 'F5', kind: 'mediaCue', summary: '素材', ...e })
    await tick(SEC)
    media({ status: 'succeeded', mediaJudge: 'play' })
    media({ status: 'succeeded' }) // 上一条判成要播以后真的播了
    media({ status: 'succeeded', mediaJudge: 'rule' })
    media({ status: 'cancelled' }) // 按规则播，播到一半停了
    media({ status: 'blocked', mediaJudge: 'skip' })
    media({ status: 'cancelled', mediaJudge: 'cancelled' })
    expect(report().media).toMatchObject({ played: 2, blocked: 2, failed: 0 })
  })

  it('百分位', () => {
    expect(latencyOf([])).toBeUndefined()
    expect(latencyOf([5])).toEqual({ count: 1, p50: 5, p90: 5, max: 5 })
    expect(latencyOf([10, 1, 2, 3, 4, 5, 6, 7, 8, 9])).toEqual({ count: 10, p50: 5, p90: 9, max: 10 })
  })
})

describe('疑似漏、疑似误', () => {
  const ignored = (at: number, cartIndex: number) => ({ ...NO_SPEECH, ignored: [{ at, text: `感谢${cartIndex}号链接`, cartIndex, why: '在感谢、播报订单' }] })

  it('判断不是要讲、30 秒内运营自己点了讲解：疑似漏', async () => {
    const { engine, report } = setup('auto')
    await tick(60 * SEC)
    engine.noteManualAction('explain')
    await tick(60 * SEC)
    const near = report(ignored(T0 + 50 * SEC, 8)).suspects.missed
    expect(near).toEqual([{ at: T0 + 50 * SEC, elapsedMs: 50 * SEC, cartIndex: 8, text: '感谢8号链接', why: '软件没当成要讲（在感谢、播报订单）；10 秒后运营自己点了讲解' }])
    expect(report(ignored(T0 + 10 * SEC, 8)).suspects.missed).toEqual([])
    // 前面没提过号码：运营自己想切，不算
    expect(report().suspects.missed).toEqual([])
  })

  it('暂停期间运营手动点的不算漏', async () => {
    const { engine, report } = setup('auto')
    await tick(30 * SEC)
    engine.takeover('button')
    await tick(30 * SEC)
    engine.noteManualAction('explain')
    expect(report(ignored(T0 + 50 * SEC, 8)).suspects.missed).toEqual([])
  })

  it('讲过去 15 秒内运营又点了讲解，或者一键接管：疑似误；过了 15 秒不算', async () => {
    const { engine, say, report } = setup('auto')
    say(1)
    await tick(10 * SEC)
    engine.noteManualAction('explain')
    await tick(60 * SEC)
    say(2)
    await tick(10 * SEC)
    engine.takeover('hotkey')
    engine.resume()
    await tick(60 * SEC)
    say(3)
    await tick(40 * SEC)
    engine.noteManualAction('explain')
    const r = report()
    expect(r.suspects.wrong.map((x) => x.cartIndex)).toEqual([1, 2])
    expect(r.suspects.wrong[0]!.why).toContain('运营又在页面上点了讲解')
    expect(r.suspects.wrong[1]!.why).toContain('一键接管（快捷键）')
    expect(r.suspects.missed).toEqual([])
    expect(r.operator).toMatchObject({ manualOnPage: 2, takeovers: [{ label: '快捷键', count: 1 }], interventions: 1 })
  })

  it('断网、崩溃的暂停不算人工干预', async () => {
    const { engine, report } = setup('auto')
    await tick(MIN)
    engine.takeover('offline')
    await tick(MIN)
    const r = report()
    expect(r.operator).toMatchObject({ interventions: 0, takeovers: [], autoPauses: [{ label: '断网', count: 1 }] })
    expect(r.pausedMs).toBe(MIN)
  })
})

describe('没在自动工作的时间', () => {
  const log = (at: number, kind: LogEntry['kind']): LogEntry => ({ id: String(at), at, kind, feature: 'F5', summary: '' })
  it('开播前就恢复了，不算暂停；接管到恢复之间算', () => {
    expect(pausedRanges([log(0, 'appStart'), log(5, 'resume'), log(50, 'takeover'), log(60, 'resume')], [], 10, 100)).toEqual([[50, 60]])
  })
  it('软件重新打开就是暂停；一直没恢复算到结束', () => {
    expect(pausedRanges([log(5, 'resume')], [70], 10, 100)).toEqual([[70, 100]])
    expect(pausedRanges([log(5, 'resume'), log(40, 'appStart'), log(45, 'resume')], [41], 10, 100)).toEqual([[40, 45]])
  })
  it('开播前后各一条“恢复”、中间没有暂停：旧版本没记软件重开，按开播到恢复都暂停算', () => {
    expect(pausedRanges([log(5, 'resume'), log(30, 'resume')], [], 10, 100)).toEqual([[10, 30]])
  })
  it('什么都没有：全程没恢复过', () => {
    expect(pausedRanges([], [], 10, 100)).toEqual([[10, 100]])
  })
})

describe('读话术记录', () => {
  let dir = ''
  let clock = T0
  beforeEach(() => {
    vi.useRealTimers()
    clock = T0
    dir = mkdtempSync(join(tmpdir(), 'wzk-recap-'))
  })
  afterEach(() => rmSync(dir, { recursive: true, force: true }))

  const recorder = () => createTranscriptRecorder({ dir, now: () => clock, heartbeatMs: 0, flushMs: 60_000 })
  const service = (liveFile?: () => string | undefined) => createRecapService({ transcriptDir: dir, logDir: join(dir, 'logs'), liveFile: liveFile ?? (() => undefined), now: () => clock })

  it('已下播的旧报表按同场编号修正评论数，不计自己的回复，不改原始报表或评论', async () => {
    const transcriptDir = join(dir, 'transcripts')
    const commentDir = join(dir, 'comments')
    mkdirSync(transcriptDir)
    mkdirSync(commentDir)
    const id = '话术-20261213-2000'
    const commentFile = '评论-2026-12-13-2000.csv'
    const report = JSON.stringify({
      session: { id, startedAt: T0, endedAt: T0 + 60000, state: 'ended' }, source: 'seen',
      commentFile, comments: 3, replies: 1, explains: 0, products: 0, summary: '记录到 3 条可见观众评论，软件发出 1 条回复。'
    })
    const csv = [
      '时间,开播后第几分钟,内容,回复状态,评论标识',
      '2026-12-13 20:00:01,1,好,已发送,ma',
      '2026-12-13 20:00:02,1,欢迎,这条是软件发出的回复,mb',
      '2026-12-13 20:00:03,1,好,已暂停,mc',
      '2026-12-13 20:00:06,1,好,页面重读，仅记录,ma'
    ].join('\n')
    const source = join(transcriptDir, id + '.json')
    const comments = join(commentDir, commentFile)
    writeFileSync(source, report)
    writeFileSync(comments, csv)
    const recap = createRecapService({ transcriptDir, logDir: join(dir, 'logs'), liveFile: () => undefined })
    expect((await recap.get(id))?.saved).toMatchObject({ comments: 2, summary: '记录到 2 条可见观众评论，软件发出 1 条回复。' })
    const importPath = join(transcriptDir, id + '.import.json')
    writeFileSync(importPath, JSON.stringify({
      version: '1',
      identity: { startedAt: T0, endedAt: T0 + 60000, timezone: 'Asia/Shanghai', roomId: '301' },
      business: { sessionId: id, from: T0, to: T0 + 60000, status: 'ok', source: '手动导入', note: '', gmvYuan: 246.68, orders: 3 },
      spend: { sessionId: id, from: T0, to: T0 + 60000, status: 'ok', source: '手动导入', note: '', spendYuan: 80, roi: 2 }
    }))
    const merged = await recap.get(id)
    expect(merged?.saved).toMatchObject({ comments: 2, summary: '记录到 2 条可见观众评论，软件发出 1 条回复。' })
    expect(merged?.business).toMatchObject({ status: 'ok', gmvYuan: 246.68, orders: 3 })
    expect(merged?.spend).toMatchObject({ status: 'ok', spendYuan: 80, roi: 2 })
    expect(readFileSync(source, 'utf8')).toBe(report)
    expect(readFileSync(comments, 'utf8')).toBe(csv)
  })

  it('没有记录：列表是空的，乱传的场次返回 null', async () => {
    expect(await createRecapService({ transcriptDir: join(dir, 'none'), logDir: dir, liveFile: () => undefined }).list()).toEqual([])
    expect(await service().get('../../x')).toBeNull()
  })

  it('重启续写不跨断点计时，历史读取仅接收同场同时间的来源', async () => {
    const snap = (explaining: boolean) => ({ at: ++clock, page: 'liveConsole' as const, loggedIn: true, live: true, missing: [], cart: [{ title: 'A', cartIndex: 7, explaining }] })
    const tr = recorder()
    tr.setLive(T0, 'page')
    tr.observeTalk(snap(false))
    tr.observeTalk(snap(true))
    await tr.dispose()
    clock += MIN
    const again = recorder()
    again.setLive(T0, 'page')
    again.observeTalk(snap(true))
    again.observeTalk(snap(false))
    again.observeTalk(snap(true))
    again.observeTalk(snap(false))
    await service().finish(again.setLive(undefined)!, undefined)
    await again.dispose()
    const [session] = await service().list()
    const meta = { sessionId: session!.id, from: T0, to: clock, status: 'ok' as const, source: '离线样本', note: '' }
    const binding = { sessionId: session!.id, from: T0, to: clock, roomId: '301', awemeId: '245', startedAt: T0, endedAt: clock, timezone: 'Asia/Shanghai' }
    for (const invalid of [{ roomId: '' }, { shopId: 'default' }, { timezone: '错误' }, { startedAt: clock }, { to: clock + 1 }]) {
      expect(verifyBinding(session!, { ...binding, ...invalid })).toBeUndefined()
    }
    const read = (id: string, bound = true) => createRecapService({
      transcriptDir: dir, logDir: dir, liveFile: () => undefined,
      readBinding: async () => ({ ...binding, sessionId: bound ? session!.id : '另一场' }),
      readBusiness: async (s) => ({ ...meta, sessionId: id, orders: s.binding?.roomId === '301' ? 0 : 99 }),
      readSpend: async (s) => ({ ...meta, to: s.binding?.awemeId === '245' ? clock + 1 : clock, spendYuan: 80 })
    }).get(session!.id)
    const result = await read(session!.id)
    expect(result?.saved?.talks?.starts).toEqual([{ from: T0 + 2, cartIndex: 7 }, { from: clock - 1, to: clock, cartIndex: 7 }])
    expect(result?.business?.orders).toBe(0)
    expect(result?.spend?.spendYuan).toBeUndefined()
    expect(JSON.stringify(result)).not.toContain('awemeId')
    expect((await read(session!.id, false))?.business?.status).toBe('unavailable')
    expect((await read('另一场'))?.business?.orders).toBeUndefined()
  })

  it('同一分钟连续两场，重复通知不重写，按实际评论文件和毫秒边界隔离，重启后可查', async () => {
    const s = service()
    const tr = recorder()
    const comments = createCommentRecorder({ dir, now: () => clock, heartbeatMs: 0 })
    const store = createLogStore({ dir: join(dir, 'logs') })
    const say = (own = false) => comments.record({ at: clock, text: '评论原文', user: '观众昵称', own, category: 'other', reasons: [] })
    tr.setLive(clock, 'seen')
    comments.setLive(clock, 'seen')
    clock += 1000
    tr.push({ at: clock, text: '话术原文' })
    say()
    say(true)
    store.append({ at: clock, feature: 'F2', kind: 'explain', actionId: 'a', status: 'succeeded', summary: '讲解', cartIndex: 7 })
    store.append({ at: clock, feature: 'F4', kind: 'replyComment', actionId: 'b', status: 'succeeded', summary: '软件回复原文' })
    const ended = tr.setLive(undefined)!
    const first = s.finish(ended, comments.setLive(undefined))
    expect(tr.setLive(undefined)).toBeUndefined()
    const duplicate = s.finish(ended, undefined)
    clock += 100
    tr.setLive(clock, 'page')
    comments.setLive(clock, 'page')
    say(true)
    store.append({ at: clock, feature: 'F5', kind: 'resume', summary: '恢复' })
    clock += 500
    await s.finish(tr.setLive(undefined)!, comments.setLive(undefined))
    await Promise.all([first, duplicate, tr.dispose(), comments.stop()])
    const files = readdirSync(dir).filter((f) => /^话术-.*\.json$/.test(f))
    expect(files).toHaveLength(2)
    const [b, a] = await service().list()
    expect(a!.id).not.toBe(b!.id)
    const report = await service().get(a!.id)
    expect(report).toMatchObject({ durationMs: 1000, sentences: 1, saved: { comments: 1, replies: 1, explains: 1, products: 1, commentFile: '评论-2026-12-13-2000.csv' } })
    expect(report!.saved!.summary).toContain('7 号')
    expect(JSON.stringify(report!.saved)).not.toMatch(/原文|昵称|成交|消耗|投产/)
    expect(await service().get(b!.id)).toMatchObject({ durationMs: 500, sentences: 0, saved: { comments: 0, replies: 0, explains: 0, products: 0, commentFile: '评论-2026-12-13-2000-2.csv' } })
    rmSync(join(dir, 'logs'), { recursive: true })
    rmSync(join(dir, a!.id + '.csv'))
    await service().finish(ended, undefined)
    expect((await service().get(a!.id))?.saved).toEqual(report!.saved)
    expect(await readCommentHistory(dir, null)).toMatchObject({ selected: null, rows: [] })
  })

  it('第一场没有评论文件，第二场续写首份评论文件，回看不串场也不重复计数', async () => {
    const s = service()
    const tr = recorder()
    const newRecorder = () => createCommentRecorder({ dir, now: () => clock, heartbeatMs: 0 })
    const rec = newRecorder()
    tr.setLive(clock, 'page')
    rec.setLive(clock, 'page')
    clock += SEC
    await s.finish(tr.setLive(undefined)!, rec.setLive(undefined))
    const start = ++clock
    tr.setLive(start, 'page')
    rec.setLive(start, 'page')
    const row = { at: clock, user: '甲', text: '你好', reasons: [], category: 'other' as const, messageId: '1' }
    rec.record(row)
    rec.record({ ...row, own: true, messageId: '2' })
    await rec.stop()
    const again = newRecorder()
    again.setLive(start, 'page')
    again.record(row)
    clock += SEC
    await s.finish(tr.setLive(undefined)!, again.setLive(undefined))
    await Promise.all([again.stop(), tr.dispose()])
    const [second, first] = await s.list()
    expect((await s.get(first!.id))?.saved).toMatchObject({ comments: null, commentFile: null })
    expect((await s.get(second!.id))?.saved).toMatchObject({ comments: 1, commentFile: '评论-2026-12-13-2000.csv' })
  })

  it('校正后分卷仍算同场，缺失数据留空，报表损坏时保留原复盘', async () => {
    const tr = createTranscriptRecorder({ dir, now: () => clock, heartbeatMs: 0, maxFileBytes: 100 })
    tr.setLive(T0, 'seen')
    await tr.flush()
    tr.setLive(T0 - MIN, 'manual')
    tr.push({ at: clock, text: '第一句' })
    await tr.flush()
    clock += MIN
    await service().finish(tr.setLive(undefined)!, undefined)
    await tr.dispose()
    const list = await service().list()
    expect(list).toHaveLength(1)
    const id = list[0]!.id
    const report = await service().get(id)
    expect(report).toMatchObject({ durationMs: 2 * MIN, sentences: 1, logsMissing: true, saved: { source: 'manual', comments: null, replies: null, explains: null, products: null } })
    expect(report!.saved!.summary).not.toMatch(/0 条|0 次/)
    const path = join(dir, id + '.json')
    expect(JSON.parse(readFileSync(path, 'utf8'))).toEqual(report!.saved)
    writeFileSync(path, '{')
    expect(await service().get(id)).toMatchObject({ durationMs: 2 * MIN, sentences: 1, session: { state: 'ended' } })
  })

  it('一场播完：时间、句数、没触发的原因、模型复核都读得出来，日志按场次取', async () => {
    const store = createLogStore({ dir: join(dir, 'logs'), now: () => clock })
    store.append({ at: T0 - MIN, feature: 'F5', kind: 'alert', summary: '开播前的告警' })
    const r = recorder()
    r.setLive(T0, 'page')
    r.push({ at: T0 + MIN, text: '感谢下单8号链接，也看看9号链接', sentenceId: 'a', note: '提到 8 号链接，没触发讲解（前后有否定（不是 / 不要 / 先不 …））；提到 9 号链接，没触发讲解（在感谢、播报订单）' })
    r.push({ at: T0 + 2 * MIN, text: '3号链接', sentenceId: 'b', note: '模型：不讲（在念弹幕），规则：要讲 3 号，按模型（300 毫秒）' })
    r.push({ at: T0 + 3 * MIN, text: '4号链接', sentenceId: 'c', note: '触发讲解 4 号链接（模型确认）；模型：要讲 4 号（要介绍），规则：不讲（在感谢、播报订单），按模型（300 毫秒）' })
    r.push({ at: T0 + 3.5 * MIN, text: '大家看一下六号', sentenceId: 'e' })
    r.push({ at: T0 + 3.6 * MIN, text: '十二月十五号发货', sentenceId: 'f' })
    r.push({ at: T0 + 4 * MIN, text: '5号链接', sentenceId: 'd', note: '模型复核没成（超时，1500 毫秒），按规则走；规则：要讲 5 号' })
    store.append({ at: T0 + 2 * MIN, feature: 'F5', kind: 'resume', summary: '运营恢复自动操作' })
    store.append({ at: T0 + 3.7 * MIN, feature: 'F2', kind: 'explain', reason: { type: 'manual', by: 'operator' }, summary: '运营在页面上手动操作' })
    store.append({ at: T0 + 5 * MIN, feature: 'F5', kind: 'alert', summary: '麦克风没声音' })
    store.append({ at: T0 + 6 * MIN, feature: 'F5', kind: 'alert', summary: '麦克风没声音' })
    store.append({ at: T0 + 6 * MIN, feature: 'F5', kind: 'alert', summary: '运营在控制台关掉了告警：麦克风没声音' })
    clock = T0 + 60 * MIN
    r.setLive(undefined)
    await r.dispose()
    store.append({ at: T0 + 70 * MIN, feature: 'F5', kind: 'alert', summary: '下播后的告警' })

    const s = service()
    const [session] = await s.list()
    expect(session).toEqual({ id: '话术-20261213-2000', startedAt: T0, endedAt: T0 + 60 * MIN, state: 'ended' })
    const report = (await s.get(session!.id))!
    expect(report).toMatchObject({ durationMs: 60 * MIN, sentences: 6, pausedMs: 2 * MIN })
    expect(report.voice).toMatchObject({ ignoredMentions: 3, judge: { total: 3, vetoed: 1, rescued: 1, failed: 1 } })
    expect(report.suspects.missed).toMatchObject([{ text: '大家看一下六号', why: expect.stringContaining('没带“链接”') }])
    expect(report.alerts).toEqual([{ message: '麦克风没声音', count: 2, firstAt: T0 + 5 * MIN, elapsedMs: 5 * MIN }])
  })

  it('一口气说很久的一句话有好几条备注：都读得出来，时间按号码说出来的那一刻', () => {
    const row = (time: string, text: string, note: string): string => `${time},00:10:00,"${text}","${note}"\r\n`
    const data = parseTranscript([
      '时间,开播时长,内容,备注\r\n' +
        row('2026-12-14 00:00:30', '很长的一句', '23:59:20 触发讲解 7 号链接（模型确认），说出号码后 1.6 秒；23:59:20 模型：要讲 7 号（在介绍），规则：要讲 7 号，按模型（600 毫秒）；' +
          '23:59:50 模型：不讲（拿来对比），规则：要讲 6 号，按模型（500 毫秒）；00:00:10 模型复核没成（超时，共等 1500 毫秒），按规则走；规则：要讲 5 号；23:59:30 提到 3 号链接，没触发讲解（在感谢、播报订单）')
    ])
    expect(data.judge).toEqual({ total: 3, vetoed: 1, rescued: 0, failed: 1 })
    expect(data.ignored.map((m) => [m.cartIndex, m.why, new Date(m.at).toTimeString().slice(0, 8), new Date(m.at).getDate()])).toEqual([
      [3, '在感谢、播报订单', '23:59:30', 13],
      [6, '模型：拿来对比', '23:59:50', 13]
    ])
  })

  it('还在播：算到现在；软件关了没记到下播：算到最后一次活动；重开接着记是同一场', async () => {
    const r = recorder()
    r.setLive(T0, 'page')
    r.push({ at: T0 + MIN, text: '大家好', sentenceId: 'a' })
    await r.flush()
    clock = T0 + 10 * MIN
    expect(await service(() => r.getInfo()?.path).list()).toMatchObject([{ state: 'live', endedAt: T0 + 10 * MIN }])
    await r.dispose()
    clock = T0 + 12 * MIN
    const [cut] = await service().list()
    expect(cut).toMatchObject({ state: 'cut' })
    expect(cut!.endedAt).toBeGreaterThanOrEqual(T0 + MIN)
    const again = recorder()
    again.setLive(T0, 'page')
    again.push({ at: clock + SEC, text: '我回来了', sentenceId: 'b' })
    clock = T0 + 20 * MIN
    again.setLive(undefined)
    await again.dispose()
    const list = await service().list()
    expect(list).toMatchObject([{ state: 'ended', startedAt: T0, endedAt: T0 + 20 * MIN }])
    const report = (await service().get(list[0]!.id))!
    expect(report.sentences).toBe(2)
  })
})
