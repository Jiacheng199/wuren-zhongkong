import { describe, expect, it, vi } from 'vitest'
import { PAGE_SUMMONED_PAUSE_DETAIL, headline, pausedByLabel } from './format'
import { closeBackgroundBrowse, enterBackgroundBrowse, loadPageWindowState, pageBarView, togglePageWindow } from './pageWindow'
import { createDemo, createDemoPageWindow } from './demo'

const T = 1_765_000_000_000

describe('百应页面条的显示', () => {
  it('取不到状态、页面嵌在主窗口里：不显示', () => {
    expect(pageBarView(null)).toBeNull()
    expect(pageBarView({ separate: false, summoned: false })).toBeNull()
    expect(pageBarView({ separate: false, summoned: true })).toBeNull()
  })

  it('在后台：“查看百应页面”，写明调出时会自动暂停', () => {
    expect(pageBarView({ separate: true, summoned: false })).toEqual({
      status: '百应页面：在后台（软件照常读和点）',
      button: '查看百应页面',
      target: true,
      summoned: false,
      hint: '调出时会自动暂停'
    })
  })

  it('显示中：“收到后台”', () => {
    expect(pageBarView({ separate: true, summoned: true })).toMatchObject({ status: '百应页面：显示中', button: '收到后台', target: false, summoned: true })
  })
})

describe('读状态和切换', () => {
  it('没有接口、出错：读到 null，不报错', async () => {
    await expect(loadPageWindowState(undefined)).resolves.toBeNull()
    await expect(loadPageWindowState({})).resolves.toBeNull()
    await expect(loadPageWindowState({ getPageWindowState: vi.fn().mockRejectedValue(new Error('x')) })).resolves.toBeNull()
    await expect(loadPageWindowState({ getPageWindowState: vi.fn().mockResolvedValue({ separate: true, summoned: false }) })).resolves.toEqual({ separate: true, summoned: false })
  })

  it('成功：返回新状态，没有错误；传的参数就是按钮的 target', async () => {
    const setPageSummoned = vi.fn().mockResolvedValue({ ok: true, state: { separate: true, summoned: true } })
    await expect(togglePageWindow({ setPageSummoned }, true)).resolves.toEqual({ state: { separate: true, summoned: true } })
    expect(setPageSummoned).toHaveBeenCalledWith(true)
  })

  it('失败：显示主进程给的 message；没有 message 也给一句', async () => {
    const state = { separate: false, summoned: false }
    await expect(togglePageWindow({ setPageSummoned: vi.fn().mockResolvedValue({ ok: false, message: '页面不在独立窗口里', state }) }, true)).resolves.toEqual({ state, error: '页面不在独立窗口里' })
    await expect(togglePageWindow({ setPageSummoned: vi.fn().mockResolvedValue({ ok: false, state }) }, false)).resolves.toMatchObject({ error: '没能收到后台' })
  })

  it('没有接口、抛错：给出说明，不报错', async () => {
    await expect(togglePageWindow(undefined, true)).resolves.toMatchObject({ state: null, error: '这个版本不支持调出百应页面' })
    await expect(togglePageWindow({ setPageSummoned: vi.fn().mockRejectedValue(new Error('窗口已关闭')) }, true)).resolves.toMatchObject({ error: '没能调出百应页面：窗口已关闭' })
  })
})

describe('一键开启后台运行', () => {
  it('成功：返回新状态，没有错误', async () => {
    const state = {
      separate: false,
      summoned: true,
      background: { phase: 'confirmable' as const, canEnterBrowse: false, hasBrowseCopy: true }
    }
    const api = { enterBackgroundBrowse: vi.fn().mockResolvedValue({ ok: true, state }) }
    await expect(enterBackgroundBrowse(api)).resolves.toEqual({ ok: true, state })
    expect(api.enterBackgroundBrowse).toHaveBeenCalledTimes(1)
  })

  it('失败：返回主进程给的 message，没有 message 时返回默认中文提示', async () => {
    const state = {
      separate: false,
      summoned: true,
      background: { phase: 'visible' as const, canEnterBrowse: true, hasBrowseCopy: false }
    }
    await expect(
      enterBackgroundBrowse({ enterBackgroundBrowse: vi.fn().mockResolvedValue({ ok: false, message: '原页尚未加载完成', state }) })
    ).resolves.toEqual({ ok: false, state, error: '原页尚未加载完成' })
    await expect(
      enterBackgroundBrowse({ enterBackgroundBrowse: vi.fn().mockResolvedValue({ ok: false, state }) })
    ).resolves.toEqual({ ok: false, state, error: '没能开启后台运行，请点左侧顶部“后台运行”' })
  })

  it('没有接口、抛错：安全返回友好中文提示，不抛未捕获异常', async () => {
    await expect(enterBackgroundBrowse(undefined)).resolves.toEqual({
      ok: false,
      error: '当前版本暂不支持一键开启，请点左侧顶部“后台运行”'
    })
    await expect(enterBackgroundBrowse({})).resolves.toEqual({
      ok: false,
      error: '当前版本暂不支持一键开启，请点左侧顶部“后台运行”'
    })
    await expect(
      enterBackgroundBrowse({ enterBackgroundBrowse: vi.fn().mockRejectedValue(new Error('IPC 已断开')) })
    ).resolves.toEqual({ ok: false, error: '没能开启后台运行：IPC 已断开' })
  })
})

describe('一键关闭直播浏览页', () => {
  it('成功：返回新状态，没有错误', async () => {
    const state = {
      separate: false,
      summoned: true,
      background: { phase: 'visible' as const, canEnterBrowse: true, hasBrowseCopy: false }
    }
    const api = { closeBackgroundBrowse: vi.fn().mockResolvedValue({ ok: true, state }) }
    await expect(closeBackgroundBrowse(api)).resolves.toEqual({ ok: true, state })
    expect(api.closeBackgroundBrowse).toHaveBeenCalledTimes(1)
  })

  it('失败：返回主进程给的 message，没有 message 时返回默认中文提示', async () => {
    const state = {
      separate: false,
      summoned: true,
      background: { phase: 'paused' as const, canEnterBrowse: false, hasBrowseCopy: true }
    }
    await expect(
      closeBackgroundBrowse({ closeBackgroundBrowse: vi.fn().mockResolvedValue({ ok: false, message: '标签正在切换中', state }) })
    ).resolves.toEqual({ ok: false, state, error: '标签正在切换中' })
    await expect(
      closeBackgroundBrowse({ closeBackgroundBrowse: vi.fn().mockResolvedValue({ ok: false, state }) })
    ).resolves.toEqual({ ok: false, state, error: '没能关闭直播浏览页，请点左侧“直播浏览”标签上的 ×' })
  })

  it('没有接口、抛错：安全返回友好中文提示，不抛未捕获异常', async () => {
    await expect(closeBackgroundBrowse(undefined)).resolves.toEqual({
      ok: false,
      error: '当前版本暂不支持一键关闭，请点左侧“直播浏览”标签上的 ×'
    })
    await expect(closeBackgroundBrowse({})).resolves.toEqual({
      ok: false,
      error: '当前版本暂不支持一键关闭，请点左侧“直播浏览”标签上的 ×'
    })
    await expect(
      closeBackgroundBrowse({ closeBackgroundBrowse: vi.fn().mockRejectedValue(new Error('IPC 已断开')) })
    ).resolves.toEqual({ ok: false, error: '没能关闭直播浏览页：IPC 已断开' })
  })
})

describe('因为调出页面而暂停', () => {
  it('暂停提示写清楚：先收到后台，再点恢复', () => {
    expect(headline({ mode: 'paused', pausedBy: 'pageSummoned', alerts: [] })).toEqual({ text: '已暂停', detail: PAGE_SUMMONED_PAUSE_DETAIL, tone: 'warn' })
    expect(PAGE_SUMMONED_PAUSE_DETAIL).toBe('你调出了百应页面，软件已暂停。看完后点“收到后台”，再点“恢复”。')
    expect(pausedByLabel('pageSummoned')).toBe('调出百应页面')
  })

  it('有告警时提示后面带告警数', () => {
    const alert = { id: 'a', code: 'micSilent' as const, message: 'x', at: T }
    expect(headline({ mode: 'paused', pausedBy: 'pageSummoned', alerts: [alert] }).detail).toBe(`${PAGE_SUMMONED_PAUSE_DETAIL} · 1 条告警`)
  })
})

describe('演示：百应页面窗口', () => {
  it('开场在后台；调出时按“调出百应页面”暂停；收回不自动恢复；运营直接关窗口也变回在后台', async () => {
    const demo = createDemo(T)
    const page = createDemoPageWindow(demo, () => T + 1000)
    await expect(page.getPageWindowState()).resolves.toEqual({ separate: true, summoned: false, rendering: 'ok' })
    await page.setPageSummoned(true)
    expect(demo.getState()).toMatchObject({ mode: 'paused', pausedBy: 'pageSummoned', pausedAt: T + 1000, pending: [] })
    await expect(page.getPageWindowState()).resolves.toMatchObject({ summoned: true })
    await page.setPageSummoned(false)
    expect(demo.getState().mode).toBe('paused')
    await page.setPageSummoned(true)
    page.closeByUser()
    await expect(page.getPageWindowState()).resolves.toMatchObject({ summoned: false })
  })
})
