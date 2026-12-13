import { describe, expect, it, vi } from 'vitest'

vi.mock('electron', () => ({ app: { isPackaged: false }, BaseWindow: class {}, BrowserWindow: class {}, WebContentsView: class {}, screen: {}, shell: {} }))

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

describe('独立窗口模式下两个窗口的摆放', () => {
  const page = { x: 0, y: 0, width: 1500, height: 900 }
  const consoleWin = { x: 0, y: 0, width: 460, height: 940 }
  const inside = (r: { x: number; y: number; width: number; height: number }, a: typeof r): boolean =>
    r.x >= a.x && r.y >= a.y && r.x + r.width <= a.x + a.width && r.y + r.height <= a.y + a.height

  it('屏幕够宽：并排居中，控制台紧挨着百应页面右边', async () => {
    const { placeSideBySide } = await import('./windows')
    const area = { x: 0, y: 0, width: 2560, height: 1400 }
    const r = placeSideBySide(area, page, consoleWin)
    expect(r.page).toEqual({ x: 300, y: 250, width: 1500, height: 900 })
    expect(r.console).toEqual({ x: 1800, y: 230, width: 460, height: 940 })
  })

  it('1920×1080：放不下并排，控制台贴右边，两个窗口都整个在屏幕里', async () => {
    const { placeSideBySide } = await import('./windows')
    const area = { x: 0, y: 0, width: 1920, height: 1040 }
    const r = placeSideBySide(area, page, consoleWin)
    expect(r.page.x).toBe(0)
    expect(r.console.x).toBe(1460)
    expect(inside(r.page, area) && inside(r.console, area)).toBe(true)
  })

  it('缩放 150%（可用区域 1280×680）：窗口缩到不超过屏幕，仍然都在屏幕里', async () => {
    const { placeSideBySide } = await import('./windows')
    const area = { x: 0, y: 0, width: 1280, height: 680 }
    const r = placeSideBySide(area, page, consoleWin)
    expect(r.page).toEqual({ x: 0, y: 0, width: 1280, height: 680 })
    expect(r.console).toEqual({ x: 820, y: 0, width: 460, height: 680 })
    expect(inside(r.page, area) && inside(r.console, area)).toBe(true)
  })

  it('任务栏在左边或上边（可用区域不从 0 开始）也算对', async () => {
    const { placeSideBySide } = await import('./windows')
    const area = { x: 60, y: 30, width: 1860, height: 1050 }
    const r = placeSideBySide(area, page, consoleWin)
    expect(inside(r.page, area) && inside(r.console, area)).toBe(true)
  })
})
