/**
 * 链路 32：客户端一键只读导出百应脱敏结构探针（RD-0064）。
 * 验证：在主窗口「反馈」面板点击「导出页面结构探针」→ 落盘严格脱敏 JSON（不含 URL query/本机路径/商品名/评论）
 * → 界面展示脱敏摘要与保存路径 → 全程零页面点击、不新开窗口、不干扰直播运行。
 */
import { existsSync, readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { launchApp, until } from './app'
import { enabled, kit, mockConfig, requireBuild } from './kit'

describe.skipIf(!enabled)('联调：一键只读导出百应脱敏结构探针（RD-0064）', { timeout: 75_000 }, () => {
  it('在反馈面板一键导出脱敏结构探针，落盘 JSON 剥离查询参数且全程零页面点击', async () => {
    requireBuild()
    const app = await launchApp({
      config: mockConfig({ products: [] }),
      replay: '01:59 欢迎大家'
    })
    try {
      const k = kit(app)
      await app.run(`
        const home = h.home = h.need('page')
        h.frontInputs = []
        const homeSend = home.sendInputEvent.bind(home)
        home.sendInputEvent = e => { h.frontInputs.push(e.type); homeSend(e) }
      `)
      // 注入带敏感查询参数的页面地址，核验导出产物绝不泄漏查询参数
      await k.switchPage('?live=1&static=1&secret_token=PROBE_SECRET_999&room_id=887766', { waitRead: false })
      await until('页面读到商品列表', async () => ((await k.state()).cart?.length ?? 0) > 0)

      // 打开主窗口内嵌「反馈」面板（不新开窗口）
      await app.js('navigation', "document.querySelector('[data-nav=feedback]').click(); true")
      await until('反馈面板出现探针导出按钮', () =>
        app.js<boolean>('feedback', "!!document.querySelector('[data-testid=\"export-page-probe\"]')")
      )

      // 点击一键导出（默认勾选直传，未配对 Mac 后台时应平滑提示“已存本机，Mac 后台未连接”）
      await app.js('feedback', "document.querySelector('[data-testid=\"export-page-probe\"]').click(); true")
      await until('反馈面板显示脱敏探针导出成功状态', async () => {
        const text = await app.js<string>('feedback', "document.querySelector('.fb-probe [role=\"status\"]')?.textContent ?? ''")
        return text.includes('Mac 后台未连接') && text.includes('页面清单-')
      }, 15_000)

      // 直接调用 IPC 校验结构化返回值与落盘 JSON 脱敏
      const res = await app.js<{
        ok: boolean
        file?: string
        uploaded?: string
        summary?: { page: string; live: boolean; cartCount: number; buttonGroups: number }
      }>('feedback', 'window.wzk.exportPageProbe({ upload: false, openFolder: false })')
      expect(res.ok).toBe(true)
      expect(res.uploaded).toBe('skipped')
      expect(res.file).toBeTruthy()
      expect(existsSync(res.file!)).toBe(true)
      expect(res.summary?.page).toBe('liveConsole')
      expect(res.summary?.live).toBe(true)
      expect((res.summary?.cartCount ?? 0) > 0).toBe(true)

      const rawJson = readFileSync(res.file!, 'utf8')
      expect(rawJson).not.toContain('PROBE_SECRET_999')
      expect(rawJson).not.toContain('887766')
      expect(rawJson).not.toContain('secret_token')
      const parsed = JSON.parse(rawJson) as { inventory: { url: string; format: number }; rulesCheck: { page: string; live: boolean } }
      expect(parsed.inventory.format).toBe(2)
      expect(parsed.inventory.url).not.toContain('?')
      expect(parsed.rulesCheck.page).toBe('liveConsole')
      expect(parsed.rulesCheck.live).toBe(true)

      // 全程只读：百应页面零输入事件、无异常问题
      expect(await app.run('return h.frontInputs')).toEqual([])
      expect(await k.problems()).toEqual({ blocked: [], mainErrors: [], uiErrors: [] })
    } finally {
      await app.close()
    }
  })
})
