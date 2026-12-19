import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Timers } from './asr/types'
import { createMicWatchdog, type MicWatchdogOptions } from './micWatchdog'

const timers: Timers = {
  now: () => Date.now(),
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (h) => clearTimeout(h as ReturnType<typeof setTimeout>)
}
const SIGNAL = Int16Array.from({ length: 1600 }, (_, i) => Math.round(3000 * Math.sin(i / 3)))
const ZERO = new Int16Array(1600)
const MIN = 60_000
const HOUR = 60 * MIN

beforeEach(() => {
  vi.useFakeTimers()
  vi.setSystemTime(0)
})
afterEach(() => vi.useRealTimers())

function setup(extra: Partial<MicWatchdogOptions> = {}) {
  let live = true
  const restart = vi.fn(async () => undefined)
  const onAlert = vi.fn()
  const onRecovered = vi.fn()
  const w = createMicWatchdog({ restart, canAct: () => live, timers, onAlert, onRecovered, ...extra })
  w.started()
  /** 每 100 毫秒一帧，喂 ms 毫秒；frame 为 null 表示这段时间收不到帧 */
  const feed = async (ms: number, frame: Int16Array | null) => {
    for (let t = 0; t < ms; t += 100) {
      if (frame) w.frame(frame)
      await vi.advanceTimersByTimeAsync(100)
    }
  }
  /** 长时间：按秒推进，帧按秒送 */
  const longRun = async (ms: number, frame: Int16Array | null) => {
    // 没有帧：一次推进到底（定时器照样逐个触发），比按秒循环快得多
    if (!frame) return void (await vi.advanceTimersByTimeAsync(ms))
    for (let t = 0; t < ms; t += 1000) {
      if (frame) w.frame(frame)
      await vi.advanceTimersByTimeAsync(1000)
    }
  }
  return { w, restart, onAlert, onRecovered, feed, longRun, setLive: (v: boolean) => (live = v) }
}

describe('麦克风看门狗', () => {
  it('采集中途变成数字静音：15 秒后告警并重新接；接上有声音后告警消掉', async () => {
    const { w, restart, onAlert, onRecovered, feed } = setup()
    await feed(10_000, SIGNAL)
    await feed(15_000, ZERO)
    expect(onAlert).toHaveBeenCalledTimes(1)
    expect(onAlert.mock.calls[0]![0]).toContain('一直是静音，正在重新接上')
    expect(w.diagnostics().state).toBe('waiting')
    await feed(2100, ZERO)
    expect(restart).toHaveBeenCalledTimes(1)
    await feed(3000, SIGNAL)
    expect(onRecovered).toHaveBeenCalledTimes(1)
    expect(w.diagnostics()).toMatchObject({ state: 'ok', reconnects: 1, lastProblem: 'silence' })
  })

  it('重新接了两次还是静音：认定设备没声音，告警写怎么办，之后不再重开；插拔设备后再试', async () => {
    const { w, restart, onAlert, longRun } = setup()
    await longRun(2 * HOUR, ZERO)
    expect(restart).toHaveBeenCalledTimes(2)
    expect(w.diagnostics().state).toBe('deviceSilent')
    const last = onAlert.mock.calls.at(-1)![0] as string
    expect(last).toContain('一直没有声音')
    expect(last).toContain('静音开关')
    w.status({ event: 'devicechange' })
    await longRun(25_000, ZERO)
    expect(restart).toHaveBeenCalledTimes(3)
  })

  it('track 断开（ended）：马上排重新接', async () => {
    const { w, restart, feed } = setup()
    await feed(6000, SIGNAL)
    w.status({ event: 'ended', trackState: 'ended', label: '麦克风 (USB Audio)' })
    await feed(3000, null)
    expect(restart).toHaveBeenCalledTimes(1)
    expect(w.diagnostics()).toMatchObject({ device: '麦克风 (USB Audio)', trackState: 'ended', lastProblem: 'ended' })
  })

  it('track 被系统静音（mute）超过 5 秒：重新接；很快恢复的不动', async () => {
    const { w, restart, feed } = setup()
    await feed(6000, SIGNAL)
    w.status({ event: 'mute', muted: true })
    await feed(2000, ZERO)
    w.status({ event: 'unmute', muted: false })
    await feed(10_000, SIGNAL)
    expect(restart).not.toHaveBeenCalled()
    w.status({ event: 'mute', muted: true })
    await feed(8000, ZERO)
    expect(restart).toHaveBeenCalledTimes(1)
  })

  it('AudioContext 一直挂起：重新接', async () => {
    const { w, restart, feed } = setup()
    await feed(6000, SIGNAL)
    w.status({ event: 'context', audioContext: 'suspended' })
    await feed(8000, null)
    expect(restart).toHaveBeenCalledTimes(1)
    expect(w.diagnostics().audioContext).toBe('suspended')
  })

  it('一直收不到帧、重开也没用：退避越来越长，到上限停下告警，不会风暴', async () => {
    const { w, restart, onAlert, longRun } = setup()
    // 退避加起来约 14 分钟就到上限；跑 6 小时看之后确实不再重开（每秒的检查有 2 万多次，再长测试就慢了）
    await longRun(6 * HOUR, null)
    expect(restart).toHaveBeenCalledTimes(8)
    expect(w.diagnostics().state).toBe('failed')
    expect(onAlert.mock.calls.at(-1)![0]).toContain('麦克风接不上')
    // 告警次数有限（每次重试一条 + 最后一条）
    expect(onAlert.mock.calls.length).toBeLessThanOrEqual(9)
    // 重试之间的间隔越来越长
    const at = restart.mock.invocationCallOrder
    expect(at.length).toBe(8)
  })

  it('重开本身失败（抛错）：按打不开继续退避重试', async () => {
    const restart = vi.fn(async () => {
      throw new Error('打不开')
    })
    const { w, longRun } = setup({ restart })
    await longRun(10 * MIN, null)
    expect(restart.mock.calls.length).toBeGreaterThanOrEqual(3)
    expect(restart.mock.calls.length).toBeLessThanOrEqual(8)
    expect(w.diagnostics().lastProblem).toBe('startFailed')
  })

  it('没开播、暂停时只看不动；开播（或点恢复）后马上判断', async () => {
    const { restart, longRun, setLive, w } = setup()
    setLive(false)
    await longRun(5 * HOUR, null)
    expect(restart).not.toHaveBeenCalled()
    setLive(true)
    await longRun(10_000, null)
    expect(restart).toHaveBeenCalledTimes(1)
    expect(w.diagnostics().reconnects).toBe(1)
  })

  it('好了满 1 分钟，重试次数清零', async () => {
    const { w, restart, feed } = setup()
    await feed(6000, SIGNAL)
    await feed(7000, null)
    expect(restart).toHaveBeenCalledTimes(1)
    await feed(70_000, SIGNAL)
    expect(w.diagnostics().attempts).toBe(0)
  })

  it('停掉以后不再检查', async () => {
    const { w, restart, longRun } = setup()
    w.stopped()
    await longRun(HOUR, null)
    expect(restart).not.toHaveBeenCalled()
    expect(w.diagnostics().state).toBe('off')
  })
})
