import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { hostname, tmpdir } from 'node:os'
import { join } from 'node:path'
import type { EngineState } from '@shared/types'
import { createModelApiStore } from '../config/modelApi'
import { createFileConfigStore } from '../config/store'
import { createEngine } from '../engine'
import { createDevice, sanitizeLiveDiagnostics } from './device'
import { usageMeter } from './usage'
import { PROBE_LIMIT, pair, seal, unseal, type LiveDiagnosticsWire } from './wire'

const storage = { isEncryptionAvailable: () => true, encryptString: (s: string) => Buffer.from(s), decryptString: (b: Buffer) => b.toString() }
const code = '192.168.0.2/' + Buffer.alloc(32, 123).toString('base64url')
let dir: string
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'admin-device-')) })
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

it('告警超过 8 条：给后台看的是最新的 8 条', () => {
  const engine = createEngine({})
  for (let i = 1; i <= 10; i++) engine.raiseAlert({ code: 'other', key: String(i), message: `第 ${i} 条` })
  const device = createDevice({ dir, config: createFileConfigStore({ dir, allowAuto: true }), modelApi: createModelApiStore({ dir, safeStorage: storage }), storage, version: 'mock', state: engine.getState, editing: () => false, secrets: () => [], usage: () => [] })
  expect(device.snapshot().alerts.map((a) => a.message)).toEqual([10, 9, 8, 7, 6, 5, 4, 3].map((i) => `第 ${i} 条`))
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

it('心跳增量同步验收清单、通知配对在线状态并支持加密回传测试结果', async () => {
  const meter = usageMeter(dir)
  const config = createFileConfigStore({ dir, allowAuto: true })
  const modelApi = createModelApiStore({ dir, safeStorage: storage, onUsage: meter.add })
  const state = { mode: 'paused', alerts: [] } as unknown as EngineState
  let currentRev = ''
  const updateCatalog = vi.fn((c: { rev: string }) => { currentRev = c.rev })
  const setPeerState = vi.fn()
  const device = createDevice({
    dir, config, modelApi, storage, version: '0.1.126',
    state: () => state, editing: () => false, secrets: () => [], usage: meter.read,
    acceptance: () => ({
      catalogRev: () => currentRev,
      updateCatalog,
      setPeerState
    })
  })
  const { id, key } = pair(code)
  const catalogV1 = {
    rev: 'a1b2c3d4e5f60708',
    syncedAt: 1797840000000,
    items: [{
      rdId: 'RD-0061',
      title: '内置测试验收',
      type: '需求',
      priority: 'P1 高',
      status: '待验证',
      releaseVersions: ['0.1.126'],
      acceptanceCriteria: '可拉取待验证任务并回传实测结果',
      updatedAt: '2026-12-21T10:00:00.000+08:00'
    }]
  }
  const catalogV2 = {
    ...catalogV1,
    rev: 'f0e1d2c3b4a59687',
    items: [{ ...catalogV1.items[0], status: '已完成' }]
  }
  const challenge = '2'.repeat(32)
  const mock = vi.fn(async (_url: string, init: RequestInit) => {
    const headers = new Headers(init.headers)
    if (init.method === 'GET') {
      return new Response(challenge, { headers: { 'Content-Length': String(challenge.length) } })
    }
    if (headers.get('X-Acceptance-Result') === '1') {
      const payload = unseal(key, 'acceptance-result/' + challenge, String(init.body))
      expect(payload.rdId).toBe('RD-0061')
      expect(payload.outcome).toBe('passed')
      const body = seal(key, 'acceptance-receipt/' + payload.nonce, { status: 'synced', catalog: catalogV2 })
      return new Response(body, { headers: { 'Content-Length': String(body.length) } })
    }
    const data = unseal(key, 'report/' + challenge, String(init.body))
    expect(data.acceptanceRev).toBeUndefined()
    const body = seal(key, 'change/' + data.nonce, { change: null, feedback: [], acceptance: catalogV1 })
    return new Response(body, { headers: { 'Content-Length': String(body.length) } })
  })
  vi.stubGlobal('fetch', mock)
  try {
    expect(await device.acceptanceRelay.send(id, {
      submissionId: '11111111-1111-4111-8111-111111111111',
      rdId: 'RD-0061',
      outcome: 'passed',
      appVersion: '0.1.126',
      testedAt: 1797840000000,
      note: '未配对测试'
    })).toMatchObject({ status: 'failed' })

    device.manage(code)
    expect(setPeerState).toHaveBeenCalledWith({ paired: true, online: false })
    await vi.waitFor(() => expect(device.manage().online).toBe(true))
    expect(setPeerState).toHaveBeenCalledWith({ paired: true, online: true })
    expect(updateCatalog).toHaveBeenCalledWith(catalogV1)
    expect(device.acceptanceRelay.peerId()).toBe(id)

    const receipt = await device.acceptanceRelay.send(id, {
      submissionId: '11111111-1111-4111-8111-111111111111',
      rdId: 'RD-0061',
      outcome: 'passed',
      appVersion: '0.1.126',
      testedAt: 1797840000000,
      note: '全部验收项通过'
    })
    expect(receipt).toEqual({ status: 'synced', catalog: catalogV2 })
    expect(updateCatalog).toHaveBeenCalledWith(catalogV2)

    device.manage('')
    expect(setPeerState).toHaveBeenLastCalledWith({ paired: false, online: false })
  } finally { device.stop() }
})

it('心跳兼容老版后台直接返回 null 或裸配置对象，非法回执抛错', async () => {
  const meter = usageMeter(dir)
  const config = createFileConfigStore({ dir, allowAuto: true })
  const modelApi = createModelApiStore({ dir, safeStorage: storage, onUsage: meter.add })
  const state = { mode: 'paused', alerts: [] } as unknown as EngineState
  const updateCatalog = vi.fn()
  const device = createDevice({
    dir, config, modelApi, storage, version: '0.1.126',
    state: () => state, editing: () => false, secrets: () => [], usage: meter.read,
    acceptance: () => ({ catalogRev: () => '', updateCatalog, setPeerState: vi.fn() })
  })
  const { id, key } = pair(code)
  const challenge = '3'.repeat(32)
  vi.stubGlobal('fetch', vi.fn(async (_url: string, init: RequestInit) => {
    const headers = new Headers(init.headers)
    if (init.method === 'GET') {
      return new Response(challenge, { headers: { 'Content-Length': String(challenge.length) } })
    }
    if (headers.get('X-Acceptance-Result') === '1') {
      const payload = unseal(key, 'acceptance-result/' + challenge, String(init.body))
      const body = seal(key, 'acceptance-receipt/' + payload.nonce, { status: 'bogus' })
      return new Response(body, { headers: { 'Content-Length': String(body.length) } })
    }
    const data = unseal(key, 'report/' + challenge, String(init.body))
    const body = seal(key, 'change/' + data.nonce, null)
    return new Response(body, { headers: { 'Content-Length': String(body.length) } })
  }))
  try {
    device.manage(code)
    await vi.waitFor(() => expect(device.manage().online).toBe(true))
    expect(updateCatalog).not.toHaveBeenCalled()
    await expect(device.acceptanceRelay.send(id, {
      submissionId: '22222222-2222-4222-8222-222222222222',
      rdId: 'RD-0061',
      outcome: 'passed',
      appVersion: '0.1.126',
      testedAt: 1797840000000,
      note: ''
    })).rejects.toThrow('无效回执')
  } finally { device.stop() }
})

it('diagnostics 心跳严格按白名单清洗，剥离敏感密钥、URL/query、设备序列号、主机名与非法字段', async () => {
  const secret = 'super-secret-api-key-987654'
  const host = hostname()
  const raw = {
    collectedAt: 1797840000000,
    liveElapsedMin: 18,
    readOnly: true,
    pageRendering: 'ok',
    cookie: 'session=leak',
    shopName: '测试旗舰店',
    background: {
      phase: 'checking',
      canEnterBrowse: true,
      hasBrowseCopy: false,
      probeStage: 'syncMismatch',
      reason: secret,
      missingFields: ['account', 'room', 'account', 'shopName'],
      rawUrl: 'https://buyin.jinritemai.com/dashboard?token=leak'
    },
    cart: {
      known: 12.8,
      total: 30,
      complete: false,
      items: ['爆款小白鞋']
    },
    voice: {
      code: 'asr_ready',
      mic: `收音正常 ${host} DESKTOP-9X8Y7Z6 SN:A1B2C3D4E5 ${secret} ` + '长'.repeat(60)
    },
    recentDiag: [
      '第一条会被挤掉',
      '第二条也会被挤掉',
      `触发核验 https://buyin.jinritemai.com/dashboard/live?room_id=999&token=abc`,
      `重试 http://127.0.0.1:8080/api?secret=123`,
      `携带密钥 ${secret} 与 Bearer abcdefgh1234567890 /path?uid=77`,
      `主机名 ${host} 状态正常`,
      '长诊断'.repeat(60)
    ]
  } as unknown as LiveDiagnosticsWire

  const cleaned = sanitizeLiveDiagnostics(raw, [secret])
  expect(cleaned).toBeDefined()
  expect(cleaned).toMatchObject({
    collectedAt: 1797840000000,
    liveElapsedMin: 18,
    readOnly: true,
    pageRendering: 'ok',
    background: {
      phase: 'checking',
      canEnterBrowse: true,
      hasBrowseCopy: false,
      probeStage: 'syncMismatch',
      missingFields: ['account', 'room']
    },
    cart: { known: 12, total: 30, complete: false },
    voice: { code: 'asr_ready' }
  })
  expect(cleaned?.background?.reason).toBeUndefined()
  expect((cleaned as Record<string, unknown>).cookie).toBeUndefined()
  expect((cleaned as Record<string, unknown>).shopName).toBeUndefined()
  expect((cleaned?.background as Record<string, unknown>).rawUrl).toBeUndefined()
  expect((cleaned?.cart as Record<string, unknown>).items).toBeUndefined()
  expect(Array.from(cleaned?.voice.mic ?? '').length).toBeLessThanOrEqual(40)
  expect(cleaned?.recentDiag).toHaveLength(5)
  for (const line of cleaned?.recentDiag ?? []) {
    expect(Array.from(line).length).toBeLessThanOrEqual(120)
    expect(line).not.toMatch(/https?:\/\//i)
    expect(line).not.toContain('?')
  }
  const serialized = JSON.stringify(cleaned)
  expect(serialized).not.toContain(secret)
  expect(serialized).not.toContain('abcdefgh1234567890')
  expect(serialized).not.toContain('DESKTOP-9X8Y7Z6')
  expect(serialized).not.toContain('A1B2C3D4E5')
  expect(serialized).not.toContain('session=leak')
  expect(serialized).not.toContain('爆款小白鞋')
  expect(serialized).not.toContain('room_id=999')
  if (host.length >= 3 && host.toLowerCase() !== 'localhost') {
    expect(serialized).not.toContain(host)
  }

  expect(sanitizeLiveDiagnostics({ ...raw, collectedAt: Number.NaN }, [secret])).toBeUndefined()
  expect(
    sanitizeLiveDiagnostics(
      {
        collectedAt: 1,
        readOnly: false,
        pageRendering: 'bad' as never,
        background: { phase: 'ok', canEnterBrowse: false, hasBrowseCopy: false, probeStage: 'bad stage?x=1' },
        cart: { known: -3, total: Number.NaN },
        voice: { code: 'sk-1234567890abcdef12345' },
        recentDiag: []
      },
      [secret]
    )
  ).toEqual({
    collectedAt: 1,
    readOnly: false,
    pageRendering: 'unknown',
    background: { phase: 'ok', canEnterBrowse: false, hasBrowseCopy: false },
    cart: { known: 0 },
    voice: { code: 'unknown' },
    recentDiag: []
  })

  // 验证 snapshot 与心跳 POST 携带清洗后的 diagnostics，不配置时完全省略（兼容旧后台）
  const meter = usageMeter(dir)
  const config = createFileConfigStore({ dir, allowAuto: true })
  const modelApi = createModelApiStore({ dir, safeStorage: storage, onUsage: meter.add })
  const state = { mode: 'paused', alerts: [] } as unknown as EngineState
  const legacyDevice = createDevice({
    dir, config, modelApi, storage, version: '0.1.130',
    state: () => state, editing: () => false, secrets: () => [secret], usage: meter.read
  })
  expect('diagnostics' in legacyDevice.snapshot()).toBe(false)

  const device = createDevice({
    dir, config, modelApi, storage, version: '0.1.130',
    state: () => state, editing: () => false, secrets: () => [secret], usage: meter.read,
    diagnostics: () => raw
  })
  const { key } = pair(code)
  const challenge = '4'.repeat(32)
  let postedDiag: unknown
  vi.stubGlobal('fetch', vi.fn(async (_url: string, init: RequestInit) => {
    if (init.method === 'GET') {
      return new Response(challenge, { headers: { 'Content-Length': String(challenge.length) } })
    }
    const data = unseal(key, 'report/' + challenge, String(init.body))
    postedDiag = data.data.diagnostics
    const body = seal(key, 'change/' + data.nonce, null)
    return new Response(body, { headers: { 'Content-Length': String(body.length) } })
  }))
  try {
    device.manage(code)
    await vi.waitFor(() => expect(device.manage().online).toBe(true))
    expect(postedDiag).toEqual(cleaned)
  } finally { device.stop() }
})

it('probeRelay 加密直传覆盖成功、未配对/离线、超 PROBE_LIMIT 拦截与回执验签失败', async () => {
  const meter = usageMeter(dir)
  const config = createFileConfigStore({ dir, allowAuto: true })
  const modelApi = createModelApiStore({ dir, safeStorage: storage, onUsage: meter.add })
  const state = { mode: 'paused', alerts: [] } as unknown as EngineState
  const device = createDevice({
    dir, config, modelApi, storage, version: '0.1.130',
    state: () => state, editing: () => false, secrets: () => [], usage: meter.read
  })
  const sampleReport = {
    appVersion: '0.1.130',
    exportedAt: 1797840000000,
    filename: '页面清单-20261221-163000.json',
    payload: { inventory: { format: 2, buttons: [] }, rulesCheck: { page: 'liveConsole' } }
  }

  // 1. 未配对直接返回 offline
  expect(await device.probeRelay(sampleReport)).toEqual({
    status: 'offline',
    message: '未配对或 Mac 管理后台离线'
  })

  const { key } = pair(code)
  const challenge = '5'.repeat(32)
  let mode: 'offline' | 'ok' | 'badNonce' | 'badStatus' = 'offline'
  let probePosts = 0
  vi.stubGlobal('fetch', vi.fn(async (_url: string, init: RequestInit) => {
    if (mode === 'offline') throw new Error('ECONNREFUSED')
    const headers = new Headers(init.headers)
    if (init.method === 'GET') {
      return new Response(challenge, { headers: { 'Content-Length': String(challenge.length) } })
    }
    if (headers.get('X-Page-Probe') === '1') {
      probePosts++
      const payload = unseal(key, 'page-probe/' + challenge, String(init.body))
      expect(payload.filename).toBe(sampleReport.filename)
      expect(payload.appVersion).toBe('0.1.130')
      const receiptCtx = mode === 'badNonce' ? 'page-probe-receipt/wrong-nonce' : 'page-probe-receipt/' + payload.nonce
      const receiptBody = mode === 'badStatus'
        ? { status: 'bogus' }
        : { status: 'saved', file: 'probes/页面清单-20261221-163000.json', message: '已收到脱敏探针' }
      const body = seal(key, receiptCtx, receiptBody)
      return new Response(body, { headers: { 'Content-Length': String(body.length) } })
    }
    const data = unseal(key, 'report/' + challenge, String(init.body))
    const body = seal(key, 'change/' + data.nonce, null)
    return new Response(body, { headers: { 'Content-Length': String(body.length) } })
  }))

  try {
    // 2. 已配对但离线返回 offline
    device.manage(code)
    expect(await device.probeRelay(sampleReport)).toEqual({
      status: 'offline',
      message: '未配对或 Mac 管理后台离线'
    })

    // 3. 切为在线：心跳成功后加密直传成功
    mode = 'ok'
    device.manage('')
    device.manage(code)
    await vi.waitFor(() => expect(device.manage().online).toBe(true))
    expect(await device.probeRelay(sampleReport)).toEqual({
      status: 'saved',
      file: 'probes/页面清单-20261221-163000.json',
      message: '已收到脱敏探针'
    })
    expect(probePosts).toBe(1)

    // 4. 超过 PROBE_LIMIT：明文超限 & 明文未超但加密信封超限均在客户端拦截，不发 POST
    const hugeRes = await device.probeRelay({
      ...sampleReport,
      payload: { blob: 'x'.repeat(PROBE_LIMIT + 1024) }
    })
    expect(hugeRes.status).toBe('failed')
    expect(hugeRes.message).toContain('2 MB')

    const borderlineRes = await device.probeRelay({
      ...sampleReport,
      payload: { blob: 'x'.repeat(Math.floor(PROBE_LIMIT * 0.8)) }
    })
    expect(borderlineRes.status).toBe('failed')
    expect(borderlineRes.message).toContain('2 MB')
    expect(probePosts).toBe(1)

    // 5. 回执验签失败（nonce 不匹配）与非法状态回执
    mode = 'badNonce'
    const badNonceRes = await device.probeRelay(sampleReport)
    expect(badNonceRes.status).toBe('failed')
    expect(badNonceRes.message).toContain('验签')

    mode = 'badStatus'
    const badStatusRes = await device.probeRelay(sampleReport)
    expect(badStatusRes.status).toBe('failed')
    expect(badStatusRes.message).toContain('无效回执')
  } finally { device.stop() }
})
