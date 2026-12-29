/**
 * 链路 34：百应“检测到您长时间未操作”闲置保护弹窗自动点击“恢复”与安全降级护栏（RD-0072 / RD-0066）。
 *
 * 真实 Electron 联调验证：
 * 1. 运行中 + 原百应工作页藏在后台（如运营在看 screen.html 大屏）：
 *    弹出闲置保护弹窗 -> 软件自动经由 webContents.sendInputEvent 点击唯一“恢复”按钮 1 次 ->
 *    弹窗关闭、保持 running 不暂停、原页保持隐藏不打扰前台、无残留 pageBlocked 告警、写可审计日志。
 * 2. 暂停态安全红线 + 恢复即自动处理：
 *    暂停态下弹出闲置保护弹窗 -> 严格 0 次点击、发出 pageBlocked 提示；
 *    随后运营点击控制台“恢复”进入 running -> 软件立刻自动点击弹窗“恢复”关闭遮罩并清告警。
 * 3. 普通非闲置弹窗（?fault=covered / openOverlay）绝不误点（0 次点击）；
 *    若闲置保护弹窗点“恢复”后无法关闭（sticky）-> 最多点击 1 次即立刻降级：暂停（pageSummoned）、
 *    自动把原百应页切回前台可见并发出 pageBlocked 告警；人工关闭后清告警且绝不自动恢复运行。
 */
import { describe, expect, it } from 'vitest'
import { launchWithScreen, until } from './app'
import { enabled, kit, mockConfig, requireBuild } from './kit'

describe.skipIf(!enabled)('联调：百应长时间未操作保护弹窗自动点击“恢复”与降级护栏（RD-0072）', { timeout: 90_000 }, () => {
  it('运行中隐藏原页弹出闲置保护弹窗：自动点击“恢复”关闭、保持运行不打扰前台且记录审计日志', async () => {
    requireBuild()
    const app = await launchWithScreen({
      config: mockConfig({ products: [] }),
      replay: '01:59 欢迎大家'
    })
    try {
      const k = kit(app)
      await app.run(`
        const home = h.home = h.need('page')
        h.frontClicks = 0
        const send = home.sendInputEvent.bind(home)
        home.sendInputEvent = e => { if (e.type === 'mouseDown') h.frontClicks++; send(e) }
      `)

      await k.resume()
      expect(await app.run<boolean>('return h.originalHidden()')).toBe(true)

      // 隐藏的原百应工作页弹出闲置保护弹窗
      await app.js('page', 'window.__mock.setIdleModal(true); true')

      // 软件自动经由 sendInputEvent 点击“恢复”并确认弹窗关闭
      await until('闲置保护弹窗被自动点击“恢复”并关闭', async () => {
        const clicks = await app.run<number>('return h.frontClicks')
        const open = await app.js<boolean>('page', '!!window.__mock.state.idleModal')
        return clicks === 1 && !open
      }, 15_000)

      // 保持运行中、不打扰前台大屏标签、无残留 pageBlocked 告警
      const st = await k.state()
      expect(st.mode).toBe('running')
      expect(st.alerts.some((a) => a.code === 'pageBlocked')).toBe(false)
      expect(await app.run<boolean>('return h.originalHidden()')).toBe(true)

      await until('操作日志记录自动点击保护弹窗“恢复”成功', async () => {
        const logs = await app.js<Array<{ summary: string }>>('console', 'window.wzk.recentLogs(50)')
        return logs.some((l) => l.summary.includes('已自动点击百应“长时间未操作”保护弹窗“恢复”并确认关闭'))
      }, 10_000)

      expect(await app.run<number>('return h.frontClicks')).toBe(1)
      expect(await k.problems()).toEqual({ blocked: [], mainErrors: [], uiErrors: [] })
    } finally {
      await app.close()
    }
  })

  it('暂停态严格零点击；运营点控制台“恢复”后立刻自动点击保护弹窗“恢复”并清除告警', async () => {
    requireBuild()
    const app = await launchWithScreen({
      config: mockConfig({ products: [] }),
      replay: '01:59 欢迎大家'
    })
    try {
      const k = kit(app)
      await app.run(`
        const home = h.home = h.need('page')
        h.frontClicks = 0
        const send = home.sendInputEvent.bind(home)
        home.sendInputEvent = e => { if (e.type === 'mouseDown') h.frontClicks++; send(e) }
      `)

      // 启动默认处于暂停态，此时弹出闲置保护弹窗
      expect((await k.state()).mode).toBe('paused')
      await app.js('page', 'window.__mock.setIdleModal(true); true')

      await until('暂停态发出 pageBlocked 提示且不自动点击', async () => {
        const st = await k.state()
        return st.alerts.some((a) => a.code === 'pageBlocked' && a.message.includes('当前已暂停，软件未点击'))
      }, 15_000)

      expect(await app.run<number>('return h.frontClicks')).toBe(0)
      expect(await app.js<boolean>('page', '!!window.__mock.state.idleModal')).toBe(true)

      // 运营点击控制台“恢复”进入运行态 -> 软件立刻自动点击弹窗“恢复”并清告警
      await k.resume()
      await until('切入运行态后自动点击“恢复”关闭弹窗并清除 pageBlocked 告警', async () => {
        const clicks = await app.run<number>('return h.frontClicks')
        const open = await app.js<boolean>('page', '!!window.__mock.state.idleModal')
        const st = await k.state()
        return clicks === 1 && !open && st.mode === 'running' && !st.alerts.some((a) => a.code === 'pageBlocked')
      }, 15_000)

      expect(await k.problems()).toEqual({ blocked: [], mainErrors: [], uiErrors: [] })
    } finally {
      await app.close()
    }
  })

  it('普通弹窗挡住讲解按钮：不点弹窗，暂停、把原页调到前面，并且有一条告警写明是被弹窗挡住', async () => {
    requireBuild()
    const app = await launchWithScreen({ config: mockConfig({ products: [] }), replay: '01:59 欢迎大家' })
    try {
      const k = kit(app)
      await k.resume()
      await app.js('page', 'window.__mock.openOverlay(); true')
      await app.js('console', 'window.wzk.explainNow(2)')
      await until('暂停并调到前面', async () => (await k.state()).pausedBy === 'pageSummoned' && !(await app.run<boolean>('return h.originalHidden()')), 20_000)
      const { alerts } = await k.state()
      expect(alerts.filter((a) => a.message.includes('弹窗'))).toHaveLength(1)
      expect(alerts[0]!.message).toMatch(/弹窗.*软件已暂停.*调到了前面/)
      expect(await app.js<boolean>('page', '!!window.__mock.state.overlay')).toBe(true)
      // 关掉弹窗、点了恢复，这条就收掉
      await app.js('page', 'window.__mock.closeOverlay(); true')
      await k.resume()
      expect((await k.state()).alerts.filter((a) => a.message.includes('弹窗'))).toEqual([])
      expect(await k.problems()).toEqual({ blocked: [], mainErrors: [], uiErrors: [] })
    } finally {
      await app.close()
    }
  })

  it('普通弹窗绝不误点；闲置保护弹窗无法关闭（sticky）时仅点 1 次并立即降级暂停、切回原页与告警', async () => {
    requireBuild()
    const app = await launchWithScreen({
      config: mockConfig({ products: [] }),
      replay: '01:59 欢迎大家'
    })
    try {
      const k = kit(app)
      await app.run(`
        const home = h.home = h.need('page')
        h.frontClicks = 0
        const send = home.sendInputEvent.bind(home)
        home.sendInputEvent = e => { if (e.type === 'mouseDown') h.frontClicks++; send(e) }
      `)

      await k.resume()
      expect(await app.run<boolean>('return h.originalHidden()')).toBe(true)

      // 1. 普通遮罩弹窗（平台公告）绝不自动点击
      await app.js('page', 'window.__mock.openOverlay(); true')
      await new Promise((r) => setTimeout(r, 800))
      expect(await app.run<number>('return h.frontClicks')).toBe(0)
      expect(await app.js<boolean>('page', '!!window.__mock.state.overlay')).toBe(true)
      await app.js('page', 'window.__mock.closeOverlay(); true')

      // 2. 无法关闭的闲置保护弹窗（sticky=true）-> 最多点击 1 次后立刻降级暂停、切回原页并发告警
      await app.js('page', 'window.__mock.setIdleModal(true, { sticky: true }); true')

      await until('点击无效后降级暂停、发出 pageBlocked 告警并切回原页', async () => {
        const st = await k.state()
        const visible = await app.run<boolean>(`
          const page = h.need('page')
          const host = h.electron.BaseWindow.getAllWindows().find(w => w.contentView.children.some(v => v.webContents === page))
          const original = host.contentView.children.find(v => v.webContents === page)
          return !!original && original.getVisible()
        `)
        const ok = visible && st.mode === 'paused' && st.pausedBy === 'pageSummoned' && st.alerts.some((a) => a.code === 'pageBlocked' && a.message.includes('未成功'))
        // 等不到时写清停在哪一步
        if (!ok) throw new Error(JSON.stringify({ visible, mode: st.mode, pausedBy: st.pausedBy, alerts: st.alerts.map((a) => a.message.slice(0, 40)), clicks: await app.run('return h.frontClicks') }))
        return true
      }, 15_000)

      // 最多点击 1 次（防死循环）
      expect(await app.run<number>('return h.frontClicks')).toBe(1)
      expect(await app.js<boolean>('page', '!!window.__mock.state.idleModal')).toBe(true)

      // 页面之后每次有变化都会再报一遍弹窗还在：告警要一直写“未成功”，不能改口说没点过（RD-0098）
      for (let i = 0; i < 3; i++) {
        const before = (await k.state()).onlineCount
        await app.js('page', 'window.__mock.setOnline(window.__mock.state.online + 1000); true')
        await until('控制台收到弹窗还在时的下一次读数', async () => (await k.state()).onlineCount !== before)
        const messages = (await k.state()).alerts.filter((a) => a.code === 'pageBlocked').map((a) => a.message)
        expect(messages).toHaveLength(1)
        expect(messages[0]).toContain('未成功')
      }

      // 人工关闭弹窗后告警自动清除，但引擎保持 paused（不自动恢复）
      await app.js('page', 'window.__mock.setIdleModal(false); true')
      await until('人工关闭后自动清除 pageBlocked 告警', async () => {
        const st = await k.state()
        return !st.alerts.some((a) => a.code === 'pageBlocked')
      }, 10_000)

      expect((await k.state()).mode).toBe('paused')
      expect(await app.run<number>('return h.frontClicks')).toBe(1)
      expect(await k.problems()).toEqual({ blocked: [], mainErrors: [], uiErrors: [] })
    } finally {
      await app.close()
    }
  })
})
