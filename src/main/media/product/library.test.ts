import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { MediaPeer, MediaSyncStatus } from '@shared/mediaLibrary'
import { createProductCatalog } from '../../catalog'
import { createEngine } from '../../engine'
import { FakeObs } from '../obs/fakeObs'
import { startMediaServer } from '../server'
import { fakePlayer, settingsWith } from '../testkit'
import { MEDIA_IPC } from '../types'
import { scanProductMedia } from './scan'
import { createProductMediaService, type ProductMediaService } from './service'
import { PRODUCT_SETTINGS_FILE } from './store'
import { defaultProductMediaSettings, type ProductMediaSettings } from './types'
import { createProductVoice } from './voice'

const id = 'a'.repeat(32)
const shop1 = '3800000000000000001'
const shop2 = '3800000000000000002'
const text = '播一下上脚效果视频'
const sha = (data: string) => createHash('sha256').update(data).digest('hex')
let dir: string
let folder: string
let svc: ProductMediaService
let pm: ProductMediaSettings
let productId: string
let files: Record<string, string>
let downloads: string[]

function peer(): MediaPeer {
  return {
    id,
    async request(req, signal) {
      const entries = Object.entries(files).map(([rel, data]) => ({ rel, size: Buffer.byteLength(data), sha256: sha(data) }))
      if (req.op === 'watch') {
        const rev = sha(JSON.stringify(entries))
        if (req.cursor === rev) return new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason)))
        return { op: 'notice', cursor: rev, head: { state: 'ready', rev, files: entries.length, bytes: entries.reduce((sum, e) => sum + e.size, 0) } }
      }
      if (req.op === 'page') return { op: 'page', entries: entries.slice(req.offset) }
      const { rel } = entries.find(e => e.sha256 === req.sha256)!
      downloads.push(rel)
      return { op: 'chunk', data: Buffer.from(files[rel]!).subarray(req.offset).toString('base64') }
    }
  }
}

function open(scan = scanProductMedia) {
  const catalog = createProductCatalog(dir, () => [])
  catalog.applyFeishu({
    rev: '0'.repeat(16), columns: ['抖店商品ID', '公司货号'], rows: [[shop1, 'ABC'], [shop1, 'ABC-BLK'], [shop2, 'ABC-BLK']]
  }, 1)
  return createProductMediaService({
    sync: { dir, isLive: () => false, protected: () => false },
    getSettings: () => pm,
    getCatalog: () => catalog,
    getContext: () => ({ explain: { cartIndex: 3, productId } }),
    scan
  })
}

const phase = (name: MediaSyncStatus['phase']) => vi.waitFor(() => expect(svc.view().sync?.phase).toBe(name))
const chosen = () => svc.test({ text }).chosen
const match = () => createProductVoice({
  getSettings: () => pm, getCueSettings: () => settingsWith([]),
  isPaused: () => false, resolve: svc.resolve, log() {}, onChange() {}
}).match({ text, sentenceId: '1', isFinal: true, at: 0 }, { guarded: false, taken: false })!

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'wzk-library-'))
  folder = join(dir, 'local')
  mkdirSync(folder)
  writeFileSync(join(folder, 'ABC-上脚.mp4'), 'local video')
  pm = { ...defaultProductMediaSettings(), enabled: true, folder }
  files = { 'ABC-BLK/上脚.mp4': 'video' }
  downloads = []
  productId = shop1
  svc = open()
})
afterEach(async () => {
  await svc.stop()
  rmSync(dir, { recursive: true, force: true })
})

it('未配对或尚无缓存时用本地，首次同步后真正的空清单也接管，离线重启不扫描旧目录', async () => {
  svc.start()
  await vi.waitFor(() => expect(chosen()).toBe('ABC-上脚.mp4'))
  svc.setPeer({ id, unsupported: true })
  await phase('unsupported')
  writeFileSync(join(folder, 'ABC-细节.mp4'), 'local detail')
  expect((await svc.rescan()).files).toBe(2)
  svc.setPeer({ id })
  await phase('offline')
  expect(svc.view().usingCache).toBe(false)
  expect(chosen()).toBe('ABC-上脚.mp4')
  svc.setPeer(peer())
  await phase('ready')
  expect(chosen()).toBe('ABC-BLK/上脚.mp4')
  files = {}
  await svc.rescan()
  await phase('ready')
  expect(svc.view()).toMatchObject({ usingCache: true, sync: { files: 0 }, scan: { files: 0 } })
  expect(svc.resolve(undefined)).toMatchObject({ ok: false, reason: 'noMedia' })
  await svc.stop()
  const scan = vi.fn(scanProductMedia)
  svc = open(scan)
  svc.start({ id })
  await phase('offline')
  expect(scan).not.toHaveBeenCalled()
  expect(chosen()).toBeUndefined()
  pm = { ...pm, source: 'local' }
  svc.settingsChanged()
  await vi.waitFor(() => expect(chosen()).toBe('ABC-上脚.mp4'))
  expect(svc.status().phase).toBe('local')
  expect(pm.folder).toBe(folder)
})

it('首次同步前切回兜底的本地目录要重扫一次，同一来源保存其他设置不重扫', async () => {
  const scan = vi.fn(scanProductMedia)
  svc = open(scan)
  svc.start({ id })
  await phase('offline')
  await vi.waitFor(() => expect(chosen()).toBe('ABC-上脚.mp4'))
  writeFileSync(join(folder, 'ABC-上脚.mp4'), 'replacement')
  writeFileSync(join(folder, 'ABC-细节.mp4'), 'detail')
  pm.source = 'local'
  svc.settingsChanged()
  await vi.waitFor(() => expect(svc.view().scan?.files).toBe(2))
  expect(svc.resolveToken(match().cue.source.file!)).toBe(join(folder, 'ABC-上脚.mp4'))
  svc.settingsChanged()
  expect(scan).toHaveBeenCalledTimes(2)
})

it('等待首次后台同步时，查询和语音提示使用同一来源', async () => {
  pm.folder = ''
  svc.start({ id })
  await phase('offline')
  expect(svc.test({ text }).message).toContain('同步')
  expect(svc.resolve(undefined)).toMatchObject({ reason: 'noFolder', detail: expect.stringContaining('同步') })
})

it('后台已清空时，离线重启遇到损坏的清单也不能重新播出本地旧片', async () => {
  files = {}
  svc.start(peer())
  await phase('ready')
  const path = join(svc.index()!.root, 'index.json')
  await svc.stop()
  writeFileSync(path, '{')
  const scan = vi.fn(scanProductMedia)
  svc = open(scan)
  svc.start({ id })
  await vi.waitFor(() => expect(svc.status().phase).not.toBe('checking'))
  expect(scan).not.toHaveBeenCalled()
  expect(svc.view()).toMatchObject({ usingCache: true, sync: { phase: 'error', files: 0 } })
  expect(chosen()).toBeUndefined()
  svc.setPeer(peer())
  await phase('ready')
  expect(chosen()).toBeUndefined()
})

it('离线启动时读不到清单也不能启用旧目录，恢复读取后沿用上次同步', async () => {
  pm.source = 'admin'
  svc.start(peer())
  await phase('ready')
  const path = join(svc.index()!.root, 'index.json')
  await svc.stop()
  renameSync(path, path + '.saved')
  mkdirSync(path)
  const scan = vi.fn(scanProductMedia)
  svc = open(scan)
  svc.start({ id })
  await phase('error')
  expect(scan).not.toHaveBeenCalled()
  expect(chosen()).toBeUndefined()
  rmSync(path, { recursive: true })
  renameSync(path + '.saved', path)
  await svc.rescan()
  await phase('offline')
  expect(chosen()).toBe('ABC-BLK/上脚.mp4')
  expect(scan).not.toHaveBeenCalled()
})

it('无本地目录也按原名匹配两店共用的 SKU、分类和数字顺序，同内容只下载一次，离线仍能给 OBS 本机路径', async () => {
  pm.folder = ''
  files = { 'ABC-BLK/上脚10.MP4': 'same', 'ABC-BLK/上脚2.mp4': 'same', 'ABC-细节.mp3': 'sound' }
  svc.start(peer())
  await phase('ready')
  expect(svc.view().scan).toMatchObject({ files: 3, productsWithMedia: 2 })
  expect(downloads).toHaveLength(2)
  for (productId of [shop1, shop2]) {
    expect(chosen()).toBe('ABC-BLK/上脚2.mp4')
    expect(svc.resolve(pm.types[0])).toMatchObject({ code: 'ABC-BLK', codeKind: 'sku', files: [{ rel: 'ABC-BLK/上脚2.mp4' }, { rel: 'ABC-BLK/上脚10.MP4' }] })
  }
  await svc.stop()
  svc = open()
  svc.start({ id })
  await phase('offline')
  const { cue } = match()
  const path = cue.obs!.localFile!
  expect(dirname(path)).toBe(svc.index()!.root)
  expect(readFileSync(path, 'utf8')).toBe('same')
  expect(svc.resolveToken(cue.source.file!)).toBe(path)
  writeFileSync(path, 'modified')
  expect(svc.resolveToken(cue.source.file!)).toBeNull()
  await svc.rescan()
  await phase('offline')
  expect(chosen()).toBeUndefined()
  productId = shop1
  expect(svc.resolve(pm.types[1])).toMatchObject({ files: [{ kind: 'audio', rel: 'ABC-细节.mp3' }] })
})

it('更新后仅在播文件能继续 Range 读取，停播后收回权限并清理，改名复用的文件不接受旧模型判断', async () => {
  pm.playMode = 'window'
  files = { 'ABC/上脚.mp4': '0123456789', 'ABC/细节.mp4': 'detail' }
  svc.start(peer())
  await phase('ready')
  const pending = match()
  expect(pending.stillCurrent?.()).toBe(true)
  files = { 'ABC/上脚2.mp4': '0123456789', 'ABC/细节.mp4': 'detail' }
  await svc.rescan()
  await phase('ready')
  expect(downloads).toHaveLength(2)
  expect(pending.stillCurrent?.()).toBe(false)
  const token = match().cue.source.file!
  const oldPath = svc.resolveToken(token)!
  const other = [...svc.index()!.byToken.keys()].find(n => n !== token)!
  const server = await startMediaServer(svc.resolveToken)
  try {
    svc.onPlayingFile(token)
    files = { 'ABC/上脚2.mp4': 'replacement' }
    await svc.rescan()
    await phase('ready')
    expect(downloads).toHaveLength(3)
    expect(match().cue.source.file).not.toBe(token)
    expect(svc.resolveToken(other)).toBeNull()
    const response = await fetch(server.urlFor(token), { headers: { Range: 'bytes=3-6' } })
    expect(response.status).toBe(206)
    expect(await response.text()).toBe('3456')
    svc.onPlayingFile(undefined)
    expect((await fetch(server.urlFor(token))).status).toBe(404)
    await vi.waitFor(() => expect(existsSync(oldPath)).toBe(false))
  } finally {
    await server.close()
  }
})

it('切来源和换配对立即撤掉旧索引，保留当前播放，迟到的本地扫描不能覆盖新缓存', async () => {
  let finish!: () => void
  let scanning: AbortSignal | undefined
  const local = await scanProductMedia(folder)
  svc = open((_, options) => new Promise(resolve => {
    scanning = options?.signal
    finish = () => resolve(local)
  }))
  svc.start()
  svc.setPeer(peer())
  await phase('ready')
  expect(scanning?.aborted).toBe(true)
  finish()
  await Promise.resolve()
  expect(chosen()).toBe('ABC-BLK/上脚.mp4')
  const old = match()
  const token = old.cue.source.file!
  const path = svc.resolveToken(token)
  svc.onPlayingFile(token)
  svc.setPeer({ id: 'b'.repeat(32) })
  expect(chosen()).toBeUndefined()
  expect(svc.resolveToken(token)).toBe(path)
  expect(old.stillCurrent?.()).toBe(false)
  await phase('offline')
  svc.setPeer({ id })
  await phase('offline')
  expect(chosen()).toBe('ABC-BLK/上脚.mp4')
  expect(old.stillCurrent?.()).toBe(false)
  pm = { ...pm, source: 'local' }
  svc.settingsChanged()
  expect(chosen()).toBeUndefined()
  expect(svc.resolveToken(token)).toBe(path)
  svc.onPlayingFile(undefined)
  expect(svc.resolveToken(token)).toBeNull()
  finish()
  await vi.waitFor(() => expect(chosen()).toBe('ABC-上脚.mp4'))
})

it('首次下载失败保留本地，成功后失败保留缓存，缓存损坏也不再启用旧文件夹', async () => {
  const failed: MediaPeer = { id, request: async () => { throw new Error('offline') } }
  pm.source = 'admin'
  svc.start(failed)
  await phase('error')
  await vi.waitFor(() => expect(chosen()).toBe('ABC-上脚.mp4'))
  svc.setPeer(peer())
  await phase('ready')
  const token = match().cue.source.file!
  const path = svc.resolveToken(token)!
  svc.setPeer(failed)
  await phase('error')
  expect(svc.resolveToken(token)).toBe(path)
  writeFileSync(path, 'broken')
  await svc.rescan()
  await phase('error')
  expect(svc.view().usingCache).toBe(true)
  expect(chosen()).toBeUndefined()
  expect(svc.resolveToken(token)).toBeNull()
  svc.setPeer(peer())
  await phase('ready')
  expect(chosen()).toBe('ABC-BLK/上脚.mp4')
  expect(readFileSync(match().cue.obs!.localFile!, 'utf8')).toBe('video')
})

it('应用接收配对状态，离线语音切到本机缓存。接管后等 OBS 恢复原来源才清理后台删除的文件', async () => {
  const engine = createEngine()
  const obs = new FakeObs()
  const player = fakePlayer()
  const handlers = new Map<string, () => Promise<unknown>>()
  vi.doMock('electron', () => ({
    app: { isPackaged: false }, safeStorage: { isEncryptionAvailable: () => false },
    ipcMain: { handle: handlers.set.bind(handlers), removeHandler: handlers.delete.bind(handlers) }
  }))
  vi.doMock('../mediaWindows', () => ({ createPlayerWindow: () => ({ ...player, isAdjusting: () => false, destroy() {} }) }))
  vi.doMock('../obs/connection', async original => ({ ...await original<typeof import('../obs/connection')>(), mockPageSocketFactory: obs.factory }))
  const { installMediaCues } = await import('../app')
  pm.obs = { scene: '离开画面', mediaInput: '离开视频' }
  writeFileSync(join(dir, PRODUCT_SETTINGS_FILE), JSON.stringify(pm))
  engine.reportPage({ currentExplain: { productId, cartIndex: 3 } })
  engine.resume()
  const app = installMediaCues({
    userDataDir: dir, engine, openSettings() {}, openPlayerOnStart: false, env: { WZK_MOCK: '1' },
    mediaPeer: peer(), catalog: createProductCatalog(dir, () => [])
  })
  try {
    await vi.waitFor(() => expect(app.sync.status().phase).toBe('ready'))
    app.sync.setPeer({ id })
    await vi.waitFor(() => expect(app.getStatus().product?.sync?.phase).toBe('offline'))
    app.pushAsrResult({ sentenceId: '1', text, isFinal: true, at: Date.now() })
    await vi.waitFor(() => expect(obs.program).toBe('离开画面'))
    const input = () => obs.inputSettings.get('离开视频')!['local_file'] as string
    const path = input()
    expect(readFileSync(path, 'utf8')).toBe('video')
    expect(player.plays).toHaveLength(0)
    obs.hold = true
    engine.takeover('button')
    files = {}
    app.sync.setPeer(peer())
    await vi.waitFor(() => expect(app.sync.status()).toEqual({ phase: 'ready', files: 0, bytes: 0 }))
    await handlers.get(MEDIA_IPC.productRescan)!()
    await vi.waitFor(() => expect(app.sync.status().phase).toBe('ready'))
    expect(readFileSync(path, 'utf8')).toBe('video')
    obs.release()
    await vi.waitFor(() => expect(input()).toBe('/obs/离开.mp4'))
    expect(obs.program).toBe('直播')
    await vi.waitFor(() => expect(existsSync(path)).toBe(false))
  } finally {
    await app.stop()
    vi.doUnmock('electron')
    vi.doUnmock('../mediaWindows')
    vi.doUnmock('../obs/connection')
  }
})
