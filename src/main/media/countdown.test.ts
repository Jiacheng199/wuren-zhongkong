import { describe, expect, it } from 'vitest'
import { countdownNumber, cueCountdownSec, formatRemain, isVideoCue, secondsLeft } from './countdown'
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

describe('这条素材最后几秒放大数数', () => {
  const video = cue({ id: 'v', source: { type: 'video', file: 'v.mp4', originalName: 'v' } })
  const audio = cue({ id: 'a' })
  it('没设过：视频 3 秒，声音不显示（和原来一样）', () => {
    expect(cueCountdownSec(video)).toBe(3)
    expect(cueCountdownSec(audio)).toBeUndefined()
    expect(cueCountdownSec(video, { video: true, audio: false })).toBe(3)
  })
  it('统一设置：秒数、两类开关', () => {
    expect(cueCountdownSec(video, { video: true, audio: true, lastSec: 10 })).toBe(10)
    expect(cueCountdownSec(audio, { video: true, audio: true, lastSec: 10 })).toBe(10)
    expect(cueCountdownSec(video, { video: false, audio: true, lastSec: 10 })).toBeUndefined()
  })
  it('素材自己设过的说了算：0 是不显示，声音素材也能单独打开', () => {
    expect(cueCountdownSec({ ...video, countdownSec: 0 }, { video: true, audio: true, lastSec: 10 })).toBeUndefined()
    expect(cueCountdownSec({ ...video, countdownSec: 15 }, { video: false, audio: false })).toBe(15)
    expect(cueCountdownSec({ ...audio, countdownSec: 5 })).toBe(5)
  })
  it('10 秒：从 10 数到 1', () => {
    expect(countdownNumber(100_000, 89_999, 10)).toBeUndefined()
    expect(countdownNumber(100_000, 90_000, 10)).toBe(10)
    expect(countdownNumber(100_000, 99_500, 10)).toBe(1)
  })
  it('还剩多久写成 分:秒，超过一小时带小时', () => {
    expect([1, 12, 60, 245, 3723].map(formatRemain)).toEqual(['0:01', '0:12', '1:00', '4:05', '1:02:03'])
  })
})
