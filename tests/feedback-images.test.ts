import { randomUUID } from 'node:crypto'
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import type { IncomingMessage } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { EngineState } from '@shared/types'
import { createDevice } from '../src/main/admin/device'
import { LIMIT, pair, seal } from '../src/main/admin/wire'
import { createModelApiStore } from '../src/main/config/modelApi'
import { createFileConfigStore } from '../src/main/config/store'
import { createFeedbackService } from '../src/main/feedback/service'
import { createOssClient } from '../src/main/backup/oss'

const adminModule = '../admin/server.mjs'
const senderModule = '../admin/feedback.mjs'
const { createAdmin } = await import(adminModule)
const { feedbackSender } = await import(senderModule)
const group = 'oc_test'
const jpeg = Buffer.concat([Buffer.from([255, 216, 255]), Buffer.alloc(LIMIT), Buffer.from([255, 217])])
const photo = { id: '20260101-000000-aabb', index: 1, count: 1, jpeg: jpeg.toString('base64') }
const uploaded = { ok: true, identity: 'bot', data: { image_key: 'img_12345' } }
const delivered = { ok: true, identity: 'bot', data: { chat_id: group, message_id: 'om_mock' } }
let dir: string
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'feedback-pair-')) })
afterEach(() => {
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
  rmSync(dir, { force: true, recursive: true })
})

it('配对上报走本机 HTTP。离线后只补图，回执丢失、重复请求、重启均不再发图', async () => {
  const ip = '192.168.1.2'
  const secret = Buffer.alloc(32, 1).toString('base64url')
  const code = ip + '/' + secret
  const { id, key } = pair(code)
  writeFileSync(join(dir, 'devices.json'), JSON.stringify([{ name: '模拟电脑', secret }]))
  const run = vi.fn().mockResolvedValueOnce(uploaded).mockResolvedValueOnce(delivered)
  const { lan } = createAdmin(dir, ip, feedbackSender(dir, { group, run }))
  // 仅绑定本机，模拟局域网来源，不访问实际管理后台或直播电脑。
  lan.prependListener('request', (req: IncomingMessage) => Object.defineProperty(req.socket, 'remoteAddress', { value: '192.168.1.3', configurable: true }))
  await new Promise<void>(resolve => lan.listen(0, '127.0.0.1', resolve))
  const local = 'http://127.0.0.1:' + lan.address().port
  const request = globalThis.fetch
  let offline = true
  let loseReceipt = true
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    if (offline) throw Error('离线')
    const response = await request(local + new URL(url).pathname, init)
    if (new Headers(init.headers).has('X-Feedback-Image') && loseReceipt) {
      loseReceipt = false
      await response.text()
      throw Error('回执未到达')
    }
    return response
  })
  const storage = { isEncryptionAvailable: () => true, encryptString: (s: string) => Buffer.from(s), decryptString: (b: Buffer) => b.toString() }
  const device = createDevice({
    dir, storage, config: createFileConfigStore({ dir, allowAuto: true }),
    modelApi: createModelApiStore({ dir, safeStorage: storage }), version: 'mock', secrets: () => [], usage: () => ({}),
    editing: () => false, state: () => ({ alerts: [], mode: 'paused' }) as unknown as EngineState
  })
  const text = vi.fn(async () => ({ status: 200, text: async () => '{"code":0}' }))
  const service = createFeedbackService({
    dir: join(dir, 'app'), imageRelay: device.imageRelay, online: true, version: 'mock', collect: async () => [],
    oss: createOssClient({ fetch: vi.fn() }), ossTarget: () => undefined, webhook: () => 'https://invalid.example',
    secrets: () => [], fetch: text, onChange: () => {}
  })
  try {
    expect(await device.imageRelay.send(id, photo)).toBe('failed')
    expect((await request(local + '/unknown')).status).toBe(403)
    const challenge = await (await request(local + '/' + id)).text()
    const headers = { 'X-Challenge': challenge, 'X-Feedback-Image': '1' }
    const body = seal(key, 'report/' + challenge, { ...photo, nonce: randomUUID() })
    expect((await request(local + '/' + id, { method: 'POST', headers, body })).status).toBe(400)
    expect((await request(local + '/' + id, { method: 'POST', headers, body })).status).toBe(403)
    device.manage(code)
    const { record } = await service.submit({ kind: 'bug', description: '仅文字通道可见', imageIds: [service.addImage(jpeg)], sendGroupImages: true })
    await service.settled()
    expect((await service.list())[0]?.groupImages?.status).toBe('waiting')
    expect(run).not.toHaveBeenCalled()
    offline = false
    expect((await service.retry(record!.id)).ok).toBe(false)
    expect((await service.retry(record!.id)).ok).toBe(true)
    expect((await service.list())[0]?.groupImages).toMatchObject({ status: 'sent', sent: 1 })
    expect(await feedbackSender(dir, { group, run })(id, { ...photo, id: record!.id }, () => true)).toBe('sent')
    expect(text).toHaveBeenCalledTimes(1)
    expect(run).toHaveBeenCalledTimes(2)
    const [[upload, bytes], [post]] = run.mock.calls as [[string[], Buffer], [string[]]]
    for (const args of [upload, post]) {
      expect(args[args.indexOf('--profile') + 1]).toBe('FeedbackBot')
      expect(args[args.indexOf('--as') + 1]).toBe('bot')
    }
    expect(upload).toContain('image=-')
    expect(bytes.equals(jpeg)).toBe(true)
    expect(post).toContain(group)
    expect(post.join(' ')).not.toContain('仅文字通道可见')
    const content = JSON.parse(post[post.indexOf('--content') + 1]!).zh_cn
    expect(content.title).toContain(record!.id)
    expect(content.content).toEqual([[{ tag: 'img', image_key: 'img_12345' }]])
    const receipts = join(dir, 'feedback-receipts')
    expect(readdirSync(receipts).map(f => readFileSync(join(receipts, f), 'utf8'))).toEqual(['sent'])
  } finally {
    service.stop()
    device.stop()
    lan.close()
  }
})

it('飞书明确拒收后允许重试，使用同一个幂等键，确认成功后不再发送', async () => {
  const run = vi.fn().mockResolvedValueOnce(uploaded).mockResolvedValueOnce({ ok: false, error: { code: 230002 } })
    .mockResolvedValueOnce(uploaded).mockResolvedValueOnce(delivered)
  const send = feedbackSender(dir, { group, run })
  expect(await send('device', photo, () => true)).toBe('failed')
  expect(await send('device', photo, () => true)).toBe('sent')
  expect(await send('device', photo, () => true)).toBe('sent')
  expect(run).toHaveBeenCalledTimes(4)
  const keys = run.mock.calls.filter(([args]) => args.includes('--idempotency-key')).map(([args]) => args[args.indexOf('--idempotency-key') + 1])
  expect(keys).toEqual([expect.stringMatching(/^[a-f0-9]{40}$/), keys[0]])
})

it('群不符、伪造图、非机器人上传、配对失效时拒发，发送结果未知时不重复试发', async () => {
  vi.stubEnv('WZK_FEEDBACK_CHAT_ID', group)
  expect(await feedbackSender(dir)('device', photo, () => true)).toBe('failed')
  const run = vi.fn().mockResolvedValueOnce({ ...uploaded, identity: 'user' }).mockResolvedValueOnce(uploaded).mockResolvedValueOnce(null)
  const send = feedbackSender(dir, { group, run })
  for (const bad of [{ jpeg: '不含图片' }, { index: 0 }, { count: 5 }, { id: '假编号' }]) {
    expect(await send('device', { ...photo, ...bad }, () => true)).toBe('failed')
  }
  expect(await send('device', photo, () => false)).toBe('failed')
  expect(run).not.toHaveBeenCalled()
  expect(await send('device', photo, () => true)).toBe('failed')
  expect(await send('device', photo, () => true)).toBe('unknown')
  expect(await send('device', photo, () => true)).toBe('unknown')
  expect(run).toHaveBeenCalledTimes(3)
})
