import { randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { request, type IncomingMessage, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { MEDIA_CHUNK, MEDIA_SYNC_ERRORS, type MediaPeer, type MediaSyncStatus } from '@shared/mediaLibrary'
import type { EngineState } from '@shared/types'
import { mp4 } from '../../../tests/mediaFixtures'
import { createModelApiStore } from '../config/modelApi'
import { createFileConfigStore } from '../config/store'
import { createDevice } from './device'
import { LIMIT, pair, seal, unseal } from './wire'

const chooser = vi.hoisted(() => vi.fn())
vi.mock('node:child_process', async importOriginal => ({ ...await importOriginal<typeof import('node:child_process')>(), execFile: chooser }))
const { createAdmin } = await import('../../../admin/server.mjs' as string)
const ip = '192.168.10.2'
const realFetch = globalThis.fetch
const devices: ReturnType<typeof createDevice>[] = []
let dir: string, admin: ReturnType<typeof createAdmin>, lan: string, port: number
let mediaPosts: number

async function listen(server: Server) {
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  return (server.address() as AddressInfo).port
}
beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'media-wire-'))
  admin = createAdmin(dir, ip, async () => 'failed', { catalog: () => null }, { status: () => ({}) })
  mediaPosts = 0
  admin.lan.prependListener('request', (req: IncomingMessage) => {
    Object.defineProperty(req.socket, 'remoteAddress', { value: '192.168.10.3', configurable: true })
    if (req.headers['x-media-library']) mediaPosts++
  })
  lan = 'http://127.0.0.1:' + await listen(admin.lan)
  port = await listen(admin.ui)
  vi.stubGlobal('fetch', (url: string, init?: RequestInit) => realFetch(lan + new URL(url).pathname, init))
})
afterEach(() => {
  for (const d of devices.splice(0)) d.stop()
  vi.useRealTimers()
  vi.unstubAllGlobals()
  chooser.mockReset()
  for (const s of [admin.lan, admin.ui]) { s.close(); s.closeAllConnections() }
  rmSync(dir, { recursive: true, force: true })
})

function ui(action: string, data = {}, token = admin.token) {
  const body = JSON.stringify({ action, ...data })
  return new Promise<Record<string, any>>((resolve, reject) => {
    request({ port, host: '127.0.0.1', method: 'POST', path: '/api', headers: {
      Host: '127.0.0.1:18640', Origin: 'http://127.0.0.1:18640', Authorization: 'Bearer ' + token, 'Content-Length': Buffer.byteLength(body)
    } }, res => {
      let s = ''
      res.on('data', part => { s += part })
      res.on('end', () => resolve(res.statusCode === 200 ? JSON.parse(s) : { status: res.statusCode }))
    }).on('error', reject).end(body)
  })
}

function client(code: string, status: MediaSyncStatus = { phase: 'checking', files: 1, bytes: 5 }) {
  const win = mkdtempSync(join(dir, 'win'))
  const storage = { isEncryptionAvailable: () => true, encryptString: (s: string) => Buffer.from(s), decryptString: (b: Buffer) => b.toString() }
  const setPeer = vi.fn<(peer: MediaPeer | undefined) => void>()
  const device = createDevice({
    dir: win, storage, config: createFileConfigStore({ dir: win, allowAuto: true }), modelApi: createModelApiStore({ dir: win, safeStorage: storage }),
    version: 'test', secrets: () => [], usage: () => [], editing: () => false,
    state: () => ({ alerts: [], mode: 'running', liveStartedAt: 1 }) as unknown as EngineState,
    media: () => ({ status: () => status, setPeer })
  })
  devices.push(device)
  device.manage(code)
  expect(device.getMediaPeer()).toEqual({ id: pair(code).id })
  return { device, setPeer }
}

it('本机授权后只能通过系统选择文件夹，取消不改目录；两台直播电脑同时接收通知、分页和分块，重试只唤醒指定设备', async () => {
  const folder = join(dir, '素材')
  mkdirSync(folder)
  const content = mp4(Buffer.alloc(MEDIA_CHUNK + 4, 23))
  writeFileSync(join(folder, 'T1-上脚.mp4'), content)
  expect(await ui('chooseMediaFolder', {}, 'wrong')).toEqual({ status: 403 })
  expect(chooser).not.toHaveBeenCalled()
  chooser.mockImplementationOnce((_bin, _args, _opts, cb) => cb(null, folder + '\n'))
  expect(await ui('chooseMediaFolder', { folder: dir })).toMatchObject({ mediaLibrary: { files: 1, state: 'ready' } })
  expect(chooser.mock.calls[0]?.[0]).toBe('/usr/bin/osascript')
  expect(JSON.stringify(chooser.mock.calls[0])).not.toContain(dir)
  chooser.mockImplementationOnce((_bin, _args, _opts, cb) => cb(null, '\n'))
  expect(await ui('chooseMediaFolder')).toEqual({ cancelled: true })
  const a = await ui('pair', { name: 'A' }), b = await ui('pair', { name: 'B' })
  expect(await ui('retryMedia', { id: a.id })).toEqual({ ok: true, queued: true })
  const first = client(a.code, { phase: 'downloading', files: 1, bytes: 4, done: 3, total: 10 })
  const second = client(b.code, { phase: 'error', files: 0, bytes: 0, error: 'EACCES C:\\Secret\\key' })
  await vi.waitFor(() => expect(devices.every(d => d.manage().online)).toBe(true))
  expect(first.setPeer).toHaveBeenCalledTimes(2)
  const list = await ui('list')
  expect(list.mediaLibrary).toMatchObject({ files: 1, bytes: content.length })
  expect(list.devices[0].data.mediaSync).toEqual({ phase: 'downloading', files: 1, bytes: 4, done: 3, total: 10 })
  expect(list.devices[1].data.mediaSync.error).toBe(MEDIA_SYNC_ERRORS.fallback)
  expect(second.device.snapshot().mediaSync).toEqual(list.devices[1].data.mediaSync)
  const ra = first.device.getMediaPeer()!.request!, rb = second.device.getMediaPeer()!.request!
  const signal = AbortSignal.timeout(8000)
  const [na, nb] = await Promise.all([ra({ op: 'watch', cursor: '' }, signal), rb({ op: 'watch', cursor: '' }, signal)])
  if (na.op !== 'notice' || nb.op !== 'notice' || na.head.state !== 'ready') throw Error('缺少素材通知')
  const rev = na.head.rev
  expect(na.head).toEqual(nb.head)
  const page = await ra({ op: 'page', rev, offset: 0 }, signal)
  if (page.op !== 'page') throw Error('缺少清单')
  const sha256 = page.entries[0]!.sha256
  expect(page.entries).toEqual([{ rel: 'T1-上脚.mp4', size: content.length, sha256 }])
  const chunk = { op: 'chunk', sha256, rev } as const
  const [p, q] = await Promise.all([ra({ ...chunk, offset: 0 }, signal), rb({ ...chunk, offset: MEDIA_CHUNK }, signal)])
  if (p.op !== 'chunk' || q.op !== 'chunk') throw Error('缺少分块')
  expect(Buffer.concat([Buffer.from(p.data, 'base64'), Buffer.from(q.data, 'base64')]).equals(content)).toBe(true)
  expect(await ra({ ...chunk, offset: -1 }, signal)).toEqual({ op: 'stale' })
  expect(await ra({ ...chunk, offset: 0, sha256: '0'.repeat(64) }, signal)).toEqual({ op: 'stale' })
  const before = mediaPosts
  const watchA = ra({ op: 'watch', cursor: na.cursor }, signal)
  const watchB = rb({ op: 'watch', cursor: nb.cursor }, signal)
  await vi.waitFor(() => expect(mediaPosts).toBe(before + 2))
  expect(await ui('retryMedia', { id: a.id })).toEqual({ ok: true, queued: false })
  expect(await watchA).toMatchObject({ op: 'notice', cursor: expect.not.stringMatching(na.cursor), head: na.head })
  writeFileSync(join(folder, 'T2.mp4'), mp4('new media'))
  expect(await ui('rescanMedia')).toMatchObject({ mediaLibrary: { files: 2 } })
  expect(await watchB).toMatchObject({ op: 'notice', head: { files: 2 } })
  expect(await rb({ ...chunk, offset: 0 }, signal)).toEqual({ op: 'stale' })
})

it('取消等待后可继续请求；解除配对时拒绝已等待和正在读取的素材', async () => {
  const { code, id } = await ui('pair', { name: 'A' })
  const { device, setPeer } = client(code)
  await vi.waitFor(() => expect(device.manage().online).toBe(true))
  const read = device.getMediaPeer()!.request!
  const ctrl = new AbortController()
  const notice = await read({ op: 'watch', cursor: '' }, ctrl.signal)
  if (notice.op !== 'notice') throw Error('缺少通知')
  const watch = { op: 'watch', cursor: notice.cursor } as const
  const cancelled = expect(read(watch, ctrl.signal)).rejects.toThrow()
  await vi.waitFor(() => expect(mediaPosts).toBe(2))
  ctrl.abort()
  await cancelled
  const signal = AbortSignal.timeout(5000)
  const waiting = expect(read(watch, signal)).rejects.toThrow('连接失败')
  let finish!: () => void
  admin.mediaLibrary.read = () => new Promise(resolve => { finish = () => resolve({ op: 'page', entries: [] }) })
  const reading = expect(read({ op: 'page', offset: 0, rev: '0'.repeat(64) }, signal)).rejects.toThrow('连接失败')
  await vi.waitFor(() => { expect(mediaPosts).toBe(4); expect(finish).toBeDefined() })
  expect(await ui('remove', { id })).toEqual({ ok: true })
  finish()
  await Promise.all([waiting, reading])
  expect((await realFetch(lan + '/' + id)).status).toBe(403)
  expect(await ui('retryMedia', { id })).toEqual({ status: 403 })
  device.manage('')
  expect(setPeer).toHaveBeenLastCalledWith(undefined)
  await expect(read(watch, signal)).rejects.toThrow()
})

it('一次挑战只用一次，拒绝跨配对、错方向、无效 nonce 和超长信封，旧客户端心跳不变', async () => {
  const { id, code } = await ui('pair', { name: 'A' })
  const { key } = pair(code), other = pair((await ui('pair', { name: 'B' })).code)
  const url = lan + '/' + id
  const challenge = () => realFetch(url).then(r => r.text())
  const post = (c: string, body: string, media = true) => realFetch(url, {
    method: 'POST', headers: { 'X-Challenge': c, ...(media ? { 'X-Media-Library': '1' } : {}) }, body
  })
  const nonce = randomUUID(), req = { nonce, op: 'watch', cursor: '' }
  const c = await challenge()
  const body = seal(key, 'media-library/' + c, req)
  const result = await post(c, body)
  expect(unseal(key, 'media-reply/' + nonce, await result.text())).toMatchObject({ op: 'notice', head: { state: 'unset' } })
  expect((await post(c, body)).status).toBe(403)
  for (const bad of [
    (s: string) => seal(other.key, 'media-library/' + s, req), (s: string) => seal(key, 'media-reply/' + s, req),
    (s: string) => seal(key, 'media-library/' + s, { ...req, nonce: 'bad' }), () => 'x'.repeat(8192)
  ]) {
    const s = await challenge()
    expect((await post(s, bad(s))).ok).toBe(false)
  }
  const old = await challenge()
  const res = await post(old, seal(key, 'report/' + old, { nonce, data: { revision: 'old' } }), false)
  expect(unseal(key, 'change/' + nonce, await res.text())).toBeNull()
  const report = async (mediaSync: object) => {
    const c = await challenge()
    const data = { revision: 'new', mediaSync }
    const res = await post(c, seal(key, 'report/' + c, { nonce, data }), false)
    expect(res.ok).toBe(true)
    return (await ui('list')).devices[0].data.mediaSync
  }
  const error = { phase: 'error', files: 1, bytes: 8, error: MEDIA_SYNC_ERRORS.ENOSPC }
  for (const message of Object.values(MEDIA_SYNC_ERRORS)) {
    expect(await report({ ...error, error: message, path: 'secret' })).toEqual({ ...error, error: message })
  }
  expect(await report({ ...error, error: '/Users/private' })).toEqual({ ...error, error: MEDIA_SYNC_ERRORS.fallback })
  expect(await report({ ...error, phase: 'downloading', done: 9, total: 8 })).toBeUndefined()
})

it('旧后台在线时显示不支持；同一配对升级、断网和重连才更新能力，超大回执不能送入同步', async () => {
  const { code, id } = await ui('pair', { name: 'A' })
  const { key } = pair(code)
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  let mode = 'old', beats = 0, media = 0
  vi.stubGlobal('fetch', async (_url: string, init: RequestInit) => {
    if (mode === 'offline') throw Error()
    const c = 'a'.repeat(32)
    let body = c
    if (init.method === 'POST') {
      if (new Headers(init.headers).has('X-Media-Library')) {
        media++
        body = media === 1 ? 'x'.repeat(LIMIT + 1) : seal(key, 'media-reply/' + randomUUID(), { op: 'stale' })
      } else {
        const { nonce } = unseal(key, 'report/' + c, String(init.body))
        beats++
        body = seal(key, 'change/' + nonce, mode === 'old' ? null : { change: null, mediaVersion: 1 })
      }
    }
    return new Response(body, { headers: { 'Content-Length': String(body.length) } })
  })
  const { device, setPeer } = client(code)
  await vi.advanceTimersByTimeAsync(0)
  expect(device.getMediaPeer()).toEqual({ id, unsupported: true })
  await vi.advanceTimersByTimeAsync(5000)
  expect(beats).toBe(2)
  expect(setPeer).toHaveBeenCalledTimes(2)
  mode = 'new'
  await vi.advanceTimersByTimeAsync(5000)
  const read = device.getMediaPeer()!.request!
  await expect(read({ op: 'watch', cursor: '' }, new AbortController().signal)).rejects.toThrow()
  await expect(read({ op: 'watch', cursor: '' }, new AbortController().signal)).rejects.toThrow()
  expect(media).toBe(2)
  mode = 'offline'
  await vi.advanceTimersByTimeAsync(5000)
  expect(device.getMediaPeer()).toEqual({ id })
  mode = 'new'
  await vi.advanceTimersByTimeAsync(5000)
  expect(device.getMediaPeer()?.request).toBeTypeOf('function')
  expect(setPeer).toHaveBeenCalledTimes(5)
  await expect(read({ op: 'watch', cursor: '' }, new AbortController().signal)).rejects.toThrow()
  expect(media).toBe(2)
})
