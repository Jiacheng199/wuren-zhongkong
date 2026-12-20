import { expect, it } from 'vitest'
import { launchWithScreen, until } from './app'
import { enabled, kit, mockConfig, requireBuild } from './kit'

it.skipIf(!enabled)('自动续弹只更新状态条，窄屏可停止，手动再弹保留在最近操作', { timeout: 75_000 }, async () => {
  requireBuild()
  const app = await launchWithScreen({
    config: mockConfig({ levels: { F1: 'hint', F2: 'confirm', F3: 'hint' }, keepExplain: { enabled: true, intervalSec: 10 } }),
    replay: '00:59 欢迎大家'
  }, true)
  try {
    const k = kit(app)
    await k.resume()
    const explain = () => app.js('console', 'window.wzk.explainNow(1)')
    expect(await explain()).toMatchObject({ ok: true })
    await until('开始持续讲解且首讲已回读', async () => {
      const state = await k.state()
      return state.keepExplain?.cartIndex === 1 && state.recent[0]?.status === 'succeeded'
    })
    const before = (await k.state()).recent
    expect(before[0]).toMatchObject({ kind: 'explain', status: 'succeeded' })
    await until('续弹成功后状态条更新', () => app.js('console', "document.querySelector('.keep-sub')?.textContent.includes('已再弹 1 次')"), 30_000)
    expect(await app.js('page', 'window.__mock.state.pops')).toEqual([1])
    expect((await k.state()).recent).toEqual(before)
    expect(await app.js('console', "document.querySelectorAll('.row-recent').length")).toBe(1)

    expect(await explain()).toMatchObject({ ok: true })
    await until('人工再弹可见', () => app.js('console', "document.querySelector('.row-recent')?.textContent.includes('再弹一次讲解卡')"))
    await until('人工再弹成功', async () => (await k.state()).recent[0]?.status === 'succeeded')
    expect((await k.state()).recent[0]).toMatchObject({ kind: 'explainPop', reason: { type: 'manual' } })
    await app.run(`
      const wc = h.need('console')
      wc.setBackgroundThrottling(false)
      h.electron.BaseWindow.getAllWindows().find(w => w.contentView.children.some(v => v.webContents === wc)).setSize(960,640)
      wc.setZoomFactor(1.5)
    `)
    await until('窄屏已放大', () => app.js('console', 'innerWidth <= 250'))
    const layout = await app.js<{ x: number; y: number; fit: boolean; clickable: boolean }>('console', `(() => {
      const bar = document.querySelector('.keep')
      const button = bar.querySelector('.keep-stop')
      const r = button.getBoundingClientRect()
      const x = r.x + r.width / 2, y = r.y + r.height / 2
      const fit = bar.scrollWidth <= bar.clientWidth && r.right <= innerWidth && r.bottom <= innerHeight
      return { x, y, fit, clickable: button.contains(document.elementFromPoint(x, y)) }
    })()`)
    expect(layout).toMatchObject({ fit: true, clickable: true })
    await app.run(`
      const zoom = h.need('console').getZoomFactor()
      await h.mouseClick('console', Math.round(arg.x * zoom), Math.round(arg.y * zoom))
    `, layout)
    await until('停止后显示接上入口', () => app.js('console', "!!document.querySelector('.keep-resume') && !document.querySelector('.keep')"))
    expect((await k.state()).keepExplain).toBeUndefined()
    await until('停止写入原始日志', async () => app.logs().some(l => l.kind === 'explainPop' && String(l.summary).includes('停止持续讲解')))
    expect(await k.problems()).toEqual({ blocked: [], mainErrors: [], uiErrors: [] })
  } finally {
    await app.close()
  }
})
