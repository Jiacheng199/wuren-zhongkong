import { describe, expect, it } from 'vitest'
import { hiddenModeVisible, needsRebuild, showsCaption, windowOptionsFor } from './look'

describe('没在播时的样子', () => {
  it('透明：无边框透明窗口，不能拖边改大小', () => {
    expect(windowOptionsFor('transparent')).toEqual({ transparent: true, frame: false, backgroundColor: '#00000000', resizable: false, hasShadow: false })
  })
  it('黑屏、隐藏：黑底有边框；绿幕：#00FF00', () => {
    expect(windowOptionsFor('black')).toMatchObject({ transparent: false, frame: true, backgroundColor: '#000000' })
    expect(windowOptionsFor('hidden')).toMatchObject({ transparent: false, frame: true, backgroundColor: '#000000' })
    expect(windowOptionsFor('greenscreen')).toMatchObject({ transparent: false, frame: true, backgroundColor: '#00FF00' })
  })
  it('只有透明和不透明之间切换要重建窗口', () => {
    expect(needsRebuild('black', 'transparent')).toBe(true)
    expect(needsRebuild('transparent', 'greenscreen')).toBe(true)
    expect(needsRebuild('black', 'greenscreen')).toBe(false)
    expect(needsRebuild('black', 'hidden')).toBe(false)
    expect(needsRebuild('transparent', 'transparent')).toBe(false)
  })
  it('“正在播放：xxx”只在黑屏下显示（其他几种会进直播画面）', () => {
    expect(showsCaption('black')).toBe(true)
    expect(showsCaption('transparent')).toBe(false)
    expect(showsCaption('hidden')).toBe(false)
    expect(showsCaption('greenscreen')).toBe(false)
  })
  it('隐藏模式：只有放视频、或运营点了“打开播放窗口”时显示；播音频不显示', () => {
    expect(hiddenModeVisible('hidden', 'idle', false)).toBe(false)
    expect(hiddenModeVisible('hidden', 'video', false)).toBe(true)
    expect(hiddenModeVisible('hidden', 'audio', false)).toBe(false)
    expect(hiddenModeVisible('hidden', 'idle', true)).toBe(true)
    expect(hiddenModeVisible('black', 'idle', false)).toBeUndefined()
  })
})
