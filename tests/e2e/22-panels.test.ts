/** 主窗口导航：切换工作区保留草稿、运行状态和真实百应渲染。 */
import { describe, expect, it } from 'vitest'
import { launchApp, launchWithScreen, until, type App } from './app'
import { cycleScript, enabled, kit, mockConfig, requireBuild } from './kit'

interface Rect {
  x: number
  y: number
  width: number
  height: number
}
interface Shot {
  windows: number
  win: Rect
  page: Rect | null
  console: Rect
  panels: Record<string, { bounds: Rect; visible: boolean } | null>
  /** 主窗口的内容是不是直接就是控制台（独立窗口模式下没开面板时应该是） */
  consoleIsContent: boolean
}

/** 主窗口里各块现在的位置（从主进程读，不靠界面自己说） */
const shot = (app: App): Promise<Shot> =>
  app.run<Shot>(`
    const E = h.electron
    const main = E.BaseWindow.getAllWindows().find((w) => w.getTitle() === '无人中控台')
    const walk = (v, out) => { out.push(v); for (const c of v.children) walk(c, out); return out }
    const views = walk(main.contentView, [])
    const of = (name) => { const wc = h.find(name); return wc ? views.find((v) => v.webContents === wc) : undefined }
    const panel = (name) => { const v = of(name); return v ? { bounds: v.getBounds(), visible: v.getVisible() } : null }
    return {
      windows: new Set([...E.BaseWindow.getAllWindows(), ...E.BrowserWindow.getAllWindows()]).size,
      win: main.getBounds(),
      page: of('page') ? of('page').getBounds() : null,
      console: of('console').getBounds(),
      panels: { config: panel('config'), recap: panel('recap'), feedback: panel('feedback') },
      consoleIsContent: main.contentView.webContents === h.find('console')
    }
  `)
const panels = (app: App): Promise<{ open: string[]; top: string | null }> => app.js('console', 'window.wzk.getPanels()')
const footer = (app: App): Promise<Record<string, string>> =>
  app.js('console', `Object.fromEntries([...document.querySelectorAll('footer.wzk-footer button')].map((b) => [b.textContent.trim().replace(' ●', ''), b.className]))`)
const innerWidth = (app: App, target: 'page' | 'console'): Promise<number> => app.js<number>(target, 'innerWidth')
const clickIn = (app: App, target: 'config' | 'recap' | 'feedback', selector: string): Promise<boolean> =>
  app.js<boolean>(target, `(() => { const el = document.querySelector(${JSON.stringify(selector)}); if (!el) return false; el.click(); return true })()`)
const gone = (app: App, name: string): Promise<boolean> => app.run<boolean>(`return !h.find(${JSON.stringify(name)})`)

describe.skipIf(!enabled)('联调：开播配置、复盘、反馈在主窗口里打开', { timeout: 150_000 }, () => {
  it('百应页面嵌在左边：配置占据工作区，不另开窗口，软件照常点百应页面', async () => {
    requireBuild()
    const app = await launchWithScreen({
      config: mockConfig({ levels: { F1: 'hint', F2: 'confirm', F3: 'hint' }, limits: { ...mockConfig().limits, explainDedupeSec: 0, confirmExpireSec: 5 } }),
      replay: cycleScript(['讲解3号链接', '讲解7号链接'], 3)
    })
    try {
      const k = kit(app)
      const before = await shot(app)
      const widths = { page: await innerWidth(app, 'page'), console: await innerWidth(app, 'console') }
      expect(before.page).not.toBeNull()
      expect(await panels(app)).toMatchObject({ open: [], top: null })

      // 开播配置
      expect(await k.clickFooter('开播配置')).toBe(true)
      await until('开播配置在主窗口里打开', async () => (await app.js<string>('config', 'document.body.innerText').catch(() => '')).includes('都已保存'))
      let now = await shot(app)
      expect(now.windows).toBe(before.windows)
      expect(now.page).toEqual(before.page)
      expect(now.console).toEqual(before.console)
      const config = now.panels['config']!
      expect(config.visible).toBe(true)
      // 贴着控制台左边；百应页面左边留着一条没盖
      expect(config.bounds.x).toBe(0)
      expect(config.bounds.y).toBe(now.console.y)
      expect(config.bounds.width).toBeGreaterThanOrEqual(now.console.x)
      expect(config.bounds.height).toBe(now.console.height - 1)
      expect(await innerWidth(app, 'page')).toBe(widths.page)
      expect(await innerWidth(app, 'console')).toBe(widths.console)
      expect(await panels(app)).toMatchObject({ open: ['config'], top: 'config' })
      await until('底部“开播配置”亮起来', async () => (await footer(app))['开播配置']?.includes('is-open'))

      // 面板开着，软件照常在百应页面上点
      await k.recordInput()
      await k.resume()
      const done = await k.sayAndConfirm(3, Date.now())
      expect(done.status).toBe('succeeded')
      await until('假页面上 3 号在讲解', async () => (await k.page()).explaining === 3)
      const downs = (await k.inputs()).filter((e) => e.type === 'mousedown' && e.at >= done.createdAt && e.at <= done.statusAt + 500)
      expect(downs).toHaveLength(1)
      await k.takeover()

      // 再开复盘：复盘在最上面，开播配置留着但不显示
      expect(await k.clickFooter('复盘')).toBe(true)
      await until('复盘打开', async () => (await app.js<string>('recap', 'document.body.innerText').catch(() => '')).includes('下播复盘'))
      now = await shot(app)
      expect(now.windows).toBe(before.windows)
      expect(now.panels['recap']!.visible).toBe(true)
      expect(now.panels['config']!.visible).toBe(false)
      expect(now.panels['recap']!.bounds).toEqual(config.bounds)
      expect(await panels(app)).toMatchObject({ open: ['config', 'recap'], top: 'recap' })
      await until('底部按钮跟着变', async () => {
        const f = await footer(app)
        return f['复盘']?.includes('is-open') && f['开播配置']?.includes('is-behind')
      })

      // 切换不丢草稿，关闭单页总是回到直播，不会弹出上次访问的页面。
      expect(await k.clickFooter('开播配置')).toBe(true)
      expect(await clickIn(app, 'config', '[data-tab="explain"]')).toBe(true)
      await until('改了一处', async () => {
        const text = await app.js<string>('config', `document.querySelector('.save-state').textContent`)
        if (text.includes('有没保存的修改')) return true
        await clickIn(app, 'config', '.content input[type="checkbox"]')
        return false
      })
      expect(await k.clickFooter('复盘')).toBe(true)
      expect(await clickIn(app, 'recap', '.rc-close')).toBe(true)
      await until('复盘关掉了', () => gone(app, 'recap'))
      expect((await shot(app)).panels['config']!.visible).toBe(false)
      expect(await panels(app)).toMatchObject({ current: 'live', top: null })
      expect(await k.clickFooter('开播配置')).toBe(true)
      await until('回到配置', async () => (await shot(app)).panels['config']!.visible)
      expect(await panels(app)).toMatchObject({ open: ['config'], top: 'config' })
      expect(await app.js<string>('config', `document.querySelector('.save-state').textContent`)).toContain('有没保存的修改')

      // 有没保存的：点“关闭”先问
      expect(await clickIn(app, 'config', '.topbar .panel-close')).toBe(true)
      await until('问要不要保存', () => app.js<boolean>('config', `!!document.querySelector('[role="alertdialog"]')`))
      expect(await panels(app)).toMatchObject({ open: ['config'], top: 'config' })
      expect(await clickIn(app, 'config', '.modal .primary')).toBe(true)
      expect(await gone(app, 'config')).toBe(false)
      // 运营直接关主窗口时主进程问得到同一句提醒
      expect(await clickIn(app, 'config', '.topbar .panel-close')).toBe(true)
      expect(await clickIn(app, 'config', '.modal .danger')).toBe(true)
      await until('开播配置关掉了', () => gone(app, 'config'))
      now = await shot(app)
      expect(now).toEqual({ ...before, panels: { config: null, recap: null, feedback: null } })
      expect(await panels(app)).toMatchObject({ open: [], top: null })
      await until('底部按钮都不亮了', async () => Object.values(await footer(app)).every((c) => !c.includes('is-open') && !c.includes('is-behind')))
      expect(await innerWidth(app, 'page')).toBe(widths.page)

      // 提词屏还是独立窗口
      expect(await k.clickFooter('提词屏')).toBe(true)
      await until('提词屏打开', async () => (await k.prompterText().catch(() => '')).length > 0)
      expect((await shot(app)).windows).toBe(before.windows + 1)
      expect(await panels(app)).toMatchObject({ open: [], top: null })
      expect(await k.problems()).toEqual({ blocked: [], mainErrors: [], uiErrors: [] })
    } finally {
      await app.close()
    }
  })

  it('统一导航在七个页面之间切换，保留反馈草稿和百应会话，不增开业务窗', async () => {
    requireBuild()
    const app = await launchApp({ config: mockConfig() })
    try {
      const before = await shot(app)
      const id = await app.run("return h.need('page').id")
      const go = async (name: string): Promise<void> => {
        await app.js('navigation', `document.querySelector('[data-nav="${name}"]').click()`)
        await until('当前页变为' + name, () => app.js('navigation', `!!document.querySelector('[data-nav="${name}"][aria-current="page"]')`))
        const host = name === 'media' || name === 'products' ? 'config' : name
        if (host !== 'live' && host !== 'baiying') {
          await until('工作区已加载', async () => (await shot(app)).panels[host]?.visible === true)
        } else {
          // 导航先高亮，原页需撤销旧操作并还原滚动后才会显示。
          await until('原页恢复可见', () => app.run<boolean>(`
            const wc = h.need('page')
            return h.electron.BaseWindow.getAllWindows().some(w => w.contentView.children.some(v => v.webContents === wc && v.getVisible()))
          `))
        }
        const now = await shot(app)
        expect(now.windows).toBe(before.windows)
        expect(now.win).toEqual(before.win)
        expect(await app.run("return h.need('page').id")).toBe(id)
        const visible = Object.entries(now.panels).filter(([, v]) => v?.visible).map(([key]) => key)
        expect(visible).toEqual(['live', 'baiying'].includes(name) ? [] : [host])
      }
      await until('导航就绪', () => app.js('navigation', "document.querySelectorAll('[data-nav]').length === 7"))
      await go('feedback')
      await until('反馈已打开', () => app.js('feedback', "!!document.querySelector('textarea')"))
      await app.js('feedback', `(() => {
        const area = document.querySelector('textarea')
        Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(area, '暂存这一段')
        area.dispatchEvent(new Event('input', { bubbles: true }))
      })()`)
      for (const section of ['products', 'media', 'explain']) {
        await go(section === 'explain' ? 'config' : section)
        await until('设置页对应正确', () => app.js('config', `!!document.querySelector('[data-page="${section}"]:not([hidden])')`))
      }
      expect(await clickIn(app, 'config', '[data-tab="computer"]')).toBe(true)
      await until('这台电脑仍有更新入口', () => app.js('config', "document.body.innerText.includes('检查更新')"))
      expect(await app.js('config', "document.body.innerText.includes('百应页面放进独立窗口')")).toBe(false)
      await go('recap')
      await go('baiying')
      expect((await shot(app)).page!.width).toBeGreaterThan(before.page!.width)
      await go('live')
      expect((await shot(app)).page).toEqual(before.page)
      await go('feedback')
      expect(await app.js('feedback', "document.querySelector('textarea').value")).toBe('暂存这一段')
      await go('live')
      expect(await kit(app).problems()).toEqual({ blocked: [], mainErrors: [], uiErrors: [] })
    } finally {
      await app.close()
    }
  })

  it('运营直接关主窗口：开播配置有没保存的修改就先问，没有就直接退出', async () => {
    requireBuild()
    const closeMain = "h.electron.BaseWindow.getAllWindows().find((w) => w.getTitle() === '无人中控台').close()"
    const exited = (app: App): Promise<boolean> => app.run('return 1').then(() => false, () => true)
    // 把系统的提示框换成记下来、按预先定好的回答（真弹出来没人点）
    const fakeDialog = `h.asked = []; h.answer = 0; h.electron.dialog.showMessageBox = async (...args) => { h.asked.push(args[args.length - 1]); return { response: h.answer } }`
    // 讲解是“确认”档时“讲解”页才有可以勾的项（和第一条用的配置一样）
    let app = await launchApp({ config: mockConfig({ levels: { F1: 'hint', F2: 'confirm', F3: 'hint' } }) })
    try {
      const k = kit(app)
      await app.run(fakeDialog)
      expect(await k.clickFooter('开播配置')).toBe(true)
      await until('开播配置打开', async () => (await app.js<string>('config', 'document.body.innerText').catch(() => '')).includes('都已保存'))
      expect(await clickIn(app, 'config', '[data-tab="explain"]')).toBe(true)
      await until('改了一处', async () => {
        const text = await app.js<string>('config', `document.querySelector('.save-state').textContent`)
        if (text.includes('有没保存的修改')) return true
        await clickIn(app, 'config', '.content input[type="checkbox"]')
        return false
      })
      // 在复盘页关闭主窗口，回到配置页提示保存，选“回去保存”不退出。
      expect(await k.clickFooter('复盘')).toBe(true)
      await until('复盘在最上面', async () => (await panels(app)).top === 'recap')
      await app.run(closeMain)
      const asked = await until('问了一句', async () => {
        const list = await app.run<Array<{ message: string; detail: string; buttons: string[] }>>('return h.asked')
        return list.length > 0 && list
      })
      expect(asked).toHaveLength(1)
      expect(asked[0]!.message).toContain('还有没保存的修改')
      expect(asked[0]!.detail).toContain('有没保存的修改')
      expect(asked[0]!.buttons).toEqual(['回去保存', '不保存，直接退出'])
      await new Promise((r) => setTimeout(r, 500))
      expect(await exited(app)).toBe(false)
      expect(await panels(app)).toMatchObject({ open: ['config', 'recap'], top: 'config' })
      expect(await app.js<string>('config', `document.querySelector('.save-state').textContent`)).toContain('有没保存的修改')
      // 选“不保存，直接退出”：退出
      await app.run('h.answer = 1')
      await app.run(closeMain).catch(() => undefined)
      await until('软件退出了', () => exited(app))
    } finally {
      await app.close()
    }

    // 开播配置开着但都保存了：不问，直接退出
    app = await launchApp({ config: mockConfig() })
    try {
      const k = kit(app)
      await app.run(fakeDialog)
      expect(await k.clickFooter('开播配置')).toBe(true)
      await until('开播配置打开', async () => (await app.js<string>('config', 'document.body.innerText').catch(() => '')).includes('都已保存'))
      await app.run(closeMain).catch(() => undefined)
      await until('软件退出了', () => exited(app))
    } finally {
      await app.close()
    }
  })

  it('切换工作区后，百应页面还在画', async () => {
    requireBuild()
    // 完全不显示的窗口本来就不画，测不出来：这一条让窗口显示出来（不激活、不抢键盘焦点）
    const app = await launchApp({ config: mockConfig(), env: { WZK_WINDOW: 'inactive' } })
    try {
      const k = kit(app)
      /** 一秒里百应页面画了几帧；一帧都不画时 1.5 秒后返回 0 */
      const frames = (): Promise<number> =>
        app.js<number>('page', `new Promise((resolve) => {
          let n = 0
          const start = performance.now()
          const tick = () => { n++; if (performance.now() - start < 1000) requestAnimationFrame(tick); else resolve(n) }
          requestAnimationFrame(tick)
          setTimeout(() => resolve(n), 1500)
        })`)
      const open = await frames()
      expect(await k.clickFooter('开播配置')).toBe(true)
      await until('开播配置打开', async () => (await app.js<string>('config', 'document.body.innerText').catch(() => '')).includes('都已保存'))
      await new Promise((r) => setTimeout(r, 1500))
      const covered = await frames()
      console.log(`百应页面每秒画的帧数：直播控制 ${open}，开播配置 ${covered}`)
      // 这台机器上窗口本来就不怎么画（没有显示器的测试机）时比不出来，只记数
      if (open >= 10) expect(covered).toBeGreaterThanOrEqual(open / 2)
      // 首个采样窗口里可能仍有满速的帧。原问题在隐藏 3～4 秒后才稳定出现。
      await new Promise(r => setTimeout(r, 3000))
      const sustained = await frames()
      console.log(`开播配置持续打开后每秒画的帧数：${sustained}`)
      if (open >= 10) expect(sustained).toBeGreaterThanOrEqual(open / 2)
      expect(await clickIn(app, 'config', '.topbar .panel-close')).toBe(true)
      await until('返回直播控制', () => gone(app, 'config'))
      if (open >= 10) expect(await frames()).toBeGreaterThanOrEqual(open / 2)
    } finally {
      await app.close()
    }
  })
})
