/** 真实配对、换片和本地缓存。管理后台与模拟 OBS 都只监听本机随机端口。 */
import { randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import type { IncomingMessage } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join, sep } from 'node:path'
import { WebSocketServer } from 'ws'
import { expect, it } from 'vitest'
import type { MediaSyncStatus } from '@shared/mediaLibrary'
import { FakeObs } from '../../src/main/media/obs/fakeObs'
import { mp4 } from '../mediaFixtures'
import { launchApp, until, type App } from './app'
import { cycleScript, enabled, kit, mockConfig, requireBuild } from './kit'

it.skipIf(!enabled)('两店共用 SKU，后台换片不打断 OBS，接管后离线重启能播新片并切回本地目录', async () => {
  requireBuild()
  const { createAdmin } = await import('../../admin/server.mjs' as string)
  const dir = mkdtempSync(join(tmpdir(), 'wzk-e2e-media-'))
  const mac = '192.168.10.2'
  const secret = randomBytes(32).toString('base64url')
  writeFileSync(join(dir, 'devices.json'), JSON.stringify([{ name: '联调', secret }]))
  const a = '1800000000000010001', b = '1800000000000010002'
  const table = { rev: '1'.repeat(16), columns: ['抖店商品ID', '公司货号'], rows: [[a, 'A001'], [a, 'S001'], [b, 'B001'], [b, 'S001']] }
  const products = { table: () => table, status: () => ({ syncedAt: Date.now() }) }
  const { lan, mediaLibrary } = createAdmin(dir, mac, async () => 'failed', { catalog: () => null }, products)
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 })
  const obs = new FakeObs()
  obs.mediaDuration = 60_000
  const input = () => String(obs.inputSettings.get('离开视频')?.['local_file'])
  const before = input()
  let app!: App
  try {
    await once(server, 'listening')
    const url = 'ws://127.0.0.1:' + (server.address() as AddressInfo).port
    server.on('connection', (socket) => {
      const peer = obs.factory(url, [])
      peer.on('message', (b) => socket.send(String(b)))
      socket.on('message', (b) => peer.send(b.toString()))
      socket.on('close', () => peer.close())
    })
    // 配对码只认局域网地址。在两端模拟地址，禁止其他请求离开测试环境。
    lan.prependListener('request', (req: IncomingMessage) => {
      Object.defineProperty(req.socket, 'remoteAddress', { value: '192.168.10.3', configurable: true })
    })
    await new Promise<void>(resolve => lan.listen(0, '127.0.0.1', resolve))
    const redirect = join(dir, 'fetch.cjs')
    writeFileSync(redirect, `const real = globalThis.fetch
globalThis.fetch = (url, init) => String(url).startsWith('http://${mac}:18641/') ? real('http://127.0.0.1:${lan.address().port}' + new URL(url).pathname, init) : Promise.reject(new Error('联调里不往外连'))`)
    const env = { NODE_OPTIONS: `--require "${redirect.replaceAll('\\', '/')}"`, WZK_MEDIA_MUTE: '1' }
    const replay = cycleScript(['展示一下细节视频'], 4)
    app = await launchApp({ config: mockConfig({ products: [] }), env, replay })
    const local = join(app.dataRoot, '原素材')
    mkdirSync(local)
    writeFileSync(join(local, 'S001-本地细节.mp4'), mp4('local'))
    const folder = join(dir, '素材')
    mkdirSync(join(folder, 'S001'), { recursive: true })
    const video = join(folder, 'S001', '细节.mp4')
    const fallback = mp4('fallback'), initial = mp4('first'), replacement = mp4('replacement')
    writeFileSync(join(folder, 'A001-细节.mp4'), fallback)
    writeFileSync(video, initial)
    const sync = (phase: 'ready' | 'offline', content: Buffer) => until(`缓存 ${content.length} 字节的视频，同步状态为 ${phase}`, async () => {
      const status = await app.js<MediaSyncStatus | undefined>('console', 'window.wzkMedia.getStatus().then(s => s.product.sync)')
      expect(status).toMatchObject({ phase, files: 2, bytes: fallback.length + content.length })
      return true
    }, 20_000)
    const localReady = () => until('原目录可用', () => app.js<boolean>('console', `window.wzkMedia.productTest({ productId: '${a}', text: '展示一下细节视频' }).then(r => r.chosen === 'S001-本地细节.mp4')`))
    async function play(index: number, id: string) {
      const k = kit(app)
      await until('模拟 OBS 已连接', () => app.js<boolean>('console', "window.wzkMedia.getStatus().then(s => s.obs?.currentScene === '直播')"))
      await app.js('page', `__mock.state.cart[${index - 1}].id = '${id}'; __mock.explain(${index})`)
      const start = obs.requests.length
      await k.resume()
      await until(`讲解 ${index} 号时语音换源`, async () => (await k.state()).currentExplain?.productId === id &&
        obs.program === '离开画面' && obs.requests.slice(start).some(r => r.type === 'TriggerMediaInputAction'), 20_000)
      const path = input()
      expect(path.startsWith(realpathSync(app.userData) + sep)).toBe(true)
      return path
    }
    async function takeover() {
      await kit(app).takeover()
      await until('接管后恢复直播场景和原文件', async () => obs.program === '直播' && input() === before)
      expect(await kit(app).problems()).toEqual({ blocked: [], mainErrors: [], uiErrors: [] })
    }

    expect(await app.js('console', `window.wzkMedia.getSettings().then(s => window.wzkMedia.saveSettings({...s, obs: { enabled: true, url: '${url}' }}))`)).toMatchObject({ ok: true })
    expect(await app.js('console', `window.wzkMedia.productGetSettings().then(s => window.wzkMedia.productSaveSettings({...s, enabled: true, folder: ${JSON.stringify(local)}, playMode: 'obs', obs: { scene: '离开画面', mediaInput: '离开视频' }}))`)).toMatchObject({ ok: true })
    await app.js('console', `window.wzk.adminPair('${mac}/${secret}')`)
    await localReady()
    await mediaLibrary.select(folder)
    await sync('ready', initial)
    const first = await play(1, a)
    expect(readFileSync(first)).toEqual(initial)
    writeFileSync(video, replacement)
    await sync('ready', replacement)
    expect(obs.program).toBe('离开画面')
    expect(input()).toBe(first)
    expect(readFileSync(first)).toEqual(initial)
    await takeover()

    lan.closeAllConnections()
    await new Promise<void>(resolve => lan.close(resolve))
    const { dataRoot } = app
    await app.close({ keepData: true })
    app = await launchApp({ dataRoot, env, replay })
    await sync('offline', replacement)
    const next = await play(2, b)
    expect(next).not.toBe(first)
    expect(readFileSync(next)).toEqual(replacement)
    await takeover()
    expect(await app.js('console', "window.wzkMedia.productGetSettings().then(s => window.wzkMedia.productSaveSettings({...s, source: 'local'}))")).toMatchObject({ ok: true, settings: { folder: local } })
    await localReady()
  } finally {
    await app?.close()
    lan.closeAllConnections()
    if (lan.listening) lan.close()
    for (const socket of server.clients) socket.terminate()
    server.close()
    rmSync(dir, { recursive: true, force: true, maxRetries: 4 })
  }
})
