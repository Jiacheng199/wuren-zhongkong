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
 * 大屏收在后台时的一轮：“数据”25 秒、“商品”5 秒。切到“数据”先是“-”，再从 0 滚到真实的数，然后每 2.5 秒一份；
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
/**
 * 照真实的节奏放一段轮换：大屏预加载脚本每 2.5 秒一份，页面一变过 400 毫秒再补一份（两份至少隔半秒）。
 * 切回“数据”先是“-”，过 0.8 秒从 0 滚到真实的数，滚 rollMs；页面隔 frameMs 才画一帧（收在后台时会很慢）
 */
function play(t: ScreenOnline, minutes: number, real: (sec: number) => number, { rollMs = 0, frameMs = 100, ease = 1, dataMs = 24_000, productMs = 6_000 } = {}): void {
  const STEP = 100
  let shown: number | undefined
  let target = 0
  let sentAt = 0
  let due: number | undefined
  for (let at = 0; at < minutes * 60_000; at += STEP) {
    const inRound = at % (dataMs + productMs)
    const section = inRound < dataMs ? 'data' : 'product'
    const before = shown
    if (section === 'data' && inRound < 800) shown = undefined
    else if (section === 'data' && at % frameMs === 0) {
      // 真实的数每 3 秒刷新一次
      if (inRound < 900 || inRound % 3_000 === 0) target = real(at / 1_000)
      const part = rollMs ? Math.min(1, (inRound - 800) / rollMs) : 1
      shown = Math.floor(target * (1 - (1 - part) ** ease))
    }
    if (shown !== before || inRound === 0 || inRound === dataMs) due = Math.max(at + 400, sentAt + 500)
    if (at === due || at % POLL === 0) {
      if (at === due) due = undefined
      sentAt = at
      t.ingest(sample(shown), 1, section)
    }
    wait(STEP)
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

  it('偶尔一份没读到不清；15 秒没有新读数才清，同一个标签再读到就接着用', () => {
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

  it('一直停在“商品”（运营自己切过去的）：页面上留着的旧数不算新读数，15 秒清掉', () => {
    see(520, 5)
    see(523)
    for (let i = 0; i < 20; i++) {
      t.ingest(sample(523), 1, 'product')
      wait(POLL)
    }
    expect(sent).toEqual([523, undefined])
  })

  it('切回来时人数真的跌了一大截：停住 2 秒没再涨就认，不等满 10 秒', () => {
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

  it('切回来时只比原来低一点也先不用：滚动途中的 440 离 480 不远，却可能低过阈值的 90%', () => {
    rotate(t, (sec) => 476 + Math.floor(sec / 5))
    expect(sent.at(-1)).toBe(480)
    t.ingest(sample(), 1, 'data')
    wait(1_000)
    t.ingest(sample(440), 1, 'data')
    wait(1_000)
    see(478, 4)
    expect(sent).not.toContain(440)
    expect(sent.at(-1)).toBe(478)
  })

  it('滚动途中卡住，挨得很近的两份读到同一个数：不当成跌了', () => {
    rotate(t, (sec) => 520 + Math.floor(sec / 5))
    t.ingest(sample(), 1, 'data')
    wait(1_000)
    for (const gap of [20, 500, 1_000]) {
      t.ingest(sample(200), 1, 'data')
      wait(gap)
    }
    see(525, 2)
    expect(sent).not.toContain(200)
    expect(sent.at(-1)).toBe(525)
  })

  it('停在“数据”时页面自己从 0 重新滚一遍，途中的数也不用', () => {
    see(520, 5)
    see(523)
    for (const n of [0, 210, 400]) {
      t.ingest(sample(n), 1)
      wait(600)
    }
    see(524)
    expect(sent).toEqual([523, 524])
  })

  it('切回来的低数反复读一下又没了：原来的数最多留 20 秒', () => {
    see(520, 5)
    see(523)
    for (let i = 0; i < 3; i++) {
      see(undefined)
      see(300)
    }
    expect(sent).toEqual([523])
    for (let i = 0; i < 20; i++) {
      see(undefined)
      see(300)
    }
    expect(sent).toEqual([523, undefined])
  })

  it('每 60 秒才去“数据”看 6 秒：停不满 10 秒，一直不用（接线时要保证有在线规则就按 25 秒 / 5 秒轮换）', () => {
    play(t, 60, (sec) => 900 + (Math.floor(sec / 3) % 7), { dataMs: 6_000, productMs: 60_000 })
    expect(sent).toEqual([])
  })

  it('一直没读到、已经清掉了，再切回来时滚动途中的数也不报', () => {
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

  // 切回来滚不滚、滚多久、后台多久画一帧都没在真实大屏上看过，几种都要一样
  it.each([
    { rollMs: 0 },
    { rollMs: 1_000, ease: 3 },
    { rollMs: 2_000, ease: 3 },
    { rollMs: 2_000, frameMs: 1_000 },
    { rollMs: 3_000, frameMs: 1_000 },
    { rollMs: 3_000, frameMs: 500, ease: 3 }
  ])('大屏轮换时：人数在阈值上下来回、没跌到 90% 以下，整场只触发一次 %o', (page) => {
    const { engine, t, fired } = start()
    engine.reportPage({ liveStartedAt: T0, liveStartSource: 'seen' })
    play(t, 60, (sec) => 500 + Math.round(26 * Math.sin(sec / 97) + 4 * Math.sin(sec / 5)), page)
    expect(engine.getState().onlineCount).toBeDefined()
    expect(fired()).toBe(1)
  })

  it('大屏轮换时：真的跌到 90% 以下再涨回来，会再触发', () => {
    const { engine, t, fired } = start()
    engine.reportPage({ liveStartedAt: T0, liveStartSource: 'seen' })
    // 20 分钟一个来回，400～600
    play(t, 60, (sec) => 500 + Math.round(100 * Math.sin((sec / 1_200) * 2 * Math.PI) + 4 * Math.sin(sec / 5)), { rollMs: 2_000, ease: 3 })
    expect(fired()).toBe(3)
  })

  it.each([1, 3, 5])('超过才 %i 份就停在“商品”不回来了：不触发', (times) => {
    const { engine, t, see, fired } = start()
    engine.reportPage({ liveStartedAt: T0, liveStartSource: 'seen' })
    see(480, 6)
    see(520, times)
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
