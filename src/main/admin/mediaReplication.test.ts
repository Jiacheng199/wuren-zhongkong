import { randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
import type { IncomingMessage } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import { MEDIA_CHUNK, type MediaRequest } from '@shared/mediaLibrary'
import type { EngineState } from '@shared/types'
import { mp4 } from '../../../tests/mediaFixtures'
import { createFileConfigStore } from '../config/store'
import { createModelApiStore } from '../config/modelApi'
import type { CachedMedia } from '../media/product/mediaCache'
import { createMediaSync } from '../media/product/mediaSync'
import { defaultProductMediaSettings } from '../media/product/types'
import { createDevice } from './device'

const { createAdmin } = await import('../../../admin/server.mjs' as string)
const mac = '192.168.10.2'
const storage = { isEncryptionAvailable: () => true, encryptString: (s: string) => Buffer.from(s), decryptString: (b: Buffer) => b.toString() }
const eventually = (check: () => void) => vi.waitFor(check, { timeout: 12000, interval: 50 })

it('管理后台同时推送给两台电脑，改名免传，掉盘保留，在播的旧文件等释放后再回收', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'media-pair-'))
  const root = join(dir, '素材')
  mkdirSync(root)
  const devices = ['A', 'B'].map(name => ({ name, secret: randomBytes(32).toString('base64url') }))
  writeFileSync(join(dir, 'devices.json'), JSON.stringify(devices))
  const { lan, mediaLibrary } = createAdmin(dir, mac, async () => 'failed', { catalog: () => null })
  const read = vi.spyOn(mediaLibrary, 'read')
  const chunks = () => read.mock.calls.filter(([q]) => (q as MediaRequest).op === 'chunk').length
  const fetch = globalThis.fetch
  lan.prependListener('request', (req: IncomingMessage) => {
    Object.defineProperty(req.socket, 'remoteAddress', { value: '192.168.10.3', configurable: true })
  })
  await new Promise<void>(ok => lan.listen(0, '127.0.0.1', ok))
  const port = lan.address().port
  vi.stubGlobal('fetch', (url: string, init?: RequestInit) => fetch('http://127.0.0.1:' + port + new URL(url).pathname, init))
  function client(name: string, secret: string) {
    const dirPC = join(dir, name)
    mkdirSync(dirPC)
    let cache: CachedMedia | undefined
    let playing: string | undefined
    const sync = createMediaSync({
      dir: dirPC, getSettings: defaultProductMediaSettings, isLive: () => name === 'A',
      publish: c => { cache = c }, protected: path => playing === path, onChange: () => {}
    })
    const device = createDevice({
      dir: dirPC, version: 'test', storage, config: createFileConfigStore({ dir: dirPC, allowAuto: true }),
      modelApi: createModelApiStore({ dir: dirPC, safeStorage: storage }), media: () => sync,
      editing: () => false, usage: () => [], secrets: () => [], state: () => ({ mode: 'running', alerts: [] }) as unknown as EngineState
    })
    device.manage(mac + '/' + secret)
    return {
      sync, current: () => cache?.entries[0], play: (path?: string) => { playing = path },
      stop() { device.stop(); return sync.stop() }
    }
  }
  const a = client(devices[0]!.name, devices[0]!.secret)
  const b = client(devices[1]!.name, devices[1]!.secret)
  const waitForFiles = async (count: number, rel?: string) => eventually(() => {
    for (const pc of [a, b]) {
      expect(pc.sync.status()).toMatchObject({ phase: 'ready', files: count })
      expect(pc.current()?.rel).toBe(rel)
    }
  })
  try {
    const original = mp4(randomBytes(MEDIA_CHUNK + 7))
    const first = 'X1-上脚.mp4'
    writeFileSync(join(root, first), original)
    await mediaLibrary.select(root)
    await waitForFiles(1, first)
    const pathA = a.current()!.path, pathB = b.current()!.path
    expect(pathA).not.toEqual(pathB)
    expect(readFileSync(pathA).equals(original)).toBe(true)
    expect(readFileSync(pathB).equals(original)).toBe(true)
    expect(chunks()).toBe(4)
    const second = 'X1-细节.mp4'
    renameSync(join(root, first), join(root, second))
    await waitForFiles(1, second)
    expect(chunks()).toBe(4)
    expect(a.current()?.path).toBe(pathA)
    a.play(pathA)
    const replacement = mp4('替换')
    writeFileSync(join(root, second), replacement)
    await eventually(() => {
      for (const pc of [a, b]) expect(readFileSync(pc.current()!.path)).toEqual(replacement)
      expect(existsSync(pathB)).toBe(false)
    })
    expect(readFileSync(pathA).equals(original)).toBe(true)
    a.play()
    a.sync.collect()
    await eventually(() => expect(existsSync(pathA)).toBe(false))

    const offline = root + '-离线'
    renameSync(root, offline)
    mkdirSync(root)
    await mediaLibrary.rescan()
    await eventually(() => {
      for (const pc of [a, b]) {
        expect(pc.sync.status().phase).toBe('error')
        expect(readFileSync(pc.current()!.path)).toEqual(replacement)
      }
    })
    rmSync(root, { recursive: true })
    renameSync(offline, root)
    await mediaLibrary.rescan()
    await waitForFiles(1, second)
    const last = b.current()!.path
    unlinkSync(join(root, second))
    await waitForFiles(0)
    await eventually(() => expect(existsSync(last)).toBe(false))
    expect(chunks()).toBe(6)
  } finally {
    await Promise.all([a.stop(), b.stop()])
    mediaLibrary.close()
    lan.closeAllConnections(); lan.close()
    vi.unstubAllGlobals()
    rmSync(dir, { recursive: true, force: true, maxRetries: 4 })
  }
}, 45000)
