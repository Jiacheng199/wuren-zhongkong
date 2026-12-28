import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { LogStore } from '@shared/engine'
import { createEngine } from '../engine'
import { createMemoryLogStore } from '../store'
import { installStabilityCore } from './install'
import { createFakePlatform, fakeMainWindow, fakePage } from './testkit'

beforeEach(() => {
  vi.useFakeTimers()
  vi.setSystemTime(new Date('2026-12-13T20:00:00+08:00'))
})
afterEach(() => vi.useRealTimers())

function setup(over: { crashed?: boolean; crashCount?: number; logStore?: LogStore; isReadOnlyPage?: (id: number) => boolean } = {}) {
  const logStore = over.logStore ?? createMemoryLogStore()
  const engine = createEngine({ logStore })
  const fake = createFakePlatform()
  const marker = { crashed: over.crashed ?? false, recordCrash: vi.fn(() => over.crashCount ?? 1), end: vi.fn() }
  const handle = installStabilityCore({ engine, logStore, marker, platform: fake.platform, getMainWindow: fakeMainWindow, isReadOnlyPage: over.isReadOnlyPage })
  const alerts = (): string[] => engine.getState().alerts.map((a) => a.message)
  const codes = (): string[] => engine.getState().alerts.map((a) => a.code)
  const logs = (): string[] => logStore.recent(1000).map((l) => l.summary)
  return { engine, logStore, fake, marker, handle, alerts, codes, logs }
}

describe('断网', () => {
  it('断网：接管（原因是断网）并告警；网络恢复只清告警，不自动恢复', async () => {
    const t = setup()
    await t.fake.ready()
    t.engine.resume()

    t.fake.setOnline(false)
    vi.advanceTimersByTime(5000)
    expect(t.engine.getState()).toMatchObject({ mode: 'paused', pausedBy: 'offline' })
    expect(t.codes()).toEqual(['offline'])
    expect(t.logs().some((s) => s.includes('一键接管（断网）'))).toBe(true)

    t.fake.setOnline(true)
    vi.advanceTimersByTime(10_000)
    expect(t.codes()).toEqual([])
    // 再等多久都不会自己恢复
    vi.advanceTimersByTime(600_000)
    expect(t.engine.getState().mode).toBe('paused')
    expect(t.logs().some((s) => s.includes('网络已恢复'))).toBe(true)

    // 运营手动恢复
    t.engine.resume()
    expect(t.engine.getState().mode).toBe('running')
  })

  it('网络抖一下不接管', async () => {
    const t = setup()
    await t.fake.ready()
    t.engine.resume()
    for (let i = 0; i < 10; i++) {
      t.fake.setOnline(false)
      vi.advanceTimersByTime(2000)
      t.fake.setOnline(true)
      vi.advanceTimersByTime(3000)
    }
    expect(t.engine.getState().mode).toBe('running')
    expect(t.codes()).toEqual([])
  })

  it('网络还断着就点“恢复”：马上再接管，告警还在', async () => {
    const t = setup()
    await t.fake.ready()
    t.engine.resume()
    t.fake.setOnline(false)
    vi.advanceTimersByTime(5000)

    t.engine.resume()
    expect(t.engine.getState()).toMatchObject({ mode: 'paused', pausedBy: 'offline' })
    expect(t.codes()).toEqual(['offline'])
  })

  it('断网时等确认的动作被取消', async () => {
    const t = setup()
    await t.fake.ready()
    t.engine.setConfig({
      products: [{ id: 'p1', cartIndex: 1, title: '保温杯', aliases: [] }],
      voice: { explainVerbs: ['讲解'], stopWords: ['停一下'] },
      timeline: [],
      levels: { F1: 'confirm', F2: 'confirm', F3: 'confirm' },
      limits: { minClickIntervalMs: 1000, explainDedupeSec: 60, grantMinIntervalMin: 5, grantMaxPerSession: 10, manualPrioritySec: 10, confirmExpireSec: 10, priceChangeConfirmRatio: 0.5, autoCountdownSec: 3 }
    })
    t.engine.resume()
    t.fake.setOnline(false)
    vi.advanceTimersByTime(2500)
    const record = t.engine.submit({ kind: 'explain', feature: 'F2', level: 'confirm', cartIndex: 1, summary: '切到 1 号', reason: { type: 'manual', by: 'operator' } })
    expect(record.status).toBe('pendingConfirm')
    vi.advanceTimersByTime(2000)
    expect(t.engine.getState().pending).toEqual([])
    expect(t.engine.getState().recent[0]).toMatchObject({ id: record.id, status: 'cancelled' })
  })
})

describe('上次异常退出', () => {
  it('启动后保持已暂停，并告警“上次异常退出，请检查后再恢复”', () => {
    const t = setup({ crashed: true })
    expect(t.engine.getState().mode).toBe('paused')
    expect(t.alerts()[0]).toContain('上次异常退出，请检查后再恢复')
    expect(t.handle.crashed).toBe(true)
    vi.advanceTimersByTime(600_000)
    expect(t.engine.getState().mode).toBe('paused')
  })

  it('上次正常退出：没有这条告警', () => {
    const t = setup()
    expect(t.alerts()).toEqual([])
  })

  it('运营点“恢复”后，这条告警收掉', () => {
    const t = setup({ crashed: true })
    t.engine.resume()
    expect(t.alerts()).toEqual([])
  })

  it('用专用的告警码；恢复时只清自己的，别的模块的告警不动', () => {
    const t = setup({ crashed: true })
    expect(t.codes()).toEqual(['crashRecovery'])
    t.engine.raiseAlert({ code: 'other', feature: 'F5', message: '一键接管快捷键 F12 被其他程序占用' })
    t.engine.raiseAlert({ code: 'priceOutOfRange', feature: 'F1', message: '改价被拦下' })
    t.engine.resume()
    expect(t.codes().sort()).toEqual(['other', 'priceOutOfRange'])
  })

  it('“上次异常退出”和“软件内部出错”两条不会互相顶掉，恢复后一起收掉', () => {
    const t = setup({ crashed: true })
    t.fake.emitRejection(new Error('漏了'))
    expect(t.codes()).toEqual(['crashRecovery', 'crashRecovery'])
    t.engine.resume()
    expect(t.alerts()).toEqual([])
  })

  it('正常退出时删掉运行标记；系统关机也可以标成正常退出', () => {
    const t = setup()
    t.handle.markCleanExit()
    expect(t.marker.end).toHaveBeenCalledTimes(1)
    t.fake.emitWillQuit()
    expect(t.marker.end).toHaveBeenCalledTimes(2)
    expect(vi.getTimerCount()).toBe(0)
  })
})

describe('崩溃', () => {
  it('主进程未捕获的错误：先接管、写日志，再重启', async () => {
    const t = setup()
    await t.fake.ready()
    t.engine.resume()
    t.fake.emitUncaught(new Error('炸了'))
    expect(t.engine.getState()).toMatchObject({ mode: 'paused', pausedBy: 'crashRecovery' })
    expect(t.marker.recordCrash).toHaveBeenCalledTimes(1)
    expect(t.logs().some((s) => s.includes('未捕获的错误'))).toBe(true)
    expect(t.fake.steps).toEqual(['relaunch', 'exit:1'])
  })

  it('短时间内反复崩溃：不再自动重启', () => {
    const t = setup({ crashCount: 4 })
    t.fake.emitUncaught(new Error('炸了'))
    expect(t.fake.steps).toEqual(['dialog', 'exit:1'])
  })

  it('没人接的 Promise 错误：接管并告警，不重启', () => {
    const t = setup()
    t.engine.resume()
    t.fake.emitRejection(new Error('漏了'))
    expect(t.engine.getState()).toMatchObject({ mode: 'paused', pausedBy: 'crashRecovery' })
    expect(t.alerts()[0]).toContain('软件内部出错')
    expect(t.fake.steps).toEqual([])
  })

  it('中控台页面进程崩溃：接管、告警，再重新加载那个页面；恢复后告警收掉', () => {
    const t = setup()
    t.engine.resume()
    const page = fakePage(1)
    t.fake.emitRenderGone(page, { reason: 'crashed', exitCode: 1 })
    expect(t.engine.getState()).toMatchObject({ mode: 'paused', pausedBy: 'crashRecovery' })
    expect(t.alerts()[0]).toContain('中控台页面崩溃了')
    expect(t.codes()).toEqual(['renderGone'])
    vi.advanceTimersByTime(1000)
    expect(page.reloads).toBe(1)
    // 重新加载之后也不会自己恢复
    vi.advanceTimersByTime(600_000)
    expect(t.engine.getState().mode).toBe('paused')
    t.engine.resume()
    expect(t.alerts()).toEqual([])
  })

  it('直播大屏崩溃：只记日志，自动操作接着跑；中控台原页、控制台、浏览副本崩溃仍然暂停', () => {
    const SCREEN = 9
    const BROWSE_COPY = 5
    const t = setup({ isReadOnlyPage: (id) => id === SCREEN })
    t.engine.resume()
    const screen = fakePage(SCREEN)
    t.fake.emitRenderGone(screen, { reason: 'oom' })
    vi.advanceTimersByTime(5000)
    expect(t.engine.getState().mode).toBe('running')
    expect(t.alerts()).toEqual([])
    expect(t.logs()).toContain('直播大屏崩溃了（内存不足），没有暂停')
    expect(screen.reloads).toBe(0)

    for (const id of [1, 2, BROWSE_COPY]) {
      t.engine.resume()
      expect(t.engine.getState().mode).toBe('running')
      t.fake.emitRenderGone(fakePage(id), { reason: 'oom' })
      expect(t.engine.getState()).toMatchObject({ mode: 'paused', pausedBy: 'crashRecovery' })
    }
  })

  it('控制台界面、其他窗口崩溃时名字不一样', () => {
    const t = setup()
    t.fake.emitRenderGone(fakePage(2), { reason: 'oom' })
    expect(t.alerts()[0]).toContain('控制台界面崩溃了（内存不足）')
    t.fake.emitRenderGone(fakePage(9), { reason: 'killed' })
    expect(t.alerts()[0]).toContain('界面窗口崩溃了（进程被结束）')
  })
})

describe('改价未恢复', () => {
  const flash = (logStore: LogStore, kind: 'flashStart' | 'flashEnd', minutesAgo: number, summary: string): void => {
    logStore.append({ at: Date.now() - minutesAgo * 60_000, feature: 'F1', kind, summary, status: 'succeeded', reason: { type: 'timeline', ruleId: 'r1' } })
  }

  it('启动时发现秒杀改价后没恢复：告警提示运营处理，不提交任何动作', async () => {
    const logStore = createMemoryLogStore()
    flash(logStore, 'flashStart', 40, '1 号保温杯 改价 100 → 59')
    flash(logStore, 'flashEnd', 30, '1 号保温杯 恢复原价')
    flash(logStore, 'flashStart', 20, '2 号小白鞋 改价 199 → 99')
    const t = setup({ logStore })
    await t.fake.ready()

    const alert = t.engine.getState().alerts.find((a) => a.code === 'flashNotRestored')
    expect(alert?.message).toContain('2 号小白鞋 改价 199 → 99')
    expect(alert?.message).toContain('软件不会自动改回')
    // 只提示，不改价
    expect(t.engine.getState().pending).toEqual([])
    expect(t.engine.getState().recent).toEqual([])
    expect(t.engine.getState().mode).toBe('paused')
  })

  it('都恢复了：没有告警', async () => {
    const logStore = createMemoryLogStore()
    flash(logStore, 'flashStart', 40, '改价')
    flash(logStore, 'flashEnd', 30, '恢复原价')
    const t = setup({ logStore })
    await t.fake.ready()
    expect(t.alerts()).toEqual([])
  })

  it('日志读不了：告警让运营自己去核对价格，软件照常启动', async () => {
    const broken: LogStore = {
      append: (entry) => ({ ...entry, id: 'x', at: Date.now() }),
      recent: () => {
        throw new Error('读盘出错')
      },
      prune: () => {}
    }
    const t = setup({ logStore: broken })
    await t.fake.ready()
    expect(t.alerts()[0]).toContain('读不了操作日志')
    expect(t.codes()).toEqual(['flashNotRestored'])
    t.engine.resume()
    expect(t.alerts()).toEqual([])
  })
})

describe('直播中防休眠', () => {
  it('开播后拦住休眠，下播放开，退出时也放开', () => {
    const t = setup()
    expect(t.fake.blockers()).toBe(0)
    t.engine.reportPage({ liveStartedAt: Date.now() })
    expect(t.fake.blockers()).toBe(1)
    // 别的状态变化不会重复拦
    t.engine.reportPage({ onlineCount: 100 })
    t.engine.takeover('button')
    expect(t.fake.blockers()).toBe(1)
    t.engine.reportPage({ liveStartedAt: undefined })
    expect(t.fake.blockers()).toBe(0)

    t.engine.reportPage({ liveStartedAt: Date.now() })
    t.fake.emitWillQuit()
    expect(t.fake.blockers()).toBe(0)
  })
})
