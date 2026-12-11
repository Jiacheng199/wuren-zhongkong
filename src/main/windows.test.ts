import { describe, expect, it, vi } from 'vitest'

vi.mock('electron', () => ({ app: { isPackaged: false }, BaseWindow: class {}, BrowserWindow: class {}, WebContentsView: class {}, shell: {} }))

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
