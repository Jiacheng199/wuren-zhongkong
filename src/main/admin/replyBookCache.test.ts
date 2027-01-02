import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { makeReplySnapshot } from '@shared/replyBook'
import { createFileConfigStore } from '../config/store'
import { createModelApiStore } from '../config/modelApi'
import { createEngine } from '../engine'
import { createDevice } from './device'
import { pair, seal, unseal } from './wire'

const storage = { isEncryptionAvailable: () => true, encryptString: (s: string) => Buffer.from(s), decryptString: (b: Buffer) => b.toString() }
const code = '192.168.0.2/' + Buffer.alloc(32, 1).toString('base64url')
const other = '192.168.0.2/' + Buffer.alloc(32, 2).toString('base64url')
const { key } = pair(code)
const qa = { keywords: ['尺码'], answer: '按平时的码拍', one: '选大一码' }
const first = makeReplySnapshot({
  text: '共用规则', answers: [qa], entries: [{ one: '3700000000000000001', knowledge: {}, answers: [qa] }]
}, {}, 123)
const empty = makeReplySnapshot({ text: '', answers: [], entries: [] }, {}, 124)
let dir: string
let cache: string
let device: ReturnType<typeof createDevice>
let config: ReturnType<typeof createFileConfigStore>
let response: unknown
let offline: boolean
let report: { data: ReturnType<typeof device.snapshot> }

function start() {
  config = createFileConfigStore({ dir, allowAuto: true })
  device = createDevice({
    dir, config, modelApi: createModelApiStore({ dir, safeStorage: storage }), storage, version: 'mock',
    state: createEngine({}).getState, editing: () => false, secrets: () => [], usage: () => []
  })
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'reply-book-'))
  cache = join(dir, 'admin-reply-book.bin')
  vi.useFakeTimers()
  response = { change: null, replyBook: first }
  offline = false
  vi.stubGlobal('fetch', async (_url: string, init: RequestInit) => {
    if (offline) throw new Error('offline')
    const challenge = '1'.repeat(32)
    let body = challenge
    if (init.method === 'POST') {
      const data = unseal(key, 'report/' + challenge, String(init.body))
      report = data
      body = seal(key, 'change/' + data.nonce, response)
    }
    return new Response(body, { headers: { 'Content-Length': String(body.length) } })
  })
  start()
})

afterEach(() => {
  device.stop()
  vi.unstubAllGlobals()
  vi.useRealTimers()
  rmSync(dir, { recursive: true, force: true })
})

it('首次收到共享库才启用，心跳仅回报版本和来源，切本机后仍收更新，空库也能发布', async () => {
  const local = { answers: [{ id: 'a', answer: '本机回答' }], knowledge: { text: '本机规则' }, rules: { other: true } }
  const reply = { ...config.get().commentReply!, enabled: true, level: 'auto' as const, source: 'model' as const }
  config.set({ ...config.get(), comments: local, commentReply: reply })
  device.manage(code)
  expect(device.getReplyBook()).toBeUndefined()
  expect(device.replyBookStatus()).toMatchObject({ paired: true, online: false, source: 'admin', count: 0 })
  await vi.advanceTimersByTimeAsync(0)
  expect(report.data.replyBook).toEqual({ source: 'admin', rev: '' })
  expect(device.getReplyBook()).toEqual(first)
  expect(device.replyBookStatus()).toEqual({ paired: true, online: true, source: 'admin', count: 2, products: 1, hasText: true, updatedAt: 123 })
  expect(config.get().comments).toEqual(local)
  expect(config.get().commentReply).toEqual(reply)
  expect(readFileSync(cache, 'utf8')).not.toContain('共用规则')

  config.set({ ...config.get(), comments: { ...local, knowledgeSource: 'local' } })
  expect(device.getReplyBook()).toBeUndefined()
  response = { replyBook: empty }
  await vi.advanceTimersByTimeAsync(5000)
  expect(report.data.replyBook).toEqual({ source: 'local', rev: first.rev })
  expect(report.data.knowledge).toBe('本机规则')
  expect(JSON.stringify(report)).not.toMatch(/共用规则|选大一码|3700000000000000001/)
  expect(device.getReplyBook()).toBeUndefined()
  expect(device.replyBookStatus()).toMatchObject({ count: 0, products: 0, hasText: false, updatedAt: 124 })
  device.stop()
  offline = true
  start()
  expect(device.getReplyBook()).toBeUndefined()
  expect(config.get().comments).toEqual({ ...local, knowledgeSource: 'local' })
  config.set({ ...config.get(), comments: { ...local, knowledgeSource: 'admin' } })
  expect(device.getReplyBook()).toEqual(empty)
  expect(config.get().commentReply).toEqual(reply)
})

it('旧后台、坏包、写入失败、断网和重开都保留同配对上次成功的版本，能自动重试', async () => {
  device.manage(code)
  await vi.advanceTimersByTimeAsync(0)
  response = null
  await vi.advanceTimersByTimeAsync(5000)
  expect(device.getReplyBook()).toEqual(first)
  expect(device.snapshot().replyBook).toEqual({ rev: first.rev, source: 'admin' })
  response = { change: null, replyBook: { ...empty, rev: 'bad' } }
  await vi.advanceTimersByTimeAsync(5000)
  expect(device.getReplyBook()).toEqual(first)
  expect(device.snapshot().replyBook).toEqual({ rev: first.rev, source: 'admin', error: expect.stringContaining('校验') })
  mkdirSync(cache + '.tmp')
  response = { change: null, replyBook: empty }
  await vi.advanceTimersByTimeAsync(5000)
  expect(report.data.replyBook.rev).toBe(first.rev)
  expect(device.replyBookStatus()).toMatchObject({ online: true, error: expect.stringContaining('保存') })
  expect(device.getReplyBook()).toEqual(first)
  offline = true
  await vi.advanceTimersByTimeAsync(5000)
  expect(device.replyBookStatus()).toMatchObject({ paired: true, online: false, updatedAt: 123 })
  device.stop()
  start()
  expect(device.getReplyBook()).toEqual(first)
  await vi.advanceTimersByTimeAsync(0)
  rmSync(cache + '.tmp', { recursive: true })
  offline = false
  await vi.advanceTimersByTimeAsync(5000)
  expect(device.snapshot().replyBook).toEqual({ rev: empty.rev, source: 'admin' })
  expect(device.getReplyBook()).toEqual(empty)
})

it('解绑立即停用，再用同配对码也等待重发。换配对码或缓存损坏时不能沿用旧库', async () => {
  device.manage(code)
  await vi.advanceTimersByTimeAsync(0)
  const old = readFileSync(cache)
  offline = true
  device.manage('')
  expect(device.getReplyBook()).toBeUndefined()
  expect(device.replyBookStatus()).toMatchObject({ paired: false, count: 0 })
  device.manage(code)
  expect(device.getReplyBook()).toBeUndefined()
  device.stop()
  start()
  expect(device.getReplyBook()).toBeUndefined()
  device.manage('')
  device.manage(other)
  device.stop()
  for (const bad of [old, Buffer.from('损坏的缓存')]) {
    writeFileSync(cache, bad)
    start()
    expect(device.getReplyBook()).toBeUndefined()
    expect(device.snapshot().replyBook).toEqual({ rev: '', source: 'admin', error: expect.stringContaining('缓存') })
    device.stop()
  }
})

it('解除配对前发出的心跳，迟到的回应不能写进新配对', async () => {
  const fetchMock = fetch
  let finish!: () => void
  const waiting = new Promise<void>(resolve => { finish = resolve })
  let received = false
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    const result = await fetchMock(url, init)
    if (init.method === 'POST') {
      received = true
      await waiting
    }
    return result
  })
  device.manage(code)
  await vi.advanceTimersByTimeAsync(0)
  expect(received).toBe(true)
  device.manage('')
  offline = true
  device.manage(code)
  finish()
  await vi.advanceTimersByTimeAsync(0)
  expect(device.getReplyBook()).toBeUndefined()
  device.stop()
  start()
  expect(device.getReplyBook()).toBeUndefined()
})
