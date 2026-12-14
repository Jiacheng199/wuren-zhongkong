import { describe, expect, it } from 'vitest'
import { hiddenModeVisible, mouseThrough, needsRebuild, showsCaption, transparencyProblem, windowOptionsFor } from './look'

describe('没在播时的样子', () => {
  it('透明：无边框透明窗口，不能拖边改大小、不能最大化、不能全屏（Windows 上这几样会让透明窗口变黑）', () => {
    expect(windowOptionsFor('transparent')).toEqual({ transparent: true, frame: false, backgroundColor: '#00000000', resizable: false, hasShadow: false, maximizable: false, fullscreenable: false })
  })
  it('没用显卡合成时提醒透明可能是黑的', () => {
    expect(transparencyProblem('enabled')).toBeUndefined()
    expect(transparencyProblem('enabled_on')).toBeUndefined()
    expect(transparencyProblem(undefined)).toBeUndefined()
    expect(transparencyProblem('disabled_software')).toMatch(/透明窗口很可能显示成黑的/)
    expect(transparencyProblem('unavailable_software')).toMatch(/绿幕/)
  })
  it('播放页面底色默认透明，只有黑屏、绿幕样子才上色（透明窗口不会先黑一下）', async () => {
    const { readFileSync } = await import('node:fs')
    const { join } = await import('node:path')
    const css = readFileSync(join(__dirname, '../../renderer/player/player.css'), 'utf8')
    expect(css).toMatch(/html, body \{[^}]*background: transparent;/)
    expect(css).toMatch(/#video \{[^}]*background: transparent;/)
    expect(css).not.toMatch(/html, body \{[^}]*background: #000/)
    expect(css).toMatch(/body\.look-black, html:has\(body\.look-black\) \{ background: #000; \}/)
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

describe('鼠标穿透（不挡别的窗口的点击）', () => {
  const idle = { phase: 'idle' as const, forced: false, adjusting: false }
  it('透明：空闲、放视频、放音频一律穿透；只有调整时能点', () => {
    expect(mouseThrough('transparent', idle)).toBe(true)
    expect(mouseThrough('transparent', { ...idle, phase: 'video' })).toBe(true)
    expect(mouseThrough('transparent', { ...idle, phase: 'audio' })).toBe(true)
    expect(mouseThrough('transparent', { ...idle, forced: true })).toBe(true)
    expect(mouseThrough('transparent', { ...idle, adjusting: true })).toBe(false)
  })
  it('隐藏：播放时显示出来也穿透；运营点“打开播放窗口”或调整时能点', () => {
    expect(mouseThrough('hidden', { ...idle, phase: 'video' })).toBe(true)
    expect(mouseThrough('hidden', idle)).toBe(true)
    expect(mouseThrough('hidden', { ...idle, forced: true })).toBe(false)
    expect(mouseThrough('hidden', { ...idle, adjusting: true })).toBe(false)
  })
  it('黑屏、绿幕：窗口一直看得见，照常能点', () => {
    expect(mouseThrough('black', idle)).toBe(false)
    expect(mouseThrough('greenscreen', { ...idle, phase: 'video' })).toBe(false)
  })
})
