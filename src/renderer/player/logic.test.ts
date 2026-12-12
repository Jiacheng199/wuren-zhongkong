import { describe, expect, it } from 'vitest'
import { mediaErrorMessage, normalizeOutputs, pickSink } from './logic'

const devices = [
  { deviceId: 'a1', label: '扬声器 (Realtek)' },
  { deviceId: 'b2', label: 'CABLE Input (VB-Audio Virtual Cable)' }
]

describe('选输出设备', () => {
  it('没选：系统默认', () => expect(pickSink(devices, {})).toEqual({ sinkId: '', fellBack: false }))
  it('按 ID 找', () => expect(pickSink(devices, { deviceId: 'b2', label: 'x' })).toEqual({ sinkId: 'b2', fellBack: false }))
  it('ID 变了按名字找回来', () => expect(pickSink(devices, { deviceId: 'old', label: 'CABLE Input (VB-Audio Virtual Cable)' })).toEqual({ sinkId: 'b2', fellBack: false }))
  it('都找不到：退回默认并标记', () => expect(pickSink(devices, { deviceId: 'old', label: '没了' })).toEqual({ sinkId: '', fellBack: true }))
})

describe('设备列表', () => {
  it('只要输出设备，去掉 default / communications 别名，没名字的给代号', () => {
    expect(
      normalizeOutputs([
        { deviceId: 'default', label: '默认', kind: 'audiooutput' },
        { deviceId: 'communications', label: '通讯', kind: 'audiooutput' },
        { deviceId: 'mic', label: '麦克风', kind: 'audioinput' },
        { deviceId: 'a1', label: '扬声器', kind: 'audiooutput' },
        { deviceId: 'b2', label: '', kind: 'audiooutput' }
      ])
    ).toEqual([
      { deviceId: 'a1', label: '扬声器' },
      { deviceId: 'b2', label: '输出设备 2' }
    ])
  })
  it('出错提示', () => {
    expect(mediaErrorMessage(4)).toMatch(/不支持/)
    expect(mediaErrorMessage(undefined)).toBe('播放失败')
  })
})
