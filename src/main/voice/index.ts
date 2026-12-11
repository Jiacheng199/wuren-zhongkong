/**
 * 语音（F2 的“听”这一半）：麦克风 → 流式识别 → 号码口令 → 引擎。
 *
 * - 讲解口令 → engine.submit({ kind: 'explain', feature: 'F2', level: 当前 F2 档位, ... })。
 *   F2 被关掉（'off'）时不提交。引擎暂停时照样提交，由引擎拦下并记日志。
 * - 停止口令 → engine.takeover('voice')。
 * - 麦克风电平、在不在说话 → engine.reportMic；持续没信号 → micSilent 告警。
 * - 识别服务出错 / 断线太久 → 告警。
 * 这里不直接点页面，只提交请求；档位、去重、限频、人工优先都由引擎管。
 */
import type { Engine } from '@shared/engine'
import type { AutomationLevel, SessionConfig, VoiceCommand } from '@shared/types'
import { realTimers, type AsrError, type AsrState, type StreamingAsr, type Timers } from './asr/types'
import type { MicChoice, MicDevice, MicSource } from './channels'
import { createMicMonitor, type MicMonitorOptions } from './mic'
import { createCommandStream, type AsrResult, type FiredCommand } from './stream'

export { parseVoiceCommand, normalizeText } from './parse'
export { createCommandStream } from './stream'
export { createReplayAsr, parseReplayScript } from './asr/replay'
export { createParaformerAsr, createParaformerFromEnv } from './asr/paraformer'
export type { StreamingAsr, AsrState, AsrError } from './asr/types'
export type { MicSource, MicDevice, MicChoice } from './channels'
export { pickDevice, normalizeDevices, micErrorMessage } from './devices'

/** 给日志、调试面板看的事件 */
export type VoiceEvent =
  | { type: 'result'; result: AsrResult }
  | { type: 'command'; fired: FiredCommand; submitted: boolean; detail?: string }
  | { type: 'mismatch'; fired: VoiceCommand; final: VoiceCommand | null; text: string }
  | { type: 'asrState'; state: AsrState }
  | { type: 'asrError'; error: AsrError }
  | { type: 'micError'; message: string }

export interface VoiceOptions {
  engine: Engine
  getConfig: () => SessionConfig
  provider: StreamingAsr
  /** 麦克风；回放识别不需要 */
  mic?: MicSource
  /** 选的麦克风：deviceId 加设备名（Windows 上换 USB 口后 deviceId 可能变，按名字找回来） */
  device?: MicChoice
  timers?: Timers
  /** 口令把握分门槛，默认 0.6 */
  minConfidence?: number
  /** 中间结果连续几次一致就提前触发，默认 2；0 表示只认最终结果 */
  stableInterims?: number
  /** 识别断线多久还没连上就告警，默认 10 秒 */
  asrOfflineAlertMs?: number
  micMonitor?: Omit<MicMonitorOptions, 'engine' | 'timers'>
  onEvent?: (event: VoiceEvent) => void
}

export interface Voice {
  start(): Promise<void>
  stop(): Promise<void>
  /** 换麦克风；正在运行就立刻切过去 */
  setDevice(device: MicChoice | undefined): Promise<void>
  listDevices(): Promise<MicDevice[]>
  isRunning(): boolean
}

export function createVoice(options: VoiceOptions): Voice {
  const { engine, getConfig, provider, mic } = options
  const timers = options.timers ?? realTimers
  const asrOfflineAlertMs = options.asrOfflineAlertMs ?? 10_000
  const emit = (e: VoiceEvent): void => options.onEvent?.(e)

  let running = false
  let device = options.device
  let unsubs: Array<() => void> = []
  let offlineTimer: unknown = null
  let offlineAlerted = false

  const stream = createCommandStream({
    getTemplate: () => getConfig().voice,
    minConfidence: options.minConfidence,
    stableInterims: options.stableInterims,
    onMismatch: (fired, final, result) => emit({ type: 'mismatch', fired, final, text: result.text })
  })
  const monitor = mic ? createMicMonitor({ engine, timers, ...options.micMonitor }) : null

  const currentF2Level = (): AutomationLevel | 'off' => engine.getState().levels.F2 ?? getConfig().levels.F2

  const handleCommand = (fired: FiredCommand): void => {
    const cmd = fired.command
    if (cmd.type === 'stop') {
      engine.takeover('voice')
      emit({ type: 'command', fired, submitted: true })
      return
    }
    const cartIndex = cmd.cartIndex
    if (cartIndex === undefined) return
    const level = currentF2Level()
    if (level === 'off') {
      emit({ type: 'command', fired, submitted: false, detail: 'F2 已关闭' })
      return
    }
    const product = getConfig().products.find((p) => p.cartIndex === cartIndex)
    const name = product?.shortName ?? product?.title
    engine.submit({
      kind: 'explain',
      feature: 'F2',
      level,
      cartIndex,
      // 配置里查不到也照样提交，由引擎 / 执行器按序号处理
      productId: product?.id,
      summary: name ? `该切到 ${cartIndex} 号了（${name}）` : `该切到 ${cartIndex} 号了`,
      reason: { type: 'voice', text: cmd.text, verb: cmd.verb, cartIndex }
    })
    emit({ type: 'command', fired, submitted: true })
  }

  const clearOfflineTimer = (): void => {
    if (offlineTimer) timers.clearTimeout(offlineTimer)
    offlineTimer = null
  }

  const onAsrState = (state: AsrState): void => {
    emit({ type: 'asrState', state })
    if (!running) return
    if (state === 'open') {
      clearOfflineTimer()
      offlineAlerted = false
    } else if ((state === 'reconnecting' || state === 'connecting') && !offlineTimer && !offlineAlerted) {
      offlineTimer = timers.setTimeout(() => {
        offlineTimer = null
        offlineAlerted = true
        engine.raiseAlert({ code: 'other', feature: 'F2', message: `语音识别断线 ${Math.round(asrOfflineAlertMs / 1000)} 秒还没连上，口令暂时听不到，正在重连` })
      }, asrOfflineAlertMs)
    }
  }

  const onAsrError = (error: AsrError): void => {
    emit({ type: 'asrError', error })
    if (error.fatal) {
      engine.raiseAlert({ code: 'other', feature: 'F2', message: `语音识别停了：${error.message}（${error.code}），请检查密钥和账户余额` })
    }
  }

  const startMic = async (): Promise<void> => {
    if (!mic || !provider.needsAudio) return
    monitor?.start()
    await mic.start(device)
  }

  return {
    async start() {
      if (running) return
      running = true
      stream.reset()
      if (mic && provider.needsAudio) {
        unsubs.push(
          mic.onFrame((pcm) => {
            provider.sendAudio(pcm)
            monitor?.frame(pcm)
          }),
          mic.onError((message) => emit({ type: 'micError', message }))
        )
      }
      await provider.start({
        onResult: (result) => {
          emit({ type: 'result', result })
          const fired = stream.push(result)
          if (fired) handleCommand(fired)
        },
        onError: onAsrError,
        onState: onAsrState
      })
      await startMic()
    },
    async stop() {
      if (!running) return
      running = false
      clearOfflineTimer()
      offlineAlerted = false
      unsubs.forEach((u) => u())
      unsubs = []
      await mic?.stop()
      monitor?.stop()
      await provider.stop()
    },
    async setDevice(next) {
      device = next
      if (running && mic && provider.needsAudio) {
        await mic.stop()
        await mic.start(device)
      }
    },
    async listDevices() {
      return mic ? mic.listDevices() : []
    },
    isRunning: () => running
  }
}
