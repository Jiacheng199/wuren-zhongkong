/**
 * 链路 43：百应改版后只换规则就恢复；规则写错自动退回（RD-0028）。
 *
 * 规则走正式的热更新流程：scripts/lan-publish.mjs 签名落盘 → 局域网升级服务 → 软件下载、验签、换上。
 * 密钥现场生成，目录是临时的，服务只开在 127.0.0.1。WZK_HOTFIX_MOCK=1 让假页面也用热更规则（只在假页面模式里有用）。
 */
import { generateKeyPairSync } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import type { Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { HotfixActionResult, HotfixStatus } from '@shared/hotfix'
import { createUpdateServer } from '../../admin/updateServer.mjs'
import { publishLanHotfix } from '../../scripts/lan-publish.mjs'
import { BAIYING_RULES, MOCK_RULES } from '../../src/preload/page/defaultRules'
import { launchApp, until, type App } from './app'
import { enabled, kit, mockConfig, requireBuild } from './kit'

/** 认得“本场商品”“开播中”的规则 */
const REWORDED = JSON.parse(JSON.stringify(MOCK_RULES.rules).replace('直播商品', '本场商品').replace('直播中', '开播中')) as Record<string, unknown>
/** 格式没问题、商品按钮的选择器写错了的规则 */
const BROKEN = { ...MOCK_RULES.rules, cart: { ...(MOCK_RULES.rules['cart'] as object), anchor: { text: { equals: ['讲解', '取消讲解'] }, selector: '.no-such-button' } } }

describe.skipIf(!enabled)('联调：改版后换规则恢复、规则写错自动退回', { timeout: 150_000 }, () => {
  let work: string
  let server: Server
  let env: Record<string, string>
  const config = mockConfig({ levels: { F1: 'hint', F2: 'confirm', F3: 'hint' } })

  beforeAll(async () => {
    requireBuild()
    work = mkdtempSync(join(tmpdir(), 'wzk-e2e-rules-'))
    const { publicKey, privateKey } = generateKeyPairSync('ed25519')
    writeFileSync(join(work, 'key.pem'), privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(), { mode: 0o600 })
    server = createUpdateServer({ dir: join(work, 'updates') }).server
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
    env = {
      WZK_HOTFIX_MOCK: '1',
      WZK_HOTFIX_URL: `http://127.0.0.1:${(server.address() as AddressInfo).port}/`,
      WZK_HOTFIX_PUBLIC_KEY: publicKey.export({ type: 'spki', format: 'pem' }).toString()
    }
  })
  afterAll(async () => {
    await new Promise<void>((r) => (server ? server.close(() => r()) : r()))
    if (work) rmSync(work, { recursive: true, force: true })
  })

  const publish = (version: string, rules: Record<string, unknown>): void => {
    writeFileSync(join(work, 'rules.json'), JSON.stringify({ version, urlPatterns: BAIYING_RULES.urlPatterns, rules }))
    // 开发版在热更新里按 0.1.0 算
    publishLanHotfix('rules', { version, rulesFile: join(work, 'rules.json'), minAppVersion: '0.1.0', maxAppVersion: '0.1.0', updatesDir: join(work, 'updates'), privateKeyPath: join(work, 'key.pem') })
  }

  function open(app: App) {
    const k = kit(app)
    return {
      ...k,
      rules: async () => (await app.js<HotfixStatus>('console', 'window.wzk.getHotfixStatus()')).rules,
      check: () => app.js<HotfixActionResult>('console', 'window.wzk.checkHotfix()'),
      cart: async () => (await k.state()).cart?.length ?? 0,
      /** 点顶部的“后台运行”：打开浏览副本、藏起原页，等到两页核对完 */
      async runInBackground(): Promise<void> {
        await app.run(`
          const home = h.home = h.need('page')
          const host = h.electron.BaseWindow.getAllWindows().find(w => w.contentView.children.some(v => v.webContents === home))
          host.setOpacity(0); host.setIgnoreMouseEvents(true); host.showInactive()
          h.bar = h.electron.webContents.getAllWebContents().find(w => w.getURL().includes('/webTabs/index.html'))
          h.copyInputs = []
          home.on('wzk-browse-page', wc => {
            if (!wc) return
            h.copy = wc
            const send = wc.sendInputEvent.bind(wc)
            wc.sendInputEvent = e => { h.copyInputs.push(e.type); send(e) }
          })`)
        await until('“后台运行”可以点', () => app.run('return h.bar.executeJavaScript("!document.querySelector(\'#browse\').hidden", true)'))
        await app.run('return h.bar.executeJavaScript("document.querySelector(\'#browse\').click()", true)')
        await until('浏览副本和原页核对完', () => app.run('return h.bar.executeJavaScript("document.querySelector(\'#browse\').dataset.status === \'ready\'", true)'), 15_000)
      },
      /** 讲 n 号，等到页面回读成功；只在原页上点一下，浏览副本没有输入 */
      async explain(n: number): Promise<void> {
        expect(await app.js('console', `window.wzk.explainNow(${n})`)).toMatchObject({ ok: true })
        const done = await k.waitRecent(`讲解 ${n} 号`, (r) => r.kind === 'explain' && r.cartIndex === n && r.status !== 'executing')
        expect(done, JSON.stringify((await k.state()).alerts)).toMatchObject({ status: 'succeeded' })
        expect(await app.run('return h.home.executeJavaScript("[__mock.state.explaining, __mock.state.clicks]")')).toEqual([n, 1])
        expect(await app.run('return h.copyInputs')).toEqual([])
      }
    }
  }

  it('页面改字后内置规则读不到 → 换上新规则 → 读到商品、浏览副本也认、讲解点成功；直播中再发的下播后自动换上', async () => {
    const app = await launchApp({ config, env })
    try {
      const k = open(app)
      await k.switchPage('?fault=reworded&static=1&sync=1')
      await until('告警：找不到购物车列表', async () => (await k.state()).alerts.some((a) => a.code === 'elementMissing' && a.message.includes('购物车列表')), 20_000)
      expect((await k.state()).liveStartedAt).toBeUndefined()

      publish('r1', REWORDED)
      expect(await k.check()).toMatchObject({ ok: true })
      expect(await k.rules()).toMatchObject({ activeSource: 'hotfix', activeVersion: 'r1' })
      await until('读到直播状态和 12 个商品', async () => (await k.state()).liveStartedAt !== undefined && (await k.cart()) === 12)
      expect((await k.state()).alerts.some((a) => a.code === 'elementMissing')).toBe(false)

      await k.resume()
      await k.runInBackground()
      await k.explain(3)

      // 直播中只下载，不替换
      publish('r2', REWORDED)
      await k.check()
      expect(await k.rules()).toMatchObject({ activeVersion: 'r1', stagedVersion: 'r2' })
      // 关掉浏览副本，后面的换页都换在原页上
      await app.run('await h.bar.executeJavaScript("document.querySelector(\'.tab button:last-child\').click()", true)')
      await until('浏览副本关了', () => app.run('return h.copy.isDestroyed()'))
      // 下播：不用再检查更新、不用重开软件
      await k.switchPage('?variant=real&static=1', { waitRead: false })
      await until('下播后自动换上', async () => (await k.rules()).activeVersion === 'r2')
      expect((await k.state()).liveStartedAt).toBeUndefined()
      expect(app.logs().filter((l) => String(l['summary']).includes('下播后自动换百应规则：规则热更新 r2 已生效'))).toHaveLength(1)
      await k.switchPage('?fault=reworded&static=1')
      await until('再开播照样读得到', async () => (await k.state()).liveStartedAt !== undefined && (await k.cart()) === 12)
      expect(await k.problems()).toEqual({ blocked: [], mainErrors: [], uiErrors: [] })
    } finally {
      await app.close()
    }
  })

  it('选择器写错的规则：重开后直接带着它开播，也会自动退回内置规则、告警，不再自动装，讲解照常', async () => {
    let app = await launchApp({ config, env })
    try {
      // 没开播时换上：这时本来就没有讲解按钮，看不出好坏
      const before = open(app)
      await before.switchPage('?variant=real&static=1', { waitRead: false })
      await until('没开播', async () => (await before.state()).liveStartedAt === undefined)
      publish('bad', BROKEN)
      await before.check()
      expect(await before.rules()).toMatchObject({ activeSource: 'hotfix', activeVersion: 'bad' })
      await app.close({ keepData: true })

      app = await launchApp({ config, env, dataRoot: app.dataRoot })
      const k = open(app)
      expect(await k.rules()).toMatchObject({ activeSource: 'hotfix', activeVersion: 'bad' })
      await k.switchPage('?static=1&sync=1')
      const startedAt = Date.now()
      expect(await k.cart()).toBe(0)
      await until('退回内置规则', async () => (await k.rules()).activeSource === 'builtin', 40_000)
      expect(Date.now() - startedAt).toBeGreaterThan(10_000)
      await until('读到 12 个商品', async () => (await k.cart()) === 12)
      const state = await k.state()
      expect(state.liveStartedAt).toBeDefined()
      expect(state.alerts.map((a) => a.message)).toContainEqual(expect.stringMatching(/百应规则热更新 bad 读不到商品列表，.*已自动退回内置规则/))

      expect((await k.check()).message).toContain('不再自动装')
      expect((await k.rules()).stagedVersion).toBeUndefined()
      await k.resume()
      await k.runInBackground()
      await k.explain(3)
      expect(await k.problems()).toEqual({ blocked: [], mainErrors: [], uiErrors: [] })
    } finally {
      await app.close()
    }
  })
})
