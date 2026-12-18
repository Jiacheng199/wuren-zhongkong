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

describe('面板在主窗口里的位置（百应页面嵌在左边）', () => {
  it('没开面板：百应页面在左，控制台 420 宽在右', async () => {
    const { layoutEmbedded } = await import('./windows')
    expect(layoutEmbedded({ width: 1560, height: 900 })).toEqual({
      page: { x: 0, y: 0, width: 1140, height: 900 },
      console: { x: 1140, y: 0, width: 420, height: 900 }
    })
  })

  it('开了面板：百应页面和控制台的大小都不变，面板贴着控制台左边', async () => {
    const { layoutEmbedded } = await import('./windows')
    const before = layoutEmbedded({ width: 1920, height: 1000 })
    const r = layoutEmbedded({ width: 1920, height: 1000 }, 820)
    expect(r.page).toEqual(before.page)
    expect(r.console).toEqual(before.console)
    expect(r.panel).toEqual({ x: 1500 - 820, y: 0, width: 820, height: 1000 })
  })

  it('面板再宽也不把百应页面整个盖住：左边留一条', async () => {
    const { layoutEmbedded, PAGE_STRIP } = await import('./windows')
    for (const width of [1100, 1280, 1560, 1920]) {
      const r = layoutEmbedded({ width, height: 800 }, 1100)
      expect(r.panel!.x).toBeGreaterThanOrEqual(PAGE_STRIP)
      expect(r.panel!.x + r.panel!.width).toBe(r.console.x)
    }
    // 窗口最窄时（1100）面板也还有 500 多宽
    expect(layoutEmbedded({ width: 1100, height: 800 }, 1100).panel!.width).toBe(680 - PAGE_STRIP)
  })

  it('窗口小到放不下：面板宽度是 0，不出负数', async () => {
    const { layoutEmbedded } = await import('./windows')
    expect(layoutEmbedded({ width: 400, height: 600 }, 1100).panel).toEqual({ x: 0, y: 0, width: 0, height: 600 })
  })
})

describe('独立控制台窗口为放面板往左加宽', () => {
  const area = { x: 0, y: 0, width: 2560, height: 1400 }

  it('左边够宽：右边不动，往左加宽 1000', async () => {
    const { expandForPanel } = await import('./windows')
    const win = { x: 2000, y: 200, width: 460, height: 940 }
    expect(expandForPanel(area, win, 1000)).toEqual({ x: 1000, y: 200, width: 1460, height: 940 })
  })

  it('百应页面窗口在左边：给它左边留一条，不整个盖住', async () => {
    const { expandForPanel, PAGE_STRIP } = await import('./windows')
    // 缩放 125%：屏幕 1536 宽，百应页面占满左边，控制台贴右边
    const small = { x: 0, y: 0, width: 1536, height: 824 }
    const r = expandForPanel(small, { x: 1076, y: 0, width: 460, height: 824 }, 1000, { x: 0, y: 0, width: 1500, height: 824 })
    expect(r.x).toBeGreaterThanOrEqual(PAGE_STRIP)
    expect(r.x + r.width).toBe(1536)
    expect(r.width - 460).toBe(1000)
    // 缩放 150%：屏幕 1280 宽，面板窄一些，仍给百应页面留边
    const r150 = expandForPanel({ x: 0, y: 0, width: 1280, height: 680 }, { x: 820, y: 0, width: 460, height: 680 }, 1000, { x: 0, y: 0, width: 1280, height: 680 })
    expect(r150).toEqual({ x: PAGE_STRIP, y: 0, width: 1280 - PAGE_STRIP, height: 680 })
  })

  it('控制台靠屏幕左边、左边放不下：整个往右挪，仍在屏幕里', async () => {
    const { expandForPanel } = await import('./windows')
    const r = expandForPanel(area, { x: 100, y: 0, width: 460, height: 940 }, 1000)
    expect(r).toEqual({ x: 0, y: 0, width: 1460, height: 940 })
  })

  it('屏幕太小、留边以后面板窄得没法用：不再留边，但不超出屏幕', async () => {
    const { expandForPanel } = await import('./windows')
    const tiny = { x: 0, y: 0, width: 1000, height: 568 }
    const r = expandForPanel(tiny, { x: 540, y: 0, width: 460, height: 568 }, 1000, { x: 0, y: 0, width: 1000, height: 568 })
    expect(r).toEqual({ x: 0, y: 0, width: 1000, height: 568 })
  })

  it('任务栏在左边（可用区域不从 0 开始）也不出屏幕', async () => {
    const { expandForPanel } = await import('./windows')
    const r = expandForPanel({ x: 60, y: 0, width: 1860, height: 1040 }, { x: 1460, y: 0, width: 460, height: 940 }, 1000)
    expect(r.x).toBeGreaterThanOrEqual(60)
    expect(r.x + r.width).toBeLessThanOrEqual(1920)
    expect(r.width).toBe(1460)
  })
})
