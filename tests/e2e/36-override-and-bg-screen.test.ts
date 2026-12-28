/**
 * 链路 36：RD-0081（接管中讲解状态变化不退出接管、软件可覆盖手动操作）与 RD-0082（进入中控台自动后台进大屏、前置 UI 动态修改采集内容）。
 *
 * 真实 Electron 全链路联调验证：
 * 1. RD-0081：默认 overrideManualWhileRunning=true 下：
 *    - 运营在百应页面手动点击切换讲解商品，审计日志正常记录 manual，但引擎保持 running（不退出接管）；
 *    - 随后 10 秒内收到口令/软件操作，不被 10 秒人工优先拦截也不降级为确认卡，直接覆盖运营手动切换；
 *    - 后台讲解页就绪时，前台手动切号既不暂停也不阻塞后续软件切品；
 *    - 运营主动点“一键接管”取消接管后，立即暂停并拦下后续口令（安全红线不变）。
 * 2. RD-0082：默认 autoConnect=true 下：
 *    - 进入百应中控台后，无需点击任何按钮，主进程自动在后台打开大屏数据页（不抢占百应前台焦点、不切换可见标签）；
 *    - 后台大屏 100% 纯只读零点击、零全局污染，自动采集大盘实时概况与商品榜并同步到控制台和提词屏；
 *    - 通过控制台前置 UI「采集设置」抽屉动态修改收集内容（开关成交额、大盘概况、排序口径、榜单条数），提词屏与主进程状态实时响应；
 *    - 点击「查看大屏 / 收至后台」前后台一键平滑切换，收至后台后数据变更仍持续同步；
 *    - 用户手动关闭大屏标签后，停留在同一中控台页内不再反复强开大屏；
 *    - 关掉商品榜再点“重新开启商品榜”，大屏自己重新连上（RD-0089 之后曾经要再点一次“打开直播大屏”）。
 */
import { describe, expect, it } from 'vitest'
import { DEFAULT_PROMPTER_PRODUCT_RANK, type ProductMetricsState } from '@shared/productMetrics'
import { launchApp, until } from './app'
import { cycleScript, enabled, kit, mockConfig, requireBuild } from './kit'

describe.skipIf(!enabled)('联调：RD-0081 接管覆盖手动操作与 RD-0082 自动后台大屏及前置采集设置', { timeout: 120_000 }, () => {
  it('RD-0081：默认开启覆盖时，手动切讲解不退出接管、10 秒内口令直接覆盖，仅显式一键接管暂停', async () => {
    requireBuild()
    const base = mockConfig({
      levels: { F1: 'hint', F2: 'confirm', F3: 'hint' },
      voiceDirectExplain: { enabled: true },
      keepExplain: { enabled: true, intervalSec: 12 },
      limits: { ...mockConfig().limits, explainDedupeSec: 0, confirmExpireSec: 5 }
    })
    // 显式不传 overrideManualWhileRunning，验证真实默认值（true）
    delete base.overrideManualWhileRunning
    const app = await launchApp({
      config: base,
      replay: cycleScript(['讲解8号链接'], 4)
    })
    try {
      const k = kit(app)
      await k.switchPage('?pair=1&static=1')
      await k.resume()

      // 1. 先等一次语音自动讲解 8 号成功
      const firstVoice = await k.waitRecent(
        '首次语音讲解 8 号成功',
        (r) => r.kind === 'explain' && r.cartIndex === 8 && r.status === 'succeeded',
        25_000
      )
      expect(firstVoice.level).toBe('auto')
      expect((await k.page()).explaining).toBe(8)
      expect((await k.state()).mode).toBe('running')

      // 2. 运营在百应页面手动点击切换 4 号讲解
      const manualBefore = app.logs().filter((l) => (l['reason'] as { type?: string } | undefined)?.type === 'manual').length
      await k.operatorClicksExplain(4)
      await until('页面切到 4 号', async () => (await k.page()).explaining === 4)
      const manualAt = await until('审计日志记录手动操作', async () => {
        const manualLogs = app.logs().filter((l) => (l['reason'] as { type?: string } | undefined)?.type === 'manual')
        return manualLogs.length > manualBefore ? (manualLogs.at(-1)?.['at'] as number) : undefined
      })

      // 核心断言 A：手动切讲解后仍保持运行中（绝对不退出接管）
      expect((await k.state()).mode).toBe('running')

      // 核心断言 B：10 秒内下一句语音口令（讲解 8 号）不被拦截也不降级为确认卡，直接覆盖回 8 号
      const overrideAction = await until(
        '10 秒内语音口令直接覆盖回 8 号',
        async () => {
          const s = await k.state()
          return s.recent.find(
            (r) => r.kind === 'explain' && r.cartIndex === 8 && r.createdAt > manualAt && r.status === 'succeeded'
          )
        },
        20_000
      )
      expect(overrideAction.level).toBe('auto')
      expect(overrideAction.createdAt - manualAt).toBeLessThan(10_000)
      await until('假页面被软件覆盖回 8 号', async () => (await k.page()).explaining === 8)
      expect((await k.state()).mode).toBe('running')

      // 确认在这段手动操作之后，没有因为“运营刚手动操作过”产生拦截或降级待确认
      const postManual = (await k.state()).recent.filter((r) => r.kind === 'explain' && r.createdAt > manualAt)
      expect(postManual.some((r) => (r.detail ?? '').includes('运营刚手动'))).toBe(false)

      // 核心断言 C：运营主动点“一键接管”取消接管后，立即暂停且不再执行后续口令
      await k.takeover()
      await until('显式一键接管立即暂停', async () => (await k.state()).mode === 'paused')
      const pausedState = await k.state()
      expect(pausedState.pausedBy).toBe('button')
      const pausedAt = pausedState.pausedAt ?? Date.now()
      const blockedAfterTakeover = await until(
        '取消接管后的口令记为已暂停未执行',
        async () =>
          (await k.state()).recent.find(
            (r) => r.kind === 'explain' && r.cartIndex === 8 && r.createdAt > pausedAt && r.status === 'blocked'
          ),
        15_000
      )
      expect(blockedAfterTakeover.detail).toBe('已暂停，未执行')
      expect(await k.problems()).toEqual({ blocked: [], mainErrors: [], uiErrors: [] })
    } finally {
      await app.close()
    }
  })

  it('RD-0082：进入中控台自动后台打开大屏并采大盘概况与商品榜，前置 UI 实时改收集内容与前后台切换', async () => {
    requireBuild()
    const config = mockConfig({
      // 显式启用默认 autoConnect: true（与真实安装版默认值一致）
      prompterProductRank: {
        ...DEFAULT_PROMPTER_PRODUCT_RANK,
        autoConnect: true
      }
    })
    const app = await launchApp({ config, replay: '01:59 欢迎大家' })
    try {
      const k = kit(app)

      // 1. 无需手动点击任何按钮，进入中控台后自动后台打开 screen.html，且百应原页保持前台可见
      await until('自动在后台打开大屏标签且保持零全局污染', async () => {
        const check = await app.run<{ ready: boolean; globals?: string[]; homeVisible?: boolean; screenVisible?: boolean }>(`
          const home = h.need('page')
          const host = h.electron.BaseWindow.getAllWindows().find(w => w.contentView.children.some(v => v.webContents === home))
          const sw = h.electron.webContents.getAllWebContents().find(w => w.getURL().includes('/zhongkong/screen.html'))
          if (!host || !sw || sw.isLoading()) return { ready: false }
          const homeView = host.contentView.children.find(v => v.webContents === home)
          const screenView = host.contentView.children.find(v => v.webContents === sw)
          const globals = await sw.executeJavaScript('[typeof window.wzk, typeof require, typeof process]', true)
          return {
            ready: true,
            globals,
            homeVisible: homeView?.getVisible() === true,
            screenVisible: screenView?.getVisible() === true
          }
        `)
        if (!check.ready) return false
        expect(check.globals).toEqual(['undefined', 'undefined', 'undefined'])
        expect(check.homeVisible).toBe(true)
        expect(check.screenVisible).toBe(false)
        return true
      }, 20_000)

      // 挂载只读保护：记录对大屏发出的鼠标点击次数（必须始终为 0）
      await app.run(`
        const sw = h.electron.webContents.getAllWebContents().find(w => w.getURL().includes('/zhongkong/screen.html'))
        h.screenClicks = 0
        const send = sw.sendInputEvent.bind(sw)
        sw.sendInputEvent = e => { if (e.type === 'mouseDown' || e.type === 'mouseUp') h.screenClicks++; send(e) }
      `)

      // 2. 自动后台采集大盘概况 + 商品榜（默认按近 5 分点击降序 Top 5，3 号 48 次排第一）
      const metrics = await until(
        '主进程收到后台大屏的大盘概况与 Top 5 排行',
        async () => {
          const pm = await app.js<ProductMetricsState>('console', 'window.wzk.getProductMetrics()')
          if (!pm.connected || pm.background !== true || pm.ranking.length !== 5 || !pm.overview) return undefined
          return pm
        },
        15_000
      )
      expect(metrics.overview).toMatchObject({ onlineCount: 1284, productClicks: 3716, orderCount: 206 })
      expect(metrics.ranking[0]?.cartIndex).toBe(3)
      expect(metrics.ranking[0]?.clicks5m).toBe(48)

      // 控制台前置状态条显示「后台采集中」和大盘实时概况
      await until('控制台状态条显示后台状态与大盘概况', async () => {
        const text = await app.js<string>(
          'console',
          `document.querySelector('[data-testid="console-live-screen-bar"]')?.textContent || ''`
        )
        return text.includes('后台采集中') && text.includes('在线 1,284') && text.includes('成交 206 单')
      }, 15_000)

      // 3. 打开提词屏，确认大盘概况条与默认 3 列渲染
      await app.js('console', "window.wzk.openWindow('prompter')")
      await until('提词屏渲染大盘概况条与 5 行商品榜', async () => {
        return app.run<boolean>(`
          const pw = h.electron.webContents.getAllWebContents().find(w => w.getURL().includes('/prompter/index.html'))
          if (!pw) return false
          return pw.executeJavaScript(\`(() => {
            const box = document.querySelector('[data-testid="prompter-product-rank"]')
            const ov = document.querySelector('[data-testid="prompter-rank-overview"]')
            const rows = document.querySelectorAll('[data-testid="prompter-rank-row"]')
            return box?.getAttribute('data-status') === 'ready' && !!ov && (ov.textContent || '').includes('1,284') && rows.length === 5
          })()\`, true)
        `)
      }, 15_000)

      // 4. 在控制台前置 UI 打开「采集设置」抽屉，动态切换收集内容（开启成交额、按成交额排序、Top 3、关闭大盘概况）
      expect(await k.clickConsole('[data-testid="console-screen-settings-toggle"]')).toBe(true)
      await until('采集设置抽屉展开', () =>
        app.js<boolean>('console', `!!document.querySelector('[data-testid="console-screen-settings-panel"]')`)
      )
      expect(await k.clickConsole('[data-testid="console-screen-field-gmv"]')).toBe(true)
      expect(await k.clickConsole('[data-testid="console-screen-sort-gmv"]')).toBe(true)
      expect(await k.clickConsole('[data-testid="console-screen-topn-3"]')).toBe(true)

      await until('主进程与提词屏即时响应成交额列、按成交额排序与 Top 3', async () => {
        const pm = await app.js<ProductMetricsState>('console', 'window.wzk.getProductMetrics()')
        if (pm.sortBy !== 'gmv' || pm.collectFields?.gmv !== true || pm.ranking.length !== 3) return false
        return app.run<boolean>(`
          const pw = h.electron.webContents.getAllWebContents().find(w => w.getURL().includes('/prompter/index.html'))
          if (!pw) return false
          return pw.executeJavaScript(\`(() => {
            const box = document.querySelector('[data-testid="prompter-product-rank"]')
            const gmvCol = document.querySelector('[data-testid="prompter-rank-col-gmv"]')
            const rows = [...document.querySelectorAll('[data-testid="prompter-rank-row"]')]
            return box?.getAttribute('data-sort-by') === 'gmv' && !!gmvCol && rows.length === 3 && rows[0]?.getAttribute('data-cart-index') === '3'
          })()\`, true)
        `)
      }, 15_000)

      // 关闭「大盘概况」字段 → 控制台与提词屏概况条同步消失
      expect(await k.clickConsole('[data-testid="console-screen-field-overview"]')).toBe(true)
      await until('关闭大盘概况后控制台与提词屏同步隐藏概况条', async () => {
        const consoleHasOv = await app.js<boolean>(
          'console',
          `!!document.querySelector('[data-testid="console-live-screen-overview"]')`
        )
        if (consoleHasOv) return false
        return app.run<boolean>(`
          const pw = h.electron.webContents.getAllWebContents().find(w => w.getURL().includes('/prompter/index.html'))
          if (!pw) return false
          return pw.executeJavaScript("!document.querySelector('[data-testid=prompter-rank-overview]')", true)
        `)
      }, 15_000)

      // 5. 前后台一键切换：点「查看大屏」切到前台，再点「收至后台」切回百应并继续后台采集
      expect(await k.clickConsole('[data-testid="console-open-live-screen"]')).toBe(true)
      await until('点查看大屏后切到前台且主按钮变为收至后台', async () => {
        const pm = await app.js<ProductMetricsState>('console', 'window.wzk.getProductMetrics()')
        const hasHideBtn = await app.js<boolean>('console', `!!document.querySelector('[data-testid="console-screen-hide-bg"]')`)
        return pm.background === false && hasHideBtn
      }, 15_000)

      expect(await k.clickConsole('[data-testid="console-screen-hide-bg"]')).toBe(true)
      await until('点收至后台后恢复后台采集且原百应页重新可见', async () => {
        const pm = await app.js<ProductMetricsState>('console', 'window.wzk.getProductMetrics()')
        const homeVisible = await app.run<boolean>(`
          const home = h.need('page')
          const host = h.electron.BaseWindow.getAllWindows().find(w => w.contentView.children.some(v => v.webContents === home))
          return host?.contentView.children.find(v => v.webContents === home)?.getVisible() === true
        `)
        return pm.background === true && homeVisible
      }, 15_000)

      // 后台隐藏态更新大屏成交额（让 5 号 GMV 跃居第一）→ 提词屏实时同步
      await app.run(`
        const sw = h.electron.webContents.getAllWebContents().find(w => w.getURL().includes('/zhongkong/screen.html'))
        await sw.executeJavaScript(\`window.__mockScreen.setRows([
          { cartIndex: 5, title: '真皮通勤托特包', stock: 46, clicks5m: 39, clickRatePct: 12.6, clickConvertRatePct: 3.2, exposureConvertRatePct: 0.4, gmvYuan: 88880 },
          { cartIndex: 3, title: '经典款百搭小白鞋', stock: 94, clicks5m: 48, clickRatePct: 14.2, clickConvertRatePct: 4.18, exposureConvertRatePct: 0.59, gmvYuan: 31280 }
        ]); true\`, true)
      `)
      await until('收至后台后按成交额排序实时更新第一名为 5 号', async () => {
        const pm = await app.js<ProductMetricsState>('console', 'window.wzk.getProductMetrics()')
        return pm.ranking[0]?.cartIndex === 5 && pm.ranking[0]?.gmvYuan === 88880
      }, 15_000)

      // 6. 用户手动关闭大屏标签后，停留在中控台期间不再反复强开大屏
      await app.run(`
        const bar = h.electron.webContents.getAllWebContents().find(w => w.getURL().includes('/webTabs/index.html'))
        await bar.executeJavaScript("document.querySelector('.tab button:last-child')?.click()", true)
      `)
      await until('大屏标签已关闭且状态变为未连接', async () => {
        const pm = await app.js<ProductMetricsState>('console', 'window.wzk.getProductMetrics()')
        const count = await app.run<number>(
          "return h.electron.webContents.getAllWebContents().filter(w => w.getURL().includes('/zhongkong/screen.html')).length"
        )
        return !pm.connected && count === 0
      }, 15_000)
      await app.run('await h.wait(2200)')
      expect(
        await app.run<number>(
          "return h.electron.webContents.getAllWebContents().filter(w => w.getURL().includes('/zhongkong/screen.html')).length"
        )
      ).toBe(0)

      // 7. 关掉商品榜再点“重新开启商品榜”：运营要的就是恢复采集，关过标签也要自己重新连上
      expect(await k.clickConsole('[data-testid="console-screen-pause"]')).toBe(true)
      await until('状态条写着商品榜关了、下单提示还要用大屏', async () =>
        (await app.js<string>('console', `document.querySelector('[data-testid="console-live-screen-bar"]')?.textContent || ''`)).includes('下单提示要连直播大屏')
      )
      expect(await k.clickConsole('[data-testid="console-screen-enable"]')).toBe(true)
      // 软件两次自己打开大屏至少隔 30 秒，刚打开过的要等满
      await until('重新开启后大屏自己在后台打开，榜单恢复', async () => {
        const pm = await app.js<ProductMetricsState>('console', 'window.wzk.getProductMetrics()')
        const text = await app.js<string>('console', `document.querySelector('[data-testid="console-live-screen-bar"]')?.textContent || ''`)
        return pm.connected && pm.background === true && text.includes('后台采集中 Top 3')
      }, 45_000)

      expect(await app.run<number>('return h.screenClicks')).toBe(0)
      expect(await k.problems()).toEqual({ blocked: [], mainErrors: [], uiErrors: [] })
    } finally {
      await app.close()
    }
  })
})
