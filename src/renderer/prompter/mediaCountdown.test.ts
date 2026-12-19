import { createElement as h } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { expect, it } from 'vitest'
import { DEMO_CONFIG, demoState } from './demo'
import { Prompter, type MediaEnding } from './Prompter'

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
