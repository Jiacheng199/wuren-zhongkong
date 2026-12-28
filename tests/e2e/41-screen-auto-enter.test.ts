/**
 * 链路 41：开播后自己连直播大屏，不用人点（RD-0082 返工）。
 *
 * 假大屏带 ?real=1 时照真实大屏的行为来：网址不带场次就是空的，只更新网址锚点指的那一屏，切回“数据”先显示“-”。
 * 1. 假大屏确实这么表现，软件的只读读取也读得出来。这一条不靠自动连接，先保证后面测的东西是真的；
 * 2. 没开播不开；开播后什么都不点，商品榜和大盘都有数；成交涨了会提示；
 *    百应页面一直在前台；没有对大屏发过一次鼠标、滚轮、按键；大屏崩溃后自己重开，引擎照样运行。
 */
import { describe, expect, it } from 'vitest'
import { DEFAULT_PROMPTER_PRODUCT_RANK, type ProductMetricsState, type ScreenProductSample } from '@shared/productMetrics'
import type { PrompterScreenState } from '@shared/prompterScreen'
import { launchApp, PATIENCE, sleep, until, type App } from './app'
import { enabled, kit, mockConfig, requireBuild } from './kit'

const SCREENS = "h.electron.webContents.getAllWebContents().filter((w) => w.getURL().includes('/zhongkong/screen.html'))"

function screenKit(app: App) {
  const metrics = (): Promise<ProductMetricsState> => app.js('console', 'window.wzk.getProductMetrics()')
  const count = (): Promise<number> => app.run(`return ${SCREENS}.length`)
  /** 在大屏页面里执行一段脚本 */
  const js = <T>(code: string): Promise<T> => app.run<T>(`return ${SCREENS}[0].executeJavaScript(arg, true)`, code)
  const requests = (): Promise<{ core: number; products: number }> => js('({ ...window.__mockScreen.requests })')
  /** 控制台上大屏状态条的文字 */
  const bar = (): Promise<string> => app.js('console', `document.querySelector('[data-testid="console-live-screen-bar"]')?.textContent || ''`)
  return { metrics, count, js, requests, bar }
}

describe.skipIf(!enabled)('联调：开播后自己连直播大屏（RD-0082 返工）', { timeout: 300_000 * PATIENCE }, () => {
  it('假大屏照真实行为：不带场次是空的，只更新当前屏，切回数据先显示“-”', async () => {
    requireBuild()
    const app = await launchApp({ config: mockConfig(), replay: '01:59 欢迎大家' })
    try {
      const k = kit(app)
      const s = screenKit(app)
      /** 像页面自己跳转一样换网址，不点击 */
      const go = (tail: string): Promise<unknown> => app.run(`const sw = ${SCREENS}[0]; await sw.loadURL(sw.getURL().split(/[?#]/)[0] + arg).catch(() => undefined)`, tail)
      const last = (): Promise<ScreenProductSample> => app.run('return h.samples.at(-1)')

      await app.run("const home = h.need('page'); home.ipc.emit('tabs:link', { senderFrame: home.mainFrame }, home.getURL().split(/[?#]/)[0].replace('index.html', 'screen.html') + '?real=1')")
      await until('大屏打开并开始读', async () => (await s.metrics()).lastSampleAt)
      await app.run(`h.samples = []; ${SCREENS}[0].ipc.on('screenMetrics:sample', (_e, sample) => h.samples.push(sample))`)
      await sleep(4_000)
      const bare = await s.metrics()
      expect(bare.totalRows).toBe(0)
      expect(bare.overview).toBeUndefined()
      expect(await s.requests()).toEqual({ core: 0, products: 0 })

      await go('?real=1&live_room_id=mock')
      await until('停在“数据”：只有大盘', async () => (await s.metrics()).overview?.orderCount === 206)
      await sleep(3_500)
      expect((await s.metrics()).totalRows).toBe(0)
      expect((await s.requests()).products).toBe(0)

      await go('?real=1&live_room_id=mock#product')
      await until('切到“商品”就有商品', async () => (await s.metrics()).totalRows === 6)
      const { core } = await s.requests()
      await s.js('window.__mockScreen.setOverview({ orderCount: 300 })')
      await sleep(3_500)
      // 换锚点没有重新载入，“数据”那边停止取数，成交数不动
      expect((await s.requests()).core).toBe(core)
      expect((await s.metrics()).overview?.orderCount).toBe(206)

      const dashes = await s.js<string[]>("location.hash = '#data'; new Promise((r) => setTimeout(() => r([...document.querySelectorAll('main strong')].map((e) => e.textContent)), 100))")
      expect(dashes).toEqual(['-', '-', '-'])
      await until('取到新的大盘', async () => (await s.metrics()).overview?.orderCount === 300)

      await s.js('window.__mockScreen.setLocked(true)')
      const locked = await until('读出“需验证查看”', async () => {
        const sample = await last()
        return sample.productsLocked && sample
      })
      expect(locked).toMatchObject({ rows: [], overview: { orderCount: 300 } })
      expect(locked.blocked).toBeUndefined()

      expect(await s.js('window.__mockScreen.inputs')).toEqual([])
      expect(await k.problems()).toEqual({ blocked: [], mainErrors: [], uiErrors: [] })
    } finally {
      await app.close()
    }
  })

  it('没开播不开；开播后不点任何东西就有商品榜、大盘和下单提示；崩溃后自己重开', async () => {
    requireBuild()
    const app = await launchApp({ config: mockConfig(), replay: '01:59 欢迎大家', env: { WZK_MOCK_SCREEN: 'real' } })
    try {
      const k = kit(app)
      const s = screenKit(app)
      const orders = async (): Promise<PrompterScreenState['orders']> => (await app.js<PrompterScreenState>('prompter', 'window.wzkPrompter.subscribe()')).orders

      // 盯着三样：发给大屏和百应页面的输入、百应页面有没有离开前台、大屏有没有盖住它（后台刚打开时允许露 2 像素）
      await app.run(`
        const home = h.need('page')
        const host = h.electron.BaseWindow.getAllWindows().find((w) => w.contentView.children.some((v) => v.webContents === home))
        const homeView = host.contentView.children.find((v) => v.webContents === home)
        h.sent = []
        h.lost = []
        const watch = (wc) => {
          const send = wc.sendInputEvent.bind(wc)
          wc.sendInputEvent = (e) => { h.sent.push(e.type + ' ' + wc.getURL().split('/').pop()); send(e) }
        }
        watch(home)
        h.electron.app.on('web-contents-created', (_e, wc) => watch(wc))
        h.look = setInterval(() => {
          if (home.isDestroyed()) return clearInterval(h.look)
          if (!homeView.getVisible()) h.lost.push('百应页面不在前台')
          for (const v of host.contentView.children) {
            if (!v.webContents?.getURL().includes('/zhongkong/screen.html') || !v.getVisible()) continue
            const b = v.getBounds()
            if (b.x + b.width > homeView.getBounds().x + 2) h.lost.push('大屏盖住了百应页面')
          }
        }, 50)
      `)

      await k.switchPage('variant=real', { waitRead: false })
      await until('软件认定没在直播', async () => (await k.state()).liveStartedAt === undefined, 30_000)
      const rank = JSON.stringify({ ...DEFAULT_PROMPTER_PRODUCT_RANK, autoConnect: true })
      await app.js('console', `window.wzk.getConfig().then((c) => window.wzk.setConfig({ ...c, prompterProductRank: ${rank} }))`)
      await until('状态条写着等开播', async () => (await s.bar()).includes('开播后自动连大屏'))
      await sleep(3_000)
      expect(await s.count()).toBe(0)

      await app.js('console', "window.wzk.openWindow('prompter')")
      await until('提词屏打开', () => app.js<boolean>('prompter', "!!document.querySelector('.pp-top')"))
      await app.run("h.need('prompter').setBackgroundThrottling(false)")

      await k.switchPage('static=1')
      await k.resume()
      const before = await k.state()
      await until('开播后自己打开大屏，商品榜有数', async () => (await s.metrics()).ranking.length === 5, 45_000)
      // 从这时起，轮换两屏时提词屏的榜不能闪
      await app.js('prompter', `(() => {
        window.__rank = []
        setInterval(() => {
          const status = document.querySelector('[data-testid="prompter-product-rank"]')?.getAttribute('data-status') ?? 'none'
          if (!window.__rank.includes(status)) window.__rank.push(status)
        }, 100)
      })()`)
      const both = await until('大盘也有数', async () => {
        const m = await s.metrics()
        return m.overview?.orderCount === 206 && m.ranking.length === 5 && m.auto?.step === 'ok' && m
      }, 45_000)
      expect(both.background).toBe(true)
      expect(both.ranking[0]?.cartIndex).toBe(3)
      const text = await s.bar()
      expect(text).toContain('后台采集中 Top 5')
      expect(text).toContain('成交 206 单')
      await until('下单提示盯上了', async () => (await orders()).status === 'ready', 45_000)
      // 刚读到数的 10 秒内，数字往上跳可能是页面自己在加载，下单提示不当成新单
      await sleep(12_000)
      expect((await orders()).recent).toEqual([])

      await s.js('window.__mockScreen.setOverview({ orderCount: 208 })')
      await until('成交涨了 2 单，有提示', async () => (await orders()).recent[0]?.orders === 2, 45_000)
      const seen = await s.requests()
      await until('接着在两屏之间轮换', async () => {
        const r = await s.requests()
        return r.core > seen.core + 1 && r.products > seen.products
      }, 60_000)
      expect((await orders()).recent).toHaveLength(1)
      expect((await s.metrics()).ranking).toHaveLength(5)
      expect(await app.js('prompter', 'window.__rank')).toEqual(['ready'])
      expect(await s.js('window.__mockScreen.inputs')).toEqual([])

      await app.run(`${SCREENS}[0].forcefullyCrashRenderer()`)
      await until('崩溃后写第几次、多久后再试', async () => /第 \d\/4 次/.test(await s.bar()), 15_000)
      await until('自己重开，商品榜又有数', async () => {
        const m = await s.metrics()
        return m.connected && m.auto?.step === 'ok' && m.ranking.length === 5 && (await s.count()) === 1
      }, 90_000)
      // 新页面上的成交数从头来，不能当成新单
      expect((await orders()).recent).toHaveLength(1)
      const after = await k.state()
      expect(after.mode).toBe('running')
      expect(after.alerts).toEqual(before.alerts)

      expect(await app.run('return h.sent')).toEqual([])
      expect(await app.run('return h.lost')).toEqual([])
      expect(await s.js('window.__mockScreen.inputs')).toEqual([])
      expect(await k.problems()).toEqual({ blocked: [], mainErrors: [], uiErrors: [] })
    } finally {
      await app.close()
    }
  })
})
