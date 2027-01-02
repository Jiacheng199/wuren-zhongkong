import { describe, expect, it } from 'vitest'
import type { LiveRoiView } from '@shared/liveRoi'
import { launchApp, PATIENCE, until, type App } from './app'
import { enabled, kit, mockConfig, requireBuild } from './kit'

const first = '1'.repeat(19)
const second = '2'.repeat(19)

async function fakeSentinel(app: App) {
  await app.run(`
    const { app, BrowserWindow, dialog } = h.electron
    const site = 'https://staff.example.test'
    h.reads = []
    h.approved = false
    dialog.showMessageBox = async () => ({ response: h.approved ? 1 : 0 })
    const open = BrowserWindow.prototype.loadURL
    BrowserWindow.prototype.loadURL = function(url, options) {
      if (url !== site + '/auth/feishu/start') return open.call(this, url, options)
      setImmediate(() => {
        if (this.isDestroyed()) return
        if (h.completeLogin) h.headers({
          url: site + '/auth/feishu/callback?code=fake', statusCode: 303,
          webContentsId: this.webContents.id, resourceType: 'mainFrame'
        }, () => {})
        this.destroy()
        h.closed = true
      })
      return Promise.resolve()
    }
    app.on('session-created', ses => {
      const headers = ses.webRequest.onHeadersReceived.bind(ses.webRequest)
      ses.webRequest.onHeadersReceived = (filter, listener) => {
        h.headers = listener
        return headers(filter, listener)
      }
      ses.fetch = async (url, options) => {
        h.reads.push([url, options.method])
        const now = new Date().toISOString()
        const room = {
          roomId: arg.first, roomStatus: 'LIVING', isLive: true, endedAt: null, metricsAvailable: true,
          accountId: 'FAKE_PRIVATE_ACCOUNT', advertiserName: 'FAKE_PRIVATE_NAME',
          performanceSource: 'live_room', spendToday: 12, marketingRevenue: 30, revenue: 1234, roi: 99,
          sourceFreshnessAt: now, observedAt: now, statusObservedAt: now
        }
        return Response.json({ generatedAt: now, liveRooms: [
          { ...room, roomId: arg.second, performanceSource: 'uni_promotion_room', marketingRevenue: null, revenue: 48 }, room
        ] })
      }
    })
  `, { first, second })
}

describe.skipIf(!enabled)('控制台本场千川投产比', { timeout: 90_000 * PATIENCE }, () => {
  it('员工主动连接，按真实场次切换口径，清除旧数，且不把原始账号或场次送给界面', async () => {
    requireBuild()
    let app = await launchApp({ config: mockConfig(), env: { WZK_E2E_ROOM: '1' } })
    const k = kit(app)
    const view = () => app.js<LiveRoiView>('console', 'window.wzk.getLiveRoi()')
    const row = () => app.js<string>('console', 'document.querySelector(".live-roi")?.innerText')
    const report = (id: string) => app.run('h.reportRoom(arg)', id)
    try {
      await fakeSentinel(app)
      await k.switchPage('static=1')
      await k.resume()
      await until('开播后可连接千川', async () => (await row())?.includes('连接千川'))
      expect(await view()).toEqual({ status: 'off' })
      const login = () => app.js('console', 'window.wzk.connectLiveRoi("https://staff.example.test")')
      expect(await login()).toBe(false)
      expect(await view()).toEqual({ status: 'off' })
      await app.run('h.approved = true')
      expect(await login()).toBe(true)
      await until('关闭未完成的扫码窗口', () => app.run<boolean>('return h.closed'))
      expect(await view()).toEqual({ status: 'login' })
      expect(await app.run('return h.reads')).toEqual([])
      await app.run('h.completeLogin = true')
      expect(await app.js('console', 'window.wzk.connectLiveRoi()')).toBe(true)
      await until('等待当前场次', async () => (await view()).status === 'waiting')
      expect(await app.run('return h.reads')).toEqual([])
      await report(first)
      await until('营销成交计算 ROI', async () => {
        expect(await view()).toStrictEqual({ status: 'data', spend: 12, observedAt: expect.any(Number), amount: 30, basis: 'marketing', roi: 2.5 })
        return (await row()).includes('2.50') && (await row()).includes('营销 ROI')
      })
      await app.js('page', `Object.assign(document.documentElement.dataset, { accountId: '11', shopId: '12', roomId: '${second}' }); true`)
      await until('同页换场时立即撤掉旧数', async () => (await view()).status === 'waiting' && !(await row()).includes('2.50'))
      await report(first)
      expect(await view()).toStrictEqual({ status: 'waiting' })
      await report(second)
      await until('新场只有全域支付时标明支付 ROI', async () => {
        expect(await view()).toStrictEqual({ status: 'data', spend: 12, observedAt: expect.any(Number), amount: 48, basis: 'payment', roi: 4 })
        const text = await row()
        return text.includes('支付 ROI') && text.includes('4.00') && !text.includes('2.50')
      })
      await app.js('page', `new Promise(resolve => {
        const frame = document.createElement('iframe')
        frame.onload = () => resolve(true)
        frame.srcdoc = '<p>local</p>'
        document.body.append(frame)
      })`)
      expect(await view()).toMatchObject({ status: 'data', basis: 'payment', roi: 4 })
      await report('0')
      expect(await view()).toStrictEqual({ status: 'waiting' })
      await until('场次清空即撤掉所有金额', async () => !(await row()).includes('¥'))
      await report(first)
      expect(await view()).toStrictEqual({ status: 'waiting' })
      await report(second)
      await until('再次收到匹配的场次号恢复取数', async () => (await view()).status === 'data')
      await k.switchPage('variant=real', { waitRead: false })
      await until('下播不再展示', async () => (await view()).status === 'idle')
      const reads = await app.run<string[][]>('return h.reads')
      expect(reads).toHaveLength(3)
      for (const request of reads) expect(request).toEqual(['https://staff.example.test/api/sentinel/dashboard?view=overview', 'GET'])
      expect([await k.consoleText(), app.output(), JSON.stringify(app.logs())].join(' ')).not.toMatch(/FAKE_PRIVATE|1{19}|2{19}/)
      expect(await k.problems()).toEqual({ blocked: [], mainErrors: [], uiErrors: [] })
      await app.close({ keepData: true })
      app = await launchApp({ dataRoot: app.dataRoot })
      await until('重启只保留地址，需重新登录', async () => (await view()).status === 'login')
      expect(await app.js('console', 'window.wzk.connectLiveRoi(null)')).toBe(true)
      expect(await view()).toEqual({ status: 'off' })
      expect(await kit(app).problems()).toEqual({ blocked: [], mainErrors: [], uiErrors: [] })
    } finally {
      await app.close()
    }
  })
})
