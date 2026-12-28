/**
 * 链路 37：提词屏当主播副屏（RD-0088 OBS 画面、RD-0089 下单提示、RD-0090 实时评论）。
 *
 * 1. 实时评论：观众发言 1.5 秒内上屏，从上到下由旧到新；可以不显示昵称、可以整块关掉；一键接管暂停中照样显示。
 *    评论只推给提词屏，昵称和原话不进日志、不进引擎状态、不打印。
 * 2. 下单提示：第一份成交数只当基准；涨了 5 秒内提示几单；数字掉到 0 再回来不提示；不碰大屏。
 * 3. OBS 画面（source 模式）：连本机的假 OBS，canvas 里真的画上并且跟着变；来源不存在时说明白；
 *    没人看就不再要图；从头到尾只读 OBS。虚拟摄像头不测（会碰真设备）。
 *
 * 三样都只是显示：引擎照样运行，没有多出告警，不碰百应页面。
 */
import { once } from 'node:events'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { WebSocketServer } from 'ws'
import { describe, expect, it } from 'vitest'
import type { ProductMetricsState, ScreenOverviewMetrics } from '@shared/productMetrics'
import { DEFAULT_PROMPTER_SCREEN, PROMPTER_SCREEN_IPC, type PrompterScreenConfig, type PrompterScreenState } from '@shared/prompterScreen'
import type { EngineState } from '@shared/types'
import { FakeObs } from '../../src/main/media/obs/fakeObs'
import { launchApp, PATIENCE, sleep, until, type App } from './app'
import { enabled, kit, mockConfig, requireBuild } from './kit'

const COMMENTS = '[data-testid="prompter-live-comments"]'
const COMMENT = '[data-testid="prompter-live-comment"]'
const ORDER = '[data-testid="prompter-order-alert"]'
const OBS = '[data-testid="prompter-obs"]'

/** 16×9 的纯色小图 */
const RED = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAABAAAAAJCAIAAAC0SDtlAAAAFElEQVR4nGO4IydHEmIY1TAoNAAAHVGdgY0yHpEAAAAASUVORK5CYII='
const GREEN = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAABAAAAAJCAIAAAC0SDtlAAAAFElEQVR4nGOQ2yJHEmIY1TAoNAAAUAWHAdnQY6sAAAAASUVORK5CYII='

function prompterKit(app: App) {
  const has = (selector: string): Promise<boolean> => app.js('prompter', `!!document.querySelector(${JSON.stringify(selector)})`)
  /** 主进程现在的状态（和提词屏自己订阅时拿到的是同一份） */
  const state = (): Promise<PrompterScreenState> => app.js('prompter', 'window.wzkPrompter.subscribe()')
  const setConfig = (patch: Partial<PrompterScreenConfig>): Promise<unknown> =>
    app.js('console', `window.wzk.getConfig().then((c) => window.wzk.setConfig({ ...c, prompterScreen: ${JSON.stringify({ ...DEFAULT_PROMPTER_SCREEN, ...patch })} }))`)
  /**
   * 打开提词屏。测试里窗口不显示，页面会被当成后台页面：visibilityState 是 hidden，不出帧、不滚动，
   * 和摆在主播面前时不一样。关掉这个窗口的后台节流就正常了；要等页面加载完再关，加载前关了仍然不出帧。
   */
  async function open(): Promise<void> {
    await app.js('console', "window.wzk.openWindow('prompter')")
    await until('提词屏打开', () => has('.pp-top'))
    await app.run("h.need('prompter').setBackgroundThrottling(false)")
    await until('提词屏正常出帧', () => app.js<boolean>('prompter', "Promise.race([new Promise((r) => requestAnimationFrame(() => r(document.visibilityState === 'visible'))), new Promise((r) => setTimeout(r, 500, false))])"))
  }
  return { has, state, setConfig, open }
}

/** 引擎照样运行，没有因为提词屏上的这些变化多出告警；软件没报错、没往外发请求 */
async function expectQuiet(k: ReturnType<typeof kit>, before: EngineState): Promise<void> {
  const now = await k.state()
  expect(now.mode).toBe('running')
  expect(now.alerts).toEqual(before.alerts)
  expect(await k.problems()).toEqual({ blocked: [], mainErrors: [], uiErrors: [] })
}

describe.skipIf(!enabled)('联调：提词屏当主播副屏（RD-0088～0090）', { timeout: 60_000 * PATIENCE }, () => {
  it('实时评论：1.5 秒内上屏，可以不显示昵称、整块关掉，接管暂停中照样显示；只推给提词屏，不进日志', async () => {
    requireBuild()
    // 别处不会出现的昵称和文字，最后拿来搜日志
    const users = ['鹤望兰七四一', '鹤望兰八五二', '鹤望兰九六三']
    const texts = ['琉璃瓦暗号甲', '琉璃瓦暗号乙', '琉璃瓦暗号丙']
    const secret = /鹤望兰|琉璃瓦/
    const app = await launchApp({ config: mockConfig(), replay: '01:59 欢迎大家' })
    try {
      const k = kit(app)
      const p = prompterKit(app)
      // 记下主进程把提词屏的消息推给了哪些界面。要在打开提词屏之前装
      await app.run(`
        h.pushes = []
        const watch = (wc) => {
          const send = wc.send.bind(wc)
          wc.send = (channel, ...args) => {
            if (String(channel).startsWith('prompterScreen:')) h.pushes.push({ channel, url: wc.getURL() })
            send(channel, ...args)
          }
        }
        h.electron.webContents.getAllWebContents().forEach(watch)
        h.electron.app.on('web-contents-created', (_e, wc) => watch(wc))
      `)
      const say = (i: number): Promise<unknown> => app.js('page', `window.__mock.addComment(${JSON.stringify(users[i])}, ${JSON.stringify(texts[i])})`)
      /** 屏上从上到下的暗号评论；滚出去、被裁掉、看不见的不算 */
      const shown = (): Promise<string[]> =>
        app.js(
          'prompter',
          `(() => {
            const box = document.querySelector('${COMMENTS}')
            if (!box) return []
            const area = box.getBoundingClientRect()
            return [...box.querySelectorAll('${COMMENT}')]
              .map((el) => ({ text: el.textContent, r: el.getBoundingClientRect() }))
              .filter(({ text, r }) => {
                const middle = (r.top + r.bottom) / 2
                return text.includes('琉璃瓦') && r.height > 0 && middle > Math.max(0, area.top) && middle < Math.min(innerHeight, area.bottom)
              })
              .sort((a, b) => a.r.top - b.r.top)
              .map(({ text }) => text)
          })()`
        )

      // static=1：假页面自己不刷评论，屏上只有开播首屏那几条和这里发的
      await k.switchPage('static=1')
      await k.recordInput()
      await k.resume()
      const before = await k.state()
      await p.open()

      for (const i of [0, 1]) {
        await say(i)
        await until(`第 ${i + 1} 条评论 1.5 秒内上屏`, async () => (await shown()).length === i + 1, 1_500)
      }
      const lines = await shown()
      for (const i of [0, 1]) {
        expect(lines[i]).toContain(texts[i])
        expect(lines[i]).toContain(users[i])
      }

      await p.setConfig({ liveComments: { enabled: true, showUser: false } })
      await until('昵称消失，文字还在', async () => {
        const all = await app.js<string>('prompter', `document.querySelector('${COMMENTS}').textContent`)
        return texts.slice(0, 2).every((t) => all.includes(t)) && !all.includes('鹤望兰')
      })
      // 不显示昵称时，主进程就不该把昵称交给界面
      expect((await p.state()).comments.comments.filter((c) => c.user !== undefined)).toEqual([])

      await p.setConfig({ liveComments: { enabled: false, showUser: true } })
      await until('关掉以后整块消失', async () => !(await p.has(COMMENTS)))
      await p.setConfig({})
      await until('打开以后又出现', () => p.has(COMMENTS))
      await expectQuiet(k, before)

      await k.takeover()
      await until('已经暂停', async () => (await k.state()).mode === 'paused')
      await say(2)
      await until('暂停中发的评论 1.5 秒内上屏', async () => (await shown()).some((t) => t.includes(texts[2]!) && t.includes(users[2]!)), 1_500)
      const paused = await k.state()
      expect(paused.pausedBy).toBe('button')
      expect(paused.alerts).toEqual(before.alerts)

      // 只推给提词屏
      const pushes = await app.run<Array<{ channel: string; url: string }>>('return h.pushes')
      expect(pushes.filter((x) => !x.url.includes('/prompter/index.html'))).toEqual([])
      expect(pushes.some((x) => x.channel === PROMPTER_SCREEN_IPC.comments)).toBe(true)
      // 昵称和原话不进操作日志、不打印、不进引擎状态
      const logDir = join(app.userData, 'logs')
      const logs = readdirSync(logDir).map((name) => readFileSync(join(logDir, name), 'utf8'))
      expect(logs.join('').length).toBeGreaterThan(0)
      for (const text of [...logs, app.output(), JSON.stringify(paused)]) expect(text).not.toMatch(secret)
      // 百应页面没有收到任何点击和按键
      expect(await k.inputs()).toEqual([])
      expect(await k.problems()).toEqual({ blocked: [], mainErrors: [], uiErrors: [] })
    } finally {
      await app.close()
    }
  })

  it('下单提示：第一份成交数不提示，涨了 5 秒内提示几单，掉到 0 再回来不提示，不碰大屏', async () => {
    requireBuild()
    const app = await launchApp({ config: mockConfig(), replay: '01:59 欢迎大家' })
    try {
      const k = kit(app)
      const p = prompterKit(app)
      const setOverview = (next: ScreenOverviewMetrics): Promise<unknown> =>
        app.run(
          `const sw = h.electron.webContents.getAllWebContents().find((w) => w.getURL().includes('/zhongkong/screen.html'))
           await sw.executeJavaScript('window.__mockScreen.setOverview(' + JSON.stringify(arg) + '); true', true)`,
          next
        )
      const metrics = (): Promise<ProductMetricsState> => app.js('console', 'window.wzk.getProductMetrics()')
      const orders = async () => (await p.state()).orders
      /** 屏上现在的下单提示 */
      const alerts = (): Promise<Array<{ id: string | null; text: string }>> =>
        app.js('prompter', `[...document.querySelectorAll('${ORDER}')].map((el) => ({ id: el.getAttribute('data-order-id'), text: el.textContent }))`)

      await k.resume()
      const before = await k.state()
      await p.open()
      expect((await orders()).status).toBe('noScreen')

      expect(await app.js('console', 'window.wzk.openLiveScreen(undefined, { background: true })')).toMatchObject({ ok: true })
      await until('大屏加载完，记下软件对它发的鼠标、滚轮、按键', () =>
        app.run<boolean>(`
          const sw = h.electron.webContents.getAllWebContents().find((w) => w.getURL().includes('/zhongkong/screen.html'))
          if (!sw || sw.isLoading()) return false
          h.screenInputs = []
          const send = sw.sendInputEvent.bind(sw)
          sw.sendInputEvent = (e) => { h.screenInputs.push(e.type); send(e) }
          return true
        `)
      )

      // 假大屏一打开就是 206 单，没有成交额。第一份只当基准，后来才读到的成交额也一样
      await until('盯上大屏的成交单数', async () => {
        const o = await orders()
        return o.status === 'ready' && o.totalOrders === 206
      })
      await setOverview({ gmvYuan: 18_000 })
      await until('读到成交额', async () => (await orders()).totalYuan === 18_000)
      // 两个数都停够 15 秒，才信“成交额涨的就是这几单的”
      await sleep(18_000)
      expect((await orders()).recent).toEqual([])
      expect(await alerts()).toEqual([])

      await setOverview({ orderCount: 208, gmvYuan: 18_199 })
      const [first] = await until('涨了 2 单，5 秒内提示', async () => {
        const list = await alerts()
        return list.length > 0 && list
      }, 5_000)
      expect(first!.text).toContain('2')
      const { recent } = await orders()
      expect(recent).toHaveLength(1)
      expect(recent[0]).toMatchObject({ id: first!.id, orders: 2, amountYuan: 199 })

      // 大屏自己刷新时数字会短暂变成 0
      await setOverview({ orderCount: 0, gmvYuan: 0 })
      await until('软件读到了 0', async () => (await metrics()).overview?.orderCount === 0)
      await setOverview({ orderCount: 208, gmvYuan: 18_199 })
      const back = await until('软件读到数字回来了', async () => {
        const m = await metrics()
        return m.overview?.orderCount === 208 && m.lastSampleAt
      })
      await until('回来以后又读过一次', async () => (await metrics()).lastSampleAt! > back)
      expect((await orders()).recent).toHaveLength(1)
      expect((await alerts()).filter((a) => a.id !== first!.id)).toEqual([])

      // 掉过一次以后还在接着盯
      await setOverview({ orderCount: 209, gmvYuan: 18_298 })
      const next = await until('再涨 1 单，又有提示', async () => {
        const o = await orders()
        return o.recent.length === 2 && o.recent[0]
      })
      // 离上次变化不到 15 秒，拿不准金额是不是这一单的，就只写几单
      expect(next).toMatchObject({ orders: 1 })
      expect(next.amountYuan).toBeUndefined()
      await until('屏上换成新的提示', async () => (await alerts()).some((a) => a.id === next.id))

      expect(await app.run('return h.screenInputs')).toEqual([])
      await expectQuiet(k, before)
    } finally {
      await app.close()
    }
  })

  it('OBS 画面：画上所选来源并跟着变，来源不存在说明白，关掉提词屏就不再要图，全程只读 OBS', async () => {
    requireBuild()
    const obs = new FakeObs() as FakeObs & { screenshots: Map<string, string> }
    obs.inputs.add('主播动画')
    obs.screenshots.set('主播动画', RED)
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
      app = await launchApp({ config: mockConfig(), replay: '01:59 欢迎大家', env: { WZK_MEDIA_MUTE: '1' } })
      const running = app
      const k = kit(running)
      const p = prompterKit(running)
      const shots = (): string[] => obs.requests.filter((r) => r.type === 'GetSourceScreenshot').map((r) => r.data?.sourceName)
      const look = (source: string): Promise<unknown> => p.setConfig({ obs: { enabled: true, mode: 'source', source, fps: 10 } })
      const view = (): Promise<{ mode: string | null; state: string | null; text: string } | null> =>
        running.js('prompter', `(() => { const el = document.querySelector('${OBS}'); return el && { mode: el.getAttribute('data-mode'), state: el.getAttribute('data-state'), text: el.innerText.trim() } })()`)
      /** 屏上 OBS 画面正中间那一点是不是这个颜色（0 红、1 绿、2 蓝） */
      const isColor = async (channel: number): Promise<boolean> => {
        const rgba = await running.js<number[] | null>(
          'prompter',
          `(() => {
            const canvas = document.querySelector('${OBS} canvas')
            if (!canvas || !canvas.width || !canvas.height || canvas.getBoundingClientRect().width < 50) return null
            const dot = document.createElement('canvas')
            dot.width = dot.height = 1
            const g = dot.getContext('2d')
            g.drawImage(canvas, canvas.width / 2, canvas.height / 2, 1, 1, 0, 0, 1, 1)
            return [...g.getImageData(0, 0, 1, 1).data]
          })()`
        )
        return !!rgba && rgba[3] === 255 && rgba.slice(0, 3).every((v, i) => (i === channel ? v > 140 : v < 80))
      }

      expect(await running.js('console', `window.wzkMedia.getSettings().then((s) => window.wzkMedia.saveSettings({ ...s, obs: { enabled: true, url: ${JSON.stringify(url)} } }))`)).toMatchObject({ ok: true })
      await until('连上假 OBS', () => running.js<boolean>('console', "window.wzkMedia.getStatus().then((s) => s.obs?.currentScene === '直播')"))
      await k.resume()
      const before = await k.state()
      await p.open()
      // 默认关着：屏上没有这一块，也不向 OBS 要图
      expect(await view()).toBeNull()
      expect(shots()).toEqual([])

      await look('主播动画')
      await until('画上了来源的画面', () => isColor(0))
      const ok = await view()
      expect(ok?.mode).toBe('source')
      expect(['ok', 'slow']).toContain(ok?.state)
      obs.screenshots.set('主播动画', GREEN)
      await until('OBS 里画面变了，屏上跟着变', () => isColor(1))
      expect(new Set(shots())).toEqual(new Set(['主播动画']))

      await look('没有这个来源')
      const missing = await until('来源不存在', async () => {
        const v = await view()
        return v?.state === 'sourceMissing' && v.text !== '' && v
      })
      expect(missing.text).toMatch(/来源|场景/)

      await look('主播动画')
      await until('换回来又有画面', async () => ['ok', 'slow'].includes((await view())?.state ?? '') && (await isColor(1)))
      await running.js('console', "window.wzk.closeWindow('prompter')")
      await until('提词屏关掉了', () => running.run<boolean>("return !h.find('prompter')"))
      // 关的那一刻可能还有一张在路上
      await sleep(500)
      const asked = shots().length
      await sleep(1500)
      expect(shots().length).toBe(asked)

      expect(obs.requests.map((r) => r.type).filter((type) => !type.startsWith('Get'))).toEqual([])
      expect(obs.program).toBe('直播')
      await expectQuiet(k, before)
    } finally {
      await app?.close()
      for (const s of server.clients) s.terminate()
      server.close()
    }
  })
})
