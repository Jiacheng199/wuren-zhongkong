import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { UpdateInfo } from '@shared/types'
import { agoText, createUpdatePoller, dismissError, dismissLive, INITIAL_DISMISSALS, observeLive, resetErrorDismissal, showLiveWarning, showUpdateError, INSTALL_CONFIRM_LIVE_TEXT, INSTALL_CONFIRM_TEXT, installConfirm, LIVE_WARNING_TEXT, runInstall, updateButtons, updateStatusText, isDevBuild, versionText } from './update'

const NOW = Date.UTC(2026, 11, 13, 6, 0, 0)
const info = (x: Partial<UpdateInfo> = {}): UpdateInfo => ({ currentVersion: '0.1.63', phase: 'idle', blockedByLive: false, ...x })

describe('状态文案', () => {
  it('各个阶段', () => {
    expect(updateStatusText(info({ phase: 'disabled', disabledReason: '开发版不在线升级' }), NOW)).toBe('开发版不在线升级')
    expect(updateStatusText(info({ phase: 'disabled' }), NOW)).toBe('这个版本不能在线升级')
    expect(updateStatusText(info({ upToDate: true, lastCheckedAt: NOW - 20_000 }), NOW)).toBe('已经是最新版本（刚刚检查过）')
    expect(updateStatusText(info({ upToDate: true, lastCheckedAt: NOW - 5 * 60_000 }), NOW)).toBe('已经是最新版本（5 分钟前检查过）')
    expect(updateStatusText(info(), NOW)).toBe('还没检查过')
    expect(updateStatusText(info({ lastCheckedAt: NOW - 2 * 3_600_000 }), NOW)).toBe('上次检查：2 小时前')
    expect(updateStatusText(info({ phase: 'checking' }), NOW)).toBe('正在检查…')
    expect(updateStatusText(info({ phase: 'downloading', newVersion: '0.1.64' }), NOW)).toBe('发现新版 0.1.64，正在后台下载…')
    expect(updateStatusText(info({ phase: 'ready', newVersion: '0.1.64' }), NOW)).toBe('新版 0.1.64 已下载好')
    expect(updateStatusText(info({ phase: 'postponed', newVersion: '0.1.64' }), NOW)).toBe('新版 0.1.64 已下载好')
    for (const phase of ['ready', 'postponed'] as const)
      expect(updateStatusText(info({ phase, newVersion: '0.1.64', liveNow: true }), NOW)).toBe('新版 0.1.64 已下载好（直播中不会自己弹提示，可以点‘现在安装’，或者下播后再装）')
    expect(updateStatusText(info({ phase: 'prompting', newVersion: '0.1.64' }), NOW)).toBe('新版 0.1.64 已下载好，请在弹出的提示框里选择')
    expect(updateStatusText(info({ phase: 'installing' }), NOW)).toBe('正在安装，软件会自己重开')
  })
  it('多久以前', () => {
    expect(agoText(NOW + 5000, NOW)).toBe('刚刚')
    expect(agoText(NOW - 59 * 60_000, NOW)).toBe('59 分钟前')
    expect(agoText(NOW - 3 * 24 * 3_600_000, NOW)).toMatch(/^\d+-\d+ \d\d:\d\d$/)
  })
  it('版本号：开发版不显示数字（报上来的可能是 Electron 的版本号）；安装版照实显示，哪怕不能在线升级', () => {
    const dev = info({ currentVersion: '45.7.0', phase: 'disabled', disabledReason: '开发版不在线升级' })
    expect(isDevBuild(dev)).toBe(true)
    expect(versionText(dev)).toBe('开发版')
    expect(versionText(info())).toBe('0.1.63')
    expect(versionText(info({ phase: 'disabled', disabledReason: '在线升级还没启动' }))).toBe('0.1.63')
    expect(isDevBuild(null)).toBe(false)
  })
})

describe('按钮', () => {
  it('检查更新：正在检查、下载、安装时和不能在线升级时禁用', () => {
    for (const phase of ['checking', 'downloading', 'installing', 'disabled'] as const) expect(updateButtons(info({ phase })).canCheck).toBe(false)
    for (const phase of ['idle', 'ready', 'postponed', 'prompting'] as const) expect(updateButtons(info({ phase })).canCheck).toBe(true)
  })
  it('现在安装：只在已下载好（ready / postponed）时出现', () => {
    expect(updateButtons(info({ phase: 'ready' }))).toMatchObject({ showInstall: true, canInstall: true })
    expect(updateButtons(info({ phase: 'postponed' }))).toMatchObject({ showInstall: true, canInstall: true })
    for (const phase of ['idle', 'checking', 'downloading', 'prompting', 'installing', 'disabled'] as const) expect(updateButtons(info({ phase })).showInstall).toBe(false)
  })
  it('直播中不再禁用（blockedByLive 已废弃，就算是 true 也不看）', () => {
    expect(updateButtons(info({ phase: 'ready', liveNow: true }))).toEqual({ canCheck: true, showInstall: true, canInstall: true })
    expect(updateButtons(info({ phase: 'idle', liveNow: true, blockedByLive: true }))).toMatchObject({ canCheck: true })
    expect(LIVE_WARNING_TEXT).toBe('正在直播：可以检查和下载；安装会让软件关掉约半分钟，重开后是已暂停。')
  })
})

describe('现在安装的二次确认', () => {
  it('先问，确认了才装；取消不装', async () => {
    const install = vi.fn(async () => ({ ok: true }))
    const asked: string[] = []
    expect(await runInstall(async (c) => (asked.push(c.text), false), install)).toBeNull()
    expect(install).not.toHaveBeenCalled()
    expect(await runInstall(async () => true, install)).toEqual({ ok: true })
    expect(install).toHaveBeenCalledTimes(1)
    expect(asked).toEqual([INSTALL_CONFIRM_TEXT])
    expect(INSTALL_CONFIRM_TEXT).toContain('重开后是已暂停')
  })
  it('没在直播：照旧的确认；直播中：写明后果、按钮换成“直播中仍然安装”、更重的样式', async () => {
    expect(installConfirm(info())).toEqual({ text: INSTALL_CONFIRM_TEXT, confirmLabel: '现在安装', danger: false })
    expect(installConfirm(null)).toMatchObject({ danger: false })
    const live = installConfirm(info({ liveNow: true }))
    expect(live).toEqual({ text: INSTALL_CONFIRM_LIVE_TEXT, confirmLabel: '直播中仍然安装', danger: true })
    for (const w of ['现在正在直播', '关掉约半分钟', '已暂停', '持续讲解、评论回复、语音播素材都会停', '手动恢复']) expect(live.text).toContain(w)
    const seen: string[] = []
    const install = vi.fn(async () => ({ ok: true }))
    await runInstall(async (c) => (seen.push(c.confirmLabel), false), install, info({ liveNow: true }))
    expect(seen).toEqual(['直播中仍然安装'])
    expect(install).not.toHaveBeenCalled()
  })
  it('失败时把原因带回来', async () => {
    expect(await runInstall(async () => true, async () => ({ ok: false, message: '直播中不能安装' }))).toEqual({ ok: false, message: '直播中不能安装' })
  })
})

describe('轮询', () => {
  beforeEach(() => vi.useFakeTimers())
  afterEach(() => vi.useRealTimers())

  it('打开后立刻读一次、之后每 2 秒一次；停了就不读，晚到的结果也不要', async () => {
    let n = 0
    const read = vi.fn(async () => info({ currentVersion: `0.1.${n++}` }))
    const seen: string[] = []
    const p = createUpdatePoller({ read, onInfo: (i) => seen.push(i.currentVersion) })
    p.start()
    p.start() // 重复 start 不会开两个定时器
    expect(read).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(6000)
    expect(read).toHaveBeenCalledTimes(4)
    expect(seen).toEqual(['0.1.0', '0.1.1', '0.1.2', '0.1.3'])
    p.stop()
    expect(p.running()).toBe(false)
    await vi.advanceTimersByTimeAsync(10_000)
    expect(read).toHaveBeenCalledTimes(4)
  })

  it('停之前发出去、停之后才回来的结果丢掉', async () => {
    let resolve: (i: UpdateInfo) => void = () => undefined
    const read = vi.fn(() => new Promise<UpdateInfo>((r) => (resolve = r)))
    const onInfo = vi.fn()
    const p = createUpdatePoller({ read, onInfo })
    p.start()
    p.stop()
    resolve(info())
    await vi.advanceTimersByTimeAsync(0)
    expect(onInfo).not.toHaveBeenCalled()
  })

  it('读失败不影响下一次', async () => {
    let fail = true
    const read = vi.fn(async () => {
      if (fail) throw new Error('x')
      return info()
    })
    const onInfo = vi.fn()
    const p = createUpdatePoller({ read, onInfo })
    p.start()
    fail = false
    await vi.advanceTimersByTimeAsync(2000)
    expect(onInfo).toHaveBeenCalledTimes(1)
    p.stop()
  })
})

describe('警告可以点掉', () => {
  it('直播警告：点掉后这次不再出现；从没在直播变成在直播时再出现', () => {
    let d = observeLive(INITIAL_DISMISSALS, true)
    expect(showLiveWarning(d, { liveNow: true })).toBe(true)
    d = dismissLive(d)
    expect(showLiveWarning(d, { liveNow: true })).toBe(false)
    // 一直在直播：不变（返回同一个对象），也不会冒出来
    expect(observeLive(d, true)).toBe(d)
    d = observeLive(d, true)
    expect(showLiveWarning(d, { liveNow: true })).toBe(false)
    // 下播：本来就不显示
    d = observeLive(d, false)
    expect(showLiveWarning(d, { liveNow: false })).toBe(false)
    // 再开播：再出现一次
    d = observeLive(d, true)
    expect(showLiveWarning(d, { liveNow: true })).toBe(true)
  })
  it('重新打开窗口（从初始状态开始）会再出现', () => {
    expect(showLiveWarning(observeLive(INITIAL_DISMISSALS, true), { liveNow: true })).toBe(true)
  })
  it('错误：点掉后同一条不再显示，不同的错误再显示，再点检查更新后同一条也再显示', () => {
    let d = INITIAL_DISMISSALS
    expect(showUpdateError(d, { lastError: '连不上升级服务器' })).toBe(true)
    d = dismissError(d, '连不上升级服务器')
    expect(showUpdateError(d, { lastError: '连不上升级服务器' })).toBe(false)
    expect(showUpdateError(d, { lastError: '下载到一半断了' })).toBe(true)
    expect(showUpdateError(d, {})).toBe(false)
    d = resetErrorDismissal(d)
    expect(showUpdateError(d, { lastError: '连不上升级服务器' })).toBe(true)
    expect(resetErrorDismissal(d)).toBe(d)
  })
  it('点掉不影响按钮', () => {
    const i = info({ phase: 'ready', liveNow: true, lastError: 'x' })
    expect(updateButtons(i)).toEqual({ canCheck: true, showInstall: true, canInstall: true })
  })
})
