import { describe, expect, it } from 'vitest'
import { countdownNumber, isVideoCue, secondsLeft } from './countdown'
import { cue } from './testkit'

describe('倒计时的数字', () => {
  const end = 100_000
  it('最后 3 秒显示 3、2、1（向上取整）', () => {
    expect(countdownNumber(end, end - 3000)).toBe(3)
    expect(countdownNumber(end, end - 2001)).toBe(3)
    expect(countdownNumber(end, end - 2000)).toBe(2)
    expect(countdownNumber(end, end - 1000)).toBe(1)
    expect(countdownNumber(end, end - 1)).toBe(1)
  })
  it('还早、已经过点、拿不准结束时间：不显示', () => {
    expect(countdownNumber(end, end - 3001)).toBeUndefined()
    expect(countdownNumber(end, end)).toBeUndefined()
    expect(countdownNumber(end, end + 500)).toBeUndefined()
    expect(countdownNumber(undefined, end)).toBeUndefined()
    expect(countdownNumber(Number.NaN, end)).toBeUndefined()
  })
  it('控制台的还剩几秒', () => {
    expect(secondsLeft(end, end - 12_300)).toBe(13)
    expect(secondsLeft(end, end)).toBeUndefined()
    expect(secondsLeft(undefined, end)).toBeUndefined()
  })
})

describe('哪些算视频', () => {
  it('视频文件、OBS 切场景算；音频、文字合成不算；货号素材在 OBS 里放音频文件不算', () => {
    expect(isVideoCue(cue({ id: 'v', source: { type: 'video', file: 'v.mp4', originalName: 'v' } }))).toBe(true)
    expect(isVideoCue(cue({ id: 'a' }))).toBe(false)
    expect(isVideoCue(cue({ id: 't', source: { type: 'tts', text: '好', voice: 'longanwen_v3', file: 't.mp3' } }))).toBe(false)
    expect(isVideoCue(cue({ id: 'o', playMode: 'obs', obs: { scene: 's', durationSec: 30 } }))).toBe(true)
    expect(isVideoCue(cue({ id: 'p', playMode: 'obs', obs: { scene: 's', durationSec: 30, localFile: '/x.mp3' }, source: { type: 'audio', file: 'x', originalName: 'x' } }))).toBe(false)
  })
})
