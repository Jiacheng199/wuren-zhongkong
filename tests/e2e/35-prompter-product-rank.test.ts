/**
 * 链路 35：直播大屏商品近 5 分钟点击排行、点击率、转化率纯只读采集与主播提词屏扩展（RD-0068）。
 *
 * 真实 Electron 联调验证：
 * 1. 未打开直播大屏时，提词屏显示“未连接直播大屏”提示（不误导主播）；
 * 2. 通过 console 的 `window.wzk.openLiveScreen()` 一键打开假大屏（mock/zhongkong/screen.html），
 *    校验大屏页面不暴露 window.wzk / require / process（纯只读沙箱 preload）；
 * 3. 大屏商品表实时采集并推送到独立提词屏窗口：
 *    - 优先匹配本场商品表短名，按近 5 分钟点击降序展示 Top 5；
 *    - 优先显示「点击-成交转化率」与「曝光-点击转化率」，并识别「点高转化低 / 正在起量」高亮；
 * 4. 大屏取消勾选「曝光-点击转化率」与「点击-成交转化率」时：
 *    - 转化率自动回退显示「曝光-成交转化率」并注明口径，点击率显示 —，且出现大屏「配置列表」缺列提示；
 * 5. 切回原中控台标签让大屏藏在后台后，大屏数据变动仍能持续同步到提词屏；
 * 6. 大屏弹出“检测到您长时间未操作”保护遮罩时，提词屏明确标注遮挡、绝不自动点击大屏；
 * 7. 开播配置关闭 `prompterProductRank.enabled` 后，提词屏整块隐藏。
 */
import { describe, expect, it } from 'vitest'
import { launchApp, until } from './app'
import { enabled, kit, mockConfig, requireBuild } from './kit'

describe.skipIf(!enabled)('联调：直播大屏近5分钟商品榜只读采集与提词屏扩展（RD-0068）', { timeout: 90_000 }, () => {
  it('全链路验证只读大屏采集、短名对齐、转化率回退、后台同步、保护框遮挡与配置开关', async () => {
    requireBuild()
    const config = mockConfig({
      products: [
        { id: 'p1', cartIndex: 1, title: '[WHYT] 牛反绒加绒系带男士休闲鞋', shortName: '加绒系带鞋', aliases: [] },
        { id: 'p3', cartIndex: 3, title: '[WHYT] 牛反绒复古简约套脚男士切尔西短靴', shortName: '切尔西短靴', aliases: [] },
        { id: 'p5', cartIndex: 5, title: '[WHYT] 胎甩牛皮拼接牛反绒加绒男士德训鞋', shortName: '胎甩德训鞋', aliases: [] },
        { id: 'p7', cartIndex: 7, title: '[WHYT] 高丝光牛反绒复古中帮德训鞋', shortName: '高丝光德训', aliases: [] },
        { id: 'p9', cartIndex: 9, title: '[WHYT] 头层牛皮经典乐福皮鞋', shortName: '经典乐福鞋', aliases: [] }
      ]
    })
    const app = await launchApp({ config, replay: '01:59 欢迎大家' })
    try {
      const k = kit(app)

      // 1. 打开提词屏窗口，未开大屏时处于 disconnected 状态
      await app.js('console', "window.wzk.openWindow('prompter')")
      await until('提词屏窗口打开并渲染未连接状态', async () => {
        return app.run<boolean>(`
          const pw = h.electron.webContents.getAllWebContents().find(w => w.getURL().includes('/prompter/index.html'))
          if (!pw) return false
          return pw.executeJavaScript(\`(() => {
            const el = document.querySelector('[data-testid="prompter-product-rank"]')
            return !!el && el.getAttribute('data-status') === 'disconnected'
          })()\`, true)
        `)
      }, 15_000)

      // 2. 从控制台一键打开直播大屏标签
      const openRes = await app.js<{ ok: boolean }>('console', 'window.wzk.openLiveScreen()')
      expect(openRes.ok).toBe(true)

      await until('大屏标签加载完成且保持沙箱零全局污染', async () => {
        const check = await app.run<{ ready: boolean; globals?: string[] }>(`
          const sw = h.electron.webContents.getAllWebContents().find(w => w.getURL().includes('/zhongkong/screen.html'))
          if (!sw || sw.isLoading()) return { ready: false }
          const globals = await sw.executeJavaScript('[typeof window.wzk, typeof require, typeof process]', true)
          return { ready: true, globals }
        `)
        if (!check.ready) return false
        expect(check.globals).toEqual(['undefined', 'undefined', 'undefined'])
        return true
      }, 15_000)

      // RD-0073：重复调用 openLiveScreen 必须直接复用同一个大屏标签，不开第二个标签
      const openAgain = await app.js<{ ok: boolean }>('console', 'window.wzk.openLiveScreen()')
      expect(openAgain.ok).toBe(true)
      expect(
        await app.run<number>(
          "return h.electron.webContents.getAllWebContents().filter(w => w.getURL().includes('/zhongkong/screen.html')).length"
        )
      ).toBe(1)

      // 挂载只读保护：记录对大屏发出的鼠标点击次数（必须始终为 0）
      await app.run(`
        const sw = h.electron.webContents.getAllWebContents().find(w => w.getURL().includes('/zhongkong/screen.html'))
        h.screenClicks = 0
        const send = sw.sendInputEvent.bind(sw)
        sw.sendInputEvent = e => { if (e.type === 'mouseDown' || e.type === 'mouseUp') h.screenClicks++; send(e) }
      `)

      // 3. 写入完整 3 指标列数据，验证 Top 5 排序、短名、点击转化优先与信号高亮
      await app.run(`
        const sw = h.electron.webContents.getAllWebContents().find(w => w.getURL().includes('/zhongkong/screen.html'))
        await sw.executeJavaScript(\`window.__mockScreen.setRows([
          { cartIndex: 5, title: '胎甩牛皮拼接德训鞋', explainCount: 3, explaining: true, stock: 85, clicks5m: 26, clickRatePct: 14.8, clickConvertRatePct: 1.25, exposureConvertRatePct: 0.32, gmvYuan: 1138, recommendTags: ['推荐引流', '推荐留存'] },
          { cartIndex: 3, title: '切尔西短靴', explainCount: 2, stock: 65, clicks5m: 18, clickRatePct: 11.2, clickConvertRatePct: 5.8, exposureConvertRatePct: 1.36, gmvYuan: 1886, recommendTags: ['推荐转化'] },
          { cartIndex: 7, title: '高丝光德训', explainCount: 1, stock: 220, clicks5m: 11, clickRatePct: 9.5, clickConvertRatePct: 3.1, exposureConvertRatePct: 0.92, gmvYuan: 1677 },
          { cartIndex: 1, title: '加绒系带鞋', explainCount: 1, stock: 188, clicks5m: 6, clickRatePct: 6.4, clickConvertRatePct: 2.9, exposureConvertRatePct: 0.41, gmvYuan: 499 },
          { cartIndex: 9, title: '经典乐福鞋', explainCount: 1, stock: 140, clicks5m: 4, clickRatePct: 5.1, clickConvertRatePct: 4.2, exposureConvertRatePct: 0.88, gmvYuan: 899 },
          { cartIndex: 12, title: '第六名不在Top5内', explainCount: 0, stock: 99, clicks5m: 1, clickRatePct: 2.0, clickConvertRatePct: 1.0, exposureConvertRatePct: 0.1, gmvYuan: 0 }
        ]); true\`, true)
      `)

      await until('提词屏渲染 Top 5、短名对齐、点击转化口径与双信号高亮', async () => {
        const view = await app.run<{
          status: string | null
          text: string
          rows: Array<{ idx: string | null; signal: string | null; text: string }>
        } | null>(`
          const pw = h.electron.webContents.getAllWebContents().find(w => w.getURL().includes('/prompter/index.html'))
          if (!pw) return null
          return pw.executeJavaScript(\`(() => {
            const box = document.querySelector('[data-testid="prompter-product-rank"]')
            if (!box) return null
            const rows = [...box.querySelectorAll('[data-testid="prompter-rank-row"]')].map(r => ({
              idx: r.getAttribute('data-cart-index'),
              signal: r.getAttribute('data-signal'),
              text: (r.textContent || '').replace(/\\s+/g, ' ').trim()
            }))
            return { status: box.getAttribute('data-status'), text: (box.textContent || '').replace(/\\s+/g, ' ').trim(), rows }
          })()\`, true)
        `)
        if (!view || view.status !== 'ready' || view.rows.length !== 5) return false
        return (
          view.rows[0]?.idx === '5' &&
          view.rows[0].signal === 'highClickLowConvert' &&
          view.rows[0].text.includes('胎甩德训鞋') &&
          view.rows[0].text.includes('14.8%') &&
          view.rows[0].text.includes('1.25%') &&
          view.rows[1]?.idx === '3' &&
          view.rows[1].signal === 'surging' &&
          view.rows[1].text.includes('切尔西短靴') &&
          view.rows[1].text.includes('5.80%') &&
          view.text.includes('点击转化')
        )
      }, 15_000)

      // 4. 大屏取消勾选「曝光-点击转化率」和「点击-成交转化率」→ 自动回退「曝光-成交转化率」并提示去配置列表勾选
      await app.run(`
        const sw = h.electron.webContents.getAllWebContents().find(w => w.getURL().includes('/zhongkong/screen.html'))
        await sw.executeJavaScript('window.__mockScreen.setColumns({ hasClicks5m: true, hasClickRate: false, hasClickConvertRate: false, hasExposureConvertRate: true }); true', true)
      `)

      await until('提词屏自动回退曝光转化口径并显示缺列提示', async () => {
        const res = await app.run<{ text: string; hint: string } | null>(`
          const pw = h.electron.webContents.getAllWebContents().find(w => w.getURL().includes('/prompter/index.html'))
          if (!pw) return null
          return pw.executeJavaScript(\`(() => {
            const box = document.querySelector('[data-testid="prompter-product-rank"]')
            const hint = document.querySelector('[data-testid="prompter-rank-hint"]')
            if (!box) return null
            return { text: box.textContent || '', hint: hint ? (hint.textContent || '') : '' }
          })()\`, true)
        `)
        return !!res && res.text.includes('曝光转化') && res.text.includes('0.32%') && res.hint.includes('配置列表')
      }, 15_000)

      // 5. 切回原直播中控台标签（让大屏藏在后台），大屏商品点击更新后提词屏仍实时刷新
      await app.run(`
        const bar = h.electron.webContents.getAllWebContents().find(w => w.getURL().includes('/webTabs/index.html'))
        await bar.executeJavaScript("document.querySelector('#home').click()", true)
      `)
      await app.run(`
        const sw = h.electron.webContents.getAllWebContents().find(w => w.getURL().includes('/zhongkong/screen.html'))
        await sw.executeJavaScript(\`window.__mockScreen.setRows([
          { cartIndex: 3, title: '切尔西短靴', explainCount: 3, stock: 60, clicks5m: 39, clickRatePct: 16.0, clickConvertRatePct: 6.2, exposureConvertRatePct: 1.85, gmvYuan: 2500 },
          { cartIndex: 5, title: '胎甩德训鞋', explainCount: 3, stock: 84, clicks5m: 20, clickRatePct: 12.0, clickConvertRatePct: 1.5, exposureConvertRatePct: 0.40, gmvYuan: 1200 }
        ]); true\`, true)
      `)
      await until('大屏在后台隐藏态时提词屏仍同步到最新第 1 名（3 号 39 次）', async () => {
        const first = await app.run<{ idx: string | null; text: string } | null>(`
          const pw = h.electron.webContents.getAllWebContents().find(w => w.getURL().includes('/prompter/index.html'))
          if (!pw) return null
          return pw.executeJavaScript(\`(() => {
            const row = document.querySelector('[data-testid="prompter-rank-row"]')
            return row ? { idx: row.getAttribute('data-cart-index'), text: row.textContent || '' } : null
          })()\`, true)
        `)
        return !!first && first.idx === '3' && first.text.includes('39')
      }, 15_000)

      // 5.5 RD-0073：即使存在另一个空表大屏标签（模拟“数据”页空快照），主进程仲裁器也绝不把有效商品榜覆盖清空
      await app.run(`
        const home = h.need('page')
        const sw = h.electron.webContents.getAllWebContents().find(w => w.getURL().includes('/zhongkong/screen.html'))
        home.ipc.emit('tabs:link', { senderFrame: home.mainFrame }, sw.getURL().split('?')[0] + '?empty=1')
      `)
      await until('第二个空大屏标签加载完毕并清空其表格', async () => {
        return app.run<boolean>(`
          const second = h.electron.webContents.getAllWebContents().find(w => w.getURL().includes('/zhongkong/screen.html?empty=1'))
          if (!second || second.isLoading()) return false
          await second.executeJavaScript('window.__mockScreen.setRows([]); true', true)
          return true
        `)
      }, 15_000)
      await app.run('await h.wait(3000)')
      const survived = await app.run<{ status: string | null; idx: string | null }>(`
        const pw = h.electron.webContents.getAllWebContents().find(w => w.getURL().includes('/prompter/index.html'))
        return pw.executeJavaScript(\`(() => {
          const box = document.querySelector('[data-testid="prompter-product-rank"]')
          const row = document.querySelector('[data-testid="prompter-rank-row"]')
          return { status: box?.getAttribute('data-status') ?? null, idx: row?.getAttribute('data-cart-index') ?? null }
        })()\`, true)
      `)
      expect(survived).toEqual({ status: 'ready', idx: '3' })
      // 关闭第二个辅助空大屏标签，恢复单大屏继续验证遮挡态
      await app.run(`
        const second = h.electron.webContents.getAllWebContents().find(w => w.getURL().includes('/zhongkong/screen.html?empty=1'))
        if (second && !second.isDestroyed()) second.close()
      `)

      // 6. 大屏弹出“检测到您长时间未操作”保护框：提词屏明确标注遮挡，软件绝不点击大屏
      await app.run(`
        const sw = h.electron.webContents.getAllWebContents().find(w => w.getURL().includes('/zhongkong/screen.html'))
        await sw.executeJavaScript('window.__mockScreen.setBlocked(true); true', true)
      `)
      await until('提词屏收到大屏遮挡状态并明确提醒', async () => {
        const status = await app.run<string | null>(`
          const pw = h.electron.webContents.getAllWebContents().find(w => w.getURL().includes('/prompter/index.html'))
          if (!pw) return null
          return pw.executeJavaScript("document.querySelector('[data-testid=prompter-product-rank]')?.getAttribute('data-status') ?? null", true)
        `)
        return status === 'blocked'
      }, 15_000)
      expect(await app.run<number>('return h.screenClicks')).toBe(0)

      // 7. 在配置中关闭提词屏商品榜后，提词屏卡片彻底隐藏
      await app.js(
        'console',
        `window.wzk.getConfig().then(c => window.wzk.setConfig({ ...c, prompterProductRank: { enabled: false, topN: 5, highlightSignals: true } }))`
      )
      await until('关闭配置开关后提词屏隐藏商品榜卡片', async () => {
        const hidden = await app.run<boolean>(`
          const pw = h.electron.webContents.getAllWebContents().find(w => w.getURL().includes('/prompter/index.html'))
          if (!pw) return false
          return pw.executeJavaScript("!document.querySelector('[data-testid=prompter-product-rank]')", true)
        `)
        return hidden
      }, 10_000)

      expect(await k.problems()).toEqual({ blocked: [], mainErrors: [], uiErrors: [] })
    } finally {
      await app.close()
    }
  })
})
