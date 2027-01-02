import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createRoiMonitor } from './roiMonitor'

const now = Date.UTC(2027, 0, 1, 12)
const origin = 'https://example.invalid'
const roomId = '1'.repeat(19)
const live = [origin, now - 600_000, roomId] as const

function snapshot(spend = 10, at = now) {
  const observedAt = new Date(at).toISOString()
  return {
    status: 'ok' as const,
    payload: {
      generatedAt: observedAt,
      liveRooms: [{
        roomId, isLive: true, roomStatus: 'LIVING', endedAt: null, metricsAvailable: true, observedAt,
        sourceFreshnessAt: null, performanceSource: 'live_room', spendToday: spend, marketingRevenue: 50
      }]
    }
  }
}

const delayed = (ms: number) => new Promise<ReturnType<typeof snapshot>>(resolve => setTimeout(() => resolve(snapshot(99)), ms))
const advance = (ms = 0) => vi.advanceTimersByTimeAsync(ms)

function setup() {
  const read = vi.fn<Parameters<typeof createRoiMonitor>[0]['read']>().mockResolvedValue(snapshot())
  const onChange = vi.fn()
  return { read, onChange, ...createRoiMonitor({ read, onChange }) }
}

beforeEach(() => void vi.useFakeTimers({ now }))
afterEach(() => void vi.useRealTimers())

describe('当前场次 ROI 轮询', () => {
  it('还未登录时开播前就给提示，开播后也不自动联网', () => {
    const t = setup()
    t.step(origin, undefined, undefined, false)
    expect(t.get()).toEqual({ status: 'login' })
    t.step(...live, false)
    expect(t.get()).toEqual({ status: 'login' })
    expect(t.onChange).toHaveBeenCalledTimes(1)
    expect(t.read).not.toHaveBeenCalled()
  })

  it('未配置、未开播、没有完整场次号时不读取，也不重复推送', () => {
    const t = setup()
    t.step(undefined, now, roomId)
    expect(t.get()).toEqual({ status: 'off' })
    t.step(origin, undefined, roomId)
    expect(t.get()).toEqual({ status: 'idle' })
    for (const room of [undefined, '', '1'.repeat(14), '2'.repeat(21), ' ' + roomId, 'x' + roomId]) {
      t.step(origin, now, room)
      expect(t.get()).toEqual({ status: 'waiting' })
    }
    expect(t.read).not.toHaveBeenCalled()
    expect(t.onChange).toHaveBeenCalledTimes(2)
  })

  it('首次读取显示加载中，每 30 秒刷新一次，同一份快照不重复推送', async () => {
    const t = setup()
    t.step(...live)
    expect(t.get()).toEqual({ status: 'loading' })
    t.step(...live)
    await advance(29_999)
    t.step(...live)
    expect(t.read).toHaveBeenCalledTimes(1)
    expect(t.get()).toMatchObject({ status: 'data', spend: 10, roi: 5 })
    await advance(1)
    t.step(...live)
    expect(t.get().status).toBe('data')
    await advance()
    expect(t.read).toHaveBeenCalledTimes(2)
    expect(t.onChange).toHaveBeenCalledTimes(2)
  })

  it('刷新期间保留有效金额，采集满三分钟立即清空，新结果返回后恢复', async () => {
    const t = setup()
    t.read.mockResolvedValueOnce(snapshot(7, now - 149_000))
    t.step(...live)
    await advance(30_000)
    t.read.mockReturnValueOnce(delayed(2_000))
    t.step(...live)
    await advance(999)
    expect(t.get()).toMatchObject({ spend: 7 })
    await advance(1)
    expect(t.onChange).toHaveBeenLastCalledWith({ status: 'stale' })
    await advance(1_000)
    expect(t.get()).toMatchObject({ spend: 99 })
  })

  it('休眠后定时器未执行时也不返回过期金额', async () => {
    const t = setup()
    t.step(...live)
    await advance()
    vi.setSystemTime(now + 180_000)
    expect(t.get()).toEqual({ status: 'stale' })
  })

  it('超时立即中止，不提前重试，忽略迟到的成功结果', async () => {
    const t = setup()
    t.read.mockReturnValueOnce(delayed(31_000))
    t.step(...live)
    const signal = t.read.mock.calls[0]![1]
    await advance(7_999)
    expect(signal.aborted).toBe(false)
    await advance(1)
    expect(signal.aborted).toBe(true)
    expect(t.get()).toEqual({ status: 'offline' })
    t.step(...live)
    expect(t.read).toHaveBeenCalledTimes(1)
    await advance(22_000)
    t.step(...live)
    await advance(1_000)
    expect(t.get()).toMatchObject({ spend: 10 })
  })

  it('切走又切回同一场，只接收最新请求，换开播时间或服务器也立即重读', async () => {
    const t = setup()
    t.read.mockImplementationOnce(() => delayed(2_000)).mockImplementationOnce(() => delayed(1_000))
    t.step(...live)
    t.step(origin, live[1], '2'.repeat(19))
    t.step(...live)
    expect(t.read.mock.calls.map(([, signal]) => signal.aborted)).toEqual([true, true, false])
    await advance(2_000)
    expect(t.get()).toMatchObject({ spend: 10 })
    t.step(origin, now, roomId)
    expect(t.get()).toEqual({ status: 'loading' })
    t.step('https://other.invalid', now, roomId)
    expect(t.read).toHaveBeenCalledTimes(5)
    expect(t.read).toHaveBeenLastCalledWith('https://other.invalid', expect.any(AbortSignal))
  })

  it.each(['login', 'forbidden'] as const)('%s 清空金额，切房或重新开播也要等重新登录', async status => {
    const t = setup()
    t.step(...live)
    await advance(30_000)
    t.read.mockResolvedValueOnce({ status })
    t.step(...live)
    await advance(120_000)
    t.step(origin, undefined, undefined)
    t.step(origin, now, '2'.repeat(19))
    expect(t.get()).toEqual({ status })
    expect(t.read).toHaveBeenCalledTimes(2)
    t.reset()
    t.step(...live)
    await advance()
    expect(t.get()).toMatchObject({ spend: 10 })
  })

  it('网络异常、无匹配或旧快照都不保留上次金额，不向界面传异常内容', async () => {
    const t = setup()
    t.step(...live)
    await advance(30_000)
    t.read.mockRejectedValueOnce(new Error('模拟异常'))
      .mockResolvedValueOnce({ status: 'ok', payload: {} })
      .mockResolvedValueOnce(snapshot(10, now - 180_000))
    for (const status of ['offline', 'missing', 'stale']) {
      t.step(...live)
      await advance(30_000)
      expect(t.get()).toStrictEqual({ status })
      expect(t.onChange).toHaveBeenLastCalledWith({ status })
    }
  })

  it('控制台推送失败不打断网络恢复后的刷新', async () => {
    const t = setup()
    t.onChange.mockRejectedValue(new Error('模拟窗口关闭'))
    t.read.mockResolvedValueOnce({ status: 'offline' })
    t.step(...live)
    await advance(30_000)
    expect(t.get()).toEqual({ status: 'offline' })
    t.step(...live)
    await advance()
    expect(t.get()).toMatchObject({ spend: 10 })
  })

  it('断开、下播、丢失场次和重置都会取消读取，重置后同一场可立即刷新', async () => {
    const t = setup()
    for (const stop of [
      () => t.step(undefined, now, roomId), () => t.step(origin, undefined, roomId),
      () => t.step(origin, now, undefined), t.reset
    ]) {
      t.read.mockReturnValueOnce(delayed(1_000))
      t.step(...live)
      stop()
      expect(t.read.mock.lastCall?.[1].aborted).toBe(true)
      const stopped = t.get()
      await advance(1_000)
      expect(t.get()).toEqual(stopped)
    }
    t.step(...live)
    await advance()
    expect(t.get()).toMatchObject({ spend: 10 })
    t.reset()
    expect(t.get()).toEqual({ status: 'off' })
    expect(vi.getTimerCount()).toBe(0)
  })
})
