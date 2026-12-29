/** 百应原页藏着时停止刷新：先告警，恢复了就收，一直不恢复才暂停并调到前面。假时钟，手动说画没画。 */
import { EventEmitter } from 'node:events'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { LogEntry } from '@shared/types'
import type { FrameBeat } from '../../preload/page/protocol'
import { createRenderWatch, type RenderWatchContents } from './renderWatch'
import { createStallGuard } from './stallGuard'

/** 用真的帧心跳判断，页面每 2 秒报一次画了几帧 */
function setup(options: { hidden?: boolean; mode?: 'running' | 'paused' } = {}) {
  const wc = Object.assign(new EventEmitter(), { isLoading: () => false, isDestroyed: () => false }) as EventEmitter & RenderWatchContents
  let beat: (b: FrameBeat) => void = () => {}
  let guard: ReturnType<typeof createStallGuard> | undefined
  const watch = createRenderWatch({ webContents: wc, bridge: { onFrames: (l) => ((beat = l), () => {}) }, onChange: () => guard?.check() })
  const state = { hidden: options.hidden ?? true, mode: options.mode ?? 'running', minimized: false }
  /** 按先后记下做了什么 */
  const did: string[] = []
  const alerts: string[] = []
  const logs: Omit<LogEntry, 'id' | 'at'>[] = []
  guard = createStallGuard({
    watch,
    engine: {
      getState: () => ({ mode: state.mode }) as never,
      takeover: (by) => { did.push(`暂停 ${by}`); state.mode = 'paused' },
      raiseAlert: (a) => { did.push('告警'); expect(a.code).toBe('pageStalled'); alerts.push(a.message) },
      clearAlert: () => { did.push('收告警') }
    },
    isHidden: () => state.hidden,
    wake: () => did.push('唤醒'),
    summon: () => { did.push('调到前面'); state.hidden = false },
    log: (e) => logs.push(e),
    windowState: () => (state.minimized ? '主窗口最小化着' : '主窗口没有最小化')
  })
  /** 走 sec 秒，每 2 秒报一次这段时间画没画 */
  const run = (sec: number, drawing: boolean): void => {
    for (let t = 0; t < sec; t += 2) {
      vi.advanceTimersByTime(2000)
      beat({ frames: drawing ? 120 : 0, ms: 2000, visible: true, at: Date.now() })
    }
  }
  run(4, true)
  return { state, did, alerts, logs, guard, run, wc }
}

beforeEach(() => {
  vi.useFakeTimers()
  vi.setSystemTime(1_000_000)
})
afterEach(() => vi.useRealTimers())

describe('原页藏着时停止刷新（RD-0026）', () => {
  it('一直在刷新：什么都不做', () => {
    const t = setup()
    t.run(60, true)
    expect(t.did).toEqual([])
    expect(t.guard.feedbackLine()).toBe('百应原页停止刷新：这次打开以来没有停过')
  })

  it('判定停了马上告警、试着唤醒一次，写明停了几秒，不暂停、不调出', () => {
    const t = setup()
    t.run(6, false)
    expect(t.did).toEqual(['唤醒', '告警'])
    expect(t.alerts[0]).toContain('已经 6 秒没有刷新')
    expect(t.alerts[0]).toContain('软件没有暂停')
    expect(t.state.mode).toBe('running')
    // 之后没满 20 秒：不重复告警、不重复唤醒
    t.run(10, false)
    expect(t.did).toHaveLength(2)
    expect(t.guard.feedbackLine()).toBe('百应原页停止刷新：这次打开以来 1 次，最长 16 秒，现在正停着，已经 16 秒（最近一次停时原页藏着，主窗口没有最小化）')
  })

  it('20 秒内又刷新了：收掉告警，记一条日志，一直在运行；下次再停重新来一遍', () => {
    const t = setup()
    t.run(14, false)
    t.run(4, true)
    expect(t.did).toEqual(['唤醒', '告警', '收告警'])
    expect(t.logs.map((l) => l.summary)).toEqual([expect.stringMatching(/^百应原页恢复刷新，前后停了 16 秒，继续运行$/)])
    expect(t.state.mode).toBe('running')
    t.run(8, false)
    expect(t.did.slice(3)).toEqual(['唤醒', '告警'])
    t.run(2, true)
    expect(t.guard.feedbackLine()).toContain('这次打开以来 2 次，最长 16 秒，现在没停')
  })

  it('连着停满 20 秒：先暂停再调到前面，告警换成“已暂停、怎么做”；之后自己好了也不恢复，运营点“恢复”才收', () => {
    const t = setup()
    t.run(18, false)
    expect(t.state.mode).toBe('running')
    t.run(4, false)
    expect(t.did).toEqual(['唤醒', '告警', '暂停 pageSummoned', '调到前面', '告警'])
    expect(t.alerts[1]).toContain('软件已暂停，并把原页调到了前面')
    expect(t.alerts[1]).toContain('再点“恢复”')
    t.run(10, true)
    expect(t.did).toHaveLength(5)
    expect(t.state.mode).toBe('paused')
    expect(t.logs.at(-1)?.summary).toContain('软件仍是暂停的')
    t.state.mode = 'running'
    t.run(2, true)
    expect(t.did.slice(5)).toEqual(['收告警'])
  })

  it('点了“恢复”又藏回去、其实一直没好：马上再暂停、再调出来', () => {
    const t = setup()
    t.run(22, false)
    t.state.mode = 'running'
    t.state.hidden = true
    t.run(2, false)
    expect(t.did.slice(5)).toEqual(['收告警', '唤醒', '暂停 pageSummoned', '调到前面', '告警'])
  })

  it('本来就暂停着：只告警，不抢着把原页调到前面', () => {
    const t = setup({ mode: 'paused' })
    t.run(40, false)
    expect(t.did).toEqual(['唤醒', '告警'])
    expect(t.alerts[0]).toContain('软件现在是暂停的')
  })

  it('停着的时候被运营接管：告警换成“现在是暂停的”，满 20 秒也不调出', () => {
    const t = setup()
    t.run(8, false)
    t.state.mode = 'paused'
    t.run(30, false)
    expect(t.did).toEqual(['唤醒', '告警', '告警'])
    expect(t.alerts[1]).toContain('软件现在是暂停的')
  })

  it('原页在前面时停了：软件本来就不点，不告警、不暂停，只记次数；切到后面还停着才管', () => {
    const t = setup({ hidden: false })
    t.state.minimized = true
    t.run(10, false)
    expect(t.did).toEqual([])
    expect(t.guard.feedbackLine()).toContain('1 次，最长 10 秒，现在正停着，已经 10 秒（最近一次停时原页在前面，主窗口最小化着）')
    t.state.hidden = true
    t.run(2, false)
    expect(t.did).toEqual(['唤醒', '告警'])
  })

  it('停着的时候页面重新加载：加载时不判断，画出来了才算恢复', () => {
    const t = setup()
    t.run(10, false)
    t.wc.emit('did-start-loading')
    t.run(30, false)
    expect(t.did).toEqual(['唤醒', '告警'])
    t.wc.emit('did-stop-loading')
    t.run(4, true)
    expect(t.did).toEqual(['唤醒', '告警', '收告警'])
  })

  it('dispose 之后不再看', () => {
    const t = setup()
    t.guard.dispose()
    t.run(40, false)
    expect(t.did).toEqual([])
  })
})
