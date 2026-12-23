/**
 * 链路 34：百应“检测到您长时间未操作”保护弹窗只读识别、自动切回原百应页并清晰告警（RD-0066）。
 *
 * 真实 Electron 联调验证：
 * 1. 当原百应直播工作页被藏在后台（如运营打开了其他业务页大屏 `screen.html` 或业务面板）且引擎运行中时；
 * 2. 原百应页弹出“检测到您长时间未操作 — 为保障您的账号安全，系统已自动唤起保护机制”全屏遮罩（`window.__mock.setIdleModal(true)`）；
 * 3. 软件严格只读、绝不自动点击平台安全弹窗，同时立即：
 *    - 暂停自动操作（`mode === 'paused'`, `pausedBy === 'pageSummoned'`）；
 *    - 发出 `pageBlocked`（百应弹窗遮挡）大白话告警；
 *    - 自动切回原百应工作页（`active === 0` 且原工作页恢复可见），让运营一眼看到弹窗里的“恢复”按钮；
 * 4. 运营手动点击百应弹窗里的“恢复”按钮关闭遮罩后，`pageBlocked` 告警自动清除，但引擎仍保持 `paused`（必须由运营手动点控制台“恢复”）。
 */
import { describe, expect, it } from 'vitest'
import { launchWithScreen, until } from './app'
import { enabled, kit, mockConfig, requireBuild } from './kit'

describe.skipIf(!enabled)('联调：百应长时间未操作保护弹窗识别与自动切回原页（RD-0066）', { timeout: 75_000 }, () => {
  it('隐藏原页弹出“检测到您长时间未操作”保护框：零点击、立刻暂停发 pageBlocked 告警并切回原页，人工关弹窗后自动清告警且不自动恢复', async () => {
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
        home.sendInputEvent = e => { if (e.type === 'mouseDown' || e.type === 'mouseUp') h.frontClicks++; send(e) }
      `)

      // 恢复引擎运行中（此时原百应工作页藏在 screen.html 大屏标签后面）
      await k.resume()
      expect(await app.run<boolean>('return h.originalHidden()')).toBe(true)

      // 在隐藏的原百应工作页上弹出“检测到您长时间未操作”保护弹窗
      await app.js('page', 'window.__mock.setIdleModal(true); true')

      // 1. 立即暂停 + 发出专用 pageBlocked 大白话告警 + 控制台展示“百应弹窗遮挡”
      await until('引擎立刻因保护弹窗暂停并发出 pageBlocked 告警', async () => {
        const st = await k.state()
        return (
          st.mode === 'paused' &&
          st.pausedBy === 'pageSummoned' &&
          st.alerts.some((a) => a.code === 'pageBlocked' && a.message.includes('检测到您长时间未操作'))
        )
      }, 15_000)

      await until('控制台显示“百应弹窗遮挡”中文标签', async () => {
        const text = await k.consoleText()
        return text.includes('百应弹窗遮挡') && text.includes('检测到您长时间未操作')
      }, 10_000)

      // 2. 主窗口自动把原百应工作页切回前台可见（不再藏在 screen.html 后面）
      await until('原百应工作页已自动切回前台可见', async () => {
        const visible = await app.run<boolean>(`
          const page = h.need('page')
          const host = h.electron.BaseWindow.getAllWindows().find(w => w.contentView.children.some(v => v.webContents === page))
          const original = host.contentView.children.find(v => v.webContents === page)
          return !!original && original.getVisible()
        `)
        return visible
      }, 10_000)

      // 3. 安全红线：软件绝不点击百应保护弹窗，弹窗仍保留等待人工点击
      expect(await app.run<number>('return h.frontClicks')).toBe(0)
      expect(await app.js<boolean>('page', '!!window.__mock.state.idleModal')).toBe(true)

      // 4. 模拟运营本人点击百应弹窗里的“恢复”按钮关闭保护遮罩
      await app.js(
        'page',
        `(() => {
          const btn = document.querySelector('.auxo-modal-wrap button');
          if (!btn) return false;
          btn.click();
          return true;
        })()`
      )

      // 告警自动收掉，但引擎绝不自动恢复运行（须由运营手动点控制台“恢复”）
      await until('人工关闭百应保护弹窗后 pageBlocked 告警自动清除', async () => {
        const st = await k.state()
        return !st.alerts.some((a) => a.code === 'pageBlocked')
      }, 10_000)

      const afterClear = await k.state()
      expect(afterClear.mode).toBe('paused')
      expect(await app.run<number>('return h.frontClicks')).toBe(0)
      expect(await k.problems()).toEqual({ blocked: [], mainErrors: [], uiErrors: [] })
    } finally {
      await app.close()
    }
  })
})
