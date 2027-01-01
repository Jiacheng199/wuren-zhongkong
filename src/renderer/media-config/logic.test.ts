import { describe, expect, it } from 'vitest'
import { cue, settingsWith } from '../../main/media/testkit'
import { checkSettings } from '../../main/media/settings'
import { describeTtsError, ttsConfigFromEnv } from '../../main/media/tts'
import { changeKind, cueIssues, formatTimeLeft, cueModeLabel, cueTags, exampleCue, formatTriggers, mediaApi, newCue, parseTriggers, plainText, playBlocker, quickBarCues, saveErrorText } from './logic'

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

describe('快捷播放条', () => {
  it('只显示启用的条目，加上正在播的那条', () => {
    const cues = [cue({ id: 'a' }), cue({ id: 'b', enabled: false }), cue({ id: 'c', enabled: false })]
    expect(quickBarCues(cues).map((c) => c.id)).toEqual(['a'])
    expect(quickBarCues(cues, 'c').map((c) => c.id)).toEqual(['a', 'c'])
    expect(quickBarCues([cue({ id: 'b', enabled: false })])).toEqual([])
  })
  it('node 里没有 window：mediaApi 为 undefined，不抛错', () => {
    expect(mediaApi()).toBeUndefined()
  })
})

describe('收起时那一行的标签', () => {
  const tagsOf = (c: ReturnType<typeof cue>, obsEnabled = false, fileProblem?: string) =>
    cueTags(c, cueIssues(c, checkSettings(settingsWith([c], { obs: { enabled: obsEnabled, url: 'ws://127.0.0.1:4455' } }))), { obsEnabled, ...(fileProblem ? { fileProblem } : {}) }).map((t) => t.text)

  it('没问题时没有标签', () => {
    expect(tagsOf(cue({ id: 'a', triggers: ['加急'] }))).toEqual([])
  })
  it('没启用、没触发词、没起名字、触发词太短、没选文件、文件找不到', () => {
    expect(tagsOf(cue({ id: 'a', enabled: false }))).toEqual(['没启用', '没有触发词'])
    expect(tagsOf(cue({ id: 'a', name: '', triggers: ['急'], source: { type: 'audio', file: '', originalName: '' } }))).toEqual(['没起名字', '触发词要改', '没选文件'])
    expect(tagsOf(cue({ id: 'a', triggers: ['加急'] }), false, '文件找不到了')).toEqual(['文件找不到'])
  })
  it('文字素材：没填、没合成', () => {
    expect(tagsOf(cue({ id: 'a', triggers: ['加急'], source: { type: 'tts', text: '', voice: 'longanwen_v3' } }))).toEqual(['没填要说的话'])
    expect(tagsOf(cue({ id: 'a', triggers: ['加急'], source: { type: 'tts', text: '好的呀', voice: 'longanwen_v3' } }))).toEqual(['还没合成'])
  })
  it('OBS：没选场景、没打开；不看文件', () => {
    const c = cue({ id: 'a', triggers: ['加急'], playMode: 'obs', source: { type: 'video', file: '', originalName: '' } })
    expect(tagsOf(c)).toEqual(['没选场景', 'OBS 没打开'])
    expect(tagsOf({ ...c, obs: { scene: '离开', durationSec: 30 } }, true)).toEqual([])
    expect(cueModeLabel({ ...c, obs: { scene: '离开', durationSec: 30 } })).toBe('OBS：离开')
  })
  it('触发词和停止口令重叠：提示点开看', () => {
    expect(tagsOf(cue({ id: 'a', triggers: ['我回来了'] }))).toEqual(['有提醒'])
  })
})

describe('给运营看的话', () => {
  it('密钥、服务地址的原因不露环境变量名，指到“这台电脑”页', () => {
    const noKey = plainText(ttsConfigFromEnv({}).reason!)
    expect(noKey).toMatch(/这台电脑/)
    const badUrl = plainText(ttsConfigFromEnv({ DASHSCOPE_API_KEY: 'x', WZK_TTS_URL: 'wss://example.com' }).reason!)
    const badKey = plainText(`甲：文字没合成成功（${describeTtsError('InvalidApiKey')}），这条暂时播不了，检查网络后再点一次保存`)
    expect(badKey).toMatch(/这台电脑.*重新合成/)
    for (const t of [noKey, badUrl, badKey]) expect(t).not.toMatch(/DASHSCOPE|WZK_|API_KEY/)
  })
  it('OBS 没打开的提醒不再说“上面的”', () => {
    const c = cue({ id: 'a', name: '离开', playMode: 'obs', obs: { scene: 'S', durationSec: 30 } })
    expect(cueIssues(c, checkSettings(settingsWith([c], { obs: { enabled: false, url: 'ws://127.0.0.1:4455' } }))).warnings.join()).toMatch(/没选 OBS/)
  })
  it('保存没通过：说清哪条素材、什么问题，还有几处', () => {
    const cues = [cue({ id: 'a', name: '加急', source: { type: 'audio', file: '', originalName: '' } }), cue({ id: 'b', name: '', triggers: ['急'] })]
    const { errors } = checkSettings(settingsWith(cues))
    expect(saveErrorText(errors.slice(0, 1), cues)).toBe('素材没保存：“加急”：还没选音频文件')
    expect(saveErrorText(errors.slice(1), cues)).toBe('素材没保存：第 2 条素材：名称不能空（另外还有 1 处要改）')
    expect(saveErrorText([{ message: 'OBS 地址格式不对' }], cues)).toBe('素材没保存：OBS 地址格式不对')
  })
  it('例子每次给新的编号，默认没启用', () => {
    expect(exampleCue().id).not.toBe(exampleCue().id)
    expect(exampleCue()).toMatchObject({ name: '已备注加急', enabled: false })
  })
})

describe('还剩多久', () => {
  it('一分钟以内写秒，再长写分:秒', () => {
    expect(formatTimeLeft(3)).toBe('还剩 3 秒')
    expect(formatTimeLeft(59)).toBe('还剩 59 秒')
    expect(formatTimeLeft(872)).toBe('还剩 14:32')
  })
})
