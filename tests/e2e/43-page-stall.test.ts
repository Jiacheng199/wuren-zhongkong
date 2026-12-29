/**
 * 链路 43：百应原页藏着时停止刷新（RD-0026）。
 *
 * 停帧的做法：在预加载脚本那个隔离环境里扣住 requestAnimationFrame，页面别的都照常。
 * 帧心跳、“点之前等新的一帧”走的都是真的代码，Mac 和 Windows 上表现一样。
 */
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { launchApp, launchWithScreen, sleep, until, type App } from './app'
import { enabled, kit, mockConfig, requireBuild } from './kit'

interface PageWindow { rendering: string; hidden?: boolean }

async function prepare(app: App) {
  const k = kit(app)
  await app.run(`
    h.home = h.need('page')
    h.host = h.electron.BaseWindow.getAllWindows().find(w => w.contentView.children.some(v => v.webContents === h.home))
    h.view = h.host.contentView.children.find(v => v.webContents === h.home)
    h.clicks = 0
    const input = h.home.sendInputEvent.bind(h.home)
    h.home.sendInputEvent = e => { if (e.type === 'mouseDown') h.clicks++; input(e) }
    h.wakes = 0
    const repaint = h.home.invalidate.bind(h.home)
    h.home.invalidate = () => { h.wakes++; repaint() }
    // 999 是预加载脚本所在的隔离环境
    h.freeze = on => h.home.executeJavaScriptInIsolatedWorld(999, [{ code: on
      ? 'if (!window.__raf) { window.__raf = window.requestAnimationFrame; window.__held = []; window.requestAnimationFrame = cb => { window.__held.push(cb); return 0 } } true'
      : 'if (window.__raf) { window.requestAnimationFrame = window.__raf; window.__raf = undefined; for (const cb of window.__held) requestAnimationFrame(cb) } true' }])
  `)
  return {
    ...k,
    freeze: (on: boolean) => app.run('await h.freeze(arg)', on),
    clicks: () => app.run<number>('return h.clicks'),
    /** 要求整页重画过几次 */
    wakes: () => app.run<number>('return h.wakes'),
    shown: () => app.run<boolean>('return h.view.getVisible()'),
    /** 运营在标签栏上点大屏那个标签，原页藏到后面 */
    hide: async () => {
      await app.run("const bar = h.electron.webContents.getAllWebContents().find(w => w.getURL().includes('/webTabs/index.html')); await bar.executeJavaScript(\"document.querySelector('.tab button').click()\", true)")
      await until('原页藏起来', () => app.run<boolean>('return !h.view.getVisible()'))
    },
    pageWindow: () => app.js<PageWindow>('console', 'window.wzk.getPageWindowState()'),
    stallAlert: async () => (await k.state()).alerts.find((a) => a.code === 'pageStalled'),
    explain: (n: number) => app.js<{ ok: boolean }>('console', `window.wzk.explainNow(${n})`),
    result: (n: number, after: number) => k.waitRecent(`${n} 号讲解的结果`, (r) => r.kind === 'explain' && r.cartIndex === n && r.createdAt >= after && r.status !== 'executing', 20_000)
  }
}

const config = mockConfig({
  levels: { F1: 'hint', F2: 'confirm', F3: 'hint' },
  limits: { ...mockConfig().limits, explainDedupeSec: 0 },
  commentReply: { enabled: true, level: 'auto', minIntervalSec: 10, maxPerSession: 60 },
  comments: { answers: [{ id: 'invoice', keywords: ['开票'], answer: '可以备注抬头' }] }
})
const launch = () => launchWithScreen({ config, replay: '01:59 欢迎大家', env: { WZK_WINDOW: 'inactive' } })

describe.skipIf(!enabled)('联调：百应原页藏着时停止刷新', { timeout: 150_000 }, () => {
  it('藏在别的标签后面：先告警不暂停、一下都不点；恢复了照常点；一直不恢复才暂停并调到前面', async () => {
    requireBuild()
    const app = await launch()
    try {
      const k = await prepare(app)
      await k.resume()
      let at = Date.now()
      await k.explain(3)
      expect(await k.result(3, at)).toMatchObject({ status: 'succeeded' })
      expect(await k.clicks()).toBe(1)

      // 刚停、软件还没判定停了：等不到新的一帧就不点
      await k.freeze(true)
      const frozenAt = Date.now()
      await sleep(1300)
      at = Date.now()
      await k.explain(5)
      const early = await k.result(5, at)
      expect(early).toMatchObject({ status: 'failed' })
      expect(early.detail).toContain('没有刷新')
      expect(await k.clicks()).toBe(1)

      // 判定停了：马上告警，不暂停，原页还藏着；这时再点讲解直接说清楚
      const first = await until('停止刷新的告警', k.stallAlert, 12_000)
      expect(first.message).toMatch(/百应原页藏在后面，已经 \d+ 秒没有刷新/)
      expect((await k.state()).mode).toBe('running')
      expect(await k.shown()).toBe(false)
      expect(await k.pageWindow()).toMatchObject({ rendering: 'stalled', hidden: true })
      // 告警里说“正在试着让它重新刷新”：真的要求重画了一次
      expect(await k.wakes()).toBe(1)
      at = Date.now()
      await k.explain(6)
      const later = await k.result(6, at)
      expect(later).toMatchObject({ status: 'failed' })
      expect(later.detail).toContain('没有在刷新')
      expect(await k.clicks()).toBe(1)
      expect((await k.page()).explaining).toBe(3)
      expect(Date.now() - frozenAt).toBeLessThan(18_000)

      // 20 秒内恢复：收掉告警，留一条日志，一直在运行，讲解照常
      await k.freeze(false)
      await until('告警收掉', async () => !(await k.stallAlert()), 8_000)
      expect((await k.state()).mode).toBe('running')
      expect(await k.shown()).toBe(false)
      expect(app.logs().some((l) => String(l['summary']).includes('百应原页恢复刷新'))).toBe(true)
      at = Date.now()
      await k.explain(5)
      expect(await k.result(5, at)).toMatchObject({ status: 'succeeded' })
      expect(await k.clicks()).toBe(2)

      // 控制台上的红字带着能点的按钮：点了只是调到前面看，不暂停
      await k.freeze(true)
      const secondAt = Date.now()
      await until('红字和“查看百应页面”按钮', () => app.js<boolean>('console', `(() => { const box = document.querySelector('.op-stalled'); const btn = box && [...box.querySelectorAll('button')].find(b => b.textContent.includes('查看百应页面')); if (!btn) return false; btn.click(); return true })()`), 14_000)
      await until('原页到前面', k.shown)
      expect((await k.state()).mode).toBe('running')
      await k.hide()

      // 连着停满约 20 秒：暂停，原页调到前面
      await until('暂停', async () => (await k.state()).mode === 'paused', 30_000)
      expect(Date.now() - secondAt).toBeGreaterThan(18_000)
      await until('原页调到前面', k.shown)
      const second = (await k.stallAlert())!
      expect(second.message).toContain('已暂停')
      expect(second.message).toContain('调到了前面')
      expect(second.message).toContain('恢复')

      // 又刷新了：不会自己恢复，告警留着，运营点“恢复”才收
      await k.freeze(false)
      await until('页面又在刷新', async () => (await k.pageWindow()).rendering === 'ok')
      await sleep(1500)
      expect((await k.state()).mode).toBe('paused')
      expect((await k.stallAlert())?.message).toContain('已暂停')
      await k.resume()
      await until('恢复后收掉告警', async () => !(await k.stallAlert()))
      expect(await k.clicks()).toBe(2)
      expect(await k.problems()).toEqual({ blocked: [], mainErrors: [], uiErrors: [] })
    } finally {
      await app.close()
    }
  })

  it('原页在前面时停了很久：刚好起来就切走，不误暂停；这时弹出“长时间未操作”弹窗，等满约 20 秒点不了就暂停并告警', async () => {
    requireBuild()
    const app = await launch()
    try {
      const k = await prepare(app)
      await k.resume()
      const front = async () => {
        await app.js('console', 'window.wzk.setPageSummoned(true)')
        await until('原页到前面', k.shown)
      }
      await front()
      await k.freeze(true)
      await sleep(23_000)
      expect(await k.pageWindow()).toMatchObject({ rendering: 'stalled', hidden: false })
      expect((await k.state()).mode).toBe('running')
      expect(await k.stallAlert()).toBeUndefined()
      // 画起来了，运营马上切走：掐着一次心跳刚报完，下一次要再过 2 秒，软件还以为停着
      await app.run("await new Promise((r) => h.home.ipc.once('page:frames', r)); await h.freeze(false)")
      await k.hide()
      await sleep(4000)
      expect((await k.state()).mode).toBe('running')
      expect(await k.shown()).toBe(false)
      expect(await k.stallAlert()).toBeUndefined()

      await front()
      await k.freeze(true)
      await sleep(1500)
      const modalAt = Date.now()
      await app.js('page', 'window.__mock.setIdleModal(true); true')
      await until('等不到新的一帧，暂停', async () => (await k.state()).mode === 'paused', 35_000)
      expect(Date.now() - modalAt).toBeGreaterThan(18_000)
      expect(await k.clicks()).toBe(0)
      const s = await k.state()
      expect(s.pausedBy).toBe('pageSummoned')
      expect(s.alerts.find((a) => a.code === 'pageBlocked')?.message).toContain('一直没有刷新，软件没有点')
      // 又画起来了：暂停着不点；运营点“恢复”，软件才去点弹窗
      await k.freeze(false)
      await sleep(3000)
      expect(await k.clicks()).toBe(0)
      await k.resume()
      await until('弹窗被点掉', () => app.js<boolean>('page', '!window.__mock.state.idleModal'))
      expect(await k.clicks()).toBe(1)
      await until('弹窗的告警收掉', async () => !(await k.state()).alerts.some((a) => a.code === 'pageBlocked'))
      expect(await k.problems()).toEqual({ blocked: [], mainErrors: [], uiErrors: [] })
    } finally {
      await app.close()
    }
  })

  it('开着配置面板、又停在别的标签：一样先告警，回复不往页面上点；停满约 20 秒才暂停，原页真的露出来', async () => {
    requireBuild()
    const app = await launch()
    try {
      const k = await prepare(app)
      await k.resume()
      expect(await k.clickFooter('开播配置')).toBe(true)
      await until('配置面板打开', () => app.run<boolean>("return !!h.find('config') && !h.find('config').isLoading()"))
      // 刚打开的几秒里读到的评论当成旧的，不回
      await k.untilUptime(12)
      await k.freeze(true)
      const frozenAt = Date.now()
      // 停着的时候页面里的小框架一直在加载，不能让“停了多久”重新算
      await app.run("h.frameLoads = 0; h.home.on('did-stop-loading', () => h.frameLoads++)")
      await app.js('page', "setInterval(() => { document.getElementById('small')?.remove(); const f = document.createElement('iframe'); f.id = 'small'; f.hidden = true; f.srcdoc = '<p>1</p>'; document.body.append(f) }, 4000); true")
      await app.js('page', "__mock.addComment('观众', '能开票吗')")
      const reply = await k.waitRecent('自动回复的结果', (r) => r.kind === 'replyComment' && r.status !== 'executing', 15_000)
      expect(reply).toMatchObject({ status: 'failed' })
      expect(reply.detail).toContain('刷新')
      expect(await k.clicks()).toBe(0)
      await until('停止刷新的告警', k.stallAlert, 12_000)
      expect((await k.state()).mode).toBe('running')
      expect((await k.state()).degraded).toBeUndefined()
      expect(await app.run('return !!h.find("config")')).toBe(true)
      await until('暂停', async () => (await k.state()).mode === 'paused', 30_000)
      expect(Date.now() - frozenAt).toBeGreaterThan(18_000)
      expect(await app.run<number>('return h.frameLoads')).toBeGreaterThanOrEqual(3)
      await until('原页露出来', k.shown)
      expect((await k.stallAlert())?.message).toContain('已暂停')
      expect(await k.clicks()).toBe(0)
      expect(await app.js('page', '__mock.state.replies')).toEqual([])
      // 反馈的诊断里写着停过几次、最长多久、现在停没停
      expect(await k.clickFooter('反馈')).toBe(true)
      const report = await until('反馈读出诊断', () => app.js<{ sections: Array<{ id: string; text: string }> }>('feedback', 'window.wzkFeedback.preview()'), 20_000)
      expect(report.sections.find((x) => x.id === 'basic')?.text).toMatch(/百应原页停止刷新：这次打开以来 1 次，最长 \d+ 秒，现在正停着，已经 \d+ 秒（最近一次停时原页藏着，主窗口没有最小化）/)
      expect(await k.problems()).toEqual({ blocked: [], mainErrors: [], uiErrors: [] })
    } finally {
      await app.close()
    }
  })

  it('藏在别的标签后面时登录失效：暂停，并把原页调到前面', async () => {
    requireBuild()
    const app = await launch()
    try {
      const k = await prepare(app)
      await k.resume()
      expect(await k.shown()).toBe(false)
      await k.switchPage('fault=login', { waitRead: false })
      await until('登录失效的告警', async () => (await k.state()).alerts.some((a) => a.code === 'loginExpired'))
      await until('原页调到前面', k.shown)
      expect((await k.state()).mode).toBe('paused')
      expect(await k.problems()).toEqual({ blocked: [], mainErrors: [], uiErrors: [] })
    } finally {
      await app.close()
    }
  })

  it('藏在别的标签后面时跳到别处：暂停，把原页调到前面，告警不重复发', async () => {
    requireBuild()
    const app = await launch()
    try {
      const k = await prepare(app)
      await k.resume()
      expect(await k.shown()).toBe(false)
      const file = join(app.dataRoot, 'elsewhere.html')
      writeFileSync(file, '<!doctype html><p>别的页面</p>', 'utf8')
      await app.run('await h.home.loadFile(arg)', file)
      await until('原页调到前面', k.shown, 15_000)
      const s = await k.state()
      // 能操作的时候，跳走的那一刻后台讲解已经暂停并告警过，这里只调出来、不重复发
      expect(s.alerts.map((a) => a.message)).toEqual(['百应页面已重新加载，已暂停。请核对百应后手动恢复'])
      expect(s.mode).toBe('paused')
      expect(await k.problems()).toEqual({ blocked: [], mainErrors: [], uiErrors: [] })
    } finally {
      await app.close()
    }
  })

  // 只在 Mac 上：窗口从没显示过时原页一帧都不出，是唯一能真的停住它的办法。Windows 上能不能这样带起来要看实测
  it.skipIf(process.platform !== 'darwin')('藏着的原页一帧都不出、保持刷新的截图也卡住了：不等卡住的那次，接着截就重新画起来', async () => {
    requireBuild()
    const app = await launchApp({ config, replay: '01:59 欢迎大家' })
    try {
      await prepare(app)
      await app.run(`
        h.beats = []
        h.home.ipc.on('page:frames', (_e, b) => h.beats.push(b.frames))
        const real = h.home.capturePage.bind(h.home)
        h.stuck = true
        h.home.capturePage = (...a) => h.stuck ? new Promise(() => {}) : real(...a)
      `)
      await app.js('page', "(() => { const a = document.createElement('a'); a.href = 'screen.html'; a.target = '_blank'; document.body.append(a); a.click() })()")
      await until('原页藏起来', () => app.run<boolean>('return !h.view.getVisible()'))
      await app.run('h.beats.length = 0; await h.wait(6500)')
      const before = await app.run<number[]>('return h.beats')
      expect(before.length).toBeGreaterThanOrEqual(2)
      expect(before.every((n) => n === 0)).toBe(true)
      await app.run('h.stuck = false; h.beats.length = 0')
      await until('重新画起来', () => app.run<boolean>('return h.beats.some(n => n > 0)'), 8_000)
      expect(await app.run('return h.view.getVisible()')).toBe(false)
    } finally {
      await app.close()
    }
  })

  it('主窗口最小化：藏着的原页要么还在刷新，要么软件会告警', async () => {
    requireBuild()
    const app = await launch()
    try {
      const k = await prepare(app)
      await k.resume()
      await app.run(`h.beats = []; h.home.ipc.on('page:frames', (_e, b) => h.beats.push(b.frames)); h.host.minimize(); await h.wait(500); h.beats.length = 0; await h.wait(9000)`)
      const seen = await app.run<{ beats: number[]; minimized: boolean }>('return { beats: h.beats, minimized: h.host.isMinimized() }')
      console.log('主窗口最小化时原页每 2 秒的帧数', seen)
      expect(seen.minimized).toBe(true)
      const drawing = seen.beats.length > 0 && seen.beats.every((n) => n > 0)
      expect(drawing || !!(await k.stallAlert())).toBe(true)
      // Mac 上量到的是照常刷新；Windows 上以实测为准
      if (process.platform === 'darwin') expect(drawing).toBe(true)
    } finally {
      await app.close()
    }
  })
})
