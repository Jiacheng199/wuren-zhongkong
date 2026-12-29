import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Engine } from '@shared/engine'
import { DEFAULT_LIMITS, DEFAULT_VOICE, type ActionRequest, type EngineState, type SessionConfig } from '@shared/types'
import type { ModelApiEffective, ModelCall } from '../config/modelApi'
import { createReplayAsr } from './asr/replay'
import type { AsrListeners, StreamingAsr, Timers } from './asr/types'
import type { MicSource, MicStatusReport } from './channels'
import { baseLabel, micErrorMessage, normalizeDevices, pickDevice } from './devices'
import { createVoice, type VoiceEvent } from './index'
import { analyzeFrame, createMicMonitor } from './mic'
import { createEngine } from '../engine'

const timers: Timers = {
  now: () => Date.now(),
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (h) => clearTimeout(h as ReturnType<typeof setTimeout>)
}

function fakeEngine(levelF2: EngineState['levels']['F2'] = 'hint') {
  const state = { levels: { F1: 'hint', F2: levelF2, F3: 'hint' } } as EngineState
  return {
    getState: vi.fn(() => state),
    submit: vi.fn((r: ActionRequest) => ({ ...r, id: 'x', createdAt: 0, status: 'hinted', statusAt: 0 })),
    takeover: vi.fn(),
    reportMic: vi.fn(),
    raiseAlert: vi.fn(),
    clearAlert: vi.fn()
  } as unknown as Engine & Record<'submit' | 'takeover' | 'reportMic' | 'raiseAlert' | 'clearAlert', ReturnType<typeof vi.fn>>
}

const config: SessionConfig = {
  products: [
    { id: 'p3', cartIndex: 3, title: '小白鞋', shortName: '小白鞋', aliases: [] },
    { id: 'p12', cartIndex: 12, title: '羊毛大衣', aliases: [] }
  ],
  voice: DEFAULT_VOICE,
  timeline: [],
  levels: { F1: 'hint', F2: 'hint', F3: 'hint' },
  limits: DEFAULT_LIMITS
}

beforeEach(() => {
  vi.useFakeTimers()
  vi.setSystemTime(0)
})
afterEach(() => vi.useRealTimers())

describe('createVoice + 回放', () => {
  it('示例回放脚本跑出正确的提交和接管', async () => {
    const engine = fakeEngine('confirm')
    const script = readFileSync(join(__dirname, 'replay-sample.txt'), 'utf8')
    const voice = createVoice({ engine, getConfig: () => config, provider: createReplayAsr({ script, timers }), timers })
    await voice.start()
    vi.advanceTimersByTime(90_000)

    const submitted = engine.submit.mock.calls.map((c) => c[0] as ActionRequest)
    // 后面几句回应观众的话只有“感谢小王下单，我们来看 12 号链接”算（另起一句要讲）
    expect(submitted.map((r) => r.cartIndex)).toEqual([3, 12, 7, 12])
    expect(submitted[0]).toEqual({
      kind: 'explain',
      feature: 'F2',
      level: 'confirm',
      cartIndex: 3,
      productId: 'p3',
      summary: '该切到 3 号了（小白鞋）',
      // 说出号码的那一刻（用时从这里算）
      reason: { type: 'voice', text: '来，讲解3号链接', verb: '讲解', cartIndex: 3, confidence: 1, spokenAt: 10_200 }
    })
    expect(submitted[1]).toMatchObject({ cartIndex: 12, productId: 'p12', summary: '该切到 12 号了（羊毛大衣）' })
    // 配置里没有 7 号：照样提交，productId 为空
    expect(submitted[2]).toMatchObject({ cartIndex: 7, productId: undefined, summary: '该切到 7 号了' })
    expect(engine.takeover).toHaveBeenCalledTimes(1)
    expect(engine.takeover).toHaveBeenCalledWith('voice')
    // 回放不开麦克风，不报麦克风状态
    expect(engine.reportMic).not.toHaveBeenCalled()
    await voice.stop()
  })

  it('F2 关掉时不提交', async () => {
    const engine = fakeEngine('off')
    const events: unknown[] = []
    const voice = createVoice({
      engine,
      getConfig: () => config,
      provider: createReplayAsr({ script: '1 讲解3号链接', timers }),
      timers,
      onEvent: (e) => events.push(e)
    })
    await voice.start()
    vi.advanceTimersByTime(10_000)
    expect(engine.submit).not.toHaveBeenCalled()
    expect(events).toContainEqual(expect.objectContaining({ type: 'command', submitted: false, detail: 'F2 已关闭' }))
  })

  it('stop 之后不再提交', async () => {
    const engine = fakeEngine()
    const voice = createVoice({ engine, getConfig: () => config, provider: createReplayAsr({ script: '5 讲解3号链接', timers }), timers })
    await voice.start()
    await voice.stop()
    vi.advanceTimersByTime(10_000)
    expect(engine.submit).not.toHaveBeenCalled()
  })
})

/** 手动控制的识别服务 + 麦克风 */
function manualProvider() {
  let l: AsrListeners | null = null
  const audio: Int16Array[] = []
  const provider: StreamingAsr = {
    name: 'manual',
    needsAudio: true,
    start: async (listeners) => {
      l = listeners
      listeners.onState('open')
    },
    sendAudio: (pcm) => audio.push(pcm),
    stop: async () => {
      l = null
    }
  }
  return { provider, audio, get l() { return l! } }
}

function fakeMic() {
  const frames = new Set<(pcm: Int16Array) => void>()
  const mic: MicSource & { started: Array<string | undefined>; push(pcm: Int16Array): void } = {
    started: [],
    listDevices: async () => [{ deviceId: 'a', label: '内置麦克风' }],
    start: async (choice) => {
      mic.started.push(choice?.deviceId)
    },
    stop: async () => undefined,
    onFrame: (f) => {
      frames.add(f)
      return () => frames.delete(f)
    },
    onError: () => () => undefined,
    push: (pcm) => frames.forEach((f) => f(pcm))
  }
  return mic
}

const tone = (amp: number, n = 1600): Int16Array => Int16Array.from({ length: n }, (_, i) => Math.round(amp * Math.sin(i / 3)))

describe('createVoice + 麦克风 + 真实识别接口', () => {
  it('麦克风音频送识别，电平报给引擎，选的设备生效', async () => {
    const engine = fakeEngine()
    const p = manualProvider()
    const mic = fakeMic()
    const voice = createVoice({ engine, getConfig: () => config, provider: p.provider, mic, device: { deviceId: 'a' }, timers })
    await voice.start()
    expect(mic.started).toEqual(['a'])
    mic.push(tone(8000))
    expect(p.audio).toHaveLength(1)
    expect(engine.reportMic).toHaveBeenLastCalledWith(expect.objectContaining({ ok: true, speaking: true }))
    await voice.setDevice({ deviceId: 'b' })
    expect(mic.started).toEqual(['a', 'b'])
    expect(await voice.listDevices()).toHaveLength(1)
  })

  it('识别结果驱动提交；同一句的中间和最终结果只提交一次', async () => {
    const engine = fakeEngine()
    const p = manualProvider()
    const voice = createVoice({ engine, getConfig: () => config, provider: p.provider, mic: fakeMic(), timers })
    await voice.start()
    p.l.onResult({ sentenceId: 's1', text: '讲解3号', isFinal: false, at: 0 })
    p.l.onResult({ sentenceId: 's1', text: '讲解3号链', isFinal: false, at: 100 })
    p.l.onResult({ sentenceId: 's1', text: '讲解3号链接。', isFinal: true, at: 400 })
    expect(engine.submit).toHaveBeenCalledTimes(1)
  })

  it('识别密钥错误：告警', async () => {
    const engine = fakeEngine()
    const p = manualProvider()
    const voice = createVoice({ engine, getConfig: () => config, provider: p.provider, timers })
    await voice.start()
    p.l.onError({ code: 'InvalidApiKey', message: 'key 不对', fatal: true })
    expect(engine.raiseAlert).toHaveBeenCalledWith(expect.objectContaining({ code: 'asrError', feature: 'F2' }))
    // 不是 fatal 的错误不告警（会自己重连）
    p.l.onError({ code: 'ResponseTimeout', message: '超时', fatal: false })
    expect(engine.raiseAlert).toHaveBeenCalledTimes(1)
    // 停止时按码清掉
    await voice.stop()
    expect(engine.clearAlert).toHaveBeenCalledWith('asrError')
  })

  it('识别断线 10 秒没连上告警一次，连上后再断重新计时', async () => {
    const engine = fakeEngine()
    const p = manualProvider()
    const voice = createVoice({ engine, getConfig: () => config, provider: p.provider, timers })
    await voice.start()
    p.l.onState('reconnecting')
    vi.advanceTimersByTime(9_999)
    expect(engine.raiseAlert).not.toHaveBeenCalled()
    vi.advanceTimersByTime(1)
    expect(engine.raiseAlert).toHaveBeenCalledTimes(1)
    expect(engine.raiseAlert).toHaveBeenLastCalledWith(expect.objectContaining({ code: 'asrError' }))
    expect(engine.clearAlert).not.toHaveBeenCalled()
    p.l.onState('reconnecting')
    vi.advanceTimersByTime(20_000)
    expect(engine.raiseAlert).toHaveBeenCalledTimes(1)
    p.l.onState('open')
    // 连上了：按码清掉
    expect(engine.clearAlert).toHaveBeenCalledWith('asrError')
    p.l.onState('reconnecting')
    vi.advanceTimersByTime(3_000)
    p.l.onState('open')
    vi.advanceTimersByTime(20_000)
    expect(engine.raiseAlert).toHaveBeenCalledTimes(1)
  })
})

describe('analyzeFrame', () => {
  it('静音是 0，满幅接近 1', () => {
    expect(analyzeFrame(new Int16Array(1600)).level).toBe(0)
    expect(analyzeFrame(tone(32767)).level).toBeGreaterThan(0.9)
    expect(analyzeFrame(new Int16Array(0)).level).toBe(0)
  })
})

describe('createMicMonitor', () => {
  it('持续没信号告警，恢复后清除；只告警一次', () => {
    const engine = fakeEngine()
    const m = createMicMonitor({ engine, timers, silentAlertMs: 5000 })
    m.start()
    for (let t = 0; t < 4; t++) {
      vi.advanceTimersByTime(1000)
      m.frame(new Int16Array(1600)) // 数字静音
    }
    expect(engine.raiseAlert).not.toHaveBeenCalled()
    vi.advanceTimersByTime(1000)
    expect(engine.raiseAlert).toHaveBeenCalledWith(expect.objectContaining({ code: 'micSilent' }))
    vi.advanceTimersByTime(10_000)
    expect(engine.raiseAlert).toHaveBeenCalledTimes(1)
    expect(engine.reportMic).toHaveBeenLastCalledWith({ ok: false, level: 0, speaking: false })
    // 信号连续 2 秒才收掉
    for (let i = 0; i < 20; i++) {
      m.frame(tone(3000))
      if (i < 19) expect(engine.clearAlert).not.toHaveBeenCalled()
      vi.advanceTimersByTime(100)
    }
    expect(engine.clearAlert).toHaveBeenCalledWith('micSilent')
    expect(engine.reportMic).toHaveBeenLastCalledWith(expect.objectContaining({ ok: true }))
  })

  it('安静房间里偶尔一帧有信号：不清告警，也不重复提（12-13 一晚上记了 1627 次）', () => {
    const engine = fakeEngine()
    const m = createMicMonitor({ engine, timers, silentAlertMs: 10_000, checkIntervalMs: 30_000 })
    m.start()
    // 20 小时：大部分是数字静音（不送帧和送全零帧对监测是一样的，这里省掉），每 30 秒有一两帧过阈值
    // 帧先算好：每次现算 1600 个正弦值，4800 次就要几百毫秒
    const blip = tone(3000)
    const zero = new Int16Array(1600)
    for (let t = 0; t < 2400; t++) {
      m.frame(blip)
      vi.advanceTimersByTime(100)
      m.frame(blip)
      m.frame(zero)
      vi.advanceTimersByTime(29_900)
    }
    expect(engine.raiseAlert).toHaveBeenCalledTimes(1)
    expect(engine.clearAlert).not.toHaveBeenCalled()
  })

  it('恢复有声音后收掉；刚恢复的 5 分钟内再安静不提，过了 5 分钟再安静才再提', () => {
    const engine = fakeEngine()
    const m = createMicMonitor({ engine, timers, silentAlertMs: 5000, reportIntervalMs: 0 })
    m.start()
    vi.advanceTimersByTime(6000)
    expect(engine.raiseAlert).toHaveBeenCalledTimes(1)
    for (let i = 0; i < 30; i++) {
      m.frame(tone(3000))
      vi.advanceTimersByTime(100)
    }
    expect(engine.clearAlert).toHaveBeenCalledTimes(1)
    // 主播停下不说话（数字静音）：5 分钟内不提，状态格也还是“有信号”
    for (let i = 0; i < 600; i++) {
      m.frame(new Int16Array(1600))
      vi.advanceTimersByTime(100)
    }
    expect(engine.raiseAlert).toHaveBeenCalledTimes(1)
    expect(engine.reportMic).toHaveBeenLastCalledWith(expect.objectContaining({ ok: true }))
    vi.advanceTimersByTime(5 * 60_000)
    expect(engine.raiseAlert).toHaveBeenCalledTimes(2)
    expect(engine.reportMic).toHaveBeenLastCalledWith(expect.objectContaining({ ok: false }))
  })

  it('看门狗换告警文字（raise）：照样用 micSilent，收也在这里，状态格跟着变', () => {
    const engine = fakeEngine()
    const m = createMicMonitor({ engine, timers, silentAlertMs: 5000, reportIntervalMs: 0 })
    m.start()
    m.frame(tone(3000))
    m.raise('麦克风采集断了，正在重新接上（第 1 次）')
    m.raise('麦克风采集断了，正在重新接上（第 1 次）')
    expect(engine.raiseAlert).toHaveBeenCalledTimes(1)
    expect(engine.reportMic).toHaveBeenLastCalledWith(expect.objectContaining({ ok: false }))
    for (let i = 0; i < 25; i++) {
      m.frame(tone(3000))
      vi.advanceTimersByTime(100)
    }
    expect(engine.clearAlert).toHaveBeenCalledWith('micSilent')
    expect(engine.reportMic).toHaveBeenLastCalledWith(expect.objectContaining({ ok: true }))
  })


  it('完全收不到帧也告警', () => {
    const engine = fakeEngine()
    const m = createMicMonitor({ engine, timers, silentAlertMs: 3000 })
    m.start()
    vi.advanceTimersByTime(3000)
    expect(engine.raiseAlert).toHaveBeenCalledTimes(1)
  })

  it('主播不说话但有底噪不算没信号', () => {
    const engine = fakeEngine()
    const m = createMicMonitor({ engine, timers, silentAlertMs: 3000 })
    m.start()
    for (let t = 0; t < 10; t++) {
      vi.advanceTimersByTime(1000)
      m.frame(tone(30)) // 约 -63 dBFS 的底噪
    }
    expect(engine.raiseAlert).not.toHaveBeenCalled()
    expect(engine.reportMic).toHaveBeenLastCalledWith(expect.objectContaining({ ok: true, speaking: false }))
  })

  it('说话状态有拖尾', () => {
    const engine = fakeEngine()
    const m = createMicMonitor({ engine, timers, hangoverMs: 400, reportIntervalMs: 0 })
    m.start()
    m.frame(tone(8000))
    expect(engine.reportMic).toHaveBeenLastCalledWith(expect.objectContaining({ speaking: true }))
    vi.advanceTimersByTime(300)
    m.frame(tone(30))
    expect(engine.reportMic).toHaveBeenLastCalledWith(expect.objectContaining({ speaking: true }))
    vi.advanceTimersByTime(200)
    m.frame(tone(30))
    expect(engine.reportMic).toHaveBeenLastCalledWith(expect.objectContaining({ speaking: false }))
  })

  it('stop 时清掉告警、报麦克风关闭', () => {
    const engine = fakeEngine()
    const m = createMicMonitor({ engine, timers, silentAlertMs: 1000 })
    m.start()
    vi.advanceTimersByTime(1000)
    m.stop()
    expect(engine.clearAlert).toHaveBeenCalledWith('micSilent')
    expect(engine.reportMic).toHaveBeenLastCalledWith({ ok: false, level: 0, speaking: false })
  })
})

describe('麦克风设备（以 Windows 为准）', () => {
  const winDevices = [
    { deviceId: 'default', label: '默认 - 麦克风 (USB Audio Device)' },
    { deviceId: 'communications', label: '通信 - 麦克风 (Realtek(R) Audio)' },
    { deviceId: 'id-usb', label: '麦克风 (USB Audio Device)' },
    { deviceId: 'id-realtek', label: '麦克风 (Realtek(R) Audio)' },
    { deviceId: 'id-vb', label: 'CABLE Output (VB-Audio Virtual Cable)' },
    { deviceId: 'id-blank', label: '' }
  ]

  it('去掉 default / communications 虚拟条目，空名字补上', () => {
    const list = normalizeDevices(winDevices)
    expect(list.map((d) => d.deviceId)).toEqual(['id-usb', 'id-realtek', 'id-vb', 'id-blank'])
    expect(list[3]!.label).toBe('麦克风 6')
  })

  it('去掉“默认 - ”前缀', () => {
    expect(baseLabel('默认 - 麦克风 (USB Audio Device)')).toBe('麦克风 (USB Audio Device)')
    expect(baseLabel('Default - Microphone (USB)')).toBe('Microphone (USB)')
  })

  it('按 deviceId 找到', () => {
    expect(pickDevice(winDevices, { deviceId: 'id-vb' })).toEqual({ deviceId: 'id-vb', fellBack: false })
  })

  it('deviceId 变了按设备名找回来', () => {
    expect(pickDevice(winDevices, { deviceId: 'old-id', label: '麦克风 (USB Audio Device)' })).toEqual({ deviceId: 'id-usb', fellBack: false })
    expect(pickDevice(winDevices, { label: 'VB-Audio' })).toEqual({ deviceId: 'id-vb', fellBack: false })
  })

  it('都找不到：用系统默认并标记', () => {
    expect(pickDevice(winDevices, { deviceId: 'gone', label: '不存在的声卡' })).toEqual({ deviceId: undefined, fellBack: true })
  })

  it('没选：系统默认，不提醒', () => {
    expect(pickDevice(winDevices, {})).toEqual({ deviceId: undefined, fellBack: false })
  })

  it('明确选了 default 就用 default', () => {
    expect(pickDevice(winDevices, { deviceId: 'default' })).toEqual({ deviceId: 'default', fellBack: false })
  })

  it('出错提示按 Windows 写', () => {
    expect(micErrorMessage('NotAllowedError', '', 'win32')).toContain('隐私和安全性')
    expect(micErrorMessage('NotReadableError', 'Could not start audio source', 'win32')).toContain('独占')
    expect(micErrorMessage('NotFoundError', '', 'win32')).toContain('找不到')
    expect(micErrorMessage('Weird', 'x', 'win32')).toBe('打开麦克风失败：Weird x')
  })
})

describe('错误都被接住（主进程里没人接的异常会触发一键接管）', () => {
  it('引擎调用抛错：识别回调不往外抛，记 internalError', async () => {
    const engine = fakeEngine()
    engine.submit.mockImplementation(() => {
      throw new Error('引擎坏了')
    })
    const p = manualProvider()
    const events: Array<{ type: string }> = []
    const voice = createVoice({ engine, getConfig: () => config, provider: p.provider, timers, onEvent: (e) => events.push(e) })
    await voice.start()
    expect(() => p.l.onResult({ sentenceId: 's', text: '讲解3号链接', isFinal: true, at: 0 })).not.toThrow()
    expect(events).toContainEqual(expect.objectContaining({ type: 'internalError', where: 'onResult' }))
  })

  it('告警本身抛错也接住', async () => {
    const engine = fakeEngine()
    engine.raiseAlert.mockImplementation(() => {
      throw new Error('告警坏了')
    })
    const p = manualProvider()
    const voice = createVoice({ engine, getConfig: () => config, provider: p.provider, timers })
    await voice.start()
    expect(() => p.l.onError({ code: 'InvalidApiKey', message: 'x', fatal: true })).not.toThrow()
    p.l.onState('reconnecting')
    expect(() => vi.advanceTimersByTime(10_000)).not.toThrow()
  })

  it('onEvent 回调抛错不影响提交', async () => {
    const engine = fakeEngine()
    const p = manualProvider()
    const voice = createVoice({
      engine,
      getConfig: () => config,
      provider: p.provider,
      timers,
      onEvent: () => {
        throw new Error('日志坏了')
      }
    })
    await voice.start()
    p.l.onResult({ sentenceId: 's', text: '讲解3号链接', isFinal: true, at: 0 })
    expect(engine.submit).toHaveBeenCalledTimes(1)
  })

  it('麦克风打不开：start 不抛错，告警 micSilent，识别照常', async () => {
    const engine = fakeEngine()
    const p = manualProvider()
    const mic = fakeMic()
    mic.start = async () => {
      throw new Error('采集页打不开')
    }
    const voice = createVoice({ engine, getConfig: () => config, provider: p.provider, mic, timers })
    await expect(voice.start()).resolves.toBeUndefined()
    expect(engine.raiseAlert).toHaveBeenCalledWith(expect.objectContaining({ code: 'micSilent', message: expect.stringContaining('采集页打不开') }))
    expect(voice.isRunning()).toBe(true)
    await voice.stop()
  })

  it('麦克风报错（独占、没权限）转成告警', async () => {
    const engine = fakeEngine()
    const p = manualProvider()
    let micErr: ((m: string) => void) | undefined
    const mic = fakeMic()
    mic.onError = (l) => {
      micErr = l
      return () => undefined
    }
    const voice = createVoice({ engine, getConfig: () => config, provider: p.provider, mic, timers })
    await voice.start()
    micErr!('麦克风被其他程序独占了')
    expect(engine.raiseAlert).toHaveBeenCalledWith(expect.objectContaining({ code: 'micSilent', message: '麦克风被其他程序独占了' }))
  })

  it('识别启动失败：start 抛给调用方，并且已经收拾干净（麦克风没开）', async () => {
    const engine = fakeEngine()
    const mic = fakeMic()
    const provider: StreamingAsr = {
      name: 'bad',
      needsAudio: true,
      start: async () => {
        throw new Error('连不上')
      },
      sendAudio: () => undefined,
      stop: async () => undefined
    }
    const voice = createVoice({ engine, getConfig: () => config, provider, mic, timers })
    await expect(voice.start()).rejects.toThrow('连不上')
    expect(voice.isRunning()).toBe(false)
    expect(mic.started).toEqual([])
  })

  it('stop 里每一步出错都接住，stop 不抛错', async () => {
    const engine = fakeEngine()
    const p = manualProvider()
    const mic = fakeMic()
    mic.stop = async () => {
      throw new Error('mic 停不下')
    }
    p.provider.stop = async () => {
      throw new Error('识别停不下')
    }
    const voice = createVoice({ engine, getConfig: () => config, provider: p.provider, mic, timers })
    await voice.start()
    await expect(voice.stop()).resolves.toBeUndefined()
    expect(voice.isRunning()).toBe(false)
  })

  it('listDevices 出错返回空列表', async () => {
    const mic = fakeMic()
    mic.listDevices = async () => {
      throw new Error('列不出')
    }
    const voice = createVoice({ engine: fakeEngine(), getConfig: () => config, provider: manualProvider().provider, mic, timers })
    await expect(voice.listDevices()).resolves.toEqual([])
  })

  it('回放的定时器回调里出错不往外抛', async () => {
    const asr = createReplayAsr({ script: '1 讲解3号链接', timers })
    await asr.start({
      onResult: () => {
        throw new Error('坏了')
      },
      onError: () => undefined,
      onState: () => undefined
    })
    expect(() => vi.advanceTimersByTime(10_000)).not.toThrow()
  })
})

describe('素材播放期间不解析口令（shouldIgnoreCommands）', () => {
  const setup = async (ignore: () => boolean) => {
    const engine = fakeEngine()
    const p = manualProvider()
    const events: Array<{ type: string } & Record<string, unknown>> = []
    const voice = createVoice({ engine, getConfig: () => config, provider: p.provider, mic: fakeMic(), timers, shouldIgnoreCommands: ignore, onEvent: (e) => events.push(e as never) })
    await voice.start()
    return { engine, p, events }
  }

  it('忽略期间不提交；识别结果照常发出，并发 ignored 事件', async () => {
    const { engine, p, events } = await setup(() => true)
    p.l.onResult({ sentenceId: 's1', text: '讲解3号', isFinal: false, at: 0 })
    p.l.onResult({ sentenceId: 's1', text: '讲解3号链', isFinal: false, at: 100 })
    p.l.onResult({ sentenceId: 's1', text: '讲解3号链接。', isFinal: true, at: 400 })
    expect(engine.submit).not.toHaveBeenCalled()
    expect(events.filter((e) => e.type === 'result')).toHaveLength(3)
    const ignored = events.filter((e) => e.type === 'ignored')
    expect(ignored).toEqual([
      { type: 'ignored', sentenceId: 's1', text: '讲解3号', final: false, reason: 'mediaPlaying' },
      { type: 'ignored', sentenceId: 's1', text: '讲解3号链接。', final: true, reason: 'mediaPlaying' }
    ])
    expect(engine.raiseAlert).not.toHaveBeenCalled()
  })

  it('一句话只要有一段落在忽略期里，后半截落到期外也不提交', async () => {
    let playing = true
    const { engine, p } = await setup(() => playing)
    p.l.onResult({ sentenceId: 's1', text: '讲解', isFinal: false, at: 0 })
    playing = false
    p.l.onResult({ sentenceId: 's1', text: '讲解3号链', isFinal: false, at: 100 })
    p.l.onResult({ sentenceId: 's1', text: '讲解3号链接', isFinal: false, at: 200 })
    p.l.onResult({ sentenceId: 's1', text: '讲解3号链接。', isFinal: true, at: 400 })
    expect(engine.submit).not.toHaveBeenCalled()
  })

  it('前半截在期外、后半截进入忽略期，也不提交', async () => {
    let playing = false
    const { engine, p } = await setup(() => playing)
    p.l.onResult({ sentenceId: 's1', text: '讲解3号', isFinal: false, at: 0 })
    playing = true
    p.l.onResult({ sentenceId: 's1', text: '讲解3号链', isFinal: false, at: 100 })
    p.l.onResult({ sentenceId: 's1', text: '讲解3号链接。', isFinal: true, at: 400 })
    expect(engine.submit).not.toHaveBeenCalled()
  })

  it('忽略期结束后的新一句照常提交，而且不被忽略期里的同号口令去重掉', async () => {
    let playing = true
    const { engine, p } = await setup(() => playing)
    p.l.onResult({ sentenceId: 's1', text: '讲解3号链接。', isFinal: true, at: 0 })
    playing = false
    p.l.onResult({ sentenceId: 's2', text: '讲解3号链接。', isFinal: true, at: 1000 })
    expect(engine.submit).toHaveBeenCalledTimes(1)
    expect(engine.submit).toHaveBeenCalledWith(expect.objectContaining({ cartIndex: 3 }))
  })

  it('停止口令在忽略期里照常接管', async () => {
    const { engine, p } = await setup(() => true)
    p.l.onResult({ sentenceId: 's1', text: '停一下', isFinal: true, at: 0 })
    expect(engine.takeover).toHaveBeenCalledWith('voice')
  })

  it('回调抛错按不忽略处理，记 internalError', async () => {
    const { engine, p, events } = await setup(() => {
      throw new Error('坏了')
    })
    p.l.onResult({ sentenceId: 's1', text: '讲解3号链接。', isFinal: true, at: 0 })
    expect(engine.submit).toHaveBeenCalledTimes(1)
    expect(events).toContainEqual({ type: 'internalError', where: 'shouldIgnoreCommands', message: '坏了' })
  })

  it('不传这个选项：和原来一样提交', async () => {
    const engine = fakeEngine()
    const p = manualProvider()
    const events: Array<{ type: string }> = []
    const voice = createVoice({ engine, getConfig: () => config, provider: p.provider, mic: fakeMic(), timers, onEvent: (e) => events.push(e) })
    await voice.start()
    p.l.onResult({ sentenceId: 's1', text: '讲解3号链接。', isFinal: true, at: 0 })
    expect(engine.submit).toHaveBeenCalledTimes(1)
    expect(events.some((e) => e.type === 'ignored')).toBe(false)
  })
})

describe('空闲断开识别（识别按音频时长收费）', () => {
  /** 能改暂停状态、能订阅的引擎 */
  function pausableEngine(paused: boolean) {
    const base = fakeEngine()
    const listeners = new Set<(s: EngineState) => void>()
    const state = { mode: paused ? 'paused' : 'running', pausedAt: paused ? Date.now() : undefined, levels: { F1: 'hint', F2: 'hint', F3: 'hint' } } as EngineState
    vi.mocked(base.getState).mockImplementation(() => state)
    return Object.assign(base, {
      subscribe: (l: (s: EngineState) => void) => {
        listeners.add(l)
        return () => listeners.delete(l)
      },
      setPaused(p: boolean) {
        state.mode = p ? 'paused' : 'running'
        state.pausedAt = p ? Date.now() : undefined
        listeners.forEach((l) => l(state))
      }
    })
  }
  /** 连接要 openDelayMs 才能收音频的识别 */
  function slowProvider(openDelayMs = 300) {
    let l: AsrListeners | null = null
    const audio: Int16Array[] = []
    const calls = { start: 0, stop: 0 }
    const provider: StreamingAsr = {
      name: 'slow',
      needsAudio: true,
      start: async (listeners) => {
        calls.start++
        l = listeners
        listeners.onState('connecting')
        setTimeout(() => l?.onState('open'), openDelayMs)
      },
      sendAudio: (pcm) => audio.push(pcm),
      stop: async () => {
        calls.stop++
        l?.onState('closed')
        l = null
      }
    }
    return { provider, audio, calls, get l() { return l } }
  }
  const quiet = (): Int16Array => tone(30)
  const loud = (marker = 8000): Int16Array => tone(marker)
  /** 按 100 毫秒一帧喂 ms 毫秒 */
  const feed = (mic: ReturnType<typeof fakeMic>, ms: number, frame: () => Int16Array = quiet) => {
    for (let t = 0; t < ms; t += 100) {
      mic.push(frame())
      vi.advanceTimersByTime(100)
    }
  }

  it('未开播切模型不会连接，开播后用所选模型，直播中切换只重连识别', async () => {
    let live = false
    const engine = pausableEngine(false)
    const p = slowProvider()
    const start = vi.spyOn(p.provider, 'start')
    const mic = fakeMic()
    const voice = createVoice({ engine, getConfig: () => config, provider: p.provider, mic, timers, isLive: () => live, asrModel: 'paraformer-realtime-v2' })
    await voice.start()
    voice.setAsrModel('fun-asr-realtime')
    expect(p.calls).toEqual({ start: 0, stop: 0 })
    live = true
    engine.setPaused(false)
    await vi.advanceTimersByTimeAsync(350)
    expect(start).toHaveBeenLastCalledWith(expect.anything(), 'fun-asr-realtime')
    voice.setAsrModel('fun-asr-realtime')
    expect(p.calls).toEqual({ start: 1, stop: 0 })
    voice.setAsrModel('paraformer-realtime-v2')
    await vi.advanceTimersByTimeAsync(350)
    expect(p.calls).toEqual({ start: 2, stop: 1 })
    expect(start).toHaveBeenLastCalledWith(expect.anything(), 'paraformer-realtime-v2')
    mic.push(loud())
    expect(p.audio).toHaveLength(1)
    await voice.stop()
  })

  it('所选模型不可用时告警，切回可用模型后恢复识别', async () => {
    const engine = pausableEngine(false)
    const p = slowProvider()
    const voice = createVoice({ engine, getConfig: () => config, provider: p.provider, mic: fakeMic(), timers, asrModel: 'fun-asr-realtime' })
    await voice.start()
    await vi.advanceTimersByTimeAsync(350)
    p.l!.onError({ code: 'ModelNotFound', message: '', fatal: true })
    expect(voice.getStatus().code).toBe('fatal')
    expect(engine.raiseAlert).toHaveBeenCalledWith(expect.objectContaining({ message: expect.stringContaining('切换语音识别模型') }))
    voice.setAsrModel('paraformer-realtime-v2')
    await vi.advanceTimersByTimeAsync(350)
    expect(voice.getStatus().code).toBe('listening')
    await voice.stop()
  })

  it('暂停超过 3 分钟断开、不再上传；点恢复后 1 秒内重连', async () => {
    const engine = pausableEngine(true)
    const p = slowProvider()
    const mic = fakeMic()
    const events: VoiceEvent[] = []
    const voice = createVoice({ engine, getConfig: () => config, provider: p.provider, mic, timers, onEvent: (e) => events.push(e) })
    await voice.start()
    feed(mic, 2 * 60_000, () => loud())
    expect(p.calls.stop).toBe(0)
    feed(mic, 61_000, () => loud())
    expect(p.calls.stop).toBe(1)
    expect(events).toContainEqual({ type: 'idle', idle: true, reason: 'paused' })
    const sent = p.audio.length
    feed(mic, 60_000, () => loud()) // 暂停中有人说话也不连
    expect(p.audio.length).toBe(sent)
    expect(p.calls.start).toBe(1)
    engine.setPaused(false)
    await vi.advanceTimersByTimeAsync(0)
    expect(p.calls.start).toBe(2)
    expect(events).toContainEqual({ type: 'idle', idle: false, reason: 'resume' })
    feed(mic, 1000, () => loud())
    expect(p.audio.length).toBeGreaterThan(sent)
    await voice.stop()
  })

  it('连续 5 分钟没声音断开；有人说话马上重连，断开期间的开头补发', async () => {
    const engine = pausableEngine(false)
    const p = slowProvider(300)
    const mic = fakeMic()
    const voice = createVoice({ engine, getConfig: () => config, provider: p.provider, mic, timers })
    await voice.start()
    feed(mic, 4 * 60_000)
    expect(p.calls.stop).toBe(0)
    feed(mic, 61_000)
    expect(p.calls.stop).toBe(1)
    const before = p.audio.length
    feed(mic, 3000) // 断开期间：不上传
    expect(p.audio.length).toBe(before)
    // 开口说话：第一帧就开始重连，连上之前的音频（含开口前 1.5 秒）补发
    const first = loud(9001)
    mic.push(first)
    vi.advanceTimersByTime(100)
    mic.push(loud(9002))
    await vi.advanceTimersByTimeAsync(0)
    expect(p.calls.start).toBe(2)
    expect(p.audio.length).toBe(before)
    feed(mic, 400, () => loud())
    const after = p.audio.slice(before)
    expect(after).toContain(first)
    expect(after.length).toBeGreaterThanOrEqual(15 + 2)
    await voice.stop()
  })

  it('敲一下桌子（不到 200 毫秒）不重连', async () => {
    const engine = pausableEngine(false)
    const p = slowProvider()
    const mic = fakeMic()
    const voice = createVoice({ engine, getConfig: () => config, provider: p.provider, mic, timers })
    await voice.start()
    feed(mic, 5 * 60_000 + 1000)
    expect(p.calls.stop).toBe(1)
    mic.push(loud())
    vi.advanceTimersByTime(100)
    feed(mic, 5000)
    expect(p.calls.start).toBe(1)
    await voice.stop()
  })

  it('欠费 / 密钥无效：不重试，告警只提一次；点恢复后再试', async () => {
    const engine = pausableEngine(false)
    const p = slowProvider()
    const mic = fakeMic()
    const voice = createVoice({ engine, getConfig: () => config, provider: p.provider, mic, timers })
    await voice.start()
    feed(mic, 1000, () => loud())
    p.l!.onError({ code: 'Arrearage', message: 'Access denied, please make sure your account is in good standing.', fatal: true })
    p.l!.onState('closed')
    feed(mic, 10 * 60_000, () => loud())
    expect(p.calls.start).toBe(1)
    const asrAlerts = engine.raiseAlert.mock.calls.filter((c) => c[0].code === 'asrError')
    expect(asrAlerts).toHaveLength(1)
    expect(asrAlerts[0]![0].message).toContain('账户欠费 / 密钥无效')
    expect(asrAlerts[0]![0].message).toContain('点恢复')
    engine.setPaused(true)
    engine.setPaused(false)
    await vi.advanceTimersByTimeAsync(0)
    expect(p.calls.start).toBe(2)
    expect(engine.clearAlert).toHaveBeenCalledWith('asrError')
    await voice.stop()
  })

  /**
   * 异步版：每帧之间让 Promise 跑完（断开、连上都是异步的）。
   * stepMs：安静的时候不用逐帧送（空闲判断每秒一次），按秒送能少跑很多步——
   * 原来逐帧异步推进 1.5 万多步，单独跑 1.1 秒，整套测试并行、机器忙时会超过 5 秒的超时。
   */
  const feedAsync = async (mic: ReturnType<typeof fakeMic>, ms: number, frame: () => Int16Array = quiet, stepMs = 100) => {
    for (let t = 0; t < ms; t += stepMs) {
      mic.push(frame())
      await vi.advanceTimersByTimeAsync(stepMs)
    }
  }

  it('断开再连上不会重复提断线告警', async () => {
    const engine = pausableEngine(false)
    const p = slowProvider()
    const mic = fakeMic()
    const voice = createVoice({ engine, getConfig: () => config, provider: p.provider, mic, timers })
    await voice.start()
    for (let i = 0; i < 5; i++) {
      await feedAsync(mic, 5 * 60_000 + 1000, quiet, 1000)
      await feedAsync(mic, 2000, () => loud())
    }
    expect(p.calls.start).toBe(6)
    expect(engine.raiseAlert.mock.calls.filter((c) => c[0].code === 'asrError')).toHaveLength(0)
    await voice.stop()
  })

  it('回放识别不受影响（不要麦克风）', async () => {
    const engine = pausableEngine(true)
    const voice = createVoice({ engine, getConfig: () => config, provider: createReplayAsr({ script: '400 讲解3号链接', timers }), timers })
    await voice.start()
    await vi.advanceTimersByTimeAsync(400_000 + 5000)
    expect(engine.submit).toHaveBeenCalledTimes(1)
    await voice.stop()
  })
})

describe('onFinalSentence（话术记录用）', () => {
  it('只给最终结果，同一句一次；素材播放中标 duringMedia；回调抛错不影响口令', async () => {
    const engine = fakeEngine()
    const p = manualProvider()
    let playing = false
    const got: Array<{ text: string; sentenceId: string; duringMedia: boolean }> = []
    const events: VoiceEvent[] = []
    const voice = createVoice({
      engine,
      getConfig: () => config,
      provider: p.provider,
      mic: fakeMic(),
      timers,
      shouldIgnoreCommands: () => playing,
      onEvent: (e) => events.push(e),
      onFinalSentence: (s) => {
        got.push({ text: s.text, sentenceId: s.sentenceId, duringMedia: s.duringMedia })
        if (s.text.includes('炸')) throw new Error('坏了')
      }
    })
    await voice.start()
    p.l.onResult({ sentenceId: 's1', text: '欢迎', isFinal: false, at: 0 })
    p.l.onResult({ sentenceId: 's1', text: '欢迎来到直播间', isFinal: true, at: 100 })
    p.l.onResult({ sentenceId: 's1', text: '欢迎来到直播间', isFinal: true, at: 200 })
    p.l.onResult({ sentenceId: 's2', text: '   ', isFinal: true, at: 300 })
    playing = true
    p.l.onResult({ sentenceId: 's3', text: '讲解', isFinal: false, at: 400 })
    playing = false
    p.l.onResult({ sentenceId: 's3', text: '讲解3号链接', isFinal: true, at: 500 })
    p.l.onResult({ sentenceId: 's4', text: '炸了，讲解5号链接', isFinal: true, at: 600 })
    expect(got).toEqual([
      { text: '欢迎来到直播间', sentenceId: 's1', duringMedia: false },
      { text: '讲解3号链接', sentenceId: 's3', duringMedia: true },
      { text: '炸了，讲解5号链接', sentenceId: 's4', duringMedia: false }
    ])
    expect(engine.submit).toHaveBeenCalledTimes(1)
    expect(engine.submit).toHaveBeenCalledWith(expect.objectContaining({ cartIndex: 5 }))
    expect(events).toContainEqual({ type: 'internalError', where: 'onFinalSentence', message: '坏了' })
    await voice.stop()
  })
})

describe('没开播不用语音识别接口（省钱，用户 2026-12-14 要求）', () => {
  function liveEngine() {
    const base = fakeEngine()
    const listeners = new Set<(s: EngineState) => void>()
    const state = { mode: 'running', levels: { F1: 'hint', F2: 'hint', F3: 'hint' } } as EngineState
    vi.mocked(base.getState).mockImplementation(() => state)
    const notify = () => listeners.forEach((l) => l(state))
    return Object.assign(base, {
      state,
      subscribe: (l: (s: EngineState) => void) => {
        listeners.add(l)
        return () => listeners.delete(l)
      },
      goLive() {
        state.liveStartedAt = Date.now()
        notify()
      },
      endLive() {
        state.liveStartedAt = undefined
        notify()
      },
      setPaused(p: boolean) {
        state.mode = p ? 'paused' : 'running'
        state.pausedAt = p ? Date.now() : undefined
        notify()
      }
    })
  }
  function countingProvider() {
    let l: AsrListeners | null = null
    const audio: Int16Array[] = []
    const calls = { start: 0, stop: 0 }
    const provider: StreamingAsr = {
      name: 'counting',
      needsAudio: true,
      start: async (listeners) => {
        calls.start++
        l = listeners
        listeners.onState('connecting')
        setTimeout(() => l?.onState('open'), 300)
      },
      sendAudio: (pcm) => audio.push(pcm),
      stop: async () => {
        calls.stop++
        l?.onState('closed')
        l = null
      }
    }
    return { provider, audio, calls }
  }
  const setup = async () => {
    const engine = liveEngine()
    const p = countingProvider()
    const mic = fakeMic()
    const events: VoiceEvent[] = []
    const voice = createVoice({
      engine,
      getConfig: () => config,
      provider: p.provider,
      mic,
      timers,
      isLive: () => engine.state.liveStartedAt !== undefined,
      onEvent: (e) => events.push(e)
    })
    await voice.start()
    return { engine, p, mic, voice, events }
  }
  const feed = async (mic: ReturnType<typeof fakeMic>, ms: number, amp = 30) => {
    for (let t = 0; t < ms; t += 100) {
      mic.push(tone(amp))
      await vi.advanceTimersByTimeAsync(100)
    }
  }

  it('没开播：不连识别、不上传；有人说话也不连；麦克风电平照常报', async () => {
    const { p, mic, voice, engine } = await setup()
    expect(p.calls.start).toBe(0)
    expect(voice.getStatus()).toEqual({ code: 'notLive', text: '没开播，语音识别没连接（开播后自动连上，不计费）', error: false })
    await feed(mic, 60_000, 8000)
    expect(p.calls.start).toBe(0)
    expect(p.audio).toHaveLength(0)
    expect(engine.reportMic).toHaveBeenLastCalledWith(expect.objectContaining({ ok: true, speaking: true }))
    expect(engine.raiseAlert.mock.calls.filter((c) => c[0].code === 'asrError')).toHaveLength(0)
    await voice.stop()
  })

  it('开播马上连，连上前的音频（含开播前 1.5 秒）补发；下播断开', async () => {
    const { p, mic, voice, engine, events } = await setup()
    await feed(mic, 10_000)
    const before = tone(1234)
    mic.push(before)
    engine.goLive()
    await vi.advanceTimersByTimeAsync(0)
    expect(p.calls.start).toBe(1)
    expect(events).toContainEqual({ type: 'idle', idle: false, reason: 'live' })
    expect(voice.getStatus().code).toBe('connecting')
    await feed(mic, 500)
    expect(voice.getStatus().code).toBe('listening')
    expect(p.audio).toContain(before)
    expect(p.audio.length).toBeGreaterThanOrEqual(15)
    engine.endLive()
    await vi.advanceTimersByTimeAsync(0)
    expect(p.calls.stop).toBe(1)
    expect(voice.getStatus().code).toBe('notLive')
    const sent = p.audio.length
    await feed(mic, 30_000, 8000)
    expect(p.audio.length).toBe(sent)
    expect(p.calls.start).toBe(1)
    const statuses = events.filter((e) => e.type === 'status').map((e) => (e as { status: { code: string } }).status.code)
    expect(statuses).toEqual(['notLive', 'connecting', 'listening', 'notLive'])
    await voice.stop()
  })

  it('开播后暂停超过 3 分钟断开、恢复连上；直播中 5 分钟没声音断开、说话连上', async () => {
    const { p, mic, voice, engine } = await setup()
    engine.goLive()
    await feed(mic, 1000, 8000)
    expect(p.calls.start).toBe(1)
    engine.setPaused(true)
    await feed(mic, 3 * 60_000 + 2000, 8000)
    expect(p.calls.stop).toBe(1)
    expect(voice.getStatus().code).toBe('paused')
    engine.setPaused(false)
    await vi.advanceTimersByTimeAsync(0)
    expect(p.calls.start).toBe(2)
    await feed(mic, 5 * 60_000 + 2000)
    expect(p.calls.stop).toBe(2)
    expect(voice.getStatus()).toMatchObject({ code: 'silent', error: false })
    await feed(mic, 1000, 8000)
    expect(p.calls.start).toBe(3)
    await voice.stop()
  })

  it('下播时正好暂停着：显示没开播；再开播（还暂停着、不到 3 分钟）就连', async () => {
    const { p, voice, engine, mic } = await setup()
    engine.goLive()
    await vi.advanceTimersByTimeAsync(0)
    engine.setPaused(true)
    engine.endLive()
    await vi.advanceTimersByTimeAsync(0)
    expect(voice.getStatus().code).toBe('notLive')
    await feed(mic, 60_000)
    engine.goLive()
    await vi.advanceTimersByTimeAsync(0)
    expect(p.calls.start).toBe(2)
    await voice.stop()
  })

  it('判断开播出错：当作没开播（不花钱），记 internalError', async () => {
    const engine = liveEngine()
    const p = countingProvider()
    const events: VoiceEvent[] = []
    const voice = createVoice({
      engine,
      getConfig: () => config,
      provider: p.provider,
      mic: fakeMic(),
      timers,
      isLive: () => {
        throw new Error('读不到')
      },
      onEvent: (e) => events.push(e)
    })
    await voice.start()
    expect(p.calls.start).toBe(0)
    expect(events).toContainEqual({ type: 'internalError', where: 'isLive', message: '读不到' })
    await voice.stop()
  })

  it('回放识别不管开没开播（联调照旧）', async () => {
    const engine = liveEngine()
    const voice = createVoice({ engine, getConfig: () => config, provider: createReplayAsr({ script: '1 讲解3号链接', timers }), timers, isLive: () => false })
    await voice.start()
    expect(voice.getStatus().code).toBe('replay')
    await vi.advanceTimersByTimeAsync(5000)
    expect(engine.submit).toHaveBeenCalledTimes(1)
    await voice.stop()
  })
})

describe('回应观众的话：拿不准的不自动执行，挡掉的看得出原因', () => {
  const setup = async (opts: { level?: EngineState['levels']['F2']; direct?: boolean; current?: number } = {}) => {
    const engine = fakeEngine(opts.level ?? 'auto')
    if (opts.current !== undefined) {
      const state = { levels: { F1: 'hint', F2: opts.level ?? 'auto', F3: 'hint' }, currentExplain: { cartIndex: opts.current } } as EngineState
      vi.mocked(engine.getState).mockImplementation(() => state)
    }
    const p = manualProvider()
    const events: VoiceEvent[] = []
    const finals: Array<{ text: string; note?: string }> = []
    const cfg = { ...config, voiceDirectExplain: { enabled: opts.direct === true } } as SessionConfig
    const voice = createVoice({
      engine,
      getConfig: () => cfg,
      provider: p.provider,
      mic: fakeMic(),
      timers,
      onEvent: (e) => events.push(e),
      onFinalSentence: (f) => finals.push({ text: f.text, note: f.note })
    })
    await voice.start()
    let n = 0
    const say = (text: string, at: number) => p.l.onResult({ sentenceId: `s${n++}`, text, isFinal: true, at })
    return { engine, events, finals, say, voice }
  }
  const levels = (engine: ReturnType<typeof fakeEngine>) => engine.submit.mock.calls.map((c) => (c[0] as ActionRequest).level)

  it('自动档：正常口令照旧自动（包括没有动作词的、不带“链接”的）；只有拿不准的改成确认', async () => {
    const { engine, say, voice } = await setup({ level: 'auto' })
    say('讲解3号链接', 0)
    say('来5号链接', 10_000)
    say('感谢下单讲解8号链接', 20_000)
    expect(levels(engine)).toEqual(['auto', 'auto', 'confirm'])
    const last = engine.submit.mock.calls[2]![0] as ActionRequest
    expect(last.summary).toContain('拿不准')
    expect(last.reason).toMatchObject({ type: 'voice', uncertain: '在感谢、播报订单' })
    await voice.stop()
  })

  it('打开了“听到口令直接讲解”：拿不准的改成提示（不会被直接点）', async () => {
    const { engine, say, voice } = await setup({ level: 'confirm', direct: true })
    say('讲解3号链接', 0)
    say('来5号链接', 10_000)
    say('讲解8号链接是吧', 20_000)
    expect(levels(engine)).toEqual(['confirm', 'confirm', 'hint'])
    await voice.stop()
  })

  it('钉住：模型复核关着时，自动档下“来 5 号链接”“讲解 3 号”仍然自动提交，不降档', async () => {
    const { engine, finals, say, voice } = await setup({ level: 'auto' })
    say('来5号链接', 0)
    say('讲解3号', 10_000)
    expect(engine.submit.mock.calls.map((c) => [(c[0] as ActionRequest).cartIndex, (c[0] as ActionRequest).level])).toEqual([
      [5, 'auto'],
      [3, 'auto']
    ])
    expect(engine.submit.mock.calls.every((c) => !(c[0] as ActionRequest).summary.includes('拿不准'))).toBe(true)
    expect(finals.map((f) => f.note)).toEqual(['触发讲解 5 号链接', '触发讲解 3 号链接'])
    await voice.stop()
  })

  it('挡掉的句子：不提交，发 blocked 事件，话术记录备注写明号码和原因', async () => {
    const { engine, events, finals, say, voice } = await setup({ level: 'confirm' })
    say('感谢张姐下单8号链接', 0)
    say('你问的是，3号链接吗', 5000)
    say('讲解12号链接', 10_000)
    say('大家好', 15_000)
    expect(engine.submit).toHaveBeenCalledTimes(1)
    expect(events).toContainEqual({
      type: 'blocked',
      sentenceId: 's0',
      text: '感谢张姐下单8号链接',
      mentions: [{ cartIndex: 8, reason: 'thanks', reasonText: '在感谢、播报订单' }]
    })
    expect(finals).toEqual([
      { text: '感谢张姐下单8号链接', note: '提到 8 号链接，没触发讲解（在感谢、播报订单）' },
      { text: '你问的是，3号链接吗', note: '提到 3 号链接，没触发讲解（在确认、复述观众的问题）' },
      { text: '讲解12号链接', note: '触发讲解 12 号链接' },
      { text: '大家好', note: undefined }
    ])
    await voice.stop()
  })

  it('拿不准的在话术记录里写明', async () => {
    const { finals, say, voice } = await setup({ level: 'confirm' })
    say('感谢下单讲解8号链接', 0)
    expect(finals[0]!.note).toBe('触发讲解 8 号链接，拿不准（在感谢、播报订单），不自动执行')
    await voice.stop()
  })

  it('没有动作词、提到的就是正在讲解的号：不再切，备注写明', async () => {
    const { engine, finals, say, voice } = await setup({ level: 'confirm', current: 8 })
    say('8号链接是纯棉的', 0)
    say('讲解8号链接', 10_000)
    expect(engine.submit).toHaveBeenCalledTimes(1)
    expect(finals[0]!.note).toBe('提到 8 号链接，没触发讲解（正在讲解的就是这个商品）')
    await voice.stop()
  })

  it('没有动作词、提到的就是正在讲解的号，持续讲解断着：交给引擎接上，日志和话术记录写明；拿不准的不接', async () => {
    const { engine, events, finals, say, voice } = await setup({ level: 'confirm', current: 8 })
    const keepMentioned = vi.fn((_n: number) => true)
    engine.keepMentioned = keepMentioned
    say('8号链接是纯棉的', 0)
    expect(engine.submit).not.toHaveBeenCalled()
    expect(keepMentioned.mock.calls).toEqual([[8]])
    expect(finals[0]!.note).toBe('提到 8 号链接，没触发讲解（正在讲解的就是这个商品，已接上持续讲解）')
    expect(events).toContainEqual(expect.objectContaining({ type: 'command', submitted: false, detail: '正在讲解的就是这个商品，已接上持续讲解' }))
    say('感谢张姐下单8号链接', 10_000)
    say('你问的是，8号链接吗', 20_000)
    expect(keepMentioned).toHaveBeenCalledTimes(1)
    await voice.stop()
  })
})

describe('口令复核模型（intentJudge）', () => {
  const KEY = 'sk-secret-JUDGE-998877'
  const API = { url: 'https://llm.example.test/v1', model: 'flash', key: KEY }
  /** 假接口：每次请求排队，测试里按顺序答 */
  function fakeModel() {
    const pending: Array<(r: { ok: boolean; status: number; text: () => Promise<string> }) => void> = []
    const bodies: string[] = []
    const fetch = vi.fn((_url: string, init: { body: string; signal: AbortSignal }) => {
      bodies.push(init.body)
      return new Promise<{ ok: boolean; status: number; text: () => Promise<string> }>((resolve) => {
        pending.push(resolve)
        // 被中止的请求从队列里拿掉（真的 fetch 也会放弃）
        init.signal.addEventListener('abort', () => {
          const i = pending.indexOf(resolve)
          if (i >= 0) pending.splice(i, 1)
        })
      })
    })
    const answer = async (content: string) => {
      pending.shift()!({ ok: true, status: 200, text: async () => JSON.stringify({ choices: [{ message: { content } }] }) })
      await vi.advanceTimersByTimeAsync(0)
    }
    const fail = async (status = 500) => {
      pending.shift()!({ ok: false, status, text: async () => `server error, key=${KEY}` })
      await vi.advanceTimersByTimeAsync(0)
    }
    return { fetch, answer, fail, bodies, get waiting() { return pending.length }, get first() { return pending[0] } }
  }
  const setup = async (opts: { level?: EngineState['levels']['F2']; enabled?: boolean; live?: boolean; paused?: boolean; noMic?: boolean; onCall?: ModelApiEffective['onCall']; now?: () => number } = {}) => {
    const engine = fakeEngine(opts.level ?? 'auto')
    const state = { mode: opts.paused ? 'paused' : 'running', levels: { F1: 'hint', F2: opts.level ?? 'auto', F3: 'hint' } } as EngineState
    vi.mocked(engine.getState).mockImplementation(() => state)
    const p = manualProvider()
    const model = fakeModel()
    const events: VoiceEvent[] = []
    const finals: Array<{ text: string; note?: string }> = []
    let enabled = opts.enabled ?? true
    const voice = createVoice({
      engine,
      getConfig: () => config,
      provider: p.provider,
      // 没麦克风时识别不管开没开播都连着，用来单独测“没开播不问模型”
      ...(opts.noMic ? {} : { mic: fakeMic() }),
      timers: opts.now ? { ...timers, now: opts.now } : timers,
      isLive: () => opts.live ?? true,
      onEvent: (e) => events.push(e),
      onFinalSentence: (f) => finals.push({ text: f.text, note: f.note }),
      intentJudge: { enabled: () => enabled, getModelApi: () => ({ ...API, onCall: opts.onCall }), fetch: model.fetch as never, timeoutMs: 1500 }
    })
    await voice.start()
    let n = 0
    const say = (text: string) => p.l.onResult({ sentenceId: `s${n++}`, text, isFinal: true, at: Date.now() })
    return { engine, state, p, model, events, finals, voice, say, setEnabled: (v: boolean) => (enabled = v) }
  }
  const judged = (events: VoiceEvent[]) => events.filter((e) => e.type === 'judged') as Array<Extract<VoiceEvent, { type: 'judged' }>>

  const yes = (cartIndex: number) => JSON.stringify({ explain: true, cartIndex, why: '要讲' })
  const preview = '一号链接我给其他老板过完，马上过我们的七号链接，详细的去给你讲解一下。因为七号链接有加绒和'
  it.each(['确认', '否决', '超时', '关闭'])('预告整句、分句和后文说明都不能切品，明确要求后立即可切（%s）', async (mode) => {
    for (const parts of [
      [preview],
      ['一号链接我给其他老板过完', '马上过我们的七号链接', '详细的去给你讲解一下', '因为七号链接有加绒和'],
      ['讲完1号链接', '再讲解7号链接', '因为七号链接有加绒'],
      ['过完一号再过七号', '七号链接是加绒的'],
      ['讲完1号再讲', '7号链接'],
      ['讲完一号', '再讲', '七号链接'],
      ['马上过我们的', '七号链接'],
      ['待会讲7号链接'],
      ['马上过我们的七号链接']
    ]) {
      const { engine, model, state, say, voice } = await setup({ enabled: mode !== '关闭' })
      state.currentExplain = { cartIndex: 1 }
      for (const part of parts) {
        say(part)
        if (model.waiting && mode === '超时') await vi.advanceTimersByTimeAsync(1500)
        else if (model.waiting) await model.answer(mode === '否决' ? '{"explain":false}' : yes(7))
        expect(engine.submit, part).not.toHaveBeenCalled()
      }
      say('现在讲解七号链接')
      if (mode !== '关闭') await model.answer(yes(7))
      expect(engine.submit).toHaveBeenCalledTimes(1)
      expect(engine.submit.mock.calls[0]![0].cartIndex).toBe(7)
      await voice.stop()
    }
  })

  it('重复 5 号不延长首次复核期限，超时按最新有效口令仅交一次，已交后去重', async () => {
    const { engine, say, model, finals, voice } = await setup()
    say('讲解五号链接')
    await vi.advanceTimersByTimeAsync(800)
    say('现在讲解5号链接')
    await vi.advanceTimersByTimeAsync(699)
    expect(engine.submit).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1)
    expect(engine.submit).toHaveBeenCalledTimes(1)
    expect(engine.submit.mock.calls[0]![0]).toMatchObject({ cartIndex: 5, reason: { text: '现在讲解5号链接' } })
    expect(finals[1]!.note).toContain('超时')
    expect(finals[1]!.note).toContain('模型复核没成')
    say('讲解5号链接')
    await vi.advanceTimersByTimeAsync(0)
    expect(model.waiting).toBe(0)
    expect(finals[2]!.note).toContain('去重')
    await vi.advanceTimersByTimeAsync(5100)
    say('讲解5号链接')
    await model.answer(yes(5))
    expect(engine.submit).toHaveBeenCalledTimes(2)
    await voice.stop()
  })

  it.each(['先别讲了', '不讲五号链接', '5号链接先不讲', '停一下', '讲完1号再讲5号链接', '不要5号', '六号', '五号链接，先别讲了'])('复核中听到“%s”后不能补交旧口令', async (cancel) => {
    const { engine, say, voice, model } = await setup()
    say('讲解五号链接')
    say(cancel)
    if (model.waiting) await model.answer(yes(5))
    await vi.advanceTimersByTimeAsync(1600)
    expect(engine.submit).not.toHaveBeenCalled()
    await voice.stop()
  })

  it('改号先到中间结果，终句晚于上句超时，旧结果迟到也只执行新号', async () => {
    const { engine, p, model, say, voice } = await setup()
    say('讲解五号链接')
    const late = model.first!
    await vi.advanceTimersByTimeAsync(800)
    p.l.onResult({ sentenceId: 'b', text: '不对，讲解六号链接', isFinal: false, at: Date.now() })
    await vi.advanceTimersByTimeAsync(900)
    p.l.onResult({ sentenceId: 'b', text: '不对，讲解六号链接', isFinal: true, at: Date.now() })
    await model.answer(yes(6))
    late({ ok: true, status: 200, text: async () => JSON.stringify({ choices: [{ message: { content: yes(5) } }] }) })
    await vi.advanceTimersByTimeAsync(3000)
    expect(engine.submit.mock.calls.map(([r]) => r.cartIndex)).toEqual([6])
    await voice.stop()
  })

  it('同句改口后，即便模型错选旧号，也不执行被纠正的号码', async () => {
    const { engine, say, model, voice } = await setup()
    say('讲解五号链接，不对，讲解六号链接')
    await model.answer(yes(5))
    expect(engine.submit.mock.calls.map(([r]) => r.cartIndex)).toEqual([6])
    await voice.stop()
  })

  it('停止再开后，旧识别回调、未完成复核和旧的上下文均不进入新会话', async () => {
    const { engine, say, p, model, voice } = await setup()
    const old = p.l
    say('讲解五号链接')
    await voice.stop()
    await voice.start()
    old.onResult({ sentenceId: 'old', text: '讲解八号链接', isFinal: true, at: Date.now() })
    await vi.advanceTimersByTimeAsync(2000)
    expect(engine.submit).not.toHaveBeenCalled()
    say('讲解七号链接')
    expect(model.bodies.at(-1)).not.toContain('讲解五号链接')
    await model.answer(yes(7))
    expect(engine.submit.mock.calls.map(([r]) => r.cartIndex)).toEqual([7])
    await voice.stop()
  })

  it('复核开启时，中间识别稳定也不抢跑，终句改成预告后不留去重、不请求模型', async () => {
    const { engine, say, p, model, voice, finals } = await setup()
    for (const text of ['讲解七号链接', '讲解七号链接']) {
      p.l.onResult({ sentenceId: 'a', text, isFinal: false, at: Date.now() })
    }
    p.l.onResult({ sentenceId: 'a', text: '讲完1号再讲解七号链接', isFinal: true, at: Date.now() })
    expect(model.fetch).not.toHaveBeenCalled()
    expect(engine.submit).not.toHaveBeenCalled()
    expect(finals[0]?.note).toContain('预告')
    say('现在讲7号')
    expect(engine.submit.mock.calls.map(([r]) => r.cartIndex)).toEqual([7])
    await voice.stop()
  })

  it('复核时改口不带链接，或中间结果与终句不一致，均以最后指令为准', async () => {
    const { engine, p, voice, say } = await setup()
    say('讲解五号链接')
    say('不对，讲解六号')
    for (const text of ['讲解七号链接', '讲解七号链接', '讲解八号链接']) {
      p.l.onResult({ sentenceId: 'retry', text, isFinal: text.includes('八'), at: Date.now() })
    }
    await vi.advanceTimersByTimeAsync(1600)
    expect(engine.submit.mock.calls.map(([r]) => r.cartIndex)).toEqual([6, 8])
    await voice.stop()
  })

  it('重复后模型否决不回退，再次明确要求时仍可执行，模型故障和连续改号只保留最新指令', async () => {
    const { engine, say, voice, model } = await setup()
    say('讲解5号链接')
    say('讲解5号链接')
    await model.answer('{"explain":false}')
    expect(engine.submit).not.toHaveBeenCalled()
    say('现在讲解5号链接')
    await model.fail()
    say('讲解6号链接')
    say('讲解7号链接')
    say('讲解8号链接')
    await vi.advanceTimersByTimeAsync(1600)
    expect(engine.submit.mock.calls.map(([r]) => r.cartIndex)).toEqual([5, 8])
    await voice.stop()
  })

  it.each(['直接讲解', '连续切品', '接管后恢复', '说到一半接管', '操作台手动', '页面手动', '页面手动（关闭覆盖）', '重新开播', '断开识别', '无法核对商品'])('真实引擎、模拟页面与复核超时：%s', async (scenario) => {
    const engine = createEngine()
    const session: SessionConfig = {
      ...config,
      products: [],
      levels: { ...config.levels, F2: 'confirm' },
      voiceDirectExplain: { enabled: true },
      ...(scenario === '页面手动（关闭覆盖）' ? { overrideManualWhileRunning: false } : {})
    }
    engine.setConfig(session)
    const clicks: number[] = []
    engine.setExecutor({ execute: async (r) => {
      clicks.push(r.cartIndex!)
      return { ok: true, verified: true }
    } })
    engine.reportPage({
      liveStartedAt: 0, currentExplain: { cartIndex: 1 },
      cart: [5, 6, 7].map((cartIndex) => ({
        cartIndex, title: '商品' + cartIndex, explaining: false,
        pageRowId: scenario === '无法核对商品' ? undefined : 'row-' + cartIndex
      }))
    })
    engine.resume()
    const p = manualProvider()
    const model = fakeModel()
    const voice = createVoice({
      engine, provider: p.provider, timers, getConfig: () => session,
      isLive: () => engine.getState().liveStartedAt !== undefined,
      intentJudge: { enabled: () => true, getModelApi: () => API, fetch: model.fetch as never }
    })
    await voice.start()
    const say = (sentenceId: string, text: string) => p.l.onResult({ sentenceId, text, isFinal: true, at: Date.now() })
    say('a', preview)
    if (model.waiting) await model.answer(yes(7))
    expect(clicks).toEqual([])
    say('b', '讲解五号链接')
    await vi.advanceTimersByTimeAsync(800)
    if (scenario === '说到一半接管') {
      p.l.onResult({ sentenceId: 'c', text: '讲解五号', isFinal: false, at: Date.now() })
      engine.takeover('button')
      engine.resume()
    }
    say('c', '讲解五号链接')
    if (scenario === '接管后恢复') {
      engine.takeover('hotkey')
      engine.resume()
    } else if (scenario === '操作台手动') engine.explainByOperator!(6)
    else if (scenario === '页面手动' || scenario === '页面手动（关闭覆盖）') engine.noteManualAction('explain')
    else if (scenario === '重新开播') {
      engine.reportPage({ liveStartedAt: undefined })
      engine.reportPage({ liveStartedAt: Date.now() })
    } else if (scenario === '断开识别') p.l.onState('reconnecting')
    await vi.advanceTimersByTimeAsync(700)
    if (scenario === '无法核对商品') expect(engine.getState().pending[0]?.cartIndex).toBe(5)
    if (scenario === '连续切品') {
      say('d', '讲解六号链接')
      // 上一次自动讲解的页面状态晚于新指令到达。
      engine.reportPage({ currentExplain: { cartIndex: 5 } })
    }
    await vi.advanceTimersByTimeAsync(12000)
    // RD-0081：默认开启接管覆盖（页面手动）时语音口令照常覆盖执行 [5]；关闭覆盖时退让不执行 []
    const expected: Record<string, number[]> = { 直接讲解: [5], 连续切品: [5, 6], 操作台手动: [6], 页面手动: [5] }
    expect(clicks).toEqual(expected[scenario] ?? [])
    await voice.stop()
  })

  it('模型确认：等模型答了才提交，按自动档走', async () => {
    const { engine, model, events, finals, say, voice } = await setup({ level: 'auto' })
    say('讲解8号链接')
    expect(engine.submit).not.toHaveBeenCalled()
    expect(finals).toHaveLength(0)
    await model.answer('{"explain": true, "cartIndex": 8, "why": "主播要讲"}')
    expect(engine.submit).toHaveBeenCalledTimes(1)
    expect(engine.submit.mock.calls[0]![0]).toMatchObject({ level: 'auto', cartIndex: 8, reason: { verb: '讲解', judgedBy: 'model' } })
    expect(judged(events)[0]).toMatchObject({ candidates: [8], rule: { explain: true, cartIndex: 8 }, model: { explain: true, cartIndex: 8 }, decidedBy: 'model' })
    expect(finals[0]!.note).toContain('模型：要讲 8 号（主播要讲）')
    expect(finals[0]!.note).toContain('按模型')
    await voice.stop()
  })

  it('模型确认过的宽松命中（没有动作词）也能走自动档', async () => {
    const { engine, model, say, voice } = await setup({ level: 'auto' })
    say('来8号链接')
    await model.answer('{"explain": true, "cartIndex": 8, "why": "要讲"}')
    expect(engine.submit.mock.calls[0]![0]).toMatchObject({ level: 'auto', cartIndex: 8, summary: '该切到 8 号了' })
    await voice.stop()
  })

  it('模型否决：不提交', async () => {
    const { engine, model, events, finals, say, voice } = await setup()
    say('讲解8号链接')
    await model.answer('{"explain": false, "cartIndex": 8, "why": "只是顺口提到"}')
    expect(engine.submit).not.toHaveBeenCalled()
    expect(judged(events)[0]).toMatchObject({ decidedBy: 'model', model: { explain: false } })
    expect(finals[0]!.note).toContain('模型：不讲（只是顺口提到）')
    await voice.stop()
  })

  it('模型答不用切、说的就是正在讲解的号：不提交，断了的续弹照样交给引擎接上；像在回应观众的不接', async () => {
    const { engine, state, model, finals, say, voice } = await setup()
    state.currentExplain = { cartIndex: 8 }
    const keepMentioned = vi.fn((_n: number) => true)
    engine.keepMentioned = keepMentioned
    say('8号链接是纯棉的')
    expect(keepMentioned).not.toHaveBeenCalled()
    await model.answer('{"explain": false, "why": "已经在讲了"}')
    expect(keepMentioned.mock.calls).toEqual([[8]])
    expect(finals[0]!.note).toMatch(/^模型：不讲（已经在讲了），规则：要讲 8 号，按模型（\d+ 毫秒）；正在讲解的就是这个商品，已接上持续讲解$/)
    say('感谢张姐下单8号链接')
    await model.answer('{"explain": false, "why": "感谢下单"}')
    say('你问的是8号链接吗')
    await model.answer('{"explain": false, "why": "复述提问"}')
    expect(keepMentioned).toHaveBeenCalledTimes(1)
    expect(finals[2]!.note).not.toContain('已接上')
    expect(engine.submit).not.toHaveBeenCalled()
    await voice.stop()
  })

  it('模型救回规则挡掉的句子', async () => {
    const { engine, model, finals, say, voice } = await setup({ level: 'auto' })
    say('感谢张姐下单8号链接')
    expect(model.waiting).toBe(1)
    await model.answer('{"explain": true, "cartIndex": 8, "why": "要讲"}')
    expect(engine.submit.mock.calls[0]![0]).toMatchObject({ level: 'auto', cartIndex: 8, reason: { verb: '模型判断', judgedBy: 'model' } })
    expect(finals[0]!.note).toContain('规则：不讲（在感谢、播报订单）')
    expect(finals[0]!.note).not.toContain('没触发讲解')
    await voice.stop()
  })

  it('号码不在候选里：当模型出错，按规则走', async () => {
    const { engine, model, events, say, voice } = await setup({ level: 'confirm' })
    say('讲解8号链接')
    await model.answer('{"explain": true, "cartIndex": 9, "why": "x"}')
    expect(engine.submit).toHaveBeenCalledTimes(1)
    expect(engine.submit.mock.calls[0]![0]).toMatchObject({ cartIndex: 8 })
    expect(judged(events)[0]).toMatchObject({ decidedBy: 'rule' })
    await voice.stop()
  })

  it('JSON 坏了：按规则走（规则挡掉的照样不提交）', async () => {
    const { engine, model, say, voice } = await setup()
    say('感谢张姐下单8号链接')
    await model.answer('要讲')
    expect(engine.submit).not.toHaveBeenCalled()
    await voice.stop()
  })

  it('超时：1.5 秒后按规则走', async () => {
    const { engine, events, say, voice } = await setup({ level: 'confirm' })
    say('讲解8号链接')
    await vi.advanceTimersByTimeAsync(1400)
    expect(engine.submit).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(200)
    expect(engine.submit).toHaveBeenCalledTimes(1)
    expect(judged(events)[0]).toMatchObject({ decidedBy: 'rule', error: expect.stringContaining('1500') })
    await voice.stop()
  })

  it('每次答没答上来都报出去（告警靠它）；同号接着说只剩一小截时间、被改口取代的不算模型没答上来', async () => {
    const calls: ModelCall[] = []
    const { model, engine, say, voice } = await setup({ onCall: (c) => calls.push(c) })
    say('讲解1号链接')
    await model.fail(500)
    say('讲解2号链接')
    await vi.advanceTimersByTimeAsync(1500)
    expect(calls.map((c) => [c.feature, c.ms, c.failure?.kind, c.failure?.status, c.failure?.limitMs])).toEqual([
      ['explain', 0, 'error', 500, 1500],
      ['explain', 1500, 'timeout', undefined, 1500]
    ])
    // 0.8 秒时同号又说一遍：第二次只剩 0.7 秒，照样按时按规则执行，但不能算成模型太慢
    engine.submit.mockClear()
    say('讲解3号链接')
    await vi.advanceTimersByTimeAsync(800)
    say('现在讲解3号链接')
    await vi.advanceTimersByTimeAsync(700)
    expect(engine.submit).toHaveBeenCalledTimes(1)
    expect(calls).toHaveLength(2)
    await voice.stop()
  })

  it('主进程忙，两次取时间之间过了几毫秒：真正的超时照样报，不当成“只剩一小截”', async () => {
    const calls: ModelCall[] = []
    let late = 0
    const { say, voice } = await setup({ onCall: (c) => calls.push(c), now: () => Date.now() + late++ })
    say('讲解2号链接')
    await vi.advanceTimersByTimeAsync(1500)
    expect(calls.map((c) => c.failure?.kind)).toEqual(['timeout'])
    await voice.stop()
  })

  it('等的时候暂停了没提交，但模型是答上来的：照样算答上来', async () => {
    const calls: ModelCall[] = []
    const { model, engine, state, say, voice } = await setup({ onCall: (c) => calls.push(c) })
    say('讲解9号链接')
    state.mode = 'paused'
    await model.answer('{"explain": true, "cartIndex": 9, "why": "要讲"}')
    expect(engine.submit).not.toHaveBeenCalled()
    expect(calls).toHaveLength(1)
    expect(calls[0]!.failure).toBeUndefined()
    await voice.stop()
  })

  it('开关关着、没提到号码、停止口令、暂停、没开播：都不问模型', async () => {
    const off = await setup({ enabled: false })
    off.say('讲解8号链接')
    expect(off.model.fetch).not.toHaveBeenCalled()
    expect(off.engine.submit).toHaveBeenCalledTimes(1)
    await off.voice.stop()

    const on = await setup()
    on.say('大家好，今天天气不错')
    on.say('停一下')
    expect(on.model.fetch).not.toHaveBeenCalled()
    expect(on.engine.takeover).toHaveBeenCalledWith('voice')
    await on.voice.stop()

    const paused = await setup({ paused: true })
    paused.say('讲解8号链接')
    expect(paused.model.fetch).not.toHaveBeenCalled()
    await paused.voice.stop()

    const notLive = await setup({ live: false, noMic: true })
    notLive.say('讲解8号链接')
    expect(notLive.model.fetch).not.toHaveBeenCalled()
    await notLive.voice.stop()
  })

  it('等模型时暂停了：不提交', async () => {
    const { engine, state, model, events, say, voice } = await setup()
    say('讲解8号链接')
    state.mode = 'paused'
    await model.answer('{"explain": true, "cartIndex": 8, "why": "要讲"}')
    expect(engine.submit).not.toHaveBeenCalled()
    expect(judged(events)[0]).toMatchObject({ decidedBy: 'dropped' })
    await voice.stop()
  })

  it('改口：复核中又来一句带号码的，旧的丢掉，以后说的为准；话术记录按顺序', async () => {
    const { engine, model, events, finals, say, voice } = await setup({ level: 'confirm' })
    say('讲解3号链接')
    say('大家好')
    say('不对，讲解5号链接')
    await vi.advanceTimersByTimeAsync(0)
    await model.answer('{"explain": true, "cartIndex": 5, "why": "改口"}')
    expect(engine.submit).toHaveBeenCalledTimes(1)
    expect(engine.submit.mock.calls[0]![0]).toMatchObject({ cartIndex: 5 })
    expect(judged(events).map((e) => [e.sentenceId, e.decidedBy])).toEqual([
      ['s0', 'dropped'],
      ['s2', 'model']
    ])
    expect(finals.map((f) => f.text)).toEqual(['讲解3号链接', '大家好', '不对，讲解5号链接'])
    expect(finals[0]!.note).toContain('被后一句取代')
    await voice.stop()
  })

  it('密钥不出现在任何输出里', async () => {
    const { model, events, finals, say, voice } = await setup()
    say('讲解8号链接')
    await model.fail(401)
    say('讲解3号链接')
    await model.answer('{"explain": true, "cartIndex": 3, "why": "要讲"}')
    const everything = JSON.stringify(events) + JSON.stringify(finals) + model.bodies.join('')
    expect(everything).not.toContain(KEY)
    await voice.stop()
  })

  it('RD-0079：鞋服自然口语“5 号这双 / 来看 5 号这个 / 自问自答”能正常触发或进入复核切到 5 号', async () => {
    const { engine, state, model, say, voice } = await setup({ level: 'auto' })
    state.currentExplain = { cartIndex: 1 }

    // 1) 无动作词的自然口语指代句：不盲目走规则，但进入模型候选，模型结合上下文确认正在讲 5 号时切品
    say('5号这双鞋面是牛反绒的，鞋底非常软')
    expect(model.waiting).toBe(1)
    expect(model.bodies.at(-1)).toContain('候选号码：5')
    expect(model.bodies.at(-1)).toContain('正在讲解：1 号')
    await model.answer(yes(5))
    expect(engine.submit).toHaveBeenCalledTimes(1)
    expect(engine.submit.mock.calls[0]![0]).toMatchObject({ cartIndex: 5, level: 'auto' })

    // 2) 带动作词的自然口语指代句（超时也可按规则兜底切到 5 号）
    await vi.advanceTimersByTimeAsync(6000)
    say('给大家讲一下5号这双')
    expect(model.waiting).toBe(1)
    expect(model.bodies.at(-1)).toContain('规则的判断：要讲 5 号')
    await vi.advanceTimersByTimeAsync(1500)
    expect(engine.submit).toHaveBeenCalledTimes(2)
    expect(engine.submit.mock.calls[1]![0]).toMatchObject({ cartIndex: 5, level: 'auto' })

    // 3) 自问自答式介绍：规则原判为“要讲 5 号”，不再误标“在确认、复述观众的问题”
    await vi.advanceTimersByTimeAsync(6000)
    say('5号链接多少钱？今天直播间拍只要199')
    expect(model.waiting).toBe(1)
    expect(model.bodies.at(-1)).toContain('规则的判断：要讲 5 号')
    expect(model.bodies.at(-1)).not.toContain('在确认、复述观众的问题')
    await model.answer(yes(5))
    expect(engine.submit).toHaveBeenCalledTimes(3)
    await voice.stop()
  })

  it('RD-0079：暂停期间说过的 5 号被引擎拦截后，立即恢复再说 5 号不被 5 秒去重吞掉', async () => {
    const engine = createEngine()
    const session: SessionConfig = {
      ...config,
      products: [],
      levels: { ...config.levels, F2: 'confirm' },
      voiceDirectExplain: { enabled: true }
    }
    engine.setConfig(session)
    const clicks: number[] = []
    engine.setExecutor({
      execute: async (r) => {
        clicks.push(r.cartIndex!)
        return { ok: true, verified: true }
      }
    })
    engine.reportPage({
      liveStartedAt: Date.now() - 60_000,
      currentExplain: { cartIndex: 1 },
      cart: [1, 5].map((cartIndex) => ({ cartIndex, title: `商品${cartIndex}`, explaining: cartIndex === 1, pageRowId: `row-${cartIndex}` }))
    })
    // 初始为 paused 状态
    const p = manualProvider()
    const model = fakeModel()
    const voice = createVoice({
      engine,
      getConfig: () => session,
      provider: p.provider,
      timers,
      isLive: () => engine.getState().liveStartedAt !== undefined,
      intentJudge: { enabled: () => true, getModelApi: () => API, fetch: model.fetch as never }
    })
    await voice.start()

    // 暂停时说了一句 5 号（被引擎拦下，未实际执行）
    p.l.onResult({ sentenceId: 's-paused', text: '讲解5号链接', isFinal: true, at: Date.now() })
    expect(clicks).toEqual([])

    // 1 秒后运营恢复，主播立刻再说 5 号（不应被暂停期间的 5 秒去重吞掉）
    await vi.advanceTimersByTimeAsync(1000)
    engine.resume()
    p.l.onResult({ sentenceId: 's-resumed', text: '讲解5号链接', isFinal: true, at: Date.now() })
    expect(model.waiting).toBe(1)
    await model.answer(yes(5))
    await vi.advanceTimersByTimeAsync(100)
    expect(clicks).toEqual([5])
    await voice.stop()
  })
})

describe('麦克风采集失效时自己重新接（RD-0036）', () => {
  /** 能报采集状态、能数重开次数的假麦克风；broken 为 true 时只出全零帧 */
  function watchedMic() {
    const frames = new Set<(pcm: Int16Array) => void>()
    const statuses = new Set<(r: MicStatusReport) => void>()
    const state = { starts: 0, stops: 0, broken: false, fixedByRestart: false }
    const mic: MicSource = {
      listDevices: async () => [],
      start: async () => {
        state.starts++
        // 采集失效的那种：重新接就好了（设备真没声音的那种 fixedByRestart 为 false）
        if (state.fixedByRestart) state.broken = false
        statuses.forEach((l) => l({ event: 'started', label: '麦克风 (USB Audio Device)', trackState: 'live', muted: false, audioContext: 'running' }))
      },
      stop: async () => {
        state.stops++
      },
      onFrame: (f) => {
        frames.add(f)
        return () => frames.delete(f)
      },
      onError: () => () => undefined,
      onStatus: (l) => {
        statuses.add(l)
        return () => statuses.delete(l)
      }
    }
    const signal = tone(3000)
    const zero = new Int16Array(1600)
    /** 每 100 毫秒一帧（真实的帧率），每秒让异步的事跑一次；坏了就是全零帧，修好要靠重新接 */
    const run = async (ms: number) => {
      for (let t = 0; t < ms; t += 1000) {
        for (let i = 0; i < 10; i++) {
          frames.forEach((f) => f(state.broken ? zero : signal))
          vi.advanceTimersByTime(100)
        }
        await vi.advanceTimersByTimeAsync(0)
      }
    }
    /** 按图样送帧：pick(第几帧) 返回 true 是有信号的帧，false 是全零帧 */
    const runPattern = async (ms: number, pick: (i: number) => boolean) => {
      let i = 0
      for (let t = 0; t < ms; t += 1000) {
        for (let k = 0; k < 10; k++, i++) {
          const f = pick(i) ? signal : zero
          frames.forEach((l) => l(f))
          vi.advanceTimersByTime(100)
        }
        await vi.advanceTimersByTimeAsync(0)
      }
    }
    return { mic, state, run, runPattern, status: (r: MicStatusReport) => statuses.forEach((l) => l(r)) }
  }
  const setup = async (opts: { live?: boolean } = {}) => {
    const engine = fakeEngine()
    const st = { mode: 'running', levels: { F1: 'hint', F2: 'hint', F3: 'hint' }, liveStartedAt: opts.live === false ? undefined : 1 } as EngineState
    vi.mocked(engine.getState).mockImplementation(() => st)
    const p = manualProvider()
    const starts = { asr: 0 }
    const provider = { ...p.provider, start: async (l: AsrListeners) => { starts.asr++; await p.provider.start(l) } }
    const m = watchedMic()
    const events: VoiceEvent[] = []
    const voice = createVoice({ engine, getConfig: () => config, provider, mic: m.mic, timers, isLive: () => st.liveStartedAt !== undefined, onEvent: (e) => events.push(e) })
    await voice.start()
    return { engine, st, m, voice, events, starts }
  }

  it('开了很久以后采集变成全零：重新接上，告警自己消掉，排查线索读得到', async () => {
    const { engine, m, voice } = await setup()
    await m.run(30 * 60_000) // 先正常跑半小时（更长的连续运行在 micWatchdog.test.ts 里测）
    expect(m.state.starts).toBe(1)
    m.state.broken = true
    m.state.fixedByRestart = true
    await m.run(18_000)
    // 10 秒时电平监测先提“没有声音信号”，15 秒时看门狗把文字换成“正在重新接上”
    expect(engine.raiseAlert).toHaveBeenLastCalledWith(expect.objectContaining({ code: 'micSilent', message: expect.stringContaining('正在重新接上') }))
    // 退避 2 秒后重新接，接上就好了
    await m.run(5000)
    expect(m.state.starts).toBe(2)
    await m.run(5000)
    expect(engine.clearAlert).toHaveBeenCalledWith('micSilent')
    expect(voice.getMicDiagnostics()).toMatchObject({ state: 'ok', device: '麦克风 (USB Audio Device)', trackState: 'live', audioContext: 'running', reconnects: 1 })
    expect(voice.getMicDiagnostics()!.lastSignalAt).toBeGreaterThan(30 * 60_000)
    await voice.stop()
  })

  it('设备真的没声音：重新接两次就停，不会一直重开', async () => {
    const { m, voice } = await setup()
    m.state.broken = true
    await m.run(60 * 60_000)
    expect(m.state.starts).toBe(3) // 第一次 + 重新接 2 次
    expect(voice.getMicDiagnostics()!.state).toBe('deviceSilent')
    await voice.stop()
    // 6 小时逐帧跑，机器忙时可能超过默认的 5 秒
  }, 30_000)

  it('track 断开：重新接；没开播时不重开麦克风，也不去连语音识别', async () => {
    const live = await setup()
    await live.m.run(10_000)
    live.m.status({ event: 'ended', trackState: 'ended' })
    await live.m.run(5000)
    expect(live.m.state.starts).toBe(2)
    await live.voice.stop()

    const idle = await setup({ live: false })
    idle.m.state.broken = true
    await idle.m.run(60 * 60_000)
    expect(idle.m.state.starts).toBe(1)
    expect(idle.starts.asr).toBe(0)
    await idle.voice.stop()
  })

  const micSilentRaises = (engine: ReturnType<typeof fakeEngine>) => engine.raiseAlert.mock.calls.filter((c) => c[0].code === 'micSilent').length
  /** 最后一次是提还是收 */
  const lastMicSilent = (engine: ReturnType<typeof fakeEngine>): 'raise' | 'clear' | undefined => {
    const raise = engine.raiseAlert.mock.invocationCallOrder.filter((_, i) => engine.raiseAlert.mock.calls[i]![0].code === 'micSilent').at(-1) ?? 0
    const clear = engine.clearAlert.mock.invocationCallOrder.filter((_, i) => engine.clearAlert.mock.calls[i]![0] === 'micSilent').at(-1) ?? 0
    return raise === 0 && clear === 0 ? undefined : raise > clear ? 'raise' : 'clear'
  }

  it('直播中安静 6 小时（降噪压成数字静音、每 20 秒蹦一帧过阈值）：重开和告警都是个位数，不来回翻', async () => {
    const { engine, m, voice } = await setup()
    await m.runPattern(6 * 60 * 60_000, (i) => i % 200 === 0)
    expect(m.state.starts - 1).toBeLessThanOrEqual(2)
    expect(micSilentRaises(engine)).toBeLessThanOrEqual(9)
    expect(engine.clearAlert.mock.calls.filter((c) => c[0] === 'micSilent')).toHaveLength(0)
    expect(voice.getMicDiagnostics()!.state).toBe('deviceSilent')
    await voice.stop()
  }, 30_000)

  it('主播说话（字和字之间有静音帧）、停 20 秒再说，反复 50 次：最多重开 2 次，最后告警是收掉的', async () => {
    const { engine, m, voice } = await setup()
    for (let n = 0; n < 50; n++) {
      await m.runPattern(10_000, (i) => i % 5 !== 4) // 说 10 秒，每 5 帧有 1 帧是静音
      await m.runPattern(20_000, () => false) // 停 20 秒
    }
    await m.runPattern(5000, (i) => i % 5 !== 4)
    expect(m.state.starts - 1).toBeLessThanOrEqual(2)
    // 25 分钟里告警最多每 5 分钟一次（刚恢复的 5 分钟内主播停一停不提）
    expect(micSilentRaises(engine)).toBeLessThanOrEqual(9)
    expect(lastMicSilent(engine)).toBe('clear')
    expect(engine.reportMic).toHaveBeenLastCalledWith(expect.objectContaining({ ok: true }))
    await voice.stop()
  })

  it('真的采集失效（一直全零）：重开 2 次后停、告警留着；之后正常说话 2 秒以上，告警收掉、状态回 ok', async () => {
    const { engine, m, voice } = await setup()
    await m.runPattern(10 * 60_000, () => false)
    expect(m.state.starts).toBe(3)
    expect(lastMicSilent(engine)).toBe('raise')
    expect(engine.reportMic).toHaveBeenLastCalledWith(expect.objectContaining({ ok: false }))
    await m.runPattern(3000, () => true)
    expect(lastMicSilent(engine)).toBe('clear')
    expect(voice.getMicDiagnostics()!.state).toBe('ok')
    expect(engine.reportMic).toHaveBeenLastCalledWith(expect.objectContaining({ ok: true }))
    await voice.stop()
  })

  it('暂停时不重开，点恢复后再判断', async () => {
    const { st, m, voice } = await setup()
    st.mode = 'paused'
    m.state.broken = true
    await m.run(30 * 60_000)
    expect(m.state.starts).toBe(1)
    st.mode = 'running'
    await m.run(25_000)
    expect(m.state.starts).toBe(2)
    await voice.stop()
  })
})
