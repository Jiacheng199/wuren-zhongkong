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
