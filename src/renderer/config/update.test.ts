import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { UpdateInfo } from '@shared/types'
import { agoText, BLOCKED_BY_LIVE_TEXT, createUpdatePoller, INSTALL_CONFIRM_TEXT, runInstall, updateButtons, updateStatusText, versionSummary } from './update'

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
    expect(updateStatusText(info({ phase: 'prompting', newVersion: '0.1.64' }), NOW)).toBe('新版 0.1.64 已下载好，请在弹出的提示框里选择')
    expect(updateStatusText(info({ phase: 'installing' }), NOW)).toBe('正在安装，软件会自己重开')
  })
  it('多久以前', () => {
    expect(agoText(NOW + 5000, NOW)).toBe('刚刚')
    expect(agoText(NOW - 59 * 60_000, NOW)).toBe('59 分钟前')
    expect(agoText(NOW - 3 * 24 * 3_600_000, NOW)).toMatch(/^\d+-\d+ \d\d:\d\d$/)
  })
  it('摘要里的版本', () => {
    expect(versionSummary(null)).toBe('')
    expect(versionSummary(info())).toBe('版本 0.1.63')
    expect(versionSummary(info({ phase: 'ready', newVersion: '0.1.64' }))).toBe('版本 0.1.63（新版 0.1.64 已下载好）')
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
  it('直播中：两个按钮都禁用', () => {
    expect(updateButtons(info({ phase: 'ready', blockedByLive: true }))).toEqual({ canCheck: false, showInstall: true, canInstall: false })
    expect(BLOCKED_BY_LIVE_TEXT).toBe('直播中和下播后 10 分钟内不检查、不安装')
  })
})

describe('现在安装的二次确认', () => {
  it('先问，确认了才装；取消不装', async () => {
    const install = vi.fn(async () => ({ ok: true }))
    const asked: string[] = []
    expect(await runInstall(async (t) => (asked.push(t), false), install)).toBeNull()
    expect(install).not.toHaveBeenCalled()
    expect(await runInstall(async () => true, install)).toEqual({ ok: true })
    expect(install).toHaveBeenCalledTimes(1)
    expect(asked).toEqual([INSTALL_CONFIRM_TEXT])
    expect(INSTALL_CONFIRM_TEXT).toContain('重开后是已暂停')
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
