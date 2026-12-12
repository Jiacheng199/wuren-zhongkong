/**
 * 语音（F2 的“听”这一半）：麦克风 → 流式识别 → 号码口令 → 引擎。
 *
 * - 讲解口令 → engine.submit({ kind: 'explain', feature: 'F2', level: 当前 F2 档位, ... })。
 *   F2 被关掉（'off'）时不提交。引擎暂停时照样提交，由引擎拦下并记日志。
 * - 停止口令 → engine.takeover('voice')。
 * - 麦克风电平、在不在说话 → engine.reportMic；持续没信号 → micSilent 告警。
 * - 识别服务出错 / 断线太久 → 告警。
 * 这里不直接点页面，只提交请求；档位、去重、限频、人工优先都由引擎管。
 *
 * 错误处理：主进程里没人接的异常会触发一键接管（K 路稳定性模块），所以这里
 * 识别回调、麦克风回调、定时器回调里的错误全部就地接住，只发 internalError 事件；
 * stop() 永远不抛错；start() 失败时先收拾干净再抛给调用方（startVoiceForApp 接住并告警）。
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
  /**
   * 这句话落在“不解析口令”的时间里（素材播放和回声保护期），讲解口令没有提交。
   * 每句话最多发两次：第一次被判为忽略时一次，最终结果出来时再一次（带完整文字，final 为 true）。
   */
  | { type: 'ignored'; sentenceId: string; text: string; final: boolean; reason: 'mediaPlaying' }
  /** 回调里抛出的错误：已经接住，不会变成没人接的异常 */
  | { type: 'internalError'; where: string; message: string }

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
  /**
   * 返回 true 的这段时间里不提交讲解口令（素材播放时麦克风会把素材的声音收回来）。
   * 一句话只要有任何一段中间结果或最终结果落在这段时间里，整句都不提交。
   * 停止口令照常生效（宁可误接管，也不能漏掉运营真喊的停）。
   * 回调抛错按 false 处理，并发 internalError。不传就和原来一样。
   */
  shouldIgnoreCommands?: () => boolean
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
  const emit = (e: VoiceEvent): void => {
    try {
      options.onEvent?.(e)
    } catch {
      // 日志回调出错不能影响识别
    }
  }
  const errText = (err: unknown): string => (err instanceof Error ? err.message : String(err))
  /** 同步回调外面包一层：出错只记事件，不往外抛 */
  const guard =
    <A extends unknown[]>(where: string, fn: (...args: A) => void) =>
    (...args: A): void => {
      try {
        fn(...args)
      } catch (err) {
        emit({ type: 'internalError', where, message: errText(err) })
      }
    }
  /** 引擎调用也包一层：告警本身出错不能再引发异常 */
  const safeEngine = (where: string, fn: () => void): void => guard(where, fn)()

  let running = false
  let device = options.device
  let unsubs: Array<() => void> = []
  let offlineTimer: unknown = null
  let offlineAlerted = false
  /** 这次运行里有没有报过 asrError；连上或停止时按码清掉 */
  let asrAlertRaised = false
  const raiseAsrAlert = (message: string): void => {
    asrAlertRaised = true
    safeEngine('raiseAlert', () => engine.raiseAlert({ code: 'asrError', feature: 'F2', message }))
  }
  const clearAsrAlert = (): void => {
    if (!asrAlertRaised) return
    asrAlertRaised = false
    safeEngine('clearAlert', () => engine.clearAlert('asrError'))
  }

  const stream = createCommandStream({
    getTemplate: () => getConfig().voice,
    minConfidence: options.minConfidence,
    stableInterims: options.stableInterims,
    onMismatch: (fired, final, result) => emit({ type: 'mismatch', fired, final, text: result.text })
  })
  const monitor = mic ? createMicMonitor({ engine, timers, ...options.micMonitor }) : null

  /** 落在忽略时间里的句子。只留最近的一些，句子编号不会回头 */
  const ignoredSentences = new Set<string>()
  const IGNORED_KEEP = 200
  const shouldIgnoreNow = (): boolean => {
    if (!options.shouldIgnoreCommands) return false
    try {
      return options.shouldIgnoreCommands() === true
    } catch (err) {
      emit({ type: 'internalError', where: 'shouldIgnoreCommands', message: errText(err) })
      return false
    }
  }
  /** 处理一条识别结果：返回这句话要不要按忽略处理 */
  const markIgnored = (result: AsrResult): boolean => {
    const id = result.sentenceId
    const already = ignoredSentences.has(id)
    if (!already && shouldIgnoreNow()) {
      ignoredSentences.add(id)
      if (ignoredSentences.size > IGNORED_KEEP) {
        const oldest = ignoredSentences.values().next().value
        if (oldest !== undefined) ignoredSentences.delete(oldest)
      }
      emit({ type: 'ignored', sentenceId: id, text: result.text, final: result.isFinal, reason: 'mediaPlaying' })
      return true
    }
    if (already && result.isFinal) emit({ type: 'ignored', sentenceId: id, text: result.text, final: true, reason: 'mediaPlaying' })
    return already
  }

  const currentF2Level = (): AutomationLevel | 'off' => engine.getState().levels.F2 ?? getConfig().levels.F2

  const handleCommand = (fired: FiredCommand): void => {
    const cmd = fired.command
    if (cmd.type === 'stop') {
      // 接管最要紧：哪怕后面的事件回调出错，接管也已经先发出去了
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
      clearAsrAlert()
    } else if ((state === 'reconnecting' || state === 'connecting') && !offlineTimer && !offlineAlerted) {
      offlineTimer = timers.setTimeout(
        guard('offlineTimer', () => {
          offlineTimer = null
          if (!running) return
          offlineAlerted = true
          raiseAsrAlert(`语音识别断线 ${Math.round(asrOfflineAlertMs / 1000)} 秒还没连上，口令暂时听不到，正在重连`)
        }),
        asrOfflineAlertMs
      )
    }
  }

  const onAsrError = (error: AsrError): void => {
    emit({ type: 'asrError', error })
    if (error.fatal) raiseAsrAlert(`语音识别停了：${error.message}（${error.code}），请检查密钥和账户余额`)
  }

  /** 麦克风打不开不抛错：告警（micSilent 码，恢复有信号时由电平监测清掉），识别照常连着 */
  const startMic = async (): Promise<void> => {
    if (!mic || !provider.needsAudio) return
    monitor?.start()
    try {
      await mic.start(device)
    } catch (err) {
      onMicError(`打开麦克风失败：${errText(err)}`)
    }
  }
  const onMicError = (message: string): void => {
    emit({ type: 'micError', message })
    safeEngine('raiseAlert', () => engine.raiseAlert({ code: 'micSilent', feature: 'F2', message }))
  }
  const cleanup = async (): Promise<void> => {
    clearOfflineTimer()
    offlineAlerted = false
    unsubs.forEach((u) => u())
    unsubs = []
    // 每一步单独接住：前一步出错也要把后面的停掉
    try {
      await mic?.stop()
    } catch (err) {
      emit({ type: 'internalError', where: 'mic.stop', message: errText(err) })
    }
    guard('monitor.stop', () => monitor?.stop())()
    try {
      await provider.stop()
    } catch (err) {
      emit({ type: 'internalError', where: 'provider.stop', message: errText(err) })
    }
    clearAsrAlert()
  }

  return {
    async start() {
      if (running) return
      running = true
      stream.reset()
      if (mic && provider.needsAudio) {
        unsubs.push(
          mic.onFrame(
            guard('micFrame', (pcm: Int16Array) => {
              if (!running) return
              provider.sendAudio(pcm)
              monitor?.frame(pcm)
            })
          ),
          mic.onError(guard('micError', onMicError))
        )
      }
      try {
        await provider.start({
          onResult: guard('onResult', (result) => {
            if (!running) return
            emit({ type: 'result', result })
            const ignored = markIgnored(result)
            // 忽略的句子：讲解口令丢掉，停止口令照常接管
            const fired = stream.push(result, { onlyStop: ignored })
            if (fired) handleCommand(fired)
          }),
          onError: guard('onError', onAsrError),
          onState: guard('onState', onAsrState)
        })
      } catch (err) {
        running = false
        await cleanup()
        throw err
      }
      await startMic()
    },
    async stop() {
      if (!running) return
      running = false
      await cleanup()
    },
    async setDevice(next) {
      device = next
      if (running && mic && provider.needsAudio) {
        try {
          await mic.stop()
        } catch (err) {
          emit({ type: 'internalError', where: 'mic.stop', message: errText(err) })
        }
        await startMic()
      }
    },
    async listDevices() {
      if (!mic) return []
      try {
        return await mic.listDevices()
      } catch (err) {
        emit({ type: 'internalError', where: 'listDevices', message: errText(err) })
        return []
      }
    },
    isRunning: () => running
  }
}
