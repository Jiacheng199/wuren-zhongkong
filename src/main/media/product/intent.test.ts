import { describe, expect, it } from 'vitest'
import { cue } from '../testkit'
import { matchProductIntent } from './intent'
import { createProductTrigger } from './trigger'
import { defaultProductMediaSettings, type ProductMediaSettings } from './types'

const s = (patch: Partial<ProductMediaSettings> = {}): ProductMediaSettings => ({ ...defaultProductMediaSettings(), enabled: true, ...patch })

describe('主播的话认成哪一类', () => {
  it('动作词 + 类型口令词', () => {
    expect(matchProductIntent('给大家看一下这双鞋的上脚效果', s())).toMatchObject({ actionWord: '给大家看', type: { name: '上脚效果' }, typeWord: '上脚效果' })
    expect(matchProductIntent('展示一下细节', s())?.type?.name).toBe('细节')
    expect(matchProductIntent('播一下全身的效果', s())?.type?.name).toBe('整体')
    expect(matchProductIntent('来，看一下做工', s())?.type?.name).toBe('细节')
  })
  it('没有动作词不算', () => {
    expect(matchProductIntent('这双鞋上脚效果很好', s())).toBeNull()
  })
  it('只有动作词：开着“没说哪一类也播”时算不限类型，关了不算', () => {
    expect(matchProductIntent('给大家看一下这双鞋', s())).toEqual({ actionWord: '给大家看' })
    expect(matchProductIntent('给大家看一下这双鞋', s({ playWithoutType: false }))).toBeNull()
  })
  it('几类都有时取命中的词最长的那类', () => {
    expect(matchProductIntent('看一下上脚效果和细节', s())?.type?.name).toBe('上脚效果')
  })
  it('标点、空格不影响；不到 2 个字的词忽略', () => {
    expect(matchProductIntent('看 一 下，上 脚！', s())?.type?.name).toBe('上脚效果')
    expect(matchProductIntent('看', s({ actionWords: ['看'] }))).toBeNull()
  })
  it('素材自己说的话先挖掉（回声）', () => {
    const echo = cue({ id: 'e', echoText: '给大家看一下上脚效果', source: { type: 'video', file: 'v.mp4', originalName: 'v.mp4' } })
    expect(matchProductIntent('给大家看一下上脚效果', s(), [echo])).toBeNull()
  })
  it('总开关关着不认', () => {
    expect(matchProductIntent('看一下上脚', s({ enabled: false }))).toBeNull()
  })
})

describe('按句跟踪', () => {
  const settings = s()
  const match = (t: string) => matchProductIntent(t, settings)
  it('一句话说完的结果命中就交出，同一句只交一次', () => {
    const tr = createProductTrigger()
    expect(tr.push({ sentenceId: '1', text: '看一下上脚', isFinal: true, at: 0 }, match, { guarded: false, stableInterims: 2 })).toMatchObject({ type: { name: '上脚效果' }, early: false })
    expect(tr.push({ sentenceId: '1', text: '看一下上脚', isFinal: true, at: 0 }, match, { guarded: false, stableInterims: 2 })).toBeNull()
  })
  it('说了类型的中间结果连续 2 次就提前交出', () => {
    const tr = createProductTrigger()
    expect(tr.push({ sentenceId: '1', text: '看一下上脚', isFinal: false, at: 0 }, match, { guarded: false, stableInterims: 2 })).toBeNull()
    expect(tr.push({ sentenceId: '1', text: '看一下上脚效果', isFinal: false, at: 0 }, match, { guarded: false, stableInterims: 2 })).toMatchObject({ early: true })
  })
  it('没说类型、主播又一直不停顿：动作词后面再说 20 个字还没说到类型就交出，不等整句说完', () => {
    const tr = createProductTrigger()
    const o = { guarded: false, stableInterims: 2 }
    const text = '给大家看一下这双鞋，里面是加厚的，走一天也不会累，灰的黑的两个颜色都有现货'
    const at = [...text].findIndex((_, i) => tr.push({ sentenceId: '1', text: text.slice(0, i + 1), isFinal: false, at: 0 }, match, o) !== null)
    expect(at).toBeGreaterThanOrEqual(22)
    expect(at).toBeLessThan(28)
    expect(tr.push({ sentenceId: '1', text, isFinal: true, at: 0 }, match, o)).toBeNull()
  })
  it('没说类型的中间结果不提前交，等后面说出类型', () => {
    const tr = createProductTrigger()
    const o = { guarded: false, stableInterims: 2 }
    expect(tr.push({ sentenceId: '1', text: '给大家看一下', isFinal: false, at: 0 }, match, o)).toBeNull()
    expect(tr.push({ sentenceId: '1', text: '给大家看一下这双', isFinal: false, at: 0 }, match, o)).toBeNull()
    expect(tr.push({ sentenceId: '1', text: '给大家看一下这双鞋', isFinal: false, at: 0 }, match, o)).toBeNull()
    expect(tr.push({ sentenceId: '1', text: '给大家看一下这双鞋的上脚效果', isFinal: true, at: 0 }, match, o)).toMatchObject({ type: { name: '上脚效果' } })
  })
  it('回声保护期里收到过的句子整句作废；taint 以后这句不再交', () => {
    const tr = createProductTrigger()
    tr.push({ sentenceId: '1', text: '看', isFinal: false, at: 0 }, match, { guarded: true, stableInterims: 2 })
    expect(tr.push({ sentenceId: '1', text: '看一下上脚', isFinal: true, at: 0 }, match, { guarded: false, stableInterims: 2 })).toBeNull()
    tr.taint('2')
    expect(tr.push({ sentenceId: '2', text: '看一下上脚', isFinal: true, at: 0 }, match, { guarded: false, stableInterims: 2 })).toBeNull()
  })
})
