/**
 * 后台操作页第 0 步：百应页面放进独立窗口（WZK_PAGE_WINDOW=1）。
 * - 换了承载方式，确认档讲解照常：待确认 → 确认 → 页面被点一次 → 回读成功。
 * - 收到后台后照常能点。
 * - 从后台调出：自动暂停（来源“查看百应页面”），要运营手动恢复。
 * - 没开独立窗口时：状态是“嵌在主窗口里”，收到后台被拒绝。
 * 口令“讲解 3 号链接”“讲解 7 号链接”轮着说、一直说到测试结束，每一步等这一刻之后的那一句（不对启动后第几秒）。
 * 注：联调里窗口都不显示（WZK_WINDOW=hidden），这里验证的是接线和点击，不是“透明窗口还在不在渲染”——那要在真机上看。
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { launchApp, until, type App } from './app'
import { cycleScript, enabled, kit, mockConfig, requireBuild } from './kit'

interface PageWindowState {
  separate: boolean
  summoned: boolean
}
const pageState = (app: App): Promise<PageWindowState> => app.js('console', 'window.wzk.getPageWindowState()')
const setSummoned = (app: App, summoned: boolean): Promise<{ ok: boolean; message?: string; state: PageWindowState }> =>
  app.js('console', `window.wzk.setPageSummoned(${String(summoned)})`)

const consoleWindow = `
  const wc = h.need('console')
  const win = h.electron.BaseWindow.getAllWindows().find(w => w.contentView.webContents === wc)
  const root = win.contentView
`

async function checkFooter(app: App): Promise<void> {
  // 启动时原生布局还可能变化，每次都同时核对窗口、内容区和页面。
  await until('控制台视口跟随内容区', () => app.run<boolean>(consoleWindow + `
    const content = win.getContentBounds()
    const view = root.getBounds()
    const zoom = wc.getZoomFactor()
    const [width, height] = await h.js('console', '[innerWidth, innerHeight]')
    if (view.width > content.width + 2 || view.height > content.height + 2 ||
        Math.abs(width * zoom - view.width) > 2 || Math.abs(height * zoom - view.height) > 2) {
      throw new Error(JSON.stringify({ window: win.getBounds(), content, view, zoom, width, height }))
    }
    return true
  `))
  const visible = await app.js('console', `Array.from(document.querySelectorAll('.wzk-footer button'), b => {
    const r = b.getBoundingClientRect()
    return r.left >= 0 && r.right <= innerWidth && r.top >= 0 && r.bottom <= innerHeight &&
      document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2) === b
  })`)
  expect(visible).toEqual([true, true, true, true, true])
}

it.skipIf(!enabled)('独立控制台默认启动、缩放和重启时，底部五个入口完整可点', async () => {
  requireBuild()
  let app = await launchApp({ config: mockConfig(), env: { WZK_PAGE_WINDOW: '1' } })
  try {
    // 联调的窗口始终隐藏，需要允许渲染进程处理尺寸变化。
    await app.run("h.need('console').setBackgroundThrottling(false)")
    await checkFooter(app)
    // 模拟外窗先报告尺寸，随后菜单等占用 26 像素，内容区改变时外窗不再触发 resize。
    await app.run(consoleWindow + `
      const bounds = root.getBounds()
      root.setBounds({ ...bounds, height: bounds.height + 26 })
      win.emit('resize')
      root.setBounds(bounds)
    `)
    await checkFooter(app)
    // 用工作区的逻辑尺寸模拟 Windows 显示缩放和任务栏，包含低于原最小高度的屏幕。
    for (const [width, height, scaleFactor] of [[1536, 824, 1.25], [1280, 680, 1.5], [1024, 568, 1.5]]) {
      const fits = await app.run(consoleWindow + `
        const screen = h.electron.screen
        const display = screen.getDisplayMatching(win.getBounds())
        const { x, y } = display.workArea
        const workArea = { x, y, width: arg.width, height: arg.height }
        screen.emit('display-metrics-changed', {}, { ...display, workArea, scaleFactor: arg.scaleFactor }, ['workArea', 'scaleFactor'])
        const r = win.getBounds()
        return r.x >= x && r.y >= y && r.x + r.width <= x + arg.width && r.y + r.height <= y + arg.height
      `, { width, height, scaleFactor })
      expect(fits).toBe(true)
      await checkFooter(app)
    }

    await app.js('console', 'window.wzk.setAppSettings({ pageWindow: true })')
    await app.close({ keepData: true })
    app = await launchApp({ dataRoot: app.dataRoot })
    expect(await pageState(app)).toMatchObject({ separate: true, summoned: true })
    await app.run("h.need('console').setBackgroundThrottling(false)")
    await checkFooter(app)
    const point = await app.js('console', `(() => {
      const r = [...document.querySelectorAll('.wzk-footer button')].find(b => b.textContent.trim() === '开播配置').getBoundingClientRect()
      return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) }
    })()`)
    await app.run("await h.mouseClick('console', arg.x, arg.y)", point)
    await until('点击开播配置打开配置窗口', () => app.run<boolean>("return !!h.find('config')"))
  } finally {
    await app.close()
  }
})

describe.skipIf(!enabled)('联调：百应页面在独立窗口里（后台操作页第 0 步）', () => {
  let app: App
  let k: ReturnType<typeof kit>

  beforeAll(async () => {
    requireBuild()
    app = await launchApp({
      config: mockConfig({ levels: { F1: 'hint', F2: 'confirm', F3: 'hint' }, limits: { ...mockConfig().limits, explainDedupeSec: 0, confirmExpireSec: 5 } }),
      replay: cycleScript(['讲解3号链接', '讲解7号链接'], 3),
      env: { WZK_PAGE_WINDOW: '1' }
    })
    k = kit(app)
  })
  afterAll(async () => {
    await app?.close()
  })

  it('启动后：页面在独立窗口里，是调出状态', async () => {
    expect(await pageState(app)).toMatchObject({ separate: true, summoned: true })
    const status = await app.js<{ pageWindow?: boolean; pageWindowActive?: boolean; needsRestart: boolean }>('console', 'window.wzk.getAppSettings()')
    // 开发开关让它生效，但没保存：不提示要重开
    expect(status).toMatchObject({ pageWindow: false, pageWindowActive: true, needsRestart: false })
  })

  it('小窗口放大底栏字号和页面再恢复：五个入口都完整露出，中心可点', async ({ onTestFinished }) => {
    await app.run("h.need('console').setBackgroundThrottling(false)")
    onTestFinished(async () => {
      await app.run("h.need('console').setZoomFactor(1); h.need('console').setBackgroundThrottling(true)")
    })
    for (const [width, height, zoom] of [[380, 640, 1.5], [420, 680, 1.25], [460, 800, 1]] as const) {
      await app.run(consoleWindow + 'win.setSize(arg.width, arg.height)', { width, height })
      await app.js('console', `document.querySelector('.wzk-footer').style.fontSize = '${zoom * 100}%'`)
      await checkFooter(app)
      await app.js('console', "document.querySelector('.wzk-footer').style.fontSize = ''")
      await app.run("h.need('console').setZoomFactor(arg)", zoom)
      await checkFooter(app)
      await app.run("h.need('console').setZoomFactor(1)")
    }
  })

  it('调出状态下：讲解 3 号 → 确认 → 页面被点一次 → 回读成功', async () => {
    await k.resume()
    const done = await k.sayAndConfirm(3, Date.now())
    expect(done.status).toBe('succeeded')
    expect((await k.page()).explaining).toBe(3)
    expect((await k.page()).clicks).toBe(1)
  })

  it('收到后台：不暂停；讲解 7 号照常能点', async () => {
    const r = await setSummoned(app, false)
    expect(r).toMatchObject({ ok: true, state: { separate: true, summoned: false } })
    expect((await k.state()).mode).toBe('running')
    // 收到后台以后才说的那一句
    const done = await k.sayAndConfirm(7, Date.now())
    expect(done.status).toBe('succeeded')
    expect((await k.page()).explaining).toBe(7)
    expect((await k.page()).clicks).toBe(2)
  })

  it('控制台上有状态和按钮：点“查看百应页面”调出并暂停，点“收到后台”收回', async () => {
    const clickButton = (label: string): Promise<boolean> =>
      app.js('console', `(() => { const b = [...document.querySelectorAll('button')].find((x) => x.textContent.trim() === ${JSON.stringify(label)}); if (!b) return false; b.click(); return true })()`)
    await until('控制台显示页面在后台', async () => (await k.consoleText()).includes('百应页面：在后台'))
    expect(await clickButton('查看百应页面')).toBe(true)
    await until('页面调出来了', async () => (await pageState(app)).summoned)
    const paused = await until('引擎已暂停', async () => {
      const st = await k.state()
      return st.mode === 'paused' ? st : undefined
    })
    expect(paused.pausedBy).toBe('pageSummoned')
    await until('控制台写明是调出页面导致的暂停', async () => (await k.consoleText()).includes('你调出了百应页面'))
    await until('控制台显示页面显示中', async () => (await k.consoleText()).includes('百应页面：显示中'))
    expect(await clickButton('收到后台')).toBe(true)
    await until('页面收回去了', async () => !(await pageState(app)).summoned)
    // 收回不会自己恢复
    expect((await k.state()).mode).toBe('paused')
    await k.resume()
    expect((await k.state()).mode).toBe('running')
    // 为下一条用例回到“在后台”
    expect(await pageState(app)).toMatchObject({ separate: true, summoned: false })
  })

  it('从后台调出：自动暂停，来源是“查看百应页面”；再收回也不会自己恢复', async () => {
    const r = await setSummoned(app, true)
    expect(r).toMatchObject({ ok: true, state: { separate: true, summoned: true } })
    const paused = await until('引擎已暂停', async () => {
      const s = await k.state()
      return s.mode === 'paused' ? s : undefined
    })
    expect(paused.pausedBy).toBe('pageSummoned')
    await setSummoned(app, false)
    expect((await k.state()).mode).toBe('paused')
  })

  it('手动读全后下架一件商品：当前数量更新，原来的读全提示消失', async () => {
    const count = await app.js<number>('page', 'window.__mock.state.cart.length')
    await app.js('console', "document.querySelector('.op-read-btn').click()")
    await until('显示手动读取结果', () => app.js('console', `document.querySelector('.op-read-result')?.textContent.includes('一共 ${count} 个商品')`))
    await app.js('page', 'window.__mock.state.cart.pop(); window.__mock.enablePop()')
    await until('商品数量跟随页面变化', () => app.js('console', `document.querySelector('.op-read-text')?.textContent.includes('已读全，${count - 1} 个')`))
    expect(await app.js('console', "!!document.querySelector('.op-read-result')")).toBe(false)
  })
})

describe.skipIf(!enabled)('联调：没开独立窗口时（默认）', () => {
  let app: App

  beforeAll(async () => {
    requireBuild()
    app = await launchApp({ config: mockConfig() })
  })
  afterAll(async () => {
    await app?.close()
  })

  it('页面嵌在主窗口里；收到后台被拒绝，并说明原因', async () => {
    expect(await pageState(app)).toMatchObject({ separate: false, summoned: true })
    const r = await setSummoned(app, false)
    expect(r.ok).toBe(false)
    expect(r.message).toContain('嵌在主窗口里')
    expect(r.state).toMatchObject({ separate: false, summoned: true })
  })
})
