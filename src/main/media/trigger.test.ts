import { describe, expect, it } from 'vitest'
import { createCueTrigger } from './trigger'
import { cue } from './testkit'

const cues = [cue({ id: 'jiaji', triggers: ['加急'] })]
const r = (sentenceId: string, text: string, isFinal = false) => ({ sentenceId, text, isFinal, at: 0 })
const opt = { guarded: false, stableInterims: 2 }

describe('按句触发', () => {
  it('一句话说完的结果命中就触发', () => {
    const t = createCueTrigger()
    expect(t.push(r('s1', '帮她加急', true), cues, opt)).toMatchObject({ cue: { id: 'jiaji' }, early: false })
  })
  it('中间结果连续 2 次命中同一条才提前触发', () => {
    const t = createCueTrigger()
    expect(t.push(r('s1', '帮她加急'), cues, opt)).toBeNull()
    expect(t.push(r('s1', '帮她加急一下'), cues, opt)).toMatchObject({ early: true })
  })
  it('中间结果中途改字就重新数', () => {
    const t = createCueTrigger()
    expect(t.push(r('s1', '帮她加急'), cues, opt)).toBeNull()
    expect(t.push(r('s1', '帮她家集'), cues, opt)).toBeNull()
    expect(t.push(r('s1', '帮她加急'), cues, opt)).toBeNull()
    expect(t.push(r('s1', '帮她加急了'), cues, opt)).not.toBeNull()
  })
  it('stableInterims 为 0 时只认一句话说完的结果', () => {
    const t = createCueTrigger()
    const o = { guarded: false, stableInterims: 0 }
    expect(t.push(r('s1', '加急'), cues, o)).toBeNull()
    expect(t.push(r('s1', '加急啊'), cues, o)).toBeNull()
    expect(t.push(r('s1', '加急啊', true), cues, o)).not.toBeNull()
  })
  it('同一句话只交一次：提前触发后最终结果不再触发', () => {
    const t = createCueTrigger()
    t.push(r('s1', '加急'), cues, opt)
    expect(t.push(r('s1', '加急'), cues, opt)).not.toBeNull()
    expect(t.push(r('s1', '加急', true), cues, opt)).toBeNull()
    // 下一句照常
    expect(t.push(r('s2', '加急', true), cues, opt)).not.toBeNull()
  })
  it('保护期里收到过结果的整句作废，保护期过了也不触发', () => {
    const t = createCueTrigger()
    expect(t.push(r('s1', '加'), cues, { guarded: true, stableInterims: 2 })).toBeNull()
    expect(t.push(r('s1', '加急'), cues, opt)).toBeNull()
    expect(t.push(r('s1', '加急', true), cues, opt)).toBeNull()
    expect(t.push(r('s2', '加急', true), cues, opt)).not.toBeNull()
  })
})
