import { mkdtemp, readFile, rm, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { PageComment } from '@shared/adapter'
import { createCommentAssistant } from './assistant'
import { classificationPath, classifyRecording } from './classification'
import { csvLine, recordFileName } from './csv'
import { readCommentHistory } from './history'
import { createCommentRecorder } from './recorder'
import { createReplyProposer } from './replies'

const start = new Date(2026, 11, 12, 13, 26).getTime()
let dir: string
let file: string
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'wzk-classify-'))
  file = join(dir, recordFileName(start))
})
afterEach(async () => {
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
  await rm(dir, { recursive: true, force: true })
})

const recorder = () => createCommentRecorder({ dir, now: () => start, heartbeatMs: 0, flushMs: 60_000 })
const entry = (text: string) => ({ at: start, user: '测试观众', text, category: 'other' as const, reasons: [] })
const output = (labels: string[]) => JSON.stringify(labels.map((category, id) => ({ id, category })).reverse())

it('下播才使用当时的评论回复模型，按编号回填，模型不收到昵称、编号、联系方式和软件回复', async () => {
  const submit = vi.fn()
  const usage = vi.fn()
  const request = vi.fn(async (_url: string, _init: RequestInit) => ({
    ok: true, text: async () => JSON.stringify({ choices: [{ message: { content: output(['催发货', '好评', '提问', '吐槽']) } }] })
  }))
  vi.stubGlobal('fetch', request)
  vi.stubEnv('WZK_MOCK', '0')
  let model = '旧配置'
  const replier = createReplyProposer({
    engine: { getState: () => ({ mode: 'paused', liveStartedAt: start, pending: [], recent: [] }), submit },
    getConfig: () => undefined,
    getModelApi: () => ({ url: 'https://offline.invalid/v1', model, key: 'mock-only', onUsage: usage })
  })
  const rec = recorder()
  let say!: (c: PageComment) => void
  const assistant = createCommentAssistant({
    recorder: rec, replier, tickMs: 0, now: () => start,
    onComment: (l) => { say = l; return () => undefined }
  })
  rec.setLive(start)
  const body = '请快点发货 @隐私昵称 13812345678 微信 abc56789 https://example.test 地址：花园路一号，收件人：测试甲'
  say({ id: '1', user: '观众甲', text: body, at: start, messageId: 'secret-id' })
  say({ id: '2', user: '观众甲', text: body, at: start, messageId: 'secret-id' })
  rec.record({ ...entry('软件发言'), own: true })
  rec.record({ ...entry('很好'), type: '观众回复' })
  rec.record(entry('很好'))
  rec.record(entry('怎么用？'))
  rec.record(entry('这么难用'))
  await rec.flush()
  const original = await readFile(file, 'utf8')
  expect(request).not.toHaveBeenCalled()
  model = '当前回复模型'
  expect(await rec.setLive(undefined)).toMatchObject({ comments: 5 })
  rec.setLive(undefined)
  await rec.stop()
  assistant.stop()
  expect(request).toHaveBeenCalledTimes(1)
  const [url, init] = request.mock.calls[0]!
  expect(url).toBe('https://offline.invalid/v1/chat/completions')
  const sent = String(init.body)
  expect(JSON.parse(sent).model).toBe('当前回复模型')
  expect(sent).toContain('请快点发货')
  expect(sent).not.toMatch(/观众甲|测试观众|secret-id|隐私昵称|13812345678|abc56789|example.test|花园路|测试甲|软件发言|mock-only/)
  expect(sent.match(/很好/g)).toHaveLength(1)
  expect(usage).toHaveBeenCalledTimes(1)
  expect(submit).not.toHaveBeenCalled()
  for (let i = 0; i < 2; i++) {
    const history = await readCommentHistory(dir)
    expect(history.classification).toBe('complete')
    expect(history.rows.map((r) => r.category)).toEqual(['催发货', undefined, '好评', '好评', '提问', '吐槽'])
    expect(history.rows[0]).toMatchObject({ user: '观众甲', text: body, type: '评论' })
    expect(history.rows[1]?.type).toBe('软件回复')
    expect(history.rows[2]?.type).toBe('观众回复')
  }
  expect(request).toHaveBeenCalledTimes(1)
  expect(await readFile(file, 'utf8')).toBe(original)
  expect(await readFile(classificationPath(file), 'utf8')).not.toMatch(/观众甲|测试观众|隐私昵称|这么难用|mock-only/)
})

it('长场分批且不串场，分类未完成可以开始下一场，坏结果不覆盖其他批次', async () => {
  const r = recorder()
  let release!: () => void
  const hold = new Promise<void>((resolve) => { release = resolve })
  const classify = vi.fn(async (texts: string[]) => {
    await hold
    if (texts[0] === '问题32') throw new Error('离线模拟错误')
    return output(texts.map(() => '提问'))
  })
  r.setClassifier!(() => classify)
  r.setLive(start)
  for (let i = 0; i < 65; i++) r.record(entry('问题' + i))
  await r.setLive(undefined)
  expect((await readCommentHistory(dir)).classification).toBe('running')
  r.setLive(start + 1000)
  r.record(entry('新场次'))
  await r.flush()
  expect(r.getInfo()?.count).toBe(1)
  release()
  await r.stop()
  expect(classify.mock.calls.map(([texts]) => texts.length)).toEqual([32, 32, 1])
  const history = await readCommentHistory(dir, recordFileName(start))
  expect(history.classification).toBe('partial')
  expect(history.rows.filter((r) => r.category)).toHaveLength(33)
  expect(history.rows[32]?.category).toBeUndefined()
  expect(history.rows[64]?.category).toBe('提问')
  expect((await readCommentHistory(dir)).classification).toBeUndefined()
})

it('旧文件没有回复状态列时，按已保存的消息类型排除软件回复', async () => {
  await writeFile(file, csvLine(['时间', '开播后第几分钟', '内容', '类型']) +
    csvLine(['2026-12-12 13:26:00', '1', '自己的回复', '软件回复']) +
    csvLine(['2026-12-12 13:26:01', '1', '挺好', '观众回复']))
  const classify = vi.fn(async (_texts: string[]) => output(['好评']))
  await classifyRecording(file, classify, new AbortController().signal)
  expect(classify.mock.calls[0]?.[0]).toEqual(['挺好'])
  expect((await readCommentHistory(dir)).rows.map((r) => r.category)).toEqual([undefined, '好评'])
})

it('未配置、重复编号和非法标签不虚构分类，文件变过也不串行，90 天后清理', async () => {
  const r = recorder()
  r.setClassifier!(() => undefined)
  r.setLive(start)
  for (const text of ['一', '二', '三']) r.record(entry(text))
  await r.setLive(undefined)
  await r.stop()
  expect((await readCommentHistory(dir)).classification).toBe('unconfigured')
  await classifyRecording(file, async () => JSON.stringify([
    { id: 0, category: '好评' }, { id: 0, category: '吐槽' }, { id: 1, category: '模型写回的任意文字' }, { id: 9, category: '其他' }
  ]), new AbortController().signal)
  const history = await readCommentHistory(dir)
  expect(history.classification).toBe('failed')
  expect(history.rows.every((row) => !row.category)).toBe(true)
  await classifyRecording(file, async () => output(['好评', '提问', '吐槽']), new AbortController().signal)
  await writeFile(file, (await readFile(file, 'utf8')) + csvLine(['2026-12-12 13:28:26', '3', '甲', '追加']))
  expect((await readCommentHistory(dir)).rows.every((row) => !row.category)).toBe(true)
  const other = recorder()
  await utimes(file, 0, 0)
  await other.prune()
  await other.stop()
  await expect(readFile(classificationPath(file))).rejects.toMatchObject({ code: 'ENOENT' })
})

it('全部 14 类归类在刷新与重启后不重算，模型超时可明确看出失败且不改写原 CSV', async () => {
  const all14 = ['吐槽', '好评', '提问', '催发货', '询价', '优惠', '求讲解', '下单反馈', '物流查询', '售后', '建议', '互动', '广告', '其他']
  const request = vi.fn(async (_url: string, init: RequestInit) => {
    const sent = String(init.body)
    expect(sent).not.toMatch(/隐私昵称|shop-888|acct-999|mock-secret/)
    return {
      ok: true,
      text: async () => JSON.stringify({ choices: [{ message: { content: output(all14) } }] })
    }
  })
  vi.stubGlobal('fetch', request)
  vi.stubEnv('WZK_MOCK', '0')
  const submit = vi.fn()
  const replier = createReplyProposer({
    engine: { getState: () => ({ mode: 'running', liveStartedAt: start, pending: [], recent: [] }), submit },
    getConfig: () => ({ enabled: true, level: 'auto', minIntervalSec: 10, maxPerSession: 60, source: 'model' }),
    getModelApi: () => ({ url: 'https://offline.invalid/v1', model: 'reply-model', key: 'mock-secret' })
  })
  const first = recorder()
  first.setClassifier!(replier.classifier!)
  first.setLive(start)
  for (let i = 0; i < all14.length; i++) {
    first.record({ ...entry(`留言内容${i}`), user: `隐私昵称${i}` })
  }
  await first.flush()
  const originalCsv = await readFile(file, 'utf8')
  await first.setLive(undefined)
  await first.stop()
  expect(request).toHaveBeenCalledTimes(1)
  expect(submit).not.toHaveBeenCalled()

  // 模拟重启后新建记录器与多次刷新读取：绝不再次调用模型。
  const restarted = recorder()
  restarted.setClassifier!(replier.classifier!)
  for (let i = 0; i < 3; i++) {
    const h = await readCommentHistory(dir, recordFileName(start))
    expect(h.classification).toBe('complete')
    expect(h.rows.map((r) => r.category)).toEqual(all14)
  }
  await restarted.stop()
  expect(request).toHaveBeenCalledTimes(1)
  expect(await readFile(file, 'utf8')).toBe(originalCsv)

  // 模型超时/中断时明确标注失败，不虚构分类也不改写原文件。
  const timedOutFile = join(dir, recordFileName(start + 60_000))
  const raw = csvLine(['时间', '开播后第几分钟', '昵称', '内容', '回复状态']) +
    csvLine(['2026-12-12 13:27:00', '1', '甲', '什么时候发货', ''])
  await writeFile(timedOutFile, raw)
  await classifyRecording(timedOutFile, async (_texts, signal) => {
    expect(signal).toBeInstanceOf(AbortSignal)
    throw Object.assign(new Error('timeout'), { name: 'TimeoutError' })
  }, new AbortController().signal)
  const failed = await readCommentHistory(dir, recordFileName(start + 60_000))
  expect(failed.classification).toBe('failed')
  expect(failed.rows.map((r) => r.category)).toEqual([undefined])
  expect(await readFile(timedOutFile, 'utf8')).toBe(raw)
})
