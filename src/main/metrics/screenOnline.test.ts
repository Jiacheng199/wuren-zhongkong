import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { SessionConfig } from '@shared/types'
import { defaultConfig } from '../config/sanitize'
import { createEngine } from '../engine'
import { createTimeline } from '../timeline'
import { createScreenOnline, type ScreenOnline } from './screenOnline'

const T0 = 1_800_000_000_000
const POLL = 2_500
const wait = (ms: number): void => void vi.advanceTimersByTime(ms)
/**
 * 大屏收在后台时的一轮：“数据”24 秒、“商品”6 秒。切到“数据”先是“-”，再从 0 滚到真实的数，然后每 2.5 秒一份；
 * 停在“商品”时页面上可能还留着旧数。count 按这一轮里的第几秒给真实的在线人数
 */
function rotate(t: ScreenOnline, count: (sec: number) => number, roll = [0, 0, 0.4]): void {
  t.ingest(sample(), 1, 'data')
  wait(1_000)
  for (const part of roll) {
    t.ingest(sample(Math.floor(count(1) * part)), 1, 'data')
    wait(500)
  }
  let shown = 0
  for (let sec = 1 + roll.length * 0.5; sec < 24; sec += 2.5) {
    shown = count(sec)
    t.ingest(sample(shown), 1, 'data')
    wait(Math.min(POLL, (24 - sec) * 1_000))
  }
  for (let i = 0; i < 3; i++) {
    t.ingest(sample(shown), 1, 'product')
    wait(2_000)
  }
}
const sample = (online?: number, extra: Record<string, unknown> = {}) => ({ at: Date.now(), tab: 'cart', columns: {}, rows: [], ...(online !== undefined ? { overview: { onlineCount: online } } : {}), ...extra })

beforeEach(() => void vi.useFakeTimers({ now: T0 }))
afterEach(() => void vi.useRealTimers())

describe('大屏在线人数当备用来源（RD-0027）', () => {
  let sent: (number | undefined)[]
  let t: ScreenOnline
  /** 每 2.5 秒一份 */
  const see = (count: number | undefined, times = 1, source = 1, extra = {}): void => {
    for (let i = 0; i < times; i++) {
      t.ingest(sample(count, extra), source)
      wait(POLL)
    }
  }
  beforeEach(() => {
    sent = []
    t = createScreenOnline({ onChange: (c) => sent.push(c) })
    t.setLive(T0)
  })

  it('数字动过以后才用；之后跟着变，没变不重复报', () => {
    see(520, 8)
    expect(sent).toEqual([])
    see(523, 3)
    see(518)
    expect(sent).toEqual([523, 518])
  })

  it('刚打开时从 0 滚上去的不算动过', () => {
    for (const n of [0, 180, 520]) see(n)
    see(520, 20)
    expect(sent).toEqual([])
  })

  it('没开播不用；下播清掉；换一场后停在上一场的数不用', () => {
    see(520, 5)
    see(523)
    t.setLive(undefined)
    expect(sent).toEqual([523, undefined])
    see(530, 5)
    t.setLive(T0 + 3_600_000)
    see(530, 40)
    expect(sent).toEqual([523, undefined])
  })

  it('手动校正开播时间不算换场', () => {
    see(520, 5)
    see(523)
    t.setLive(T0 - 25 * 60_000)
    expect(sent).toEqual([523])
  })

  it('偶尔一份没读到不清；25 秒没有新读数才清，同一个标签再读到就接着用', () => {
    see(520, 5)
    see(523)
    see(undefined, 3)
    see(524)
    expect(sent).toEqual([523, 524])
    see(undefined, 10)
    expect(sent).toEqual([523, 524, undefined])
    see(524)
    expect(sent).toEqual([523, 524, undefined, 524])
  })

  it('被弹窗挡住：快照还在来，但旧数不算新读数', () => {
    see(520, 5)
    see(523)
    see(523, 12, 1, { blocked: true, blockedReason: 'modal' })
    expect(sent).toEqual([523, undefined])
  })

  it('大屏断开、换场立刻清掉', () => {
    see(520, 5)
    see(523)
    t.reset()
    expect(sent).toEqual([523, undefined])
  })

  it('两个大屏标签只认一个，它停了才换', () => {
    see(520, 5)
    see(523)
    for (let i = 0; i < 4; i++) {
      see(5, 1, 2)
      see(523)
    }
    expect(sent).toEqual([523])
    wait(25_000)
    see(5, 5, 2)
    see(6, 1, 2)
    expect(sent).toEqual([523, undefined, 6])
  })

  it('在“数据”和“商品”之间轮换：停在“商品”不清掉，切回来的“-”和滚动途中的数不往外报', () => {
    for (let i = 0; i < 20; i++) rotate(t, (sec) => 520 + Math.floor(sec / 5))
    expect(sent.length).toBeGreaterThan(20)
    expect(sent.every((n) => n !== undefined && n >= 520 && n <= 524)).toBe(true)
  })

  it('轮换时停在上一场的页面：每次切回来都从 0 滚到同一个数，不算动过', () => {
    for (let i = 0; i < 20; i++) rotate(t, () => 520)
    expect(sent).toEqual([])
  })

  it('一直停在“商品”（运营自己切过去的）：页面上留着的旧数不算新读数，25 秒清掉', () => {
    see(520, 5)
    see(523)
    for (let i = 0; i < 20; i++) {
      t.ingest(sample(523), 1, 'product')
      wait(POLL)
    }
    expect(sent).toEqual([523, undefined])
  })

  it('切回来时人数真的跌了一大截：连着两份没再涨就认，不等满 10 秒', () => {
    rotate(t, (sec) => 520 + Math.floor(sec / 5))
    t.ingest(sample(), 1, 'data')
    wait(1_000)
    t.ingest(sample(0), 1, 'data')
    wait(500)
    see(300)
    expect(sent.at(-1)).toBe(524)
    see(300)
    expect(sent.at(-1)).toBe(300)
  })

  it('一直没读到过了 25 秒，再切回来时滚动途中的数也不报', () => {
    rotate(t, (sec) => 520 + Math.floor(sec / 5))
    wait(60_000)
    expect(sent.at(-1)).toBeUndefined()
    const before = sent.length
    rotate(t, () => 525)
    expect(sent.slice(before)).toEqual([525])
  })

  it('脏数据不报错', () => {
    for (const bad of [null, 1, 'x', [], { overview: { onlineCount: 'a' } }, { overview: { onlineCount: -5 } }]) t.ingest(bad, 1)
    expect(sent).toEqual([])
  })

  it('接收方出错不往外抛，过期的定时器里也一样', () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    t = createScreenOnline({
      onChange: () => {
        throw new Error('坏了')
      }
    })
    t.setLive(T0)
    see(520, 5)
    see(523)
    expect(() => wait(30_000)).not.toThrow()
    expect(error).toHaveBeenCalledTimes(2)
    error.mockRestore()
  })
})

describe('和引擎、时间轴接在一起', () => {
  const start = (levels: SessionConfig['levels'] = { F1: 'hint', F2: 'hint', F3: 'hint' }) => {
    const engine = createEngine({ logStore: { append: (e) => ({ ...e, id: 'x', at: 0 }), recent: () => [], prune: () => undefined }, allowAuto: true })
    const config: SessionConfig = {
      ...defaultConfig(),
      levels,
      timeline: [{ id: 'r', name: '人多了', enabled: true, trigger: { type: 'onlineAbove', count: 500 }, action: { kind: 'prompterNotice', notice: '欢迎' } }]
    }
    engine.setConfig(config)
    engine.resume()
    const t = createScreenOnline({ onChange: (c) => engine.reportScreenOnline(c) })
    engine.subscribe((s) => t.setLive(s.liveStartedAt))
    const timeline = createTimeline({ engine, getConfig: () => config })
    timeline.start()
    const see = (count: number | undefined, times: number): void => {
      for (let i = 0; i < times; i++) {
        if (count !== undefined) t.ingest(sample(count), 1)
        wait(POLL)
      }
    }
    return { engine, t, see, fired: () => engine.getState().recent.length }
  }

  it('页面读不到时用大屏的，连续 30 秒超过才触发', () => {
    const { engine, see, fired } = start()
    engine.reportPage({ onlineCount: undefined, liveStartedAt: T0, liveStartSource: 'seen' })
    see(480, 6)
    see(520, 11)
    expect(engine.getState().onlineCount).toBe(520)
    expect(fired()).toBe(0)
    see(525, 3)
    expect(fired()).toBe(1)
    // 页面别的东西变了，不会把大屏的数冲掉
    engine.reportPage({ onlineCount: undefined, currentExplain: { cartIndex: 1 } })
    expect(engine.getState().onlineCount).toBe(525)
  })

  it('刚超过就断了：最后一个数撑不满 30 秒，不触发', () => {
    const { engine, see, fired } = start()
    engine.reportPage({ liveStartedAt: T0, liveStartSource: 'seen' })
    see(480, 6)
    see(520, 1)
    see(undefined, 40)
    expect(engine.getState().onlineCount).toBeUndefined()
    expect(fired()).toBe(0)
  })

  it('下播同时清掉，不留着给下一场', () => {
    const { engine, see } = start()
    engine.reportPage({ liveStartedAt: T0, liveStartSource: 'seen' })
    see(480, 6)
    see(520, 1)
    expect(engine.getState().onlineCount).toBe(520)
    engine.reportPage({ onlineCount: undefined, liveStartedAt: undefined, liveStartSource: undefined })
    expect(engine.getState().onlineCount).toBeUndefined()
    engine.reportPage({ liveStartedAt: T0 + 3_600_000, liveStartSource: 'seen' })
    see(520, 40)
    expect(engine.getState().onlineCount).toBeUndefined()
  })

  it('页面读得到就用页面的，大屏的不管多少都不影响', () => {
    const { engine, see, fired } = start()
    engine.reportPage({ onlineCount: 100, liveStartedAt: T0, liveStartSource: 'seen' })
    see(900, 6)
    see(950, 20)
    expect(engine.getState().onlineCount).toBe(100)
    expect(fired()).toBe(0)
  })

  it('大屏轮换时：连续超过才触发，触发一次；每次切回来不当成跌下去又涨回来，不重复触发', () => {
    const { engine, t, fired } = start()
    engine.reportPage({ liveStartedAt: T0, liveStartSource: 'seen' })
    for (let i = 0; i < 4; i++) rotate(t, (sec) => 480 + Math.floor(sec / 5))
    expect(fired()).toBe(0)
    rotate(t, (sec) => 520 + Math.floor(sec / 5))
    expect(fired()).toBe(0)
    rotate(t, (sec) => 520 + Math.floor(sec / 5))
    expect(fired()).toBe(1)
    for (let i = 0; i < 40; i++) rotate(t, (sec) => 520 + Math.floor(sec / 5))
    expect(fired()).toBe(1)
  })

  it('大屏轮换时：切走前刚超过、切回来已经跌了，不触发', () => {
    const { engine, t, fired } = start()
    engine.reportPage({ liveStartedAt: T0, liveStartSource: 'seen' })
    for (let i = 0; i < 10; i++) rotate(t, (sec) => (sec > 10 ? 520 : 300) + Math.floor(sec / 5))
    expect(engine.getState().onlineCount).toBeDefined()
    expect(fired()).toBe(0)
  })

  it('刚超过就停在“商品”不回来了：不触发', () => {
    const { engine, t, see, fired } = start()
    engine.reportPage({ liveStartedAt: T0, liveStartSource: 'seen' })
    see(480, 6)
    see(520, 1)
    for (let i = 0; i < 40; i++) {
      t.ingest(sample(520), 1, 'product')
      wait(POLL)
    }
    expect(engine.getState().onlineCount).toBeUndefined()
    expect(fired()).toBe(0)
  })

  it('换场后大屏还没重新载入：轮换着读上一场的数，不触发；重新载入以后照常', () => {
    const { engine, t, fired } = start()
    engine.reportPage({ liveStartedAt: T0, liveStartSource: 'seen' })
    for (let i = 0; i < 2; i++) rotate(t, (sec) => 480 + Math.floor(sec / 5))
    engine.reportPage({ liveStartedAt: undefined, liveStartSource: undefined })
    wait(60_000)
    engine.reportPage({ liveStartedAt: Date.now(), liveStartSource: 'seen' })
    for (let i = 0; i < 10; i++) rotate(t, () => 900)
    expect(engine.getState().onlineCount).toBeUndefined()
    expect(fired()).toBe(0)
    t.reset()
    for (let i = 0; i < 3; i++) rotate(t, (sec) => 520 + Math.floor(sec / 5))
    expect(fired()).toBe(1)
  })
})
