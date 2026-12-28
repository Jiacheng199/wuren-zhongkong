import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createCrashGuard, isBenignStdioError, type CrashGuardDeps, type CrashedPage } from './crash'

beforeEach(() => {
  vi.useFakeTimers()
  vi.setSystemTime(new Date('2026-12-13T20:00:00+08:00'))
})
afterEach(() => vi.useRealTimers())

function setup(over: Partial<CrashGuardDeps> & { crashCount?: number } = {}) {
  /** 各步骤发生的先后顺序 */
  const steps: string[] = []
  const alerts: string[] = []
  const logs: Array<{ summary: string; detail?: string }> = []
  const errors: string[] = []
  const guard = createCrashGuard({
    engine: {
      takeover: (source) => void steps.push(`takeover:${source}`),
      raiseAlert: (alert) => {
        steps.push('alert')
        alerts.push(alert.message)
      }
    },
    logStore: {
      append: (entry) => {
        steps.push('log')
        logs.push({ summary: entry.summary, detail: entry.detail })
        return { ...entry, id: 'x', at: Date.now() }
      }
    },
    recordCrash: () => {
      steps.push('record')
      return over.crashCount ?? 1
    },
    relaunch: () => void steps.push('relaunch'),
    exit: (code) => void steps.push(`exit:${code}`),
    showError: (_title, message) => {
      steps.push('dialog')
      errors.push(message)
    },
    ...over
  })
  return { guard, steps, alerts, logs, errors }
}

function page(id = 1): CrashedPage & { reloads: number; destroyed: boolean } {
  const p = { id, reloads: 0, destroyed: false, isDestroyed: () => p.destroyed, reload: () => void p.reloads++ }
  return p
}

describe('主进程未捕获的错误', () => {
  it('先接管、写日志，再重启并退出', () => {
    const t = setup()
    t.guard.onUncaughtException(new Error('炸了'))
    expect(t.steps).toEqual(['takeover:crashRecovery', 'record', 'log', 'relaunch', 'exit:1'])
    expect(t.logs[0]?.summary).toContain('未捕获的错误')
    expect(t.logs[0]?.detail).toContain('炸了')
  })

  it('退出过程中连着抛错：只处理第一个', () => {
    const t = setup()
    t.guard.onUncaughtException(new Error('一'))
    t.guard.onUncaughtException(new Error('二'))
    expect(t.steps.filter((s) => s === 'relaunch')).toHaveLength(1)
  })

  it('短时间内崩溃超过 3 次：不再自动重启，弹框后退出', () => {
    const t = setup({ crashCount: 4 })
    t.guard.onUncaughtException(new Error('炸了'))
    expect(t.steps).toEqual(['takeover:crashRecovery', 'record', 'log', 'dialog', 'exit:1'])
    expect(t.errors[0]).toContain('已停止自动重启')
  })

  it('第 3 次还会重启', () => {
    const t = setup({ crashCount: 3 })
    t.guard.onUncaughtException('字符串错误')
    expect(t.steps).toContain('relaunch')
  })

  it('接管、写日志、记标记本身出错，也照样重启', () => {
    const steps: string[] = []
    const guard = createCrashGuard({
      engine: {
        takeover: () => {
          throw new Error('引擎坏了')
        },
        raiseAlert: () => {}
      },
      logStore: {
        append: () => {
          throw new Error('盘满了')
        }
      },
      recordCrash: () => {
        throw new Error('写不了')
      },
      relaunch: () => void steps.push('relaunch'),
      exit: () => void steps.push('exit')
    })
    expect(() => guard.onUncaughtException(new Error('炸了'))).not.toThrow()
    expect(steps).toEqual(['relaunch', 'exit'])
  })

  it('stdout/stderr 写入 EIO / EPIPE 被忽略，且不影响后续真实异常触发崩溃恢复', () => {
    const t = setup()
    const writeEio = Object.assign(new Error('write EIO'), { code: 'EIO', syscall: 'write' })
    const writeEpipe = Object.assign(new Error('write EPIPE'), { code: 'EPIPE', syscall: 'write', fd: 2 })
    const consoleEio = Object.assign(new Error('console write failed'), {
      code: 'EIO',
      stack: 'Error: console write failed\n    at Console.error (node:internal/console/constructor:1:1)'
    })
    const socketWriteEpipe = Object.assign(new Error('pipe closed'), {
      code: 'EPIPE',
      stack: 'Error: pipe closed\n    at Socket._write (node:net:1:1)'
    })
    const msgOnlyEio = Object.assign(new Error('write EIO'), { code: 'EIO' })

    for (const err of [writeEio, writeEpipe, consoleEio, socketWriteEpipe, msgOnlyEio]) {
      expect(isBenignStdioError(err)).toBe(true)
      t.guard.onUncaughtException(err)
    }
    expect(t.steps).toEqual([])
    expect(t.logs).toEqual([])

    // 后续真实异常仍然正常触发接管、记录、重启、退出
    t.guard.onUncaughtException(new Error('真实崩溃'))
    expect(t.steps).toEqual(['takeover:crashRecovery', 'record', 'log', 'relaunch', 'exit:1'])
    expect(t.logs[0]?.detail).toContain('真实崩溃')
  })

  it('非 stdio 写入的普通错误或磁盘/其他系统错误不会被误判为良性 stdio 错误', () => {
    const nonBenign: unknown[] = [
      null,
      undefined,
      'write EIO',
      new Error('boom'),
      new Error('write EIO'), // 缺少 errno code
      Object.assign(new Error('EIO: i/o error, read'), { code: 'EIO', syscall: 'read' }),
      Object.assign(new Error('EIO: i/o error, write'), { code: 'EIO', syscall: 'write', path: '/data/app.db' }),
      Object.assign(new Error('EIO: i/o error, write'), { code: 'EIO', syscall: 'write', fd: 10 }),
      Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES', syscall: 'write' }),
      Object.assign(new Error('write ECONNRESET'), { code: 'ECONNRESET', syscall: 'write' })
    ]
    for (const err of nonBenign) {
      expect(isBenignStdioError(err)).toBe(false)
    }

    const t = setup()
    const diskEio = Object.assign(new Error('EIO: i/o error, write'), { code: 'EIO', syscall: 'write', path: '/data/app.db' })
    t.guard.onUncaughtException(diskEio)
    expect(t.steps).toEqual(['takeover:crashRecovery', 'record', 'log', 'relaunch', 'exit:1'])
  })
})

describe('没人接的 Promise 错误', () => {
  it('接管、告警、写日志，不重启', () => {
    const t = setup()
    t.guard.onUnhandledRejection(new Error('漏了'))
    expect(t.steps).toEqual(['takeover:crashRecovery', 'alert', 'log'])
    expect(t.logs[0]?.detail).toContain('漏了')
  })
})

describe('页面 / 界面进程崩溃', () => {
  it('先接管、告警，1 秒后重新加载那个页面', () => {
    const t = setup({ labelOf: () => '中控台页面' })
    const p = page()
    t.guard.onRenderGone(p, { reason: 'crashed', exitCode: 1 })
    expect(t.steps).toEqual(['takeover:crashRecovery', 'alert'])
    expect(t.alerts[0]).toContain('中控台页面崩溃了（进程崩溃）')
    expect(p.reloads).toBe(0)
    vi.advanceTimersByTime(1000)
    expect(p.reloads).toBe(1)
  })

  it('直播大屏崩了：只写日志，不接管、不告警、不重新加载；别的页面照旧', () => {
    const t = setup({ readOnlyPage: (p) => p.id === 9 })
    const screen = page(9)
    t.guard.onRenderGone(screen, { reason: 'oom' })
    vi.advanceTimersByTime(5000)
    expect(t.steps).toEqual(['log'])
    expect(t.logs[0]?.summary).toBe('直播大屏崩溃了（内存不足），没有暂停')
    expect(screen.reloads).toBe(0)

    const work = page(1)
    t.guard.onRenderGone(work, { reason: 'oom' })
    vi.advanceTimersByTime(1000)
    expect(t.steps).toEqual(['log', 'takeover:crashRecovery', 'alert'])
    expect(work.reloads).toBe(1)
  })

  it('分不清是不是大屏（判断时出错）：按普通页面暂停', () => {
    const t = setup({
      readOnlyPage: () => {
        throw new Error('窗口没了')
      }
    })
    expect(() => t.guard.onRenderGone(page(), { reason: 'crashed' })).not.toThrow()
    expect(t.steps).toEqual(['takeover:crashRecovery', 'alert'])
  })

  it('正常关闭（clean-exit）不算崩溃', () => {
    const t = setup()
    const p = page()
    t.guard.onRenderGone(p, { reason: 'clean-exit' })
    vi.advanceTimersByTime(5000)
    expect(t.steps).toEqual([])
    expect(p.reloads).toBe(0)
  })

  it('页面已经销毁就不重新加载', () => {
    const t = setup()
    const p = page()
    t.guard.onRenderGone(p, { reason: 'oom' })
    p.destroyed = true
    vi.advanceTimersByTime(1000)
    expect(p.reloads).toBe(0)
  })

  it('1 分钟内反复崩溃超过 3 次：不再重新加载，告警让运营重启软件；每次都接管', () => {
    const t = setup()
    const p = page()
    for (let i = 0; i < 3; i++) {
      t.guard.onRenderGone(p, { reason: 'crashed' })
      vi.advanceTimersByTime(2000)
    }
    expect(p.reloads).toBe(3)
    t.guard.onRenderGone(p, { reason: 'crashed' })
    vi.advanceTimersByTime(5000)
    expect(p.reloads).toBe(3)
    expect(t.alerts.at(-1)).toContain('已停止自动重新加载')
    expect(t.steps.filter((s) => s === 'takeover:crashRecovery')).toHaveLength(4)

    // 过了 1 分钟再崩，又可以重新加载
    vi.advanceTimersByTime(60_000)
    t.guard.onRenderGone(p, { reason: 'crashed' })
    vi.advanceTimersByTime(1000)
    expect(p.reloads).toBe(4)
  })

  it('不同页面各算各的', () => {
    const t = setup()
    const a = page(1)
    const b = page(2)
    t.guard.onRenderGone(a, { reason: 'crashed' })
    t.guard.onRenderGone(b, { reason: 'killed' })
    vi.advanceTimersByTime(1000)
    expect([a.reloads, b.reloads]).toEqual([1, 1])
  })

  it('dispose 后不再有定时器', () => {
    const t = setup()
    const p = page()
    t.guard.onRenderGone(p, { reason: 'crashed' })
    t.guard.dispose()
    expect(vi.getTimerCount()).toBe(0)
    vi.advanceTimersByTime(5000)
    expect(p.reloads).toBe(0)
  })

  it('子进程（GPU 等）退出只写日志', () => {
    const t = setup()
    t.guard.onChildGone({ type: 'GPU', reason: 'crashed' })
    t.guard.onChildGone({ type: 'Utility', reason: 'clean-exit' })
    expect(t.steps).toEqual(['log'])
    expect(t.logs[0]?.summary).toContain('GPU')
  })
})
