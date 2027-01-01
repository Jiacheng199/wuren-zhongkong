import { describe, expect, it } from 'vitest'
import { checkCue, checkSettings, isSafeFileName, sanitizeSettings } from './settings'
import { cue, settingsWith } from './testkit'
import { CUE_LIMITS, defaultMediaSettings } from './types'

describe('默认配置', () => {
  it('预置一条“已备注加急”示例，默认不启用', () => {
    const d = defaultMediaSettings()
    expect(d.cues).toHaveLength(1)
    expect(d.cues[0]).toMatchObject({ name: '已备注加急', enabled: false, triggers: ['备注加急', '加急'], source: { type: 'tts', text: '已备注加急' }, cooldownSec: 20 })
    expect(d.voiceTrigger).toBe(true)
    expect(d.echoGuardMs).toBe(2000)
    expect(checkSettings(d).errors).toEqual([])
  })
  it('示例条目改动不影响下一次拿到的默认值', () => {
    const a = defaultMediaSettings()
    a.cues[0]!.triggers.push('x')
    expect(defaultMediaSettings().cues[0]!.triggers).toEqual(['备注加急', '加急'])
  })
})

describe('整理（读文件、收界面配置时）', () => {
  it('不是对象就给默认值', () => {
    expect(sanitizeSettings(null)).toEqual(defaultMediaSettings())
    expect(sanitizeSettings('x')).toEqual(defaultMediaSettings())
  })
  it('数字夹到范围内，坏字段丢掉', () => {
    const s = sanitizeSettings({ echoGuardMs: 99999, stableInterims: -3, voiceTrigger: 'yes', cues: [{ id: 'a', name: 'x', triggers: ['加急', 3], cooldownSec: 1, volume: 300, source: { type: 'audio', file: '../../etc/passwd' }, enabled: true, evil: 1 }] })
    expect(s.echoGuardMs).toBe(CUE_LIMITS.maxEchoGuardMs)
    expect(s.stableInterims).toBe(0)
    expect(s.voiceTrigger).toBe(true)
    const c = s.cues[0]!
    expect(c.cooldownSec).toBe(CUE_LIMITS.minCooldownSec)
    expect(c.volume).toBe(100)
    expect(c.triggers).toEqual(['加急'])
    expect(c.source).toEqual({ type: 'audio', file: '', originalName: '' })
    expect(c).not.toHaveProperty('evil')
  })
  it('认不出的素材种类当成文字合成；不认识的音色换成默认', () => {
    const s = sanitizeSettings({ cues: [{ id: 'a', source: { type: 'xx', text: '你好', voice: 'nobody' } }] })
    expect(s.cues[0]!.source).toEqual({ type: 'tts', text: '你好', voice: 'longanwen_v3' })
  })
  it('重复的 id 换新的', () => {
    const s = sanitizeSettings({ cues: [{ id: 'a' }, { id: 'a' }] })
    expect(s.cues[0]!.id).toBe('a')
    expect(s.cues[1]!.id).not.toBe('a')
  })
  it('输出设备 default 当成没选', () => {
    expect(sanitizeSettings({ output: { deviceId: 'default' } }).output).toEqual({})
    expect(sanitizeSettings({ output: { deviceId: 'abc', label: '虚拟声卡' } }).output).toEqual({ deviceId: 'abc', label: '虚拟声卡' })
  })
  it('文字合成的条目不留 echoText', () => {
    const s = sanitizeSettings({ cues: [{ id: 'a', echoText: '你好', source: { type: 'tts', text: '你好' } }] })
    expect(s.cues[0]).not.toHaveProperty('echoText')
  })
  it('文件名不许带目录', () => {
    expect(isSafeFileName('audio-1.mp3')).toBe(true)
    expect(isSafeFileName('..')).toBe(false)
    expect(isSafeFileName('a/b.mp3')).toBe(false)
    expect(isSafeFileName('a\\b.mp3')).toBe(false)
    expect(isSafeFileName('')).toBe(false)
  })
})

describe('保存前校验', () => {
  it('触发词少于 2 个字不让保存', () => {
    const r = checkSettings(settingsWith([cue({ id: 'a', name: 'A', triggers: ['急'] })]))
    expect(r.errors[0]?.message).toMatch(/至少 2 个字/)
  })
  it('名称空、没选文件、文字空都不让保存', () => {
    expect(checkCue(cue({ id: 'a', name: '' })).errors).toContain('名称不能空')
    expect(checkCue(cue({ id: 'a', source: { type: 'video', file: '', originalName: '' } })).errors).toContain('还没选视频文件')
    expect(checkCue(cue({ id: 'a', source: { type: 'tts', text: '。。', voice: 'longanwen_v3' } })).errors).toContain('要合成的文字不能空')
  })
  it('触发词把素材自己说的话整个包住：永远不会触发，不让保存', () => {
    const a = cue({ id: 'a', name: 'A', triggers: ['已备注加急啦'], source: { type: 'tts', text: '已备注加急', voice: 'longanwen_v3' } })
    expect(checkCue(a).errors.join()).toMatch(/永远不会触发/)
    // 触发词是素材文字的一部分没关系（示例就是这样）
    expect(checkCue({ ...a, triggers: ['备注加急'] }).errors).toEqual([])
  })
  it('开着但没触发词：提醒只能手动播放', () => {
    expect(checkCue(cue({ id: 'a', triggers: [] })).warnings[0]).toMatch(/只能手动/)
  })
  it('两条开着的素材用了同一个触发词：提醒', () => {
    const r = checkSettings(settingsWith([cue({ id: 'a', name: 'A', triggers: ['加急'] }), cue({ id: 'b', name: 'B', triggers: ['加 急'] })]))
    expect(r.errors).toEqual([])
    expect(r.warnings[0]?.message).toMatch(/重复/)
  })
})

describe('播放窗口和停止的设置', () => {
  it('默认：黑屏、循环最长 15 分钟、停止口令“我回来了”；素材默认不循环', () => {
    const d = defaultMediaSettings()
    expect(d).toMatchObject({ idleLook: 'black', maxLoopMinutes: 15, stopWords: ['我回来了'] })
    expect(d.cues[0]!.loop).toBeUndefined()
  })
  it('老配置没有这些字段：补默认值', () => {
    expect(sanitizeSettings({ cues: [] })).toMatchObject({ idleLook: 'black', maxLoopMinutes: 15, stopWords: ['我回来了'] })
  })
  it('停止口令清空了就保持空；去重；样子认不出给黑屏；最长时长夹到 1–60', () => {
    const s = sanitizeSettings({ stopWords: [], idleLook: 'neon', maxLoopMinutes: 999 })
    expect(s.stopWords).toEqual([])
    expect(s.idleLook).toBe('black')
    expect(s.maxLoopMinutes).toBe(60)
    expect(sanitizeSettings({ stopWords: ['我回来了', ' 我回来了 ', 3], maxLoopMinutes: 0 })).toMatchObject({ stopWords: ['我回来了'], maxLoopMinutes: 1 })
    for (const look of ['black', 'transparent', 'hidden', 'greenscreen'] as const) expect(sanitizeSettings({ idleLook: look }).idleLook).toBe(look)
  })
  it('循环只认 true', () => {
    const s = sanitizeSettings({ cues: [{ id: 'a', loop: true }, { id: 'b', loop: 'yes' }] })
    expect(s.cues[0]!.loop).toBe(true)
    expect(s.cues[1]).not.toHaveProperty('loop')
  })
  it('停止口令少于 2 个字不让保存', () => {
    const r = checkSettings({ ...settingsWith([]), stopWords: ['回'] })
    expect(r.errors[0]?.message).toMatch(/停止播放口令“回”.*至少 2 个字/)
  })
  it('素材里说的话包含停止口令：保存时提醒', () => {
    const r = checkSettings({ ...settingsWith([cue({ id: 'v', name: '离开视频', echoText: '主播马上回来，我回来了再给大家讲' })]), stopWords: ['我回来了'] })
    expect(r.errors).toEqual([])
    expect(r.warnings.map((w) => w.message).join()).toMatch(/离开视频：素材里说的话包含停止口令“我回来了”/)
  })
  it('触发词和停止口令重叠：提醒', () => {
    const r = checkSettings({ ...settingsWith([cue({ id: 'a', name: 'A', triggers: ['回来了'] })]), stopWords: ['我回来了'] })
    expect(r.warnings.map((w) => w.message).join()).toMatch(/和停止口令“我回来了”重叠/)
  })
})

describe('OBS 的设置', () => {
  it('新配置默认连接本机 OBS，旧配置没开过的仍用播放窗口', () => {
    expect(defaultMediaSettings().obs).toEqual({ enabled: true, url: 'ws://127.0.0.1:4455' })
    expect(sanitizeSettings({ cues: [] }).obs).toEqual({ enabled: false, url: 'ws://127.0.0.1:4455' })
    expect(sanitizeSettings({ obs: { enabled: false } }).obs.enabled).toBe(false)
  })
  it('开启 OBS 也保留本地视频和已切到 OBS 的原附件', () => {
    const source = { type: 'video', file: 'video-a.mp4', originalName: '特写.mp4' }
    const s = sanitizeSettings({
      obs: { enabled: true },
      idleLook: 'greenscreen',
      cues: [{ id: 'a', source }, { id: 'b', source, playMode: 'obs', obs: { scene: '特写' } }, { id: 'c', source, playMode: 'window' }]
    })
    expect(s.idleLook).toBe('greenscreen')
    expect(s.cues[0]).not.toHaveProperty('playMode')
    expect(s.cues.map((c) => c.source)).toEqual([source, source, source])
    expect(s.cues[1]).toMatchObject({ playMode: 'obs', obs: { scene: '特写' } })
    expect(s.cues[2]!.playMode).toBe('window')
  })
  it('配置文件里不会有密码字段', () => {
    const s = sanitizeSettings({ obs: { enabled: true, url: 'ws://127.0.0.1:4456', password: 'x' } })
    expect(s.obs).toEqual({ enabled: true, url: 'ws://127.0.0.1:4456' })
  })
  it('忽略未知播放方式，OBS 秒数夹到 3–3600', () => {
    const s = sanitizeSettings({ cues: [{ id: 'a', playMode: 'obs', obs: { scene: ' 离开画面 ', mediaInput: '', durationSec: 1 } }, { id: 'b', playMode: 'xx' }] })
    expect(s.cues[0]).toMatchObject({ playMode: 'obs', obs: { scene: '离开画面', durationSec: 3 } })
    expect(s.cues[0]!.obs).not.toHaveProperty('mediaInput')
    expect(s.cues[1]).not.toHaveProperty('playMode')
  })
  it('OBS 切场景的素材：不用选文件，要填场景', () => {
    const c = cue({ id: 'a', name: 'A', playMode: 'obs', obs: { scene: '', durationSec: 30 }, source: { type: 'video', file: '', originalName: '' } })
    expect(checkCue(c).errors).toEqual(['选了“OBS 切场景”，要填切到哪个场景'])
    expect(checkCue({ ...c, obs: { scene: '离开画面', durationSec: 30 } }).errors).toEqual([])
  })
  it('OBS 切场景的素材原来是文字合成：用“素材里说的话”防回声，不用合成的文字', () => {
    const s = sanitizeSettings({ cues: [{ id: 'a', playMode: 'obs', obs: { scene: 'x' }, echoText: '主播马上回来', source: { type: 'tts', text: '已备注加急' } }] })
    expect(s.cues[0]!.echoText).toBe('主播马上回来')
  })
  it('打开 OBS 时地址不对不让保存；素材选了 OBS 但没打开连接时提醒', () => {
    expect(checkSettings({ ...settingsWith([]), obs: { enabled: true, url: 'http://x' } }).errors[0]?.message).toMatch(/ws:\/\//)
    const r = checkSettings({ ...settingsWith([cue({ id: 'a', name: '离开', playMode: 'obs', obs: { scene: 'x', durationSec: 30 } })]), obs: { enabled: false, url: 'ws://127.0.0.1:4455' } })
    expect(r.warnings.map((w) => w.message).join()).toMatch(/OBS 连接没打开/)
  })
})

describe('倒计时设置', () => {
  it('最后几秒：夹在 1–30，不是数字的不写（按 3 秒）；老配置照旧', () => {
    expect(sanitizeSettings({ countdown: { video: true, audio: false, lastSec: 10 } }).countdown).toEqual({ video: true, audio: false, lastSec: 10 })
    expect(sanitizeSettings({ countdown: { lastSec: 0 } }).countdown).toEqual({ video: true, audio: false, lastSec: 1 })
    expect(sanitizeSettings({ countdown: { lastSec: 99 } }).countdown?.lastSec).toBe(30)
    expect(sanitizeSettings({ countdown: { lastSec: '10' } }).countdown).toEqual({ video: true, audio: false })
  })
  it('单条素材：0 是不显示、要留着；没设过不写', () => {
    const one = (countdownSec?: unknown) => sanitizeSettings({ cues: [{ id: 'a', name: 'a', ...(countdownSec !== undefined ? { countdownSec } : {}) }] }).cues[0]!
    expect(one(0).countdownSec).toBe(0)
    expect(one(15).countdownSec).toBe(15)
    expect(one(999).countdownSec).toBe(30)
    expect(one()).not.toHaveProperty('countdownSec')
    expect(one('5')).not.toHaveProperty('countdownSec')
  })
  it('老配置没有：不写（按默认视频开、音频关）；有就只认布尔', () => {
    expect(sanitizeSettings({ cues: [] })).not.toHaveProperty('countdown')
    expect(sanitizeSettings({ countdown: { video: false, audio: 'yes' } }).countdown).toEqual({ video: false, audio: false })
    expect(sanitizeSettings({ countdown: { audio: true } }).countdown).toEqual({ video: true, audio: true })
  })
})
