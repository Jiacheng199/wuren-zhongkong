/** 本机临时目录、假页面、静音 WAV 和文字回放。MP4 只查索引，不播放。仅替换系统文件选择框。 */
import { mkdirSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { launchApp, until, type App } from './app'
import { enabled, kit, mockConfig, requireBuild } from './kit'

function silentWav(): Buffer {
  const data = Buffer.alloc(44 + 8000)
  data.write('RIFF')
  data.writeUInt32LE(data.length - 8, 4)
  data.write('WAVEfmt ', 8)
  data.writeUInt32LE(16, 16)
  data.writeUInt16LE(1, 20)
  data.writeUInt16LE(1, 22)
  data.writeUInt32LE(8000, 24)
  data.writeUInt32LE(16000, 28)
  data.writeUInt16LE(2, 32)
  data.writeUInt16LE(16, 34)
  data.write('data', 36)
  data.writeUInt32LE(data.length - 44, 40)
  return data
}

describe.skipIf(!enabled)('货号素材联调', () => {
  let app: App
  const env = { WZK_MEDIA_MUTE: '1', WZK_E2E_MEDIA: '1' }
  const button = (label: string) => app.js('config', `[...document.querySelectorAll('.product-media-panel button')].find(b => b.textContent.trim() === '${label}').click()`)
  const check = (id: string) => app.js('console', `window.wzkMedia.productTest({ productId: '${id}', text: '播一下上脚效果视频' })`)
  afterAll(async () => { await app?.close() })

  it('界面导入本机产品表，选文件夹，顶栏同时保存两种素材设置，命中 SKU 优先', async () => {
    requireBuild()
    app = await launchApp({ config: mockConfig(), env })
    const folder = join(app.dataRoot, '素材')
    const table = join(app.dataRoot, '产品.csv')
    mkdirSync(join(folder, 'A001'), { recursive: true })
    mkdirSync(join(folder, 'S001'))
    for (const code of ['A001', 'S001']) writeFileSync(join(folder, code, '上脚.wav'), silentWav())
    writeFileSync(table, '货号,商品ID,商品标题,SKU货号\nA001,10001,透气百搭小白鞋 女款 2026 春季新款,S001\nB002,10002,法式碎花连衣裙 收腰显瘦,\n')
    await app.run(`h.electron.dialog.showOpenDialog = async (...args) => ({
      canceled: false, filePaths: [args.at(-1).properties.includes('openDirectory') ? arg.folder : arg.table]
    })`, { folder, table })
    await app.js('console', "window.wzk.openWindow('config', 'media')")
    await until('按商品找素材设置出现', () => app.js<boolean>('config', "!!document.querySelector('.product-media-panel .ui-switch')"), 20000)
    await button('导入产品信息表')
    await until('表已加载', () => app.js<boolean>('config', "document.body.innerText.includes('产品信息表：2 款')"))
    expect(await app.js('config', "document.querySelector('.product-media-panel').innerText")).toContain('还没选货号素材文件夹')
    await button('选文件夹')
    await until('文件夹已选', () => app.js<boolean>('config', "document.querySelector('.mc-folder').textContent.includes('素材')"))
    expect(await app.js('config', "document.querySelector('.product-media-panel').innerText")).toContain('点顶栏“保存”后自动扫描')
    await app.js('config', "document.querySelector('.product-media-panel .ui-switch').click()")
    await app.js('config', "[...document.querySelectorAll('input[name=pm-play-mode]')].find(r => r.labels[0].querySelector('b').textContent === '播放窗口').click()")
    await app.js('config', "[...document.querySelectorAll('.ui-row')].find(r => r.querySelector('b')?.textContent === '语音触发').querySelector('input').click()")
    await until('顶栏允许保存', () => app.js<boolean>('config', "!!document.querySelector('.topbar .primary[aria-disabled=false]')"))
    await app.js('config', "document.querySelector('.topbar .primary').click()")
    await until('两份设置都保存，且扫描完成', () => app.js<boolean>('console', "window.wzkMedia.getStatus().then(s => !s.voiceTrigger && s.product.enabled && s.product.scan?.files === 2)"))
    expect(await check('10001')).toMatchObject({ ok: true, styleNo: 'A001', chosen: 'S001/上脚.wav' })
    const display = await app.js('console', "window.wzkMedia.productTest({ productId: '10001', text: '首先给大家看鞋面。' })")
    expect(display).toMatchObject({ ok: true, intent: expect.stringContaining('不会触发') })
    expect(display).not.toHaveProperty('chosen')
    expect(await check('10002')).toMatchObject({ ok: false, styleNo: 'B002' })
    expect(await check('99999')).toMatchObject({ ok: false })
    const moved = join(app.dataRoot, '暂时移走')
    renameSync(folder, moved)
    await button('重新扫描')
    await until('目录无法读取时提示恢复办法，允许重试', () => app.js<boolean>('config', "document.querySelector('.product-media-panel').innerText.includes('恢复访问') && [...document.querySelectorAll('.product-media-panel button:enabled')].some(b => b.textContent === '重新扫描')"))
    renameSync(moved, folder)
    writeFileSync(join(folder, 'A001', '细节.MP4'), '只检查目录索引')
    await button('重新扫描')
    await until('恢复目录后扫到新增视频', () => app.js<boolean>('config', "document.querySelector('.product-media-panel').innerText.includes('3 个文件')"))
    expect(await app.js('console', "window.wzkMedia.productTest({ productId: '10001', text: '播一下细节视频' })")).toMatchObject({ chosen: 'A001/细节.MP4' })
    expect(await kit(app).problems()).toEqual({ blocked: [], mainErrors: [], uiErrors: [] })
  })

  it('重启离线读表，回放口令只播在讲的商品，换到缺素材商品时大屏提示', async () => {
    const { dataRoot } = app
    await app.close({ keepData: true })
    const replay = Array.from({ length: 13 }, (_, i) => '00:' + String(3 + i * 4).padStart(2, '0') + ' 播一下上脚效果视频').join('\n')
    app = await launchApp({ dataRoot, env, replay })
    const k = kit(app)
    await until('重启后索引恢复', () => app.js<boolean>('console', 'window.wzkMedia.getStatus().then(s => !s.voiceTrigger && s.product.enabled && s.product.scan?.files === 3)'))
    expect(await app.js('console', 'window.wzkMedia.productGetSettings()')).toMatchObject({ playMode: 'window' })
    expect(await check('10001')).toMatchObject({ chosen: 'S001/上脚.wav' })
    await app.js('console', 'window.wzkMedia.getSettings().then(s => window.wzkMedia.saveSettings({...s, voiceTrigger: true}))')
    expect(await k.clickFooter('提词屏')).toBe(true)
    await until('提词屏就绪', async () => (await k.prompterText()).includes('已暂停'))
    await k.resume()
    // 隐藏窗口里的假页面没人碰会“睡着”（macOS 上十几秒才反应一次），等的时候每次都读它一下
    const explaining = async (n: number) => (await k.page()).explaining === n && (await k.state()).currentExplain?.cartIndex === n
    if ((await k.page()).explaining !== 1) await k.operatorClicksExplain(1)
    await until('开始讲解 1 号', () => explaining(1), 20000)
    await until('1 号对应的 SKU 音频已完整播放', async () => {
      const result = app.logs().find(l => l['kind'] === 'mediaCue' && l['cartIndex'] === 1 && l['status'] !== 'blocked')
      if (result?.['status'] === 'failed') throw new Error(String(result['detail']) + JSON.stringify(await k.problems()))
      return result?.['status'] === 'succeeded' && String(result['detail']).includes('S001/上脚.wav')
    }, 20000)
    await k.operatorClicksExplain(2)
    await until('开始讲解 2 号', () => explaining(2), 20000)
    await until('主播大屏出现 2 号缺素材提示', async () => /2 号链接.*没有上脚效果的素材/.test(await k.prompterText()), 20000)
    expect(app.logs().some(l => l['kind'] === 'mediaCue' && l['cartIndex'] === 2 && l['status'] === 'succeeded')).toBe(false)
    expect(await k.problems()).toEqual({ blocked: [], mainErrors: [], uiErrors: [] })
  })
})
