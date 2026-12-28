/** 链路 42：百应页面上没有在线人数时，用直播大屏的补上，直播脚本“在线人数超过 N”能触发（RD-0027） */
import { describe, expect, it } from 'vitest'
import { launchApp, until } from './app'
import { enabled, kit, mockConfig, requireBuild } from './kit'

describe.skipIf(!enabled)('联调：在线人数从直播大屏补上', { timeout: 150_000 }, () => {
  it('大屏的数动过以后才用，连续 30 秒超过才触发，关掉大屏就清掉', async () => {
    requireBuild()
    const app = await launchApp({
      config: mockConfig({
        timeline: [{ id: 'online', name: '人多了', enabled: true, trigger: { type: 'onlineAbove', count: 2_000 }, action: { kind: 'prompterNotice', notice: '欢迎新进来的朋友' } }]
      }),
      replay: '01:59 欢迎大家'
    })
    try {
      const k = kit(app)
      const setOnline = (onlineCount: number): Promise<unknown> =>
        app.run(
          `const sw = h.electron.webContents.getAllWebContents().find((w) => w.getURL().includes('/zhongkong/screen.html'))
           await sw.executeJavaScript('window.__mockScreen.setOverview({ onlineCount: ' + arg + ' }); true', true)`,
          onlineCount
        )
      const online = async (): Promise<number | undefined> => (await k.state()).onlineCount
      const overview = (): Promise<number | undefined> => app.js('console', 'window.wzk.getProductMetrics().then((m) => m.overview?.onlineCount)')

      // 贴近真实百应的开播页面：上面没有在线人数
      await k.switchPage('?variant=real&live=1&static=1', { waitRead: false })
      await k.resume()
      await until('读到直播中、页面上没有在线人数', async () => {
        const s = await k.state()
        return s.liveStartedAt !== undefined && s.onlineCount === undefined
      }, 30_000)
      expect(await app.js('console', 'window.wzk.openLiveScreen(undefined, { background: true })')).toMatchObject({ ok: true })
      await until('大屏读到 1284', async () => (await overview()) === 1284, 30_000)
      await new Promise((r) => setTimeout(r, 12_000))
      expect(await online()).toBeUndefined() // 一直没动过，可能是停在上一场的页面

      const since = Date.now()
      let n = 0
      // 真实大屏的数一直在变；页面收在后台时也要靠页面自己有变化才报得勤
      const notice = await until('在线超过 2000 满 30 秒，触发提醒', async () => {
        await setOnline(2_100 + (n++ % 5))
        await new Promise((r) => setTimeout(r, 1_000))
        return (await k.state()).recent.find((r) => r.kind === 'prompterNotice')
      }, 60_000)
      expect(notice).toMatchObject({ status: 'hinted', summary: '提醒主播：欢迎新进来的朋友（在线人数超过 2000）' })
      expect(notice.createdAt - since).toBeGreaterThan(29_000)
      expect(await online()).toBeGreaterThan(2_000)

      await app.run(`h.electron.webContents.getAllWebContents().find((w) => w.getURL().includes('/zhongkong/screen.html')).close()`)
      await until('大屏关了就清掉', async () => (await online()) === undefined, 5_000)
      expect(await k.inputs()).toEqual([])
    } finally {
      await app.close()
    }
  })
})
