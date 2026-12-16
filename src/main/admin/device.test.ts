import { afterEach, expect, it, vi } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { EngineState } from '@shared/types'
import { createModelApiStore } from '../config/modelApi'
import { createFileConfigStore } from '../config/store'
import { createDevice } from './device'
import { usageMeter } from './usage'
import { pair, seal, unseal } from './wire'

const storage = { isEncryptionAvailable: () => true, encryptString: (s: string) => Buffer.from(s), decryptString: (b: Buffer) => b.toString() }
const code = '192.168.0.2/' + Buffer.alloc(32, 123).toString('base64url')
const dir = mkdtempSync(join(tmpdir(), 'admin-device-'))
afterEach(() => {
  vi.unstubAllGlobals()
  rmSync(dir, { recursive: true, force: true })
})

it('配对仅限内网，篡改密文、重放到不同挑战或方向均无效', () => {
  expect(() => pair(code.replace('192.168.0.2', '8.8.8.8'))).toThrow()
  expect(() => pair(code.replace('192.168.0.2', '127.0.0.1'))).toThrow()
  const { key } = pair(code)
  const msg = seal(key, 'change/a', { key: 'fake-key' })
  expect(msg).not.toContain('fake-key')
  expect(unseal(key, 'change/a', msg)).toEqual({ key: 'fake-key' })
  expect(() => unseal(key, 'change/b', msg)).toThrow()
  expect(() => unseal(key, 'report/a', msg)).toThrow()
  expect(() => unseal(key, 'change/a', msg.slice(1))).toThrow()
})

it('管理后台只改授权字段，保留商品和发送方式，阻止直播中、编辑中或过期的更改', async () => {
  const meter = usageMeter(dir)
  const config = createFileConfigStore({ dir, allowAuto: true })
  config.set({ ...config.get(), comments: { answers: [{ id: 'a', answer: '测试', keywords: ['测试'] }] } })
  const modelApi = createModelApiStore({ dir, safeStorage: storage, onUsage: meter.add })
  const state = { mode: 'paused', alerts: [{ at: 1, message: '报错 fake-key', code: 'other' }] } as unknown as EngineState
  let editing = false
  const feedback = { trackingIds: () => ['20261217-010101-abcd'], updateTracking: vi.fn() }
  const device = createDevice({ dir, config, modelApi, storage, version: 'mock', state: () => state, editing: () => editing, secrets: () => ['fake-key'], usage: meter.read, feedback: () => feedback })
  const c = { id: 'job', kind: 'comments', revision: device.snapshot().revision, knowledge: '测试知识', source: 'model' as const, minIntervalSec: 30, maxPerSession: 100, model: 'deepseek-flash', intentModel: '', thinking: false }
  editing = true
  expect(device.apply(c)).toContain('未修改')
  editing = false
  state.liveStartedAt = 123
  expect(device.apply(c)).toContain('未修改')
  delete state.liveStartedAt
  expect(device.apply({ ...c, minIntervalSec: 1 })).toContain('检查')
  expect(device.apply(c)).toBe('已保存')
  expect(device.apply(c)).toContain('变化')
  expect(config.get().comments).toMatchObject({ answers: [{ id: 'a' }], knowledge: { text: '测试知识' } })
  expect(config.get().commentReply).toMatchObject({ enabled: false, level: 'confirm', source: 'model' })
  const model = { ...c, kind: 'model', revision: device.snapshot().revision }
  expect(device.apply(model)).toContain('新密钥')
  expect(device.apply({ ...model, key: 'fake-key' })).toBe('已保存')
  expect(modelApi.getEffective()?.key).toBe('fake-key')
  expect(JSON.stringify(device.snapshot())).not.toContain('fake-key')
  meter.add('deepseek-flash', { prompt_tokens: 100, completion_tokens: 9 })
  meter.add('deepseek-flash', null)
  meter.flush()
  expect(usageMeter(dir).read()).toMatchObject([{ input: 100, output: 9, calls: 2, missing: 1 }])
  const { key } = pair(code)
  const challenge = '1'.repeat(32)
  const mock = vi.fn(async (_url: string, init: RequestInit) => {
    let body = challenge
    if (init.method === 'POST') {
      const data = unseal(key, 'report/' + challenge, String(init.body))
      expect(data.feedbackIds).toEqual(feedback.trackingIds())
      body = seal(key, 'change/' + data.nonce, {
        change: { ...model, kind: 'clearKey', revision: data.data.revision },
        feedback: [{ feedbackId: data.feedbackIds[0], status: '修复中' }]
      })
    }
    return new Response(body, { headers: { 'Content-Length': String(body.length) } })
  })
  vi.stubGlobal('fetch', mock)
  expect(device.manage().address).toBe('')
  expect(mock).not.toHaveBeenCalled()
  try {
    device.manage(code)
    await vi.waitFor(() => expect(device.manage().online).toBe(true))
    expect(mock).toHaveBeenCalledTimes(2)
    expect(feedback.updateTracking).toHaveBeenCalledWith([{ feedbackId: '20261217-010101-abcd', status: '修复中' }])
    expect(modelApi.getStatus().hasKey).toBe(false)
    expect(device.manage('').address).toBe('')
  } finally { device.stop() }
})
