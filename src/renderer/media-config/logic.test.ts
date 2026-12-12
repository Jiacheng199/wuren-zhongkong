import { describe, expect, it } from 'vitest'
import { cue, settingsWith } from '../../main/media/testkit'
import { changeKind, formatTriggers, newCue, parseTriggers, playBlocker } from './logic'

describe('素材面板', () => {
  it('触发词用顿号、逗号、空格隔开，去重', () => {
    expect(parseTriggers('备注加急、加急, 加急，顺丰 加急\n')).toEqual(['备注加急', '加急', '顺丰'])
    expect(formatTriggers(['a', 'b'])).toBe('a、b')
  })
  it('新素材默认开着、冷却 20 秒、音量 100', () => {
    expect(newCue('video')).toMatchObject({ enabled: true, cooldownSec: 20, volume: 100, source: { type: 'video', file: '' } })
  })
  it('文字合成换成文件时，文字留作“素材里说的话”；换回来再用上', () => {
    const t = cue({ id: 'a', source: { type: 'tts', text: '已备注加急', voice: 'longanwen_v3' } })
    const a = changeKind(t, 'audio')
    expect(a).toMatchObject({ echoText: '已备注加急', source: { type: 'audio', file: '' } })
    const back = changeKind(a, 'tts')
    expect(back.source).toMatchObject({ type: 'tts', text: '已备注加急' })
    expect(back).not.toHaveProperty('echoText')
  })
  it('能不能直接播放：要先保存、文字要合成好', () => {
    const saved = settingsWith([cue({ id: 'a' }), cue({ id: 't', source: { type: 'tts', text: '好的呀', voice: 'longanwen_v3' } })])
    expect(playBlocker(cue({ id: 'a' }), saved)).toBeNull()
    expect(playBlocker(cue({ id: 'new' }), saved)).toMatch(/先保存/)
    expect(playBlocker(cue({ id: 'a', volume: 50 }), saved)).toMatch(/改过/)
    expect(playBlocker(saved.cues[1]!, saved)).toMatch(/还没合成/)
    // 已合成的文字素材，草稿里没有 file/key 也算没改过
    const synthesized = settingsWith([cue({ id: 't', source: { type: 'tts', text: '好的呀', voice: 'longanwen_v3', file: 'tts-1.mp3', key: 'k' } })])
    expect(playBlocker(cue({ id: 't', source: { type: 'tts', text: '好的呀', voice: 'longanwen_v3' } }), synthesized)).toBeNull()
  })
})
