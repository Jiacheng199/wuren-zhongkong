import { describe, expect, it, vi } from 'vitest'

vi.mock('electron', () => ({ app: { isPackaged: false }, BaseWindow: class {}, BrowserWindow: class {}, View: class {}, WebContentsView: class {}, dialog: {}, ipcMain: {}, screen: {}, shell: {} }))

describe('内置浏览器的网址白名单', () => {
  it('只放行百应、抖店、抖音登录和抖音电商官网的 https 网址', async () => {
    const { isAllowedUrl } = await import('./windows')
    expect(isAllowedUrl('https://buyin.jinritemai.com/dashboard/live/control')).toBe(true)
    expect(isAllowedUrl('https://fxg.jinritemai.com/')).toBe(true)
    expect(isAllowedUrl('https://www.douyinec.com/')).toBe(true)
    expect(isAllowedUrl('https://sso.douyin.com/')).toBe(true)
    expect(isAllowedUrl('http://buyin.jinritemai.com/')).toBe(false)
    expect(isAllowedUrl('https://jinritemai.com.evil.example/')).toBe(false)
    expect(isAllowedUrl('https://example.com/')).toBe(false)
    expect(isAllowedUrl('file:///etc/passwd')).toBe(false)
  })
})

describe('主窗口工作区', () => {
  it.each([[1560, 900], [1320, 680], [1200, 640], [1024, 568], [960, 540]])('导航、工作区和控制台适应 %i × %i', async (width, height) => {
    const { workspaceLayout } = await import('./windows')
    const live = workspaceLayout({ width, height }, 'live')
    expect(live.page.width + live.console.width).toBe(width)
    expect(live.console.y + live.console.height).toBe(height)
    expect(live.showConsole).toBe(true)
    for (const name of ['products', 'media', 'config', 'recap', 'feedback'] as const) {
      const next = workspaceLayout({ width, height }, name)
      expect(next.page).toEqual(live.page)
      expect(next.navigation).toEqual(live.navigation)
      expect(next.workspace.y).toBe(next.navigation.height)
      expect(next.workspace.width).toBe(next.showConsole ? live.console.x : width)
      expect(next.workspace.height).toBeLessThan(live.page.height)
      expect(next.workspace.height).toBeGreaterThan(400)
    }
    const focused = workspaceLayout({ width, height }, 'baiying')
    expect(focused.page.width).toBe(width)
    expect(focused.showConsole).toBe(false)
    expect(focused.navigation).toEqual(live.navigation)
  })
})

it('业务网页只允许无凭据的可信 HTTPS 地址，登录与普通业务跳转分开', async () => {
  const {trustedPage} = await import('./webTabs')
  const {isLogin} = await import('../shared/webTabs')
  for (const url of ['javascript:alert(1)','data:text/html,test','file:///etc/passwd','https://user@buyin.jinritemai.com','https://buyin.jinritemai.com:8443','https://eviljinritemai.com','https://jinritemai.com.example.org','about:blank']) expect(trustedPage(url)).toBe(false)
  expect(isLogin(new URL('https://buyin.jinritemai.com/mpa/account/login'))).toBe(true)
  expect(isLogin(new URL('https://sso.douyin.com/'))).toBe(true)
  expect(isLogin(new URL('https://buyin.jinritemai.com/dashboard/live/screen'))).toBe(false)
})

it('隐藏工作页最小尺寸覆盖真实百应按钮右边缘，1124×773 与 1280×800 均会扩宽', async () => {
  const { hiddenWorkBounds, workPageMinimum } = await import('../shared/webTabs')
  // 真实百应现场实测：6 号“讲解”按钮 (1305, 673) 宽 68（右边缘 1373）、7 号 (1310, 401) 宽 68（右边缘 1378）
  expect(workPageMinimum.width).toBeGreaterThanOrEqual(1500)
  expect(workPageMinimum.height).toBeGreaterThanOrEqual(800)
  expect(hiddenWorkBounds({ x: 0, y: 102, width: 1124, height: 773 })).toEqual({ x: 0, y: 102, width: 1500, height: 800 })
  expect(hiddenWorkBounds({ x: 0, y: 102, width: 1280, height: 800 })).toEqual({ x: 0, y: 102, width: 1500, height: 800 })
  expect(hiddenWorkBounds({ x: 0, y: 102, width: 1024, height: 720 })).toEqual({ x: 0, y: 102, width: 1500, height: 800 })
  const wide = { x: 0, y: 102, width: 1600, height: 900 }
  expect(hiddenWorkBounds(wide)).toBe(wide)
})
