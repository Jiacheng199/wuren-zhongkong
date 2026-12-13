/**
 * 后台操作页第 0 步：百应页面放进独立窗口（WZK_PAGE_WINDOW=1）。
 * - 换了承载方式，确认档讲解照常：待确认 → 确认 → 页面被点一次 → 回读成功。
 * - 收到后台后照常能点。
 * - 从后台调出：自动暂停（来源“查看百应页面”），要运营手动恢复。
 * - 没开独立窗口时：状态是“嵌在主窗口里”，收到后台被拒绝。
 * 注：联调里窗口都不显示（WZK_WINDOW=hidden），这里验证的是接线和点击，不是“透明窗口还在不在渲染”——那要在真机上看。
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { launchApp, until, type App } from './app'
import { enabled, kit, mockConfig, requireBuild } from './kit'

interface PageWindowState {
  separate: boolean
  summoned: boolean
}
const pageState = (app: App): Promise<PageWindowState> => app.js('console', 'window.wzk.getPageWindowState()')
const setSummoned = (app: App, summoned: boolean): Promise<{ ok: boolean; message?: string; state: PageWindowState }> =>
  app.js('console', `window.wzk.setPageSummoned(${String(summoned)})`)

describe.skipIf(!enabled)('联调：百应页面在独立窗口里（后台操作页第 0 步）', () => {
  let app: App
  let k: ReturnType<typeof kit>

  beforeAll(async () => {
    requireBuild()
    app = await launchApp({
      config: mockConfig({ levels: { F1: 'hint', F2: 'confirm', F3: 'hint' } }),
      replay: ['00:10 讲解3号链接', '00:30 讲解7号链接'].join('\n'),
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

  it('调出状态下：讲解 3 号 → 确认 → 页面被点一次 → 回读成功', async () => {
    await k.resume()
    const pending = await k.waitPending('讲解 3 号', (r) => r.kind === 'explain' && r.cartIndex === 3, 20_000)
    await k.confirm(pending)
    const done = await k.waitRecent('讲解 3 号有结果', (r) => r.id === pending.id && (r.status === 'succeeded' || r.status === 'failed'))
    expect(done.status).toBe('succeeded')
    expect((await k.page()).explaining).toBe(3)
    expect((await k.page()).clicks).toBe(1)
  })

  it('收到后台：不暂停；讲解 7 号照常能点', async () => {
    const r = await setSummoned(app, false)
    expect(r).toMatchObject({ ok: true, state: { separate: true, summoned: false } })
    expect((await k.state()).mode).toBe('running')
    const pending = await k.waitPending('讲解 7 号', (x) => x.kind === 'explain' && x.cartIndex === 7, 30_000)
    await k.confirm(pending)
    const done = await k.waitRecent('讲解 7 号有结果', (x) => x.id === pending.id && (x.status === 'succeeded' || x.status === 'failed'))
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
