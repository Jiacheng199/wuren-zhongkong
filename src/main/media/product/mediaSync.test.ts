import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdtemp, readFile, rename, rm, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { MEDIA_CHUNK, MEDIA_PAGE, MEDIA_SYNC_ERRORS, type MediaHead, type MediaPeer, type MediaReply, type MediaRequest } from '@shared/mediaLibrary'
import { defaultProductMediaSettings } from './types'
import { createMediaCache, type CachedMedia } from './mediaCache'
import { createMediaSync } from './mediaSync'

vi.mock('node:fs/promises', async original => {
  const fs = await original<typeof import('node:fs/promises')>()
  return { ...fs, rename: vi.fn(fs.rename) }
})

const id = 'a'.repeat(32)
const sha = (data: string | Buffer) => createHash('sha256').update(data).digest('hex')
let dir: string
let sync: ReturnType<typeof createMediaSync>
let settings = defaultProductMediaSettings()
let current: CachedMedia | undefined
let live = false
let playing: string | undefined
let publications = 0
let phases: string[]

function start() {
  sync = createMediaSync({
    dir, getSettings: () => settings, isLive: () => live, protected: path => path === playing,
    publish: snapshot => { current = snapshot; publications++ },
    onChange: () => phases.push(sync.status().phase)
  })
}

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'media-sync-'))
  settings = defaultProductMediaSettings()
  current = undefined
  publications = 0
  phases = []
  live = false
  playing = undefined
  vi.mocked(rename).mockReset()
  start()
})

afterEach(async () => {
  await sync.stop()
  vi.useRealTimers()
  await rm(dir, { recursive: true, force: true, maxRetries: 3 })
})

const phase = (name: string) => vi.waitFor(() => expect(sync.status().phase).toBe(name), { interval: 5, timeout: 3000 })

/** 模拟后台的长轮询和分块读取，不替换真实缓存。 */
function source(files: Record<string, Buffer>) {
  const entries = Object.entries(files).map(([rel, data]) => ({ rel, size: data.length, sha256: sha(data) }))
  const rev = sha(JSON.stringify(entries))
  const head: MediaHead = { state: 'ready', rev, files: entries.length, bytes: entries.reduce((n, e) => n + e.size, 0) }
  const chunks: number[] = []
  const pages: number[] = []
  let cursor = '1'
  let wake: (() => void) | undefined
  const backend = {
    id, head: head as MediaHead, chunks, pages, rev,
    notify() { cursor += 'x'; wake?.() },
    timeout() { wake?.() },
    async request(req: MediaRequest, signal: AbortSignal): Promise<MediaReply> {
      if (req.op === 'watch') {
        if (req.cursor === cursor) await new Promise<void>((resolve, reject) => {
          const abort = () => reject(signal.reason)
          wake = () => { signal.removeEventListener('abort', abort); resolve() }
          signal.addEventListener('abort', abort, { once: true })
        })
        return { op: 'notice', cursor, head: backend.head }
      }
      if (req.rev !== rev) return { op: 'stale' }
      if (req.op === 'page') {
        pages.push(req.offset)
        return { op: 'page', entries: entries.slice(req.offset, req.offset + MEDIA_PAGE) }
      }
      chunks.push(req.offset)
      const data = files[entries.find(e => e.sha256 === req.sha256)!.rel]!
      return { op: 'chunk', data: data.subarray(req.offset, req.offset + MEDIA_CHUNK).toString('base64') }
    }
  }
  return backend
}

it('分页同步，重启离线可用，重连和重试不重建索引，损坏只补缺失文件', async () => {
  const files = Object.fromEntries(Array.from({ length: MEDIA_PAGE + 1 }, (_, i) => [i + '.mp4', Buffer.from('A')]))
  const mac = source({ ...files, 'B.mp4': Buffer.from('BB') })
  sync.setPeer(mac)
  await phase('ready')
  expect(mac.pages).toEqual([0, MEDIA_PAGE])
  expect(mac.chunks).toEqual([0, 0])
  expect(sync.status()).toMatchObject({ files: MEDIA_PAGE + 2, bytes: MEDIA_PAGE + 3 })
  const path = current!.entries.at(-1)!.path
  await sync.stop()
  current = undefined
  start()
  sync.setPeer({ id })
  await vi.waitFor(() => expect(current?.rev).toBe(mac.rev))
  expect(sync.status().phase).toBe('offline')
  const count = publications
  sync.setPeer(mac)
  await phase('ready')
  sync.retry()
  sync.retry()
  await phase('ready')
  expect(publications).toBe(count)
  expect(mac.pages).toEqual([0, MEDIA_PAGE])
  await unlink(path)
  mac.notify()
  await vi.waitFor(() => expect(current?.entries.at(-1)?.path).not.toBe(path))
  await phase('ready')
  expect(await readFile(current!.entries.at(-1)!.path, 'utf8')).toBe('BB')
  expect(mac.chunks).toEqual([0, 0, 0])
})

it('运行中清单损坏保留可用索引和计数，重连同版本也要修复，校验失败不切换', async () => {
  const mac = source({ '鞋.mp4': Buffer.from('old') })
  sync.setPeer(mac)
  await phase('ready')
  const old = current!
  sync.setPeer({ id })
  await phase('offline')
  await writeFile(join(old.root, 'index.json'), '{')
  sync.retry()
  await phase('error')
  expect(current).toBe(old)
  expect(sync.status()).toEqual({ phase: 'error', error: MEDIA_SYNC_ERRORS.EINVAL, files: 1, bytes: 3 })
  sync.setPeer({ id, request: (req, signal) => req.op === 'chunk'
    ? Promise.resolve({ op: 'chunk', data: Buffer.from('bad').toString('base64') })
    : mac.request(req, signal) })
  await phase('error')
  expect(sync.status()).toMatchObject({ error: MEDIA_SYNC_ERRORS.EBADMSG, files: 1, bytes: 3 })
  expect(current).toBe(old)
  sync.setPeer(mac)
  await phase('ready')
  expect(current?.rev).toBe(mac.rev)
  expect(JSON.parse(await readFile(join(old.root, 'index.json'), 'utf8')).rev).toBe(mac.rev)
  expect(await readFile(current!.entries[0]!.path, 'utf8')).toBe('old')
  expect(mac.chunks).toEqual([0, 0])
})

it('空清单截断后离线重启仍禁止回落本地，后台重连可恢复空清单', async () => {
  const mac = source({})
  sync.setPeer(mac)
  await phase('ready')
  const root = current!.root
  await sync.stop()
  await writeFile(join(root, 'index.json'), '')
  current = undefined
  start()
  sync.setPeer({ id })
  await phase('error')
  expect(current).toMatchObject({ root, rev: '', entries: [] })
  expect(sync.status()).toEqual({ phase: 'error', error: MEDIA_SYNC_ERRORS.EINVAL, files: 0, bytes: 0 })
  sync.setPeer(mac)
  await phase('ready')
  expect(current).toEqual({ root, rev: mac.rev, entries: [] })
})

it('目录离线、空清单摘要不符、旧后台都保留旧版，只接受校验过的清空', async () => {
  const mac = source({ '鞋.mp4': Buffer.from('old') })
  sync.setPeer(mac)
  await phase('ready')
  const old = current
  mac.head = { state: 'unavailable' }
  mac.notify()
  await phase('error')
  expect(sync.status()).toMatchObject({ error: MEDIA_SYNC_ERRORS.source })
  mac.head = { state: 'ready', files: 0, bytes: 0, rev: '0'.repeat(64) }
  mac.notify()
  await vi.waitFor(() => expect(sync.status()).toMatchObject({ error: MEDIA_SYNC_ERRORS.EINVAL }))
  sync.setPeer({ id, unsupported: true })
  await phase('unsupported')
  expect(current).toBe(old)
  const empty = source({})
  sync.setPeer(empty)
  await phase('ready')
  expect(empty.pages).toEqual([0])
  expect(current?.entries).toEqual([])
})

it.each(['offline', 'ready'])('清单刚落盘时断线，同一配对先发布已提交的清单再回收旧片 %s', async phaseAfter => {
  const mac = source({ 'A.mp4': Buffer.from('old'), 'B.mp4': Buffer.from('playing') })
  sync.setPeer(mac)
  await phase('ready')
  const old = current!.entries[0]!.path
  playing = current!.entries[1]!.path
  const cleared = source({})
  const fs = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises')
  vi.mocked(rename).mockClear().mockImplementationOnce(async (from, to) => {
    await fs.rename(from, to)
    sync.setPeer({ id })
    sync.collect()
    if (phaseAfter === 'ready') {
      sync.setPeer(mac)
      sync.setPeer({ id })
      sync.setPeer(cleared)
    }
  })
  sync.setPeer(cleared)
  await phase(phaseAfter)
  await vi.waitFor(() => expect(existsSync(old)).toBe(false))
  expect(current).toEqual(await createMediaCache({ dir, peerId: id, protected: () => false }).load())
  expect(sync.status()).toMatchObject({ phase: phaseAfter, files: 0, bytes: 0 })
  expect(vi.mocked(rename)).toHaveBeenCalledTimes(1)
  expect(await readFile(playing, 'utf8')).toBe('playing')
  const retired = playing
  playing = undefined
  sync.collect()
  await vi.waitFor(() => expect(existsSync(retired)).toBe(false))
})

it.each(['local', 'offline'])('清单刚落盘时切本地或换配对，旧缓存不会重新发布 %s', async phaseAfter => {
  sync.setPeer(source({ 'A.mp4': Buffer.from('old') }))
  await phase('ready')
  const fs = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises')
  vi.mocked(rename).mockImplementationOnce(async (from, to) => {
    await fs.rename(from, to)
    if (phaseAfter === 'local') {
      settings.source = 'local'
      sync.settingsChanged()
    } else sync.setPeer({ id: 'b'.repeat(32) })
  })
  sync.setPeer(source({}))
  await phase(phaseAfter)
  await sync.stop()
  expect(current).toBeUndefined()
  expect(publications).toBe(2)
})

it('切换配对或本地来源同步撤掉旧索引，迟到的请求不能重新发布', async () => {
  const mac = source({ '鞋.mp4': Buffer.from('old') })
  sync.setPeer(mac)
  await phase('ready')
  let pending: AbortSignal | undefined
  let resolve!: (reply: MediaReply) => void
  sync.setPeer({ id, request: (_, signal) => new Promise(r => { pending = signal; resolve = r }) })
  await vi.waitFor(() => expect(pending).toBeDefined())
  sync.setPeer({ id: 'b'.repeat(32) })
  expect(current).toBeUndefined()
  expect(pending!.aborted).toBe(true)
  resolve({ op: 'notice', head: mac.head, cursor: 'late' })
  await phase('offline')
  expect(current).toBeUndefined()
  sync.setPeer(mac)
  await phase('ready')
  settings.source = 'local'
  sync.settingsChanged()
  expect(current).toBeUndefined()
  expect(sync.status().phase).toBe('local')
  sync.setPeer(undefined)
  settings.source = 'admin'
  sync.settingsChanged()
  expect(sync.status().phase).toBe('unpaired')
})

it('分块断线后重启从磁盘断点继续，错误信息不带路径，手动重试唤醒退避', async () => {
  const data = Buffer.alloc(MEDIA_CHUNK + 9, 7)
  const mac = source({ '鞋.mp4': data })
  let fail = true
  const peer: MediaPeer = { id, request: (req, signal) => {
    if (req.op === 'chunk' && req.offset && fail) throw Object.assign(new Error('/private/secret'), { code: 'ENOSPC' })
    return mac.request(req, signal)
  } }
  sync.setPeer(peer)
  await phase('error')
  expect(sync.status()).toEqual({ phase: 'error', files: 0, bytes: 0, error: MEDIA_SYNC_ERRORS.ENOSPC })
  await sync.stop()
  start()
  sync.setPeer(peer)
  await phase('error')
  fail = false
  sync.retry()
  sync.retry()
  await phase('ready')
  expect(mac.chunks).toEqual([0, MEDIA_CHUNK])
  expect(await readFile(current!.entries[0]!.path)).toEqual(data)
})

it('直播每块按两次 base64 开销限速，直播结束后立即全速', async () => {
  vi.useFakeTimers()
  live = true
  const mac = source({ '鞋.mp4': Buffer.alloc(MEDIA_CHUNK * 3) })
  const times: number[] = []
  const started = Date.now()
  sync.setPeer({ id, request: (req, signal) => {
    if (req.op === 'chunk') {
      times.push(Date.now())
      if (times.length === 1) settings.liveLimitMBps = 0.5
      if (times.length === 2) live = false
    }
    return mac.request(req, signal)
  } })
  await phase('ready')
  expect(times).toHaveLength(3)
  expect(times[0]! - started).toBeGreaterThanOrEqual(166)
  expect(times[1]! - times[0]!).toBeGreaterThanOrEqual(666)
  expect(times[2]! - times[1]!).toBeLessThan(100)
})

it('传输中版本过期会自动重取清单，不发布旧版或误报坏文件', async () => {
  const old = source({ 'A.mp4': Buffer.from('old') })
  const newer = source({ 'B.mp4': Buffer.from('new') })
  let mac = old
  sync.setPeer({ id, request: async (req, signal) => {
    if (req.op === 'chunk' && mac === old) {
      mac = newer
      return { op: 'stale' }
    }
    return mac.request(req, signal)
  } })
  await phase('ready')
  expect(current?.rev).toBe(newer.rev)
  expect(publications).toBe(1)
  expect(phases).not.toContain('error')
})

it('游标不变时到期核对本地元数据并修复，正常轮询不重拉清单', async () => {
  vi.useFakeTimers()
  const mac = source({ 'A.mp4': Buffer.from('new') })
  sync.setPeer(mac)
  await phase('ready')
  await unlink(current!.entries[0]!.path)
  await vi.advanceTimersByTimeAsync(20_000)
  mac.timeout()
  await vi.advanceTimersByTimeAsync(20_000)
  expect(mac.pages).toEqual([0])
  await vi.advanceTimersByTimeAsync(5 * 60_000)
  mac.timeout()
  await vi.waitFor(() => expect(mac.chunks).toEqual([0, 0]))
  await phase('ready')
  expect(await readFile(current!.entries[0]!.path, 'utf8')).toBe('new')
})

it('被篡改的清单、字节总数与超大分块都不能挤掉在用缓存', async () => {
  const old = source({ 'A.mp4': Buffer.from('old') })
  sync.setPeer(old)
  await phase('ready')
  const mac = source({ 'B.mp4': Buffer.from('new') })
  sync.setPeer({ id, request: async (req, signal) => {
    const reply = await mac.request(req, signal)
    if (reply.op === 'page') reply.entries[0] = { ...reply.entries[0]!, rel: 'C.mp4' }
    return reply
  } })
  await phase('error')
  if (mac.head.state !== 'ready') throw new Error()
  mac.head.bytes++
  sync.setPeer(mac)
  await phase('error')
  expect(mac.chunks).toEqual([])
  mac.head.bytes--
  sync.setPeer({ id, request: async (req, signal) => req.op === 'chunk'
    ? { op: 'chunk', data: Buffer.alloc(MEDIA_CHUNK + 1).toString('base64') }
    : mac.request(req, signal) })
  await phase('error')
  expect(current?.rev).toBe(old.rev)
  expect(sync.status()).toMatchObject({ files: 1, bytes: 3 })
})

it('异常的即时应答不会忙轮询，断连时终止重试计时器', async () => {
  vi.useFakeTimers()
  let requests = 0
  sync.setPeer({ id, request: async () => {
    requests++
    return { op: 'notice', cursor: 'same', head: { state: 'unset' } }
  } })
  await phase('waiting')
  await vi.advanceTimersByTimeAsync(5000)
  expect(requests).toBeLessThanOrEqual(7)
  sync.setPeer({ id })
  await phase('offline')
  const prev = requests
  await vi.advanceTimersByTimeAsync(60_000)
  expect(requests).toBe(prev)
})

it('离线时后台要求重试，恢复连接后即使版本相同也要检查缺片', async () => {
  const mac = source({ 'A.mp4': Buffer.from('new') })
  sync.setPeer(mac)
  await phase('ready')
  sync.setPeer({ id })
  await phase('offline')
  await unlink(current!.entries[0]!.path)
  mac.notify()
  sync.setPeer(mac)
  await phase('ready')
  expect(mac.chunks).toEqual([0, 0])
})

it('下载中连续点击重试不重启传输，离线取消当前块并保留已写入的块', async () => {
  const mac = source({ 'A.mp4': Buffer.alloc(MEDIA_CHUNK + 1) })
  let pending: AbortSignal | undefined
  sync.setPeer({ id, request: (req, signal) => {
    if (req.op !== 'chunk' || !req.offset) return mac.request(req, signal)
    pending = signal
    return new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }))
  } })
  await vi.waitFor(() => expect(pending).toBeDefined())
  expect(sync.status()).toMatchObject({ phase: 'downloading', total: MEDIA_CHUNK + 1 })
  sync.retry()
  sync.retry()
  expect(pending!.aborted).toBe(false)
  sync.setPeer({ id })
  expect(pending!.aborted).toBe(true)
  await phase('offline')
  expect(current).toBeUndefined()
  sync.setPeer(mac)
  await phase('ready')
  expect(mac.chunks).toEqual([0, MEDIA_CHUNK])
})
