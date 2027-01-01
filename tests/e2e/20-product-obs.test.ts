/** 构建产物走本机回环 WebSocket 和模拟 OBS，绝不连接运营的 OBS。 */
import { once } from 'node:events'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { WebSocketServer } from 'ws'
import { expect, it } from 'vitest'
import { FakeObs } from '../../src/main/media/obs/fakeObs'
import { launchApp, until, type App } from './app'
import { enabled, kit, mockConfig, requireBuild } from './kit'

it.skipIf(!enabled)('首次使用默认开启 OBS，货号和新增素材都选 OBS，单条素材可切回播放窗口', async () => {
  requireBuild()
  const app = await launchApp({ config: mockConfig() })
  try {
    expect(await app.js('console', 'window.wzkMedia.getSettings()')).toMatchObject({ obs: { enabled: true, url: 'ws://127.0.0.1:4455' } })
    expect(await app.js('console', 'window.wzkMedia.getStatus()')).toMatchObject({ obs: { message: expect.stringContaining('模拟模式') } })
    expect(await app.js('console', 'window.wzkMedia.productGetSettings()')).toMatchObject({ enabled: false, playMode: 'obs' })
    await app.js('console', "window.wzk.openWindow('config', 'media')")
    await until('素材设置就绪', () => app.js<boolean>('config', "!!document.querySelector('.media-panel')"), 20000)
    await app.js('config', "[...document.querySelectorAll('.media-panel button')].find(b => b.textContent.includes('添加素材')).click()")
    const mode = "document.querySelector('.mc-cues select[title=播放方式]')"
    expect(await app.js('config', `${mode}.value`)).toBe('obs')
    await app.js('config', `const mode = ${mode}; mode.value = 'window'; mode.dispatchEvent(new Event('change', { bubbles: true }))`)
    expect(await app.js('config', "!!document.querySelector('.mc-cues select[title=播什么]')")).toBe(true)
    expect(await kit(app).problems()).toEqual({ blocked: [], mainErrors: [], uiErrors: [] })
  } finally {
    await app.close()
  }
})

it.skipIf(!enabled)('货号素材接入模拟 OBS，语音换源后提词屏有倒计时，接管会切回并还原文件', async () => {
  requireBuild()
  const obs = new FakeObs()
  obs.mediaDuration = 60_000
  const before = { local_file: '/obs/占位.mp4', looping: true, is_local_file: false, speed_percent: 90 }
  obs.inputSettings.set('离开视频', { ...before })
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 })
  let app: App | undefined
  try {
    await once(server, 'listening')
    const addr = server.address()
    if (!addr || typeof addr === 'string') throw new Error('本地测试端口未就绪')
    const url = 'ws://127.0.0.1:' + addr.port
    server.on('connection', (socket) => {
      const peer = obs.factory(url, [])
      peer.on('message', (b) => socket.send(String(b)))
      socket.on('message', (b) => peer.send(b.toString()))
      socket.on('close', () => peer.close())
    })
    const replay = Array.from({ length: 12 }, (_, i) => '00:' + String(4 + i * 4).padStart(2, '0') + ' 展示一下细节视频').join('\n')
    app = await launchApp({ config: mockConfig(), replay, env: { WZK_MEDIA_MUTE: '1' } })
    const k = kit(app)
    const table = join(app.dataRoot, '产品.csv')
    const folder = join(app.dataRoot, '素材')
    mkdirSync(folder)
    const video = join(folder, 'A001-细节.mp4')
    writeFileSync(video, 'fake obs input')
    writeFileSync(table, '货号,商品ID\nA001,10001\n')
    await app.run('h.electron.dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [arg] })', table)
    expect(await app.js('console', 'window.wzkMedia.productImportCatalog()')).toBe(true)
    expect(await app.js('console', `window.wzkMedia.getSettings().then(s => window.wzkMedia.saveSettings({...s, obs: { enabled: true, url: ${JSON.stringify(url)} }}))`)).toMatchObject({ ok: true })
    expect(await app.js('console', `window.wzkMedia.productGetSettings().then(s => window.wzkMedia.productSaveSettings({...s, enabled: true, folder: ${JSON.stringify(folder)}, playMode: 'obs', obs: { scene: '离开画面', mediaInput: '离开视频' }}))`)).toMatchObject({ ok: true })
    const running = app
    await until('模拟 OBS 连上、扫描完成', () => running.js<boolean>('console', "window.wzkMedia.getStatus().then(s => s.obs?.currentScene === '直播' && s.product.scan?.files === 1)"))
    expect(await k.clickFooter('提词屏')).toBe(true)
    await until('提词屏就绪', async () => (await k.prompterText()).includes('已暂停'))
    expect(await k.prompterText()).not.toContain('正在播')
    await k.resume()
    if ((await k.page()).explaining !== 1) await k.operatorClicksExplain(1)
    await until('模拟 OBS 切到正确文件并开始播放', async () => obs.program === '离开画面' && obs.requests.some(r => r.type === 'TriggerMediaInputAction'), 20000)
    expect(obs.inputSettings.get('离开视频')).toMatchObject({ local_file: video, looping: false, is_local_file: true, speed_percent: 90 })
    await until('提词屏显示正在播什么、还剩多久', async () => /正在播[\s\S]*细节[\s\S]*还剩\s*(1:00|0:[0-5]\d)/.test(await k.prompterText()))
    await until('控制台素材条也有还剩多久', async () => /正在播放：[\s\S]*细节[\s\S]*还剩/.test(await running.js<string>('console', 'document.body.innerText')))
    await running.js('navigation', "document.querySelector('[data-nav=feedback]').click()")
    await until('切到反馈，仍可接管', () => running.js('navigation', "!!document.querySelector('[data-nav=feedback][aria-current=page]') && !!document.querySelector('.stop')"))
    expect(obs.program).toBe('离开画面')
    expect(obs.inputSettings.get('离开视频')?.['local_file']).toBe(video)
    await running.js('navigation', "document.querySelector('.stop').click()")
    await until('直播操作已暂停', async () => (await k.state()).mode === 'paused')
    await until('接管后原场景、原文件恢复', async () => obs.program === '直播' && obs.inputSettings.get('离开视频')?.['local_file'] === before['local_file'])
    expect(obs.inputSettings.get('离开视频')).toEqual(before)
    await until('停止后提词屏上那一行没了', async () => !/正在播|还剩/.test(await k.prompterText()))
    expect(await k.problems()).toEqual({ blocked: [], mainErrors: [], uiErrors: [] })
  } finally {
    await app?.close()
    for (const s of server.clients) s.terminate()
    server.close()
  }
})
