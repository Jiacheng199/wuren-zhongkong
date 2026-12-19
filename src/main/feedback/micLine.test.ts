import { expect, it } from 'vitest'
import { micLine } from './micLine'

const at = (h: number, m: number, s: number): number => new Date(2026, 11, 19, h, m, s).getTime()

it('没有麦克风（回放模式）、还没启动语音：写明没有用麦克风', () => {
  expect(micLine(null)).toBe('麦克风：没有用麦克风')
  expect(micLine(undefined)).toBe('麦克风：没有用麦克风')
})

it('正常：设备名、采集状态、最后有声音的时间、没有重新接过', () => {
  expect(
    micLine({ state: 'ok', device: '麦克风 (USB Audio Device)', trackState: 'live', muted: false, audioContext: 'running', lastFrameAt: at(20, 58, 31), lastSignalAt: at(20, 58, 30), reconnects: 0, attempts: 0 })
  ).toBe('麦克风：正常，设备“麦克风 (USB Audio Device)”，采集 live、音频处理 running，最后收到声音数据 20:58:31，最后有声音 20:58:30，这次打开后没有重新接过')
})

it('重新接过：写次数、最近一次的时间和原因；被系统静音也写出来', () => {
  const line = micLine({ state: 'deviceSilent', device: '麦克风', trackState: 'live', muted: true, audioContext: 'running', lastFrameAt: at(21, 4, 0), reconnects: 2, lastReconnectAt: at(20, 41, 2), lastProblem: 'silence', attempts: 0 })
  expect(line).toContain('麦克风：接着，但一直没有声音')
  expect(line).toContain('被系统静音')
  expect(line).toContain('还没听到过声音')
  expect(line).toContain('这次打开后重新接了 2 次（最近 20:41:02，原因：一直是静音）')
})

it('刚启动什么都还没有：不写 undefined', () => {
  const line = micLine({ state: 'off', reconnects: 0, attempts: 0 })
  expect(line).toBe('麦克风：没在采集，还没收到声音数据，还没听到过声音，这次打开后没有重新接过')
  expect(line).not.toContain('undefined')
})

it('设备名里的换行压成一行、太长的截断', () => {
  const line = micLine({ state: 'ok', device: `麦克风\n(${'很长'.repeat(60)})`, reconnects: 0, attempts: 0 })
  expect(line).not.toContain('\n')
  expect(line.length).toBeLessThan(200)
})
