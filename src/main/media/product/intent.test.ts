import { describe, expect, it } from 'vitest'
import { cue } from '../testkit'
import { matchProductIntent } from './intent'
import { createProductTrigger } from './trigger'
import { defaultProductMediaSettings, type ProductMediaSettings } from './types'

const s = (patch: Partial<ProductMediaSettings> = {}): ProductMediaSettings => ({ ...defaultProductMediaSettings(), enabled: true, ...patch })

describe('主播的话认成哪一类', () => {
  it.each(['首先给大家看鞋面。', '看一下', '展示一下做工', '给大家看一下上脚效果', '刚才那个视频播完了，给大家看鞋面', '给大家看鞋面，视频先不用放'])('展示实物不算素材口令：%s', (text) => {
    expect(matchProductIntent(text, s({ playWithoutType: true }))).toBeNull()
  })
  it('泛词后明确说了视频或素材才播，旧的只说动作词开关仍管类型', () => {
    expect(matchProductIntent('给大家看一下上脚效果视频', s())?.type?.name).toBe('上脚效果')
    expect(matchProductIntent('看一下这段做工的短视频', s())?.type?.name).toBe('细节')
    expect(matchProductIntent('看 一 下 素 材', s())).toEqual({ actionWord: '看一下' })
    expect(matchProductIntent('看一下素材', s({ playWithoutType: false }))).toBeNull()
    expect(matchProductIntent('给大家看鞋面', s({ actionWords: ['给 大家 看'] }))).toBeNull()
  })
  it.each([
    '给大家看一下细节，视频先不用放',
    '展示一下做工。视频是昨天拍的',
    '看一下，素材在电脑上',
    '给大家看一下细节视频先不用放',
    '看一下上脚视频不播了',
    '先不要给大家看一下细节视频',
    '不用播一下上脚效果视频',
    '别展示一下做工素材'
  ])('泛词不跨句拼口令，明确否定也不播：%s', (text) => {
    expect(matchProductIntent(text, s())).toBeNull()
  })
  it('泛词不盖过用户的明确口令，自定义类型照常匹配', () => {
    const custom = s({ actionWords: ['给大家看', '切片'], types: [{ id: 'a', name: '慢镜头', words: ['回放'] }] })
    expect(matchProductIntent('给大家看鞋面，切片回放', custom)).toMatchObject({ actionWord: '切片', type: { name: '慢镜头' } })
    expect(matchProductIntent('不用切片回放', custom)).toBeNull()
    expect(matchProductIntent('不用担心，给大家看一下回放视频', custom)?.type?.name).toBe('慢镜头')
    expect(matchProductIntent('播一下上脚效果视频', custom)).toBeNull()
  })
  it('动作词 + 类型口令词', () => {
    expect(matchProductIntent('播一下这双鞋的上脚效果视频', s())).toMatchObject({ actionWord: '播一下', type: { name: '上脚效果' }, typeWord: '上脚效果' })
    expect(matchProductIntent('展示一下细节视频', s())?.type?.name).toBe('细节')
    expect(matchProductIntent('播一下全身的效果', s())?.type?.name).toBe('整体')
    expect(matchProductIntent('来，播一下做工', s())?.type?.name).toBe('细节')
  })
  it('没有动作词不算', () => {
    expect(matchProductIntent('这双鞋上脚效果很好', s())).toBeNull()
  })
  it('只有动作词：开着“没说哪一类也播”时算不限类型，关了不算', () => {
    expect(matchProductIntent('播一下视频', s())).toEqual({ actionWord: '播一下' })
    expect(matchProductIntent('播一下视频', s({ playWithoutType: false }))).toBeNull()
  })
  it('几类都有时取命中的词最长的那类', () => {
    expect(matchProductIntent('播一下上脚效果和细节', s())?.type?.name).toBe('上脚效果')
  })
  it('标点、空格不影响；不到 2 个字的词忽略', () => {
    expect(matchProductIntent('播 一 下，上 脚！', s())?.type?.name).toBe('上脚效果')
    expect(matchProductIntent('播，一下细节', s())?.type?.name).toBe('细节')
    expect(matchProductIntent('播一下上脚视频，不用放大', s())?.type?.name).toBe('上脚效果')
    expect(matchProductIntent('看', s({ actionWords: ['看'] }))).toBeNull()
  })
  it('素材自己说的话先挖掉（回声）', () => {
    const echo = cue({ id: 'e', echoText: '播一下上脚效果视频', source: { type: 'video', file: 'v.mp4', originalName: 'v.mp4' } })
    expect(matchProductIntent('播一下上脚效果视频', s(), [echo])).toBeNull()
    expect(matchProductIntent('播一下，上脚效果视频，给大家看鞋面', s(), [echo])).toBeNull()
    expect(matchProductIntent('看一下细节视频，看一下做工，视频是昨天拍的', s(), [{ ...echo, echoText: '看一下细节视频' }])).toBeNull()
  })
  it('总开关关着不认', () => {
    expect(matchProductIntent('播一下上脚', s({ enabled: false }))).toBeNull()
  })
})

describe('按句跟踪', () => {
  const settings = s()
  const match = (t: string) => matchProductIntent(t, settings)
  it('一句话说完的结果命中就交出，同一句只交一次', () => {
    const tr = createProductTrigger()
    expect(tr.push({ sentenceId: '1', text: '播一下上脚', isFinal: true, at: 0 }, match, { guarded: false, stableInterims: 2 })).toMatchObject({ type: { name: '上脚效果' }, early: false })
    expect(tr.push({ sentenceId: '1', text: '播一下上脚', isFinal: true, at: 0 }, match, { guarded: false, stableInterims: 2 })).toBeNull()
  })
  it('说了类型的中间结果连续 2 次就提前交出', () => {
    const tr = createProductTrigger()
    expect(tr.push({ sentenceId: '1', text: '播一下上脚', isFinal: false, at: 0 }, match, { guarded: false, stableInterims: 2 })).toBeNull()
    expect(tr.push({ sentenceId: '1', text: '播一下上脚效果', isFinal: false, at: 0 }, match, { guarded: false, stableInterims: 2 })).toMatchObject({ early: true })
  })
  it('没说类型、主播又一直不停顿：动作词后面再说 20 个字还没说到类型就交出，不等整句说完', () => {
    const tr = createProductTrigger()
    const o = { guarded: false, stableInterims: 2 }
    const text = '播一下视频，里面是加厚的，走一天也不会累，灰的黑的两个颜色都有现货'
    const at = [...text].findIndex((_, i) => tr.push({ sentenceId: '1', text: text.slice(0, i + 1), isFinal: false, at: 0 }, match, o) !== null)
    expect(at).toBeGreaterThanOrEqual(22)
    expect(at).toBeLessThan(28)
    expect(tr.push({ sentenceId: '1', text, isFinal: true, at: 0 }, match, o)).toBeNull()
  })
  it('没说类型的中间结果不提前交，等后面说出类型', () => {
    const tr = createProductTrigger()
    const o = { guarded: false, stableInterims: 2 }
    expect(tr.push({ sentenceId: '1', text: '播一下', isFinal: false, at: 0 }, match, o)).toBeNull()
    expect(tr.push({ sentenceId: '1', text: '播一下这双', isFinal: false, at: 0 }, match, o)).toBeNull()
    expect(tr.push({ sentenceId: '1', text: '播一下这双鞋', isFinal: false, at: 0 }, match, o)).toBeNull()
    expect(tr.push({ sentenceId: '1', text: '播一下这双鞋的上脚效果视频', isFinal: true, at: 0 }, match, o)).toMatchObject({ type: { name: '上脚效果' } })
  })
  it('回声保护期里收到过的句子整句作废；taint 以后这句不再交', () => {
    const tr = createProductTrigger()
    tr.push({ sentenceId: '1', text: '播', isFinal: false, at: 0 }, match, { guarded: true, stableInterims: 2 })
    expect(tr.push({ sentenceId: '1', text: '播一下上脚', isFinal: true, at: 0 }, match, { guarded: false, stableInterims: 2 })).toBeNull()
    tr.taint('2')
    expect(tr.push({ sentenceId: '2', text: '播一下上脚', isFinal: true, at: 0 }, match, { guarded: false, stableInterims: 2 })).toBeNull()
  })
})
