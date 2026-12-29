import { describe, expect, it } from 'vitest'
import { createFrameGate, FRAME_WAIT_MS, stalePosition } from './frameGate'

/** 手动推进的时钟和画面：frame() 画一帧，tick(ms) 走时间 */
function setup() {
  let now = 0
  let frames: (() => void)[] = []
  let timers: { at: number; cb: () => void }[] = []
  const gate = createFrameGate({
    requestFrame: (cb) => frames.push(cb),
    setTimeout: (cb, ms) => { const t = { at: now + ms, cb }; timers.push(t); return t },
    clearTimeout: (h) => { timers = timers.filter((t) => t !== h) },
    now: () => now
  })
  return {
    gate,
    frame() { const run = frames; frames = []; run.forEach((cb) => cb()) },
    tick(ms: number) { now += ms; const due = timers.filter((t) => t.at <= now); timers = timers.filter((t) => t.at > now); due.forEach((t) => t.cb()) },
    waiting: () => timers.length
  }
}

describe('滚动之后等页面画出一帧', () => {
  it('没滚过不用等；滚过要等到下一帧', () => {
    const { gate, frame } = setup()
    expect(gate.pending()).toBe(false)
    gate.scrolled()
    expect(gate.pending()).toBe(true)
    frame()
    expect(gate.pending()).toBe(false)
  })
  it('250 毫秒才出下一帧也等得到，只回一次，不留定时器', () => {
    const { gate, frame, tick, waiting } = setup()
    const got: boolean[] = []
    gate.scrolled()
    gate.wait((ok) => got.push(ok), FRAME_WAIT_MS)
    tick(250)
    expect(got).toEqual([])
    frame()
    tick(5000)
    expect(got).toEqual([true])
    expect(waiting()).toBe(0)
  })
  it('一直不出帧：到时间回 false，并且下一次读还是“没画出来”，直到真的出了一帧', () => {
    const { gate, frame, tick } = setup()
    const got: boolean[] = []
    gate.scrolled()
    gate.wait((ok) => got.push(ok), FRAME_WAIT_MS)
    tick(FRAME_WAIT_MS)
    expect(got).toEqual([false])
    expect(gate.pending()).toBe(true)
    frame()
    expect(got).toEqual([false])
    expect(gate.pending()).toBe(false)
  })
  it('等的时候又滚了一次：前一次的帧不算数', () => {
    const { gate, frame } = setup()
    gate.scrolled()
    frame()
    gate.scrolled()
    expect(gate.pending()).toBe(true)
  })
  it('RD-0026：超过 1.1 秒没画过一帧就算停了，画了一帧又不算；每秒只画 1 帧的不算停', () => {
    const { gate, tick } = setup()
    for (let i = 0; i < 5; i++) {
      tick(1000)
      expect(gate.stopped()).toBe(false)
      gate.drew()
    }
    tick(FRAME_WAIT_MS + 1)
    expect(gate.stopped()).toBe(true)
    gate.drew()
    expect(gate.stopped()).toBe(false)
  })
  it('位置可能是旧的：不给能点的结果，当成页面暂时不收点击；本来就点不到的原样返回', () => {
    const rect = { x: 1, y: 2, width: 3, height: 4 }
    expect(stalePosition({ found: true, visible: true, rect, text: '讲解' })).toMatchObject({ found: true, visible: false, hidden: 'blocked', undrawn: true, rect, text: '讲解' })
    const covered = { found: true, visible: false, hidden: 'covered', rect } as const
    expect(stalePosition(covered)).toBe(covered)
    expect(stalePosition({ found: false })).toEqual({ found: false })
  })
})
