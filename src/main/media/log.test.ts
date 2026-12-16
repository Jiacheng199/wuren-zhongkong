import { describe, expect, it } from 'vitest'
import { toLogInput } from './log'

describe('播放记录写进操作日志', () => {
  it('语音触发：触发原因带那句话和命中的触发词', () => {
    const e = toLogInput({ at: 5, cueId: 'a', name: '已备注加急', kind: 'tts', origin: { type: 'voice', text: '帮她备注加急', trigger: '备注加急' }, status: 'succeeded' })
    expect(e).toMatchObject({ at: 5, kind: 'mediaCue', status: 'succeeded', reason: { type: 'voice', text: '帮她备注加急', verb: '备注加急' } })
    expect(e.summary).toBe('播放素材“已备注加急”（语音“帮她备注加急”命中“备注加急”）：播完')
  })
  it('手动、失败带原因', () => {
    const e = toLogInput({ at: 5, cueId: 'a', name: 'A', kind: 'video', origin: { type: 'manual' }, status: 'failed', detail: '文件找不到了' })
    expect(e).toMatchObject({ reason: { type: 'manual', by: 'operator' }, status: 'failed', detail: '文件找不到了' })
  })
})

describe('模型判断写进操作日志', () => {
  it('按模型：写明模型怎么判、原因、用时', () => {
    const e = toLogInput({ at: 1, cueId: 'a', name: '已备注加急', kind: 'tts', origin: { type: 'voice', text: '有宝宝问能不能加急', trigger: '加急' }, status: 'blocked', judge: { play: false, by: 'model', ms: 420, why: '在复述观众问题' } })
    expect(e.summary).toBe('素材“已备注加急”要不要播：模型判断不播（在复述观众问题），用时 420 毫秒，按模型不播')
    expect(e).toMatchObject({ kind: 'mediaCue', status: 'blocked', mediaJudge: 'skip', detail: '主播说：“有宝宝问能不能加急”，命中触发词“加急”' })
  })
  it('按规则：写明模型为什么没给出判断', () => {
    const e = toLogInput({ at: 1, cueId: 'a', name: 'A', kind: 'tts', origin: { type: 'voice', text: '加急', trigger: '加急' }, status: 'succeeded', judge: { play: true, by: 'rule', ms: 1500, error: '超过 1500 毫秒没答' } })
    expect(e.summary).toBe('素材“A”要不要播：模型没给出判断（超过 1500 毫秒没答，用时 1500 毫秒），按规则直接播')
    expect(e.mediaJudge).toBe('rule')
  })
  it('等模型时被停掉的：写“没播”，和播到一半停了分得开', () => {
    const base = { at: 1, cueId: 'a', name: 'A', kind: 'tts' as const, origin: { type: 'voice' as const, text: '加急', trigger: '加急' }, status: 'cancelled' as const }
    expect(toLogInput({ ...base, judgeCancelled: true })).toMatchObject({ mediaJudge: 'cancelled', summary: expect.stringMatching(/：没播$/) })
    expect(toLogInput(base)).toMatchObject({ summary: expect.stringMatching(/：中途停止$/) })
    expect(toLogInput(base)).not.toHaveProperty('mediaJudge')
  })
})
