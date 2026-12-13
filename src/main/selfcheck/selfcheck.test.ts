import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { PageSnapshot } from '@shared/adapter'
import type { Alert, EngineState, LogEntry, SessionConfig } from '@shared/types'
import { SELF_CHECK_IPC, asrStatusFromEnv, createSelfCheck, registerSelfCheckIpc, type SelfCheckOptions } from './index'
import { fakeConfig, fakeEngineState, fakeSnapshot } from './testkit'

function setup(patch: Partial<SelfCheckOptions> & { snapshot?: PageSnapshot } = {}) {
  const state: EngineState = fakeEngineState()
  const setConfigs: SessionConfig[] = []
  const alerts: Omit<Alert, 'id' | 'at'>[] = []
  const cleared: string[] = []
  const logs: Omit<LogEntry, 'id' | 'at'>[] = []
  let snapshot = patch.snapshot ?? fakeSnapshot()
  const options: SelfCheckOptions = {
    engine: {
      getState: () => state,
      setConfig: (c) => void setConfigs.push(c),
      raiseAlert: (a) => void alerts.push(a),
      clearAlert: (code) => void cleared.push(code)
    },
    getConfig: () => fakeConfig(),
    getSnapshot: () => Promise.resolve(snapshot),
    getAsrStatus: () => ({ configured: true }),
    getHotkeyStatus: () => ({ key: 'F12', registered: true }),
    logStore: { append: (e) => (logs.push(e), { ...e, id: 'x', at: e.at ?? 0 }) as LogEntry },
    now: () => 42,
    ...patch
  }
  return { selfCheck: createSelfCheck(options), setConfigs, alerts, cleared, logs, setSnapshot: (s: PageSnapshot) => (snapshot = s) }
}

describe('createSelfCheck', () => {
  beforeEach(() => vi.useFakeTimers())
  afterEach(() => vi.useRealTimers())

  it('全部通过：写一条 selfCheck 日志，不改档位、不告警', async () => {
    const t = setup()
    const report = await t.selfCheck.run()
    expect(report.ok).toBe(true)
    expect(t.logs).toEqual([{ at: 42, feature: 'F0', kind: 'selfCheck', summary: '开播自检：全部通过', detail: '' }])
    expect(t.setConfigs).toEqual([])
    expect(t.alerts).toEqual([])
    expect(t.selfCheck.last()).toBe(report)
  })

  it('有问题：日志里写清楚哪几项、什么问题', async () => {
    const t = setup({ getHotkeyStatus: () => ({ key: 'F12', registered: false }) })
    await t.selfCheck.run()
    expect(t.logs[0]?.summary).toBe('开播自检：1 项不通过')
    expect(t.logs[0]?.detail).toContain('【一键接管快捷键】F12 没有注册成功')
  })

  it('元素找不到：把对应功能的档位设成关闭交给引擎、告警；其余功能照常', async () => {
    const t = setup({ snapshot: fakeSnapshot({ missing: ['luckyBag'] }) })
    const report = await t.selfCheck.run()
    expect(t.setConfigs.at(-1)?.levels).toEqual({ F1: 'confirm', F2: 'confirm', F3: 'off' })
    expect(t.alerts).toEqual([expect.objectContaining({ code: 'elementMissing', feature: 'F0' })])
    expect(t.alerts[0]?.message).toContain('已关闭福袋和券（找不到福袋列表）')
    expect(report.levels.F3).toBe('off')
    expect(t.logs[0]?.summary).toBe('开播自检：1 项不通过，1 项要注意，已关闭福袋和券')
    // 配置变了交给引擎前要过 withDisabled：关掉的还是关着
    expect(t.selfCheck.withDisabled(fakeConfig()).levels.F3).toBe('off')
  })

  it('重新检查时元素找到了：按配置恢复档位、收掉告警', async () => {
    const t = setup({ snapshot: fakeSnapshot({ missing: ['cart'] }) })
    await t.selfCheck.run()
    t.setSnapshot(fakeSnapshot())
    await t.selfCheck.run()
    expect(t.setConfigs.at(-1)?.levels).toEqual(fakeConfig().levels)
    expect(t.cleared).toEqual(['elementMissing'])
    expect(t.selfCheck.withDisabled(fakeConfig())).toEqual(fakeConfig())
  })

  it('读页面超时：登录这一项不通过，不会一直等', async () => {
    const t = setup({ getSnapshot: () => new Promise(() => undefined), snapshotTimeoutMs: 3000 })
    const pending = t.selfCheck.run()
    await vi.advanceTimersByTimeAsync(3000)
    const report = await pending
    expect(report.items[0]).toMatchObject({ id: 'login', status: 'fail', summary: '读不到左边的页面' })
    expect(report.items[0]?.details[0]).toContain('等了 3 秒')
  })

  it('读页面出错、取语音状态出错、写日志出错：都不抛，结果照样出来', async () => {
    const t = setup({
      getSnapshot: () => Promise.reject(new Error('页面没准备好')),
      getAsrStatus: () => {
        throw new Error('坏了')
      },
      logStore: {
        append: () => {
          throw new Error('磁盘满')
        }
      }
    })
    const report = await t.selfCheck.run()
    expect(report.items[0]?.details[0]).toContain('页面没准备好')
    expect(report.items.find((i) => i.id === 'asr')?.status).toBe('fail')
  })

  it('正在跑时再点：返回同一次的结果，不重复读页面', async () => {
    let calls = 0
    const t = setup({ getSnapshot: () => (calls++, Promise.resolve(fakeSnapshot())) })
    const [a, b] = await Promise.all([t.selfCheck.run(), t.selfCheck.run()])
    expect(a).toBe(b)
    expect(calls).toBe(1)
    await t.selfCheck.run()
    expect(calls).toBe(2)
  })

  it('有结果就回调 onReport（给控制台广播）', async () => {
    const onReport = vi.fn()
    const t = setup({ onReport })
    const report = await t.selfCheck.run()
    expect(onReport).toHaveBeenCalledWith(report)
  })
})

describe('asrStatusFromEnv', () => {
  it('有密钥或回放脚本：配置好了', () => {
    expect(asrStatusFromEnv({ DASHSCOPE_API_KEY: 'k' }).configured).toBe(true)
    expect(asrStatusFromEnv({ WZK_VOICE_REPLAY: '/a.txt' }).configured).toBe(true)
  })
  it('没有密钥：没配置', () => {
    expect(asrStatusFromEnv({})).toEqual({ configured: false, detail: '没有配置语音识别密钥（DASHSCOPE_API_KEY）' })
  })
  it('有密钥但语音模块没启动：没配置', () => {
    expect(asrStatusFromEnv({ DASHSCOPE_API_KEY: 'k' }, false).configured).toBe(false)
  })
})

describe('registerSelfCheckIpc', () => {
  it('注册 run 和 last 两个通道', async () => {
    const handlers = new Map<string, (...args: unknown[]) => unknown>()
    const t = setup()
    registerSelfCheckIpc({ handle: (ch, fn) => void handlers.set(ch, fn) }, t.selfCheck)
    expect(await handlers.get(SELF_CHECK_IPC.last)?.({})).toBeNull()
    const report = await handlers.get(SELF_CHECK_IPC.run)?.({})
    expect(await handlers.get(SELF_CHECK_IPC.last)?.({})).toBe(report)
  })
})

describe('createSelfCheck：新入参', () => {
  beforeEach(() => vi.useFakeTimers())
  afterEach(() => vi.useRealTimers())

  it('没传 testAsr：不连语音识别服务', async () => {
    const t = setup()
    const report = await t.selfCheck.run()
    expect(report.items.find((i) => i.id === 'asr')?.summary).toBe('已配置')
  })

  it('传了 testAsr：运营点自检时测一次，结果写进语音识别这一项', async () => {
    const testAsr = vi.fn(() => Promise.resolve({ ok: true, detail: '已连上并断开' }))
    const t = setup({ testAsr })
    const report = await t.selfCheck.run()
    expect(testAsr).toHaveBeenCalledTimes(1)
    expect(report.items.find((i) => i.id === 'asr')?.summary).toBe('已配置，连接测试通过')
  })

  it('语音识别没配置：不调 testAsr', async () => {
    const testAsr = vi.fn(() => Promise.resolve({ ok: true }))
    const t = setup({ testAsr, getAsrStatus: () => ({ configured: false }) })
    await t.selfCheck.run()
    expect(testAsr).not.toHaveBeenCalled()
  })

  it('连接测试超时：中止（让测试方断开），算没通过', async () => {
    let signal: AbortSignal | undefined
    const t = setup({
      testAsr: (s) => {
        signal = s
        return new Promise(() => undefined)
      },
      asrTestTimeoutMs: 4000
    })
    const pending = t.selfCheck.run()
    await vi.advanceTimersByTimeAsync(4000)
    const report = await pending
    expect(signal?.aborted).toBe(true)
    expect(report.items.find((i) => i.id === 'asr')).toMatchObject({ status: 'fail', summary: '语音识别连不上' })
  })

  it('连接测试抛错：算没通过，不往外抛', async () => {
    const t = setup({
      testAsr: () => {
        throw new Error('没网')
      }
    })
    const report = await t.selfCheck.run()
    expect(report.items.find((i) => i.id === 'asr')?.details).toEqual(['没网'])
  })

  it('传了规则 key 和页面窗口状态：福袋没规则不误报，多出“百应页面窗口”一项', async () => {
    const t = setup({ snapshot: fakeSnapshot({ grants: [] }), getRuleKeys: () => ['login', 'cart'], getPageWindow: () => ({ separate: true, summoned: false, rendering: 'ok' }) })
    const report = await t.selfCheck.run()
    expect(report.ok).toBe(true)
    expect(report.items.find((i) => i.id === 'pageWindow')?.status).toBe('pass')
  })

  it('取规则 key、页面窗口状态出错：当没传，不影响结果', async () => {
    const boom = (): never => {
      throw new Error('x')
    }
    const t = setup({ getRuleKeys: boom, getPageWindow: boom })
    const report = await t.selfCheck.run()
    expect(report.ok).toBe(true)
    expect(report.items.some((i) => i.id === 'pageWindow')).toBe(false)
  })
})
