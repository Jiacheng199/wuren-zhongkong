import { describe, expect, it } from 'vitest'
import { matchCue, matchStopWord, normalizeCueText, stripEchoes, triggerProblem } from './match'
import { cue } from './testkit'

const jiaji = cue({ id: 'jiaji', name: '已备注加急', triggers: ['备注加急', '加急'], source: { type: 'tts', text: '已备注加急', voice: 'longanwen_v3', file: 'tts-x.mp3' } })

describe('规范化', () => {
  it('去掉标点、空白，全角转半角，转小写', () => {
    expect(normalizeCueText(' 帮她，备注 加急！！ ')).toBe('帮她备注加急')
    expect(normalizeCueText('ＡＢＣ 1号')).toBe('abc1号')
    expect(normalizeCueText('“好的”~～…')).toBe('好的')
  })
  it('触发词少于 2 个字不行', () => {
    expect(triggerProblem('急')).toMatch(/至少 2 个字/)
    expect(triggerProblem('急！ ')).toMatch(/至少 2 个字/)
    expect(triggerProblem('加急')).toBeNull()
    expect(triggerProblem('一'.repeat(21))).toMatch(/最多/)
  })
})

describe('匹配', () => {
  it('包含触发词就命中，标点空格不影响', () => {
    expect(matchCue('帮她备注，加急一下', [jiaji])?.trigger).toBe('备注加急')
    expect(matchCue('给她加 急', [jiaji])?.trigger).toBe('加急')
    expect(matchCue('帮她备注加急。', [jiaji])?.trigger).toBe('备注加急')
    expect(matchCue('今天天气不错', [jiaji])).toBeNull()
  })
  it('素材自己的文字被识别出来不触发自己', () => {
    expect(matchCue('已备注加急', [jiaji])).toBeNull()
    expect(matchCue('已备注，加急！', [jiaji])).toBeNull()
  })
  it('素材自己的文字也不触发别的条目', () => {
    const other = cue({ id: 'b', triggers: ['备注'] })
    expect(matchCue('已备注加急', [jiaji, other])).toBeNull()
    // 去掉回声以后剩下的话照常匹配
    expect(matchCue('已备注加急，再帮这位备注一下', [jiaji, other])?.cue.id).toBe('b')
  })
  it('没启用的条目，它的文字也挖掉（手动播放也会被收音）', () => {
    const off = { ...jiaji, enabled: false }
    const other = cue({ id: 'b', triggers: ['加急'] })
    expect(matchCue('已备注加急', [off, other])).toBeNull()
  })
  it('音频视频填了“素材里说的话”也挖掉', () => {
    const a = cue({ id: 'a', triggers: ['下单'], echoText: '感谢下单' })
    expect(matchCue('感谢下单', [a])).toBeNull()
    expect(matchCue('赶紧下单', [a])?.cue.id).toBe('a')
  })
  it('挖掉回声时不会把前后拼成新词', () => {
    expect(stripEchoes('加已备注加急急', [jiaji])).toBe('加|急')
    expect(matchCue('加已备注加急急', [jiaji])).toBeNull()
  })
  it('命中多条时取触发词最长的；一样长取靠前的', () => {
    const a = cue({ id: 'a', triggers: ['加急'] })
    const b = cue({ id: 'b', triggers: ['顺丰加急'] })
    const c = cue({ id: 'c', triggers: ['加急'] })
    expect(matchCue('给她顺丰加急', [a, b])?.cue.id).toBe('b')
    expect(matchCue('加急', [a, c])?.cue.id).toBe('a')
  })
  it('没启用、没素材文件的不触发', () => {
    expect(matchCue('加急', [cue({ id: 'a', triggers: ['加急'], enabled: false })])).toBeNull()
    expect(matchCue('加急', [cue({ id: 'a', triggers: ['加急'], source: { type: 'tts', text: '好的', voice: 'longanwen_v3' } })])).toBeNull()
    expect(matchCue('加急', [cue({ id: 'a', triggers: ['加急'], source: { type: 'video', file: '', originalName: '' } })])).toBeNull()
  })
  it('太短的触发词（坏配置）忽略', () => {
    expect(matchCue('急急急', [cue({ id: 'a', triggers: ['急'] })])).toBeNull()
  })
})

describe('停止口令', () => {
  it('包含停止口令就命中，标点空格不影响', () => {
    expect(matchStopWord('好了宝宝们，我回来了！', ['我回来了'], [])).toBe('我回来了')
    expect(matchStopWord('我 回 来 了', ['我回来了'], [])).toBe('我回来了')
    expect(matchStopWord('我回来看看', ['我回来了'], [])).toBeNull()
    expect(matchStopWord('我回来了', [], [])).toBeNull()
  })
  it('素材自己说的话里有停止口令：挖掉，不会把自己停掉', () => {
    const v = cue({ id: 'v', echoText: '主播马上回来，我回来了再给大家讲' })
    expect(matchStopWord('主播马上回来，我回来了再给大家讲', ['我回来了'], [v])).toBeNull()
    expect(matchStopWord('好，我回来了', ['我回来了'], [v])).toBe('我回来了')
  })
  it('太短的口令（坏配置）忽略；命中多个取最长', () => {
    expect(matchStopWord('回', ['回'], [])).toBeNull()
    expect(matchStopWord('我回来了宝宝们', ['回来了', '我回来了宝宝们'], [])).toBe('我回来了宝宝们')
  })
})
