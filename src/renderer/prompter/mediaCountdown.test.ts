import { createElement as h } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { expect, it } from 'vitest'
import { DEMO_CONFIG, demoState } from './demo'
import { mediaEndingOf, Prompter, type MediaEnding } from './Prompter'

it('素材快播完：最后 3 秒在提词屏上显示 3、2、1，过点、被停、还早都不显示（RD-0037）', () => {
  const at = 1_700_000_000_000
  const state = demoState(at, at)
  const ending: MediaEnding = { playId: 'play-1', name: '离开视频', endsAt: at + 10_000 }
  const show = (now: number, mediaEnding?: MediaEnding) => renderToStaticMarkup(h(Prompter, { state, config: DEMO_CONFIG, comments: null, now, ...(mediaEnding ? { mediaEnding } : {}) }))
  expect(show(at, ending)).not.toContain('pp-media-countdown')
  expect(show(at + 7000, ending)).toContain('pp-media-countdown')
  expect(show(at + 7000, ending)).toMatch(/pp-media-countdown-num[^>]*>3</)
  expect(show(at + 8500, ending)).toMatch(/pp-media-countdown-num[^>]*>2</)
  expect(show(at + 9999, ending)).toMatch(/pp-media-countdown-num[^>]*>1</)
  expect(show(at + 9999, ending)).toContain('离开视频')
  expect(show(at + 10_000, ending)).not.toContain('pp-media-countdown')
  // 被停了：状态里没有正在播的，就没有 mediaEnding
  expect(show(at + 8000)).not.toContain('pp-media-countdown')
})

const at = 1_700_000_000_000
const render = (mediaEnding: MediaEnding | undefined, now = at) => renderToStaticMarkup(h(Prompter, { state: demoState(at, at), config: DEMO_CONFIG, comments: null, now, ...(mediaEnding ? { mediaEnding } : {}) }))

it('整段播放都显示“正在播”和还剩多久；最后几秒按设置放大', () => {
  const ending: MediaEnding = { playId: 'p', name: '休息视频', endsAt: at + 125_000, lastSec: 10 }
  expect(render(ending)).toMatch(/正在播.*休息视频.*还剩.*2:05/)
  expect(render(ending)).not.toContain('pp-media-countdown')
  expect(render(ending, at + 115_000)).toMatch(/pp-media-countdown-num[^>]*>10</)
  expect(render(undefined)).not.toContain('pp-media-now')
})
it('拿不准还剩多久：只写“正在播”，不写时间；循环的写“最多还有”', () => {
  const html = render({ playId: 'p', name: '休息视频', lastSec: 3 })
  expect(html).toContain('休息视频')
  expect(html).not.toContain('还剩')
  expect(render({ playId: 'p', name: '离开视频', endsAt: at + 60_000, lastSec: 3, loop: true })).toMatch(/循环播放.*最多还有.*1:00/)
})
it('从状态里取：没在播、还没开始、这条没开倒计时都不显示；旧版主程序只有 endsAt 时按 3 秒', () => {
  const p = { playId: 'p', cueId: 'c', name: '视频', kind: 'video' as const, origin: { type: 'manual' as const }, since: at, started: true, loop: false }
  expect(mediaEndingOf(undefined)).toBeUndefined()
  expect(mediaEndingOf(p)).toBeUndefined()
  expect(mediaEndingOf({ ...p, consoleEndsAt: at + 1000 })).toBeUndefined()
  expect(mediaEndingOf({ ...p, started: false, countdownSec: 3 })).toBeUndefined()
  expect(mediaEndingOf({ ...p, countdownSec: 5 })).toEqual({ playId: 'p', name: '视频', loop: false, lastSec: 5 })
  expect(mediaEndingOf({ ...p, endsAt: at + 1000 })).toEqual({ playId: 'p', name: '视频', loop: false, endsAt: at + 1000 })
})
