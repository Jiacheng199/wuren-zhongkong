/** 提交、送达、重试：阿里云和飞书都用假的；存盘用临时目录 */
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { FeedbackInput, FeedbackRecord, FeedbackSection } from '@shared/feedback'
import type { OssClient, OssResult } from '../backup/oss'
import { feishuBody } from './feishu'
import { createFeedbackService, RETENTION_MS, type FeedbackServiceOptions } from './service'
import { createWebhookStore } from './settings'

const HOOK = 'https://open.feishu.cn/open-apis/bot/v2/hook/11112222-3333-4444-5555-666677778888'
const SECTIONS: FeedbackSection[] = [
  { id: 'basic', title: '软件和运行状态', note: '', text: '软件版本：1', defaultOn: true },
  { id: 'log', title: '操作日志', note: '', text: '第一次读到的日志', defaultOn: true },
  { id: 'speech', title: '口令原话', note: '', text: '大橙子你好', defaultOn: false }
]
const target = { creds: { region: 'cn-test', endpoint: 'oss-cn-test.aliyuncs.com', bucket: 'b', accessKeyId: 'i', accessKeySecret: 's' }, prefix: 'wzk-backup', device: '一号机' }

let dir: string
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'wzk-feedback-'))
})
afterEach(() => {
  vi.useRealTimers()
  rmSync(dir, { recursive: true, force: true })
})

function setup(over: Partial<FeedbackServiceOptions> = {}) {
  const puts: Array<{ key: string; text: string }> = []
  const messages: string[] = []
  const world = {
    hook: HOOK as string | undefined,
    oss: true,
    anonymous: 403 as number | undefined,
    put: (): OssResult => ({ ok: true, status: 200 }),
    feishu: (): { status: number; body: string } => ({ status: 200, body: '{"code":0,"msg":"success"}' }),
    changes: [] as FeedbackRecord[][]
  }
  const oss: OssClient = {
    put: async (_c, key, body) => {
      const r = world.put()
      if (r.ok) puts.push({ key, text: Buffer.from(body).toString('utf8') })
      return r
    },
    append: () => Promise.reject(new Error('反馈不该用追加写')),
    headAnonymous: async () => world.anonymous
  }
  const service = createFeedbackService({
    dir,
    version: '0.1.100',
    collect: vi.fn(async () => SECTIONS),
    webhook: () => world.hook,
    ossTarget: () => (world.oss ? target : undefined),
    secrets: () => ['superSecretValue'],
    oss,
    fetch: async (_url, init) => {
      const r = world.feishu()
      messages.push(init.body)
      return { status: r.status, text: async () => r.body }
    },
    online: true,
    onChange: (records) => world.changes.push(structuredClone(records)),
    ...over
  })
  const submit = async (input: Partial<FeedbackInput> = {}): Promise<FeedbackRecord> => {
    const r = await service.submit({ kind: 'idea', description: '想要提示音', imageIds: [], sections: [], ...input })
    expect(r).toMatchObject({ ok: true })
    return r.record!
  }
  const latest = async (): Promise<FeedbackRecord> => (await service.list())[0]!
  return { service, world, puts, messages, submit, latest }
}

describe('反馈截图', () => {
  it('仅发送提交时选中的图片，文字未成功不发图，断线重启后跳过已发的文字和图片', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const send = vi.fn().mockResolvedValueOnce('sent').mockRejectedValueOnce(new Error('敏感错误')).mockResolvedValue('sent')
    const imageRelay = { peerId: () => 'a', send }
    const t = setup({ imageRelay })
    t.world.oss = false
    t.world.feishu = () => ({ status: 503, body: '' })
    const ids = ['未选', '第一张', '第二张', '第三张', '第四张'].map(s => t.service.addImage(Buffer.from(s)))
    const row = await t.submit({ kind: 'bug', imageIds: ids.slice(1), sendGroupImages: true })
    await t.service.settled()
    expect(send).not.toHaveBeenCalled()
    t.world.feishu = () => ({ status: 200, body: '{"code":0}' })
    await vi.advanceTimersByTimeAsync(60_000)
    await t.service.settled()
    expect((await t.latest()).groupImages).toMatchObject({ sent: 1, status: 'waiting' })
    expect(JSON.stringify(await t.latest())).not.toContain('敏感错误')
    expect(t.messages).toHaveLength(2)
    expect(t.messages[1]).toContain(row.id)
    expect(t.messages[1]).not.toContain('第一张')
    t.service.stop()
    const b = setup({ imageRelay })
    b.world.oss = false
    await b.service.list()
    b.service.start()
    await vi.advanceTimersByTimeAsync(30_000)
    await b.service.settled()
    expect((await b.latest()).groupImages).toMatchObject({ sent: 4, status: 'sent' })
    expect(b.messages).toHaveLength(0)
    expect(send.mock.calls.map(([peer, x]) => [peer, x.id, x.index, x.count, Buffer.from(x.jpeg, 'base64').toString()]))
      .toEqual([1, 2, 2, 3, 4].map(index => ['a', row.id, index, 4, ['','第一张','第二张','第三张','第四张'][index]]))
    b.service.stop()
  })

  it('未配对提交后，配对完成要手动补图，不能补发文字或送到后来才配置的存储', async () => {
    let peer: string | undefined
    const send = vi.fn().mockResolvedValue('sent')
    const t = setup({ imageRelay: { peerId: () => peer, send } })
    t.world.oss = false
    const row = await t.submit({ imageIds: [t.service.addImage(Buffer.from('选中'))], sendGroupImages: true })
    await t.service.settled()
    expect((await t.latest()).groupImages?.status).toBe('failed')
    expect(send).not.toHaveBeenCalled()
    peer = 'a'
    t.world.oss = true
    expect((await t.service.retry(row.id)).ok).toBe(true)
    expect(send).toHaveBeenCalledTimes(1)
    expect(t.messages).toHaveLength(1)
    expect(t.puts).toHaveLength(0)
    t.service.stop()
  })

  it('拒绝改配到另一台 Mac 和被替换的截图', async () => {
    let peer = 'a'
    const send = vi.fn().mockResolvedValue('waiting')
    const t = setup({ imageRelay: { peerId: () => peer, send } })
    t.world.oss = false
    const row = await t.submit({ imageIds: [t.service.addImage(Buffer.from('选中'))], sendGroupImages: true })
    await t.service.settled()
    peer = 'b'
    expect((await t.service.retry(row.id)).ok).toBe(false)
    peer = 'a'
    writeFileSync(join(dir, row.id, '截图1.jpg'), '替换')
    expect((await t.service.retry(row.id)).ok).toBe(false)
    expect(send).toHaveBeenCalledTimes(1)
    expect(t.messages).toHaveLength(1)
    t.service.stop()
  })

  it('无图、旧版有图、未配置群的记录均不自动补图', async () => {
    const a = setup()
    const old = await a.submit({ imageIds: [a.service.addImage(Buffer.from('旧图'))] })
    await a.service.settled()
    a.service.stop()
    const send = vi.fn()
    const b = setup({ imageRelay: { peerId: () => 'a', send } })
    await b.service.retry(old.id)
    await b.submit({ description: '我说截图已发，实际未选图' })
    await b.service.settled()
    await b.submit({ imageIds: [b.service.addImage(Buffer.from('未提示群内送图'))] })
    await b.service.settled()
    b.world.hook = undefined
    await b.submit({ imageIds: [b.service.addImage(Buffer.from('仅本机'))] })
    await b.service.settled()
    expect(send).not.toHaveBeenCalled()
    expect(b.messages).toHaveLength(2)
    expect(b.messages[0]).not.toContain('截图由反馈机器人')
    b.service.stop()
  })
})

describe('提交', () => {
  it('旧预览和发生时间错位时不落盘不外发，刷新后保留选图，只能提交一次', async () => {
    let now = new Date(2026, 11, 20, 20, 16, 22).getTime()
    const t = setup({ now: () => now, collect: async () => SECTIONS.map(s => s.id === 'log' ? { ...s, text: String(now) } : s) })
    const shot = t.service.addImage(Buffer.from('TEST'))
    const p = await t.service.preview()
    const input = { kind: 'bug', description: '5号', imageIds: [shot], sections: ['log'], previewId: p.id }
    now += 99_000
    expect((await t.service.submit(input)).ok).toBe(false)
    const history = await t.service.preview(now - 30 * 60_000)
    expect((await t.service.submit({ ...input, previewId: history.id })).ok).toBe(false)
    expect(readdirSync(dir)).toEqual([])
    expect(t.messages).toEqual([])
    const fresh = await t.service.preview()
    const confirm = () => t.service.submit({ ...input, previewId: fresh.id })
    const pair = await Promise.all([confirm(), confirm()])
    expect(pair.filter(x => x.ok)).toHaveLength(1)
    await t.service.settled()
    expect(t.messages).toHaveLength(1)
    expect(t.messages[0]).toContain(String(now))
    expect(t.messages[0]).not.toContain('软件和运行状态')
    expect(t.messages[0]).toContain('采集时间')
    expect(t.messages[0]).not.toContain('大橙子')
    expect((await t.latest()).imageCount).toBe(1)
    t.service.stop()
  })

  it('只同步发到飞书的编号，进度离线可见且旧消息不覆盖新消息', async () => {
    const t = setup()
    const row = await t.submit()
    await t.service.settled()
    t.world.hook = undefined
    const local = await t.submit()
    await t.service.settled()
    expect(t.service.trackingIds()).toEqual([row.id])
    const progress = { status: '进行中', progress: '已开始开发', releaseVersion: null, updatedAt: '2026-12-17T01:00:00+08:00' }
    const update = { ...progress, feedbackId: row.id }
    const count = t.world.changes.length
    t.service.updateTracking([update, { ...update, feedbackId: local.id }, null])
    await t.service.settled()
    t.service.updateTracking([update, { ...update, status: '待评估', updatedAt: '2026-12-16T01:00:00+08:00' }])
    await t.service.settled()
    expect(t.world.changes).toHaveLength(count + 1)
    const saved = await setup().service.list()
    expect(saved.find(r => r.id === row.id)?.tracking).toEqual(progress)
    expect(saved.find(r => r.id === local.id)?.tracking).toBeUndefined()
    expect(t.messages).toHaveLength(1)
  })

  it('先存本机，再传阿里云，最后发飞书；带的就是给运营看过的那一份', async () => {
    const t = setup()
    const preview = await t.service.preview()
    const image = t.service.addImage(Buffer.from('jpeg'))
    const r = await t.submit({ kind: 'bug', description: '没出卡片', doing: '换品', previewId: preview.id, sections: ['basic', 'log'], imageIds: [image] })
    expect(existsSync(join(dir, r.id, '反馈.txt'))).toBe(true)
    await t.service.settled()
    expect((await t.latest()).delivery).toMatchObject({ feishu: { status: 'sent' }, oss: { status: 'sent' } })
    expect(t.puts.map((p) => p.key.split('/').at(-1))).toEqual(['位置检查.txt', '反馈.txt', '截图1.jpg'])
    expect(t.puts[1]!.key).toMatch(/^wzk-backup\/反馈\/\d{4}-\d\d-\d\d\/一号机\//)
    for (const text of [t.puts[1]!.text, t.messages[0]!, await t.service.text(r.id)]) {
      expect(text).toContain('没出卡片')
      expect(text).toContain('第一次读到的日志')
      // 没勾的不带
      expect(text).not.toContain('大橙子')
    }
    expect(t.messages[0]).toContain('截图和全文在阿里云')
    expect(t.messages[0]).toContain('反馈')
  })

  it('提需求不带日志，就算界面传了也不带', async () => {
    const t = setup()
    const p = await t.service.preview()
    const r = await t.submit({ previewId: p.id, sections: ['log', 'speech'] })
    expect(r.attached).toEqual([])
  })

  it('描述里手滑粘了密钥：存的和发的都抹掉', async () => {
    const t = setup()
    const r = await t.submit({ description: `密钥是 superSecretValue，地址 ${HOOK}` })
    await t.service.settled()
    const everything = readFileSync(join(dir, r.id, 'record.json'), 'utf8') + readFileSync(join(dir, r.id, '反馈.txt'), 'utf8') + t.messages.join() + t.puts.map((p) => p.text).join()
    expect(everything).not.toContain('superSecretValue')
    expect(everything).not.toContain('11112222')
  })

  it('不合格的不存也不发', async () => {
    const t = setup()
    for (const bad of [null, {}, { kind: 'bug', description: '  ' }, { kind: 'bug', description: 'x'.repeat(2001) }, { kind: 'bug', description: 'x', imageIds: ['没有'] }, { kind: 'bug', description: 'x', sections: ['log'], previewId: '没有' }]) {
      expect((await t.service.submit(bad)).ok).toBe(false)
    }
    expect(readdirSync(dir)).toEqual([])
    expect(t.messages).toEqual([])
  })

  it('读内容、加截图都不往外发', async () => {
    const t = setup()
    await t.service.preview()
    t.service.addImage(Buffer.from('x'))
    await t.service.settled()
    expect([t.puts, t.messages]).toEqual([[], []])
  })
})

describe('送达', () => {
  it('都没配：只存本机；后来配上了，点重新发送才送', async () => {
    const t = setup()
    t.world.hook = undefined
    t.world.oss = false
    const r = await t.submit()
    await t.service.settled()
    expect((await t.latest()).delivery).toEqual({ feishu: { status: 'none' }, oss: { status: 'none' } })
    expect((await t.service.retry(r.id)).message).toContain('还没配置')
    t.world.hook = HOOK
    expect(await t.service.retry(r.id)).toEqual({ ok: true })
    expect((await t.latest()).delivery).toMatchObject({ feishu: { status: 'sent' }, oss: { status: 'none' } })
  })

  it('断网：一处没送到不影响另一处，过一分钟自动再试，已经送到的不重发', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
    const t = setup()
    t.world.put = () => ({ ok: false, kind: 'network', message: '连不上阿里云 OSS' })
    await t.submit()
    await t.service.settled()
    expect((await t.latest()).delivery).toMatchObject({ feishu: { status: 'sent' }, oss: { status: 'waiting', message: '连不上阿里云 OSS' } })
    expect(t.messages[0]).toContain('还没传到阿里云')
    t.world.put = () => ({ ok: true, status: 200 })
    await vi.advanceTimersByTimeAsync(60_000)
    await vi.waitFor(async () => expect((await t.latest()).delivery.oss.status).toBe('sent'))
    expect(t.messages).toHaveLength(1)
  })

  it('地址不对这类要先改的，不自动再试', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
    const t = setup()
    t.world.oss = false
    t.world.feishu = () => ({ status: 400, body: '{"code":19024,"msg":"Key Words Not Found"}' })
    const r = await t.submit()
    await t.service.settled()
    expect((await t.latest()).delivery.feishu).toMatchObject({ status: 'failed', message: expect.stringContaining('关键词') })
    await vi.advanceTimersByTimeAsync(3 * 60 * 60_000)
    expect(t.messages).toHaveLength(1)
    t.world.feishu = () => ({ status: 200, body: '{"StatusCode":0}' })
    expect((await t.service.retry(r.id)).ok).toBe(true)
  })

  it('阿里云位置公开可读：反馈内容一个字都不传；查不出来也不传', async () => {
    for (const [anonymous, status] of [[200, 'failed'], [undefined, 'waiting']] as const) {
      const t = setup()
      t.world.anonymous = anonymous
      await t.submit()
      await t.service.settled()
      expect((await t.latest()).delivery.oss.status).toBe(status)
      expect(t.puts.map((p) => p.key)).toEqual(['wzk-backup/反馈/位置检查.txt'])
      t.service.stop()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('假页面模式：只存本机，一个请求都不发', async () => {
    const t = setup({ online: false })
    await t.submit()
    await t.service.settled()
    expect((await t.latest()).delivery.feishu.status).toBe('failed')
    expect((await t.service.testWebhook()).ok).toBe(false)
    expect([t.puts, t.messages]).toEqual([[], []])
  })

  it('飞书报错里带的地址不会传给界面', async () => {
    const t = setup({ fetch: () => Promise.reject(new Error(`connect failed ${HOOK}`)) })
    const r = await t.service.testWebhook()
    expect(r).toEqual({ ok: false, message: '连不上飞书，检查网络' })
  })
})

describe('重开软件以后', () => {
  it('记录还在，没送到的 30 秒后再送一次；90 天前的删掉', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
    const a = setup()
    a.world.oss = false
    a.world.feishu = () => ({ status: 502, body: '' })
    await a.submit()
    await a.service.settled()
    a.service.stop()

    const b = setup()
    b.world.oss = false
    b.service.start()
    expect((await b.latest()).delivery.feishu.status).toBe('waiting')
    expect(b.messages).toHaveLength(0)
    await vi.advanceTimersByTimeAsync(30_000)
    await vi.waitFor(async () => expect((await b.latest()).delivery.feishu.status).toBe('sent'))

    vi.setSystemTime(Date.now() + RETENTION_MS + 1000)
    expect(await setup().service.list()).toEqual([])
    expect(readdirSync(dir)).toEqual([])
  })

  it('导出：全文和截图拷到选的文件夹', async () => {
    const t = setup()
    const r = await t.submit({ imageIds: [t.service.addImage(Buffer.from('jpeg'))] })
    const out = await t.service.exportTo(r.id, dir)
    expect(readdirSync(out).sort()).toEqual(['反馈.txt', '截图1.jpg'].sort())
    await t.service.settled()
  })
})

describe('飞书消息', () => {
  const head = { id: 'x', kind: 'bug' as const, createdAt: 0, description: '描述'.repeat(1000), imageCount: 0, version: '1' }
  it('大量换行不挤掉描述和异常，也不让富文本本身超限', () => {
    const description = '行\n'.repeat(999) + '结束'
    const body = feishuBody({ ...head, description }, [{ id: 'errors', title: '软件报错', text: '程序超时' }], '本机')
    expect(Buffer.byteLength(body)).toBeLessThanOrEqual(18 * 1024)
    expect(body).toContain(JSON.stringify(description).slice(1, -1))
    expect(body).toContain('程序超时')
  })
  it('放不下时去掉最早的日志，描述留全，不超过 20 KB', () => {
    const text = Array.from({ length: 300 }, (_, i) => `第${i}条${'日志'.repeat(60)}`).join('\n')
    const body = feishuBody(head, [{ id: 'log', title: '操作日志', text }], '在哪')
    expect(Buffer.byteLength(body, 'utf8')).toBeLessThanOrEqual(20 * 1024)
    expect(body).toContain(head.description)
    expect(body).toContain('第299条')
    expect(body).not.toContain('第0条')
    expect(body).toMatch(/前面还有 \d+ 行没放下/)
  })
})

describe('飞书地址', () => {
  const safeStorage = { isEncryptionAvailable: () => true, encryptString: (s: string) => Buffer.from([...s].reverse().join('')), decryptString: (b: Buffer) => [...b.toString()].reverse().join('') }
  it('加密后存盘，文件里没有原文；清得掉', () => {
    const s = createWebhookStore({ dir, safeStorage })
    s.set(` ${HOOK} `)
    expect(s.get()).toBe(HOOK)
    expect(readFileSync(join(dir, 'feedback-settings.json'), 'utf8')).not.toContain('11112222')
    s.set('')
    expect(s.has()).toBe(false)
  })
  it('只收飞书的 https 地址；报错里不带填的内容；不能加密就不存', () => {
    const s = createWebhookStore({ dir, safeStorage })
    for (const bad of [HOOK.replace('https', 'http'), HOOK.replace('open.feishu.cn', 'open.feishu.cn.evil.com'), `${HOOK}?x=1`, 'abc']) expect(() => s.set(bad)).toThrow(/地址不对/)
    const locked = createWebhookStore({ dir, safeStorage: { ...safeStorage, isEncryptionAvailable: () => false } })
    expect(() => locked.set(HOOK)).toThrow('没有保存')
    expect(locked.has()).toBe(false)
  })
})
