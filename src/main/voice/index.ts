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
import type { Engine, LogStore } from '@shared/engine'
import type { AutomationLevel, EngineState, SessionConfig, VoiceCommand } from '@shared/types'
import { realTimers, type AsrError, type AsrState, type StreamingAsr, type Timers } from './asr/types'
import type { MicChoice, MicDevice, MicSource, MicStatusReport } from './channels'
import { DEFAULT_MIC_ALERT_KEY } from './devices'
import { createMicMonitor, type MicMonitorOptions } from './mic'
import { analyzeFrame } from './mic'
import { createMicWatchdog, type MicDiagnostics, type MicProblem, type MicWatchdogConfig, type MicWatchState } from './micWatchdog'
import { createAudioBuffer, DEFAULT_IDLE, type IdleOptions } from './idle'
import { createCommandStream, DEDUPE_MS, type AsrResult, type FiredCommand, type SentenceVerdict } from './stream'
import { BLOCK_REASON_TEXT, normalizeText, type BlockedMention, type ParsedVoiceCommand } from './parse'
import { CN_NUMBER_CHARS, parseCnNumber } from './cnNumber'
import { createIntentJudge, type IntentJudge } from './intentJudge'
import { clipContext } from './mentions'
import { createMidSentenceReview, findWithdraw, modelCommand, ruleText, ruleView, type JudgeAnswer, type JudgeAsk, type JudgeJob, type Note } from './midSentence'
import { formatLocalTime } from '../comments/csv'
import { voiceEventToLog } from './log'
import type { FetchLike, ModelApi } from '../comments/model'

export { parseVoiceCommand, normalizeText } from './parse'
export { createCommandStream } from './stream'
export { voiceEventToLog } from './log'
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
  /** 麦克风看门狗的状态变了（RD-0036）：发现采集失效、正在重新接、设备没声音、接不上、好了 */
  | { type: 'micWatch'; state: MicWatchState; problem?: MicProblem; reconnects: number }
  /**
   * 这句话落在“不解析口令”的时间里（素材播放和回声保护期），讲解口令没有提交。
   * 每句话最多发两次：第一次被判为忽略时一次，最终结果出来时再一次（带完整文字，final 为 true）。
   */
  | { type: 'ignored'; sentenceId: string; text: string; final: boolean; reason: 'mediaPlaying' }
  /** 这句话提到了号码，但因为上下文没算讲解口令（感谢下单、复述观众的问题……），见 parse.ts 第 8 条 */
  | { type: 'blocked'; sentenceId: string; text: string; mentions: Array<BlockedMention & { reasonText: string; /** 说出来以后过了很久这句才说完的，写上是什么时候说的 */ spokenAt?: number }> }
  /**
   * 口令复核模型复核了一句话（见 intentJudge.ts）。decidedBy：model 按模型，rule 按规则（模型出错、超时），
   * dropped 没提交（被后一句取代，或者等模型时暂停了）。不含密钥
   */
  | {
      type: 'judged'
      sentenceId: string
      text: string
      candidates: number[]
      rule: { explain: boolean; cartIndex?: number; reason?: string }
      model?: { explain: boolean; cartIndex?: number; why: string }
      error?: string
      ms: number
      /** 主播说出这个号码的时间 */
      spokenAt?: number
      decidedBy: 'model' | 'rule' | 'dropped'
      /** decidedBy 为 dropped 时写明具体丢弃原因（不带主播原话） */
      dropReason?: string
    }
  /** 回调里抛出的错误：已经接住，不会变成没人接的异常 */
  | { type: 'internalError'; where: string; message: string }
  /**
   * 断开 / 重新连上识别。断开的原因：notLive 没开播（或下播了），paused 暂停太久，silent 太久没声音，fatal 欠费或密钥无效；
   * 连上的原因：live 开播了，resume 运营点了恢复（或条件解除），sound 有人说话
   */
  | { type: 'idle'; idle: boolean; reason: 'notLive' | 'paused' | 'silent' | 'fatal' | 'live' | 'resume' | 'sound' }
  /** 语音状态变了（给控制台显示），见 VoiceStatus */
  | { type: 'status'; status: VoiceStatus }

/**
 * 语音识别现在的状态，给控制台显示（本地类型；想放进 shared 的 EngineState 由集成会话定）。
 * 没开播、暂停、没声音时断开是正常省钱，不是出错，控制台不要显示成红色。
 */
export type VoiceStatusCode =
  /** 没开播（或已下播）：不连识别、不计费；麦克风电平照常 */
  | 'notLive'
  /** 已暂停超过 3 分钟：断开，点恢复后连上 */
  | 'paused'
  /** 5 分钟没声音：断开，有人说话马上连上 */
  | 'silent'
  | 'connecting'
  | 'listening'
  | 'reconnecting'
  /** 欠费 / 密钥无效：停了，充值或换密钥后点恢复或重开软件 */
  | 'fatal'
  /** 回放识别（联调用），不连服务 */
  | 'replay'
  /** 没在运行 */
  | 'stopped'

export interface VoiceStatus {
  code: VoiceStatusCode
  /** 给运营看的一句话 */
  text: string
  /** 是不是出错（只有 fatal 和长时间重连算） */
  error: boolean
}

export const VOICE_STATUS_TEXT: Record<VoiceStatusCode, string> = {
  notLive: '没开播，语音识别没连接（开播后自动连上，不计费）',
  paused: '已暂停超过 3 分钟，语音识别已断开（点恢复后连上）',
  silent: '5 分钟没听到声音，语音识别已断开（有人说话马上连上）',
  connecting: '正在连接语音识别',
  listening: '语音识别已连接，正在听',
  reconnecting: '语音识别断线，正在重连',
  fatal: '语音识别已停止，请查看告警并检查模型和语音服务设置',
  replay: '回放识别（联调用），不连语音服务',
  stopped: '语音没在运行'
}

export interface IntentJudgeOptions {
  enabled: () => boolean
  getModelApi: () => ModelApi | undefined
  fetch?: FetchLike
  /** 等模型最多多久，默认 1500 毫秒；超时按规则走 */
  timeoutMs?: number
  /** 之前几句的范围：默认 30 秒内、最多 5 句 */
  contextMs?: number
  contextMax?: number
}

export interface FinalSentence {
  at: number
  text: string
  sentenceId: string
  duringMedia: boolean
  /** 这句话和讲解口令的关系，给话术记录的备注用：触发了哪个号、拿不准、提到了但为什么没触发。没提到号码时没有 */
  note?: string
}

export interface VoiceOptions {
  engine: Engine
  getConfig: () => SessionConfig
  provider: StreamingAsr
  asrModel?: string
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
  /** 麦克风看门狗的阈值（见 micWatchdog.ts），测试用 */
  micWatch?: Partial<MicWatchdogConfig>
  onEvent?: (event: VoiceEvent) => void
  /**
   * 返回 true 的这段时间里不提交讲解口令（素材播放时麦克风会把素材的声音收回来）。
   * 一句话只要有任何一段中间结果或最终结果落在这段时间里，整句都不提交。
   * 停止口令照常生效（宁可误接管，也不能漏掉运营真喊的停）。
   * 回调抛错按 false 处理，并发 internalError。不传就和原来一样。
   */
  shouldIgnoreCommands?: () => boolean
  /**
   * 每句话的最终结果（话术记录用）。中间结果不给；同一句只给一次。
   * duringMedia：这句话有任何一段落在 shouldIgnoreCommands 为 true 的时间里（素材播放中）。
   * 回调抛错只记 internalError，不影响口令。
   */
  onFinalSentence?: (sentence: FinalSentence) => void
  /**
   * 在不在直播（engine.getState().liveStartedAt !== undefined）。没开播时不连识别、不上传音频，开播马上连，下播断开。
   * 不传按一直在直播（和原来一样）。只对要麦克风的识别（真实识别）生效，回放识别不管。
   */
  isLive?: () => boolean
  /**
   * 口令复核模型（2026-12-14 用户定）：主播的话里有“N 号链接”这类候选号码时，问模型是不是真要讲。
   * 主播一口气说很久不断句时，不等这句说完就问（见 midSentence.ts）。
   * 不传就完全是原来的行为。开关关着、接口没填全、没在直播、已暂停时不问，按规则走。
   */
  intentJudge?: IntentJudgeOptions
  /** 口令复核未提交 / 规则拦截等关键线索写入脱敏操作日志（可选，供排查追溯） */
  logStore?: Pick<LogStore, 'append'>
  /** 空闲断开的阈值，见 idle.ts；只对要麦克风的识别（真实识别）生效 */
  idle?: Partial<IdleOptions>
}

export interface Voice {
  start(): Promise<void>
  stop(): Promise<void>
  setAsrModel(model: string): void
  /** 换麦克风；正在运行就立刻切过去 */
  setDevice(device: MicChoice | undefined): Promise<void>
  listDevices(): Promise<MicDevice[]>
  isRunning(): boolean
  /** 现在的语音状态（给控制台显示） */
  getStatus(): VoiceStatus
  /**
   * 麦克风排查线索（RD-0036，给反馈里“软件和运行状态”用）：设备名、track 状态、AudioContext 状态、
   * 最后一次收到帧 / 有信号的时间、重新接了几次、最近的问题。没有麦克风（回放）时为 null
   */
  getMicDiagnostics(): MicDiagnostics | null
}

export function createVoice(options: VoiceOptions): Voice {
  const { engine, getConfig, provider, mic } = options
  const timers = options.timers ?? realTimers
  const asrOfflineAlertMs = options.asrOfflineAlertMs ?? 10_000
  const emit = (e: VoiceEvent): void => {
    if (options.logStore) {
      try {
        const entry = voiceEventToLog(e, timers.now())
        if (entry) options.logStore.append(entry)
      } catch {
        // 日志写入失败不能影响识别和口令
      }
    }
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
  const idleCfg: IdleOptions = { ...DEFAULT_IDLE, ...options.idle }
  const useIdle = Boolean(mic && provider.needsAudio)
  let asrModel = options.asrModel
  let activeModel: string | undefined
  /** 识别连着（或正在连）；空闲断开时为 false */
  let asrActive = false
  /** 识别能收音频了 */
  let asrOpen = false
  /** 欠费、密钥无效：不再自动重连，等“恢复”或重开软件 */
  let fatalStopped = false
  /** 正在连 / 正在断，别同时来第二次 */
  let switching: Promise<void> | null = null
  let idleTimer: unknown = null
  let lastLoudAt = 0
  let loudRunStart: number | null = null
  let pausedSince: number | null = null
  let lastMode: string | undefined
  /** 没连上时的音频缓冲：断开时留最近 prerollMs，连接中最多 connectBufferMs */
  const pending = createAudioBuffer()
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

  /** 每句话和讲解口令的关系（给话术记录写备注）；最终结果报出去时取走。一句话很长时可能有好几条 */
  const commandNotes = new Map<string, Note[]>()
  const setNote = (sentenceId: string, text: string, at?: number, numbers?: number[]): void => {
    const notes = commandNotes.get(sentenceId) ?? []
    if (!notes.some((n) => n.text === text)) notes.push({ text, at, ...(numbers ? { numbers } : {}) })
    commandNotes.set(sentenceId, notes)
    if (commandNotes.size > 200) {
      const oldest = commandNotes.keys().next().value
      if (oldest !== undefined) commandNotes.delete(oldest)
    }
  }

  const handleCommand = (fired: FiredCommand): void => {
    const cmd = fired.command
    if (cmd.type === 'stop') {
      cancelJudge('已接管')
      dropTalking()
      // 接管最要紧：哪怕后面的事件回调出错，接管也已经先发出去了
      engine.takeover('voice')
      emit({ type: 'command', fired, submitted: true })
      return
    }
    const cartIndex = cmd.cartIndex
    if (cartIndex === undefined) return
    let level = currentF2Level()
    if (level === 'off') {
      setNote(fired.sentenceId, `提到 ${cartIndex} 号链接，讲解功能关着`)
      emit({ type: 'command', fired, submitted: false, detail: 'F2 已关闭' })
      return
    }
    // 没有动作词、只是提到正在讲解的这个号（“8 号链接是纯棉的”）：不用再切
    if (cmd.loose && !cmd.modelConfirmed) {
      let current: number | undefined
      try {
        current = engine.getState().currentExplain?.cartIndex
      } catch {
        current = undefined
      }
      if (current === cartIndex) {
        // 持续讲解开着却断了：不点“讲解”，只把续弹接上。像在回应观众、拿不准的不算
        const joined = !cmd.uncertain && engine.keepMentioned?.(cartIndex) === true
        const tail = joined ? '，已接上持续讲解' : ''
        setNote(fired.sentenceId, `提到 ${cartIndex} 号链接，没触发讲解（${BLOCK_REASON_TEXT.current}${tail}）`)
        emit({ type: 'command', fired, submitted: false, detail: `${BLOCK_REASON_TEXT.current}${tail}` })
        return
      }
    }
    // 只有“像在回应观众、拿不准”（parse / stream 标的 uncertain）才不自动执行：
    // 自动档改成确认；打开了“听到口令直接讲解”时改成提示（引擎的直接讲解只看档位，确认档会被直接执行）。
    // 没有动作词的普通宽松命中、把握分在门槛以上的普通命中，照常按档位走。模型确认过的也不降档
    const why = !cmd.modelConfirmed && cmd.uncertain ? BLOCK_REASON_TEXT[cmd.uncertain] : undefined
    if (why) {
      if (level === 'auto') level = 'confirm'
      let direct = false
      try {
        direct = getConfig().voiceDirectExplain?.enabled === true
      } catch {
        direct = false
      }
      if (level === 'confirm' && direct) level = 'hint'
    }
    const product = getConfig().products.find((p) => p.cartIndex === cartIndex)
    const name = product?.shortName ?? product?.title
    const summary = name ? `该切到 ${cartIndex} 号了（${name}）` : `该切到 ${cartIndex} 号了`
    // reason 里多带 confidence、uncertain：@shared 的 TriggerReason 还没有这两个字段，引擎以后可以据此判断（见汇报）
    const reason = {
      type: 'voice' as const,
      text: cmd.text,
      verb: cmd.verb,
      cartIndex,
      confidence: cmd.confidence,
      ...(fired.spokenAt !== undefined ? { spokenAt: fired.spokenAt } : {}),
      ...(why ? { uncertain: why } : {}),
      ...(cmd.modelConfirmed ? { judgedBy: 'model' as const } : {})
    }
    const record = engine.submit({
      kind: 'explain',
      feature: 'F2',
      level,
      cartIndex,
      // 配置里查不到也照样提交，由引擎 / 执行器按序号处理
      productId: product?.id,
      summary: why ? `${summary}？（拿不准：${why}，请确认）` : summary,
      reason
    })
    if (record?.status === 'blocked' && engineMode() === 'paused') {
      stream.clearDedupe(cartIndex)
    } else {
      stream.markSubmitted(cartIndex, fired.at)
    }
    // 主播最后说的是这个号：前面说的还在倒数就收回来，不然倒数完又切走了。
    // 等确认的卡片，只有明确说要讲（带动作词、模型确认过）才收：可能只是顺口拿这个号来对比，前一张不能没了
    if (!why && (record?.status !== 'blocked' || verifiedCurrentExplain() === cartIndex)) takeBack((n) => n !== cartIndex, `改口为 ${cartIndex} 号`, !cmd.loose)
    const took = fired.spokenAt === undefined ? 0 : timers.now() - fired.spokenAt
    setNote(
      fired.sentenceId,
      record?.status === 'blocked'
        ? `命中 ${cartIndex} 号，执行被拦截${record.detail ? `（${record.detail}）` : ''}`
        : why ? `触发讲解 ${cartIndex} 号链接，拿不准（${why}），不自动执行` : `触发讲解 ${cartIndex} 号链接${cmd.modelConfirmed ? '（模型确认）' : ''}${took >= 100 ? `，说出号码后 ${(took / 1000).toFixed(1)} 秒` : ''}`,
      fired.spokenAt
    )
    emit({ type: 'command', fired, submitted: true, ...(why ? { detail: `拿不准：${why}` } : {}) })
  }

  const clearOfflineTimer = (): void => {
    if (offlineTimer) timers.clearTimeout(offlineTimer)
    offlineTimer = null
  }

  const onAsrState = (state: AsrState): void => {
    if (state === 'closed' || state === 'reconnecting') {
      cancelJudge('识别已断开')
      dropTalking()
    }
    emit({ type: 'asrState', state })
    lastAsrState = state
    if (!running || !asrActive) {
      updateStatus()
      return
    }
    asrOpen = state === 'open'
    if (state === 'open') {
      // 连上了：把连接期间攒下的音频补发
      for (const pcm of pending.drain()) provider.sendAudio(pcm)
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
    if (!error.fatal) return
    cancelJudge('识别已停止')
    dropTalking()
    // 欠费、密钥无效：识别那边已经停了不再重试；这边也不再因为有声音去重连，只等运营点“恢复”或重开软件
    fatalStopped = true
    asrActive = false
    asrOpen = false
    clearOfflineTimer()
    emit({ type: 'idle', idle: true, reason: 'fatal' })
    if (/ModelNotFound|InvalidParameter|NoPermission|AccessDenied/i.test(error.code)) {
      raiseAsrAlert(`语音识别停了（${error.code}），请检查模型权限和参数，或到“AI 模型”切换语音识别模型`)
    } else {
      raiseAsrAlert(`语音识别停了：账户欠费 / 密钥无效（${error.code}），充值或换密钥后重开软件（或点恢复）`)
    }
    updateStatus()
  }

  /** 断开的原因（asrActive 为 false 时有意义） */
  let idleReason: 'notLive' | 'paused' | 'silent' | null = null
  let lastAsrState: AsrState = 'idle'
  let lastStatusCode: VoiceStatusCode | null = null
  const computeStatus = (): VoiceStatusCode => {
    if (!running) return 'stopped'
    if (!useIdle) return provider.needsAudio ? (lastAsrState === 'open' ? 'listening' : lastAsrState === 'reconnecting' ? 'reconnecting' : 'connecting') : 'replay'
    if (fatalStopped) return 'fatal'
    if (!asrActive) return idleReason ?? 'connecting'
    if (asrOpen) return 'listening'
    return lastAsrState === 'reconnecting' ? 'reconnecting' : 'connecting'
  }
  const statusOf = (code: VoiceStatusCode): VoiceStatus => ({ code, text: VOICE_STATUS_TEXT[code], error: code === 'fatal' || (code === 'reconnecting' && offlineAlerted) })
  const updateStatus = (): void => {
    const code = computeStatus()
    if (code === lastStatusCode) return
    lastStatusCode = code
    emit({ type: 'status', status: statusOf(code) })
  }

  /** 在异步复核前去掉重复终句，避免同一识别结果再次发起复核。 */
  const finalReceived = new Set<string>()
  /** 说完已经是很久以后了的，备注前面写上那个号码是几点几分几秒说的（recap/transcriptFile.ts 认这个写法） */
  const LONG_AGO_MS = 3000
  /** 最终结果出来后：被挡掉的号码发事件，并拼出话术记录的备注 */
  /** judgeNotes：这句话复核过时，复核的说明（复核过的号就不再写规则的“提到了但没触发”） */
  const finalNote = (result: AsrResult, judgeNotes: Note[] = []): string | undefined => {
    const notes: Note[] = commandNotes.get(result.sentenceId) ?? []
    commandNotes.delete(result.sentenceId)
    const verdict = stream.verdictOf(result.sentenceId)
    if (verdict?.deduped !== undefined) notes.push({ text: `命中 ${verdict.deduped} 号，短时间重复口令已去重` })
    const mentions = (verdict?.skipped ?? []).map(({ spokenAt, ...b }) => ({ ...b, reasonText: BLOCK_REASON_TEXT[b.reason], ...(result.at - spokenAt >= LONG_AGO_MS ? { spokenAt } : {}) }))
    if (mentions.length > 0) {
      emit({ type: 'blocked', sentenceId: result.sentenceId, text: result.text, mentions })
      const seen = new Set<number>([...notes, ...judgeNotes].flatMap((n) => n.numbers ?? []))
      for (const m of mentions) {
        if (seen.has(m.cartIndex)) continue
        seen.add(m.cartIndex)
        notes.push({ text: `提到 ${m.cartIndex} 号链接，没触发讲解（${m.reasonText}）`, at: m.spokenAt })
      }
    }
    notes.push(...judgeNotes)
    return notes.length > 0 ? notes.map((n) => `${n.at !== undefined && result.at - n.at >= LONG_AGO_MS ? `${formatLocalTime(n.at).slice(11)} ` : ''}${n.text}`).join('；') : undefined
  }

  // ───────── 口令复核模型 ─────────
  const judgeCfg = options.intentJudge
  const judge: IntentJudge | null = judgeCfg
    ? createIntentJudge({ getModelApi: judgeCfg.getModelApi, fetch: judgeCfg.fetch, timeoutMs: judgeCfg.timeoutMs, timers })
    : null
  const contextMs = judgeCfg?.contextMs ?? 30_000
  const contextMax = judgeCfg?.contextMax ?? 5
  /** 正在跑的复核：后一句真正撤回或改换到别的新品时才中止它 */
  let judging: JudgeJob | null = null
  const cancelJudge = (why: string): void => {
    judging?.ctrl.abort(why)
    judging = null
  }
  const verifiedCurrentExplain = (): number | undefined => {
    try {
      const cur = engine.getState().currentExplain
      return cur !== undefined && cur.unverifiedSince === undefined ? cur.cartIndex : undefined
    } catch {
      return undefined
    }
  }
  /** 页面正在讲、或者正要换过去的号：刚交给引擎、还在倒数或正在点的算数。不然改口说回原来那个号时，会以为讲的就是它 */
  const headingExplain = (): number | undefined => {
    try {
      const { pending, recent: done } = engine.getState()
      const going = [...(pending ?? []), ...(done ?? [])].filter((r) => r.kind === 'explain' && (r.status === 'countdown' || r.status === 'executing'))
      return going.sort((a, b) => b.createdAt - a.createdAt)[0]?.cartIndex ?? verifiedCurrentExplain()
    } catch {
      return verifiedCurrentExplain()
    }
  }
  /** 口令触发、还在倒数的讲解，或者还在等运营点确认的卡片，收回来。返回收的是哪一种 */
  const takeBack = (which: (cartIndex: number) => boolean, why: string, cards = true): 'countdown' | 'card' | undefined => {
    let taken: 'countdown' | 'card' | undefined
    safeEngine('takeBack', () => {
      for (const r of engine.getState().pending ?? []) {
        if (r.kind !== 'explain' || r.reason.type !== 'voice' || r.cartIndex === undefined || !which(r.cartIndex)) continue
        if (r.status !== 'countdown' && !(cards && r.status === 'pendingConfirm')) continue
        taken = r.status === 'countdown' ? 'countdown' : 'card'
        // recap/report.ts 认这两种写法：不算运营取消
        engine.cancel(r.id, `${taken === 'card' ? '主播改口，卡片收回' : '倒数时收回'}（${why}）`)
      }
    })
    return taken
  }
  const MISHEARD_KEY = 'voiceMisheard'
  let misheard = false
  const clearMisheard = (): void => {
    if (!misheard) return
    misheard = false
    safeEngine('clearAlert', () => engine.clearAlert('other', MISHEARD_KEY))
  }
  const NUMBER_TAG_RE = new RegExp(`([0-9]{1,3}|[${CN_NUMBER_CHARS}]{1,4})号`, 'g')
  const mentionedNumbersIn = (raw: string): number[] => {
    const clean = normalizeText(raw).text
    const nums: number[] = []
    for (const m of clean.matchAll(NUMBER_TAG_RE)) {
      const n = parseCnNumber(m[1] ?? '')
      if (n !== null && !nums.includes(n)) nums.push(n)
    }
    return nums
  }
  const cancelReasonForResult = (
    result: AsrResult,
    verdict: SentenceVerdict | undefined,
    fired: FiredCommand | null,
    pending: NonNullable<typeof judging>
  ): string | undefined => {
    const pendingNums = pending.candidates
    const mentioned = verdict?.mentioned
    const blocked = verdict?.blocked ?? []
    const verifiedCurrent = verifiedCurrentExplain()
    const explicitSwitch = fired?.command.type === 'explain' && !fired.command.loose && !fired.command.uncertain
    if (findWithdraw(result.text, result.isFinal) === 'yes') {
      if (explicitSwitch && fired.command.cartIndex !== undefined && !pendingNums.includes(fired.command.cartIndex)) {
        return `被后一句取代（改口为 ${fired.command.cartIndex} 号）`
      }
      const rawNums = mentionedNumbersIn(result.text)
      if (
        (mentioned === undefined && rawNums.length === 0) ||
        (mentioned !== undefined && pendingNums.includes(mentioned)) ||
        rawNums.some((n) => pendingNums.includes(n)) ||
        blocked.some((b) => pendingNums.includes(b.cartIndex))
      ) {
        return '被后一句取代（撤回口令）'
      }
    }
    const blockHit = blocked.find(
      (b) => pendingNums.includes(b.cartIndex) && (b.reason === 'negation' || b.reason === 'later' || b.reason === 'finished' || b.reason === 'stock')
    )
    if (blockHit) return `被后一句取代（${BLOCK_REASON_TEXT[blockHit.reason]}）`
    if (mentioned !== undefined && !pendingNums.includes(mentioned)) {
      if (blocked.some((b) => b.cartIndex === mentioned)) return undefined
      if (mentioned === verifiedCurrent && !explicitSwitch) return undefined
      return `被后一句取代（改口为 ${mentioned} 号）`
    }
    return undefined
  }
  /** 最近说完的几句（给模型当上下文） */
  const recent: Array<{ at: number; text: string }> = []

  const engineMode = (): string | undefined => {
    try {
      return engine.getState().mode
    } catch {
      return undefined
    }
  }
  const liveForJudge = (): boolean => {
    if (!options.isLive) return true
    try {
      return options.isLive() === true
    } catch {
      return false
    }
  }
  /** 现在该不该问模型 */
  const judgeActive = (): boolean => {
    if (!judge || !judgeCfg) return false
    try {
      if (judgeCfg.enabled() !== true) return false
    } catch (err) {
      emit({ type: 'internalError', where: 'intentJudge.enabled', message: errText(err) })
      return false
    }
    // 讲解关着：问了也不会切，不花这个钱
    return currentF2Level() !== 'off' && judge.configured() && liveForJudge() && engineMode() !== 'paused'
  }

  /** 问一次模型，等它答。不抛错；等的时候被取代、停了、暂停了，dropped 写原因 */
  const askModel = async (q: JudgeAsk): Promise<JudgeAnswer> => {
    let current: number | undefined
    try {
      current = engine.getState().currentExplain?.cartIndex
    } catch {
      current = undefined
    }
    const { cartIndex, candidates, rule } = q
    const sameTarget = cartIndex !== undefined && (judging?.cartIndex === cartIndex || judging?.candidates.includes(cartIndex) === true)
    /** 同号接着说：时间接着第一句算 */
    const goingOn = sameTarget && judging ? judging.firstAt : undefined
    const firstAt = goingOn ?? timers.now()
    cancelJudge(sameTarget ? `被后一句取代（同号新口令 ${cartIndex} 号）` : `被后一句取代（改口为 ${candidates.join('、')} 号）`)
    const ctrl = new AbortController()
    const mine: JudgeJob = { ctrl, sentenceId: q.sentenceId, cartIndex, candidates: [...candidates], firstAt, current }
    judging = mine
    const since = q.at - contextMs
    const context = recent.filter((r) => r.at >= since).slice(-contextMax).map((r) => clipContext(r.text))
    const outcome = await judge!.judge({ text: q.text, context, candidates, ...(current !== undefined ? { current } : {}), rule, ...(q.partial ? { partial: true } : {}) }, ctrl.signal, goingOn)
    const replaced = judging !== mine || ctrl.signal.aborted
    if (!replaced) judging = null
    // 被后一句取代，或者等模型时停了、暂停了：都不提交
    const dropped =
      typeof ctrl.signal.reason === 'string' && ctrl.signal.reason
        ? ctrl.signal.reason
        : replaced
          ? '被后一句取代'
          : !running || !asrActive
            ? '等模型时识别已停止'
            : !liveForJudge()
              ? '等模型时已下播'
              : engineMode() === 'paused'
                ? '等模型时已暂停'
                : timers.now() - firstAt >= DEDUPE_MS
                  ? '等模型时口令已过期'
                  : undefined
    return { job: mine, outcome, ...(dropped ? { dropped } : {}) }
  }

  /** 话没说完就问（主播一口气说很久不断句时），见 midSentence.ts */
  const mid = createMidSentenceReview({
    timers,
    guard: (where, fn) => guard(where, fn),
    stream,
    active: () => running && asrActive && judgeActive(),
    busy: () => judging !== null,
    ask: askModel,
    hold: (job) => {
      judging = job
    },
    free: (job) => {
      if (judging === job) judging = null
    },
    currentExplain: headingExplain,
    fire: handleCommand,
    takeBack: (cartIndex, why) => takeBack((n) => n === cartIndex, why),
    keepMentioned: (cartIndex) => engine.keepMentioned?.(cartIndex) === true,
    onMisheard: (cartIndex, now) => {
      // 页面已经不是它了：运营换过了，不用再提
      if (headingExplain() !== cartIndex) return
      misheard = true
      safeEngine('raiseAlert', () =>
        engine.raiseAlert({ code: 'other', feature: 'F2', key: MISHEARD_KEY, message: `刚才听成 ${cartIndex} 号切过去了，这句话说完识别成${now !== undefined ? ` ${now} 号` : '没有这个号'}。请看一眼页面讲的对不对` })
      )
    },
    onJudged: (info) => emit({ type: 'judged', ...info }),
    onError: (err) => emit({ type: 'internalError', where: 'intentJudge', message: errText(err) })
  })
  /** 正在说的这句不跟了：已经攒下的备注留给话术记录 */
  const dropTalking = (): void => {
    const id = mid.sentenceId()
    const notes = mid.drop()
    if (id !== undefined) for (const n of notes) setNote(id, n.text, n.at, n.numbers)
  }

  /** 复核一句说完的话；返回给话术记录的说明。不抛错 */
  const runJudge = async (result: AsrResult, candidates: number[], ruleFired: FiredCommand | undefined): Promise<Note[]> => {
    const verdict = stream.verdictOf(result.sentenceId)
    const ruleCmd = ruleFired?.command
    const rule = ruleView(ruleCmd, verdict)
    const text = verdict?.text ?? result.text
    const { outcome, job, dropped } = await askModel({ sentenceId: result.sentenceId, text, at: result.at, candidates, rule, partial: false, ...(ruleCmd && !ruleCmd.uncertain ? { cartIndex: ruleCmd.cartIndex } : {}) })
    const base = { type: 'judged' as const, sentenceId: result.sentenceId, text, candidates, rule, ms: outcome.ms, ...(verdict?.focus ? { spokenAt: verdict.focus.spokenAt } : {}) }
    const note = (words: string): Note[] => [{ text: words, numbers: candidates, at: verdict?.focus?.spokenAt }]
    if (dropped) {
      emit({ ...base, ...(outcome.ok ? { model: { explain: outcome.explain, cartIndex: outcome.cartIndex, why: outcome.why } } : { error: outcome.error }), decidedBy: 'dropped', dropReason: dropped })
      return note(`模型复核：${ruleCmd?.cartIndex ?? candidates.at(-1)} 号没提交（${dropped}）`)
    }
    if (!outcome.ok) {
      emit({ ...base, error: outcome.error, decidedBy: 'rule' })
      if (ruleFired) handleCommand(ruleFired)
      const cause = outcome.kind === 'timeout' ? '超时' : '失败'
      return note(`模型复核没成（${cause}，共等 ${timers.now() - job.firstAt} 毫秒），按规则走；${ruleText(rule)}`)
    }
    emit({ ...base, model: { explain: outcome.explain, cartIndex: outcome.cartIndex, why: outcome.why }, decidedBy: 'model' })
    const modelText = outcome.explain ? `模型：要讲 ${outcome.cartIndex} 号（${outcome.why}）` : `模型：不讲（${outcome.why}）`
    if (outcome.explain && outcome.cartIndex !== undefined) {
      const spokenAt = verdict?.mentions.filter((m) => m.cartIndex === outcome.cartIndex).at(-1)?.spokenAt
      handleCommand({ command: modelCommand(text, outcome.cartIndex, ruleCmd), sentenceId: result.sentenceId, early: false, at: result.at, ...(spokenAt !== undefined ? { spokenAt } : {}) })
    }
    // 模型说不讲 = 不用切过去。说的就是正在讲解的这个号时本来就不用切，断了的续弹照样接上（引擎核对；运营点过停止的不接）
    const joined = !outcome.explain && !!ruleCmd && !ruleCmd.uncertain && ruleCmd.cartIndex !== undefined && engine.keepMentioned?.(ruleCmd.cartIndex) === true
    return note(`${modelText}，${ruleText(rule)}，按模型（${outcome.ms} 毫秒）${joined ? `；${BLOCK_REASON_TEXT.current}，已接上持续讲解` : ''}`)
  }

  /** 话术记录按说话顺序报：前面还有句子在等模型时，后面的排队 */
  let finalChain: Promise<void> = Promise.resolve()
  let finalWaiting = 0

  const onFinal = (result: AsrResult, duringMedia: boolean, review: boolean, fired: FiredCommand | null): void => {
    const verdict = stream.verdictOf(result.sentenceId)
    const candidates = verdict?.candidates ?? []
    const failed = (err: unknown): undefined => {
      emit({ type: 'internalError', where: 'intentJudge', message: errText(err) })
      return undefined
    }
    // 说到一半就问过的，接着那边的进度走；没问过的按一整句判断
    let judged: Promise<Note[] | undefined> | undefined = mid.finish(result, fired ?? undefined)?.catch(failed)
    if (judged) {
      // 已经在处理
    } else if (review && candidates.length > 0 && verdict?.fired?.type !== 'stop') {
      const verifiedCurrent = verifiedCurrentExplain()
      const explicitSwitch = fired?.command.type === 'explain' && !fired.command.loose && !fired.command.uncertain
      if (judging && verifiedCurrent !== undefined && candidates.every((n) => n === verifiedCurrent) && !explicitSwitch && judging.candidates.some((n) => n !== verifiedCurrent)) {
        // 正在复核新品切品时，对已在讲商品的顺口提及或提问不能覆盖新品复核。
        setNote(result.sentenceId, `${verifiedCurrent} 号正在讲解中，保留 ${judging.cartIndex ?? judging.candidates.join('、')} 号复核`)
      } else if (judging?.cartIndex !== undefined && candidates.includes(judging.cartIndex) && (!fired || fired.command.uncertain || fired.command.cartIndex !== judging.cartIndex)) {
        // 已有同号强口令在复核时，后续提问/感谢等弱句不能覆盖它（避免丢失超时按规则兜底）。
        setNote(result.sentenceId, `${judging.cartIndex} 号正在复核，保留原口令`)
      } else {
        judged = runJudge(result, candidates, fired ?? undefined).catch(failed)
      }
    } else if (!duringMedia) {
      if (judging) {
        if (fired?.command.type === 'explain') cancelJudge(`被后一句取代（改口为 ${fired.command.cartIndex} 号）`)
        else {
          const why = cancelReasonForResult(result, verdict, fired, judging)
          if (why) cancelJudge(why)
        }
      }
      if (fired?.command.type === 'explain') handleCommand(fired)
    }
    recent.push({ at: result.at, text: result.text })
    if (recent.length > 20) recent.shift()
    if (!judged && finalWaiting === 0) {
      reportFinal(result, duringMedia)
      return
    }
    finalWaiting++
    const wait = judged ?? Promise.resolve(undefined)
    finalChain = finalChain
      .then(() => wait)
      .then((notes) => reportFinal(result, duringMedia, notes))
      .catch((err: unknown) => emit({ type: 'internalError', where: 'reportFinal', message: errText(err) }))
      .finally(() => {
        finalWaiting--
      })
  }

  const reportFinal = (result: AsrResult, duringMedia: boolean, judgeNotes?: Note[]): void => {
    const note = finalNote(result, judgeNotes)
    if (!options.onFinalSentence) return
    if (result.text.trim() === '') return
    guard('onFinalSentence', () =>
      options.onFinalSentence?.({ at: result.at, text: result.text, sentenceId: result.sentenceId, duringMedia, ...(note ? { note } : {}) })
    )()
  }

  let partialId: string | undefined
  let interruptedId: string | undefined
  const asrListeners = {
    onResult: guard('onResult', (result: AsrResult) => {
      if (!running || !asrActive || finalReceived.has(result.sentenceId)) return
      if (result.isFinal) {
        finalReceived.add(result.sentenceId)
        if (finalReceived.size > 500) finalReceived.delete(finalReceived.values().next().value!)
      }
      let blockedRepeat: number | undefined
      safeEngine('backgroundReady', () => {
        blockedRepeat = engine.getState().pending?.find(r => r.confirmInBackground)?.cartIndex
        if (blockedRepeat !== undefined && engine.backgroundReady?.()) {
          stream.clearDedupe(blockedRepeat)
          blockedRepeat = undefined
        }
      })
      partialId = result.isFinal ? undefined : result.sentenceId
      if (partialId && engineMode() === 'paused') interruptedId = partialId
      // 仍在暂停时照旧交给引擎拦截并记日志；恢复后不能把暂停前的半句当成新指令。
      const interrupted = result.sentenceId === interruptedId && engineMode() !== 'paused'
      if (result.isFinal && result.sentenceId === interruptedId) interruptedId = undefined
      emit({ type: 'result', result })
      const ignored = markIgnored(result)
      // 忽略的句子：讲解口令丢掉，停止口令照常接管
      const review = !ignored && !interrupted && judgeActive()
      const fired = stream.push(result, { onlyStop: ignored || interrupted, review, current: headingExplain(), blockedRepeat })
      if (interrupted && result.isFinal && stream.verdictOf(result.sentenceId)?.mentioned) {
        setNote(result.sentenceId, '口令中途已接管，未执行')
      }
      // 新号或明确撤回一出现就中止旧复核，不能在等终句期间按旧号超时执行；
      // 但已在讲商品的回顾/否定或同号续说不能误杀正在复核的新品切品。
      if (judging && !ignored) {
        const own = judging.sentenceId === result.sentenceId
        const why = own ? mid.overturned(result) : cancelReasonForResult(result, stream.verdictOf(result.sentenceId), fired, judging)
        if (why) cancelJudge(why)
      }
      // 这句话落进了素材播放的时间，或者中途接管过：整句的讲解口令都不要了
      if ((ignored || interrupted) && mid.sentenceId() === result.sentenceId) {
        if (judging?.sentenceId === result.sentenceId) cancelJudge(ignored ? '素材开始播放' : '等模型时已暂停')
        dropTalking()
      }
      if (review && !result.isFinal) mid.push(result)
      // 停止口令随时生效；没开复核时，说稳了的讲解口令也不等这句说完
      if (fired && (!result.isFinal || fired.command.type === 'stop')) handleCommand(fired)
      if (result.isFinal) onFinal(result, ignored, review, fired)
    }),
    onError: guard('onError', (e: AsrError) => onAsrError(e)),
    onState: guard('onState', (st: AsrState) => {
      onAsrState(st)
      updateStatus()
    })
  }

  /** 引擎暂停了多久（没暂停是 0） */
  const pausedFor = (now: number): number => {
    let mode: string | undefined
    let pausedAt: number | undefined
    try {
      const st = engine.getState()
      mode = st.mode
      pausedAt = st.pausedAt
    } catch (err) {
      emit({ type: 'internalError', where: 'getState', message: errText(err) })
    }
    const resumed = lastMode === 'paused' && mode !== 'paused'
    lastMode = mode
    if (mode !== 'paused') {
      pausedSince = null
      if (resumed) onResume()
      return 0
    }
    if (pausedSince === null) pausedSince = typeof pausedAt === 'number' && pausedAt <= now ? pausedAt : now
    return now - pausedSince
  }

  /** 运营点了“恢复”：欠费 / 密钥无效之后也重试一次 */
  const onResume = (): void => {
    // 点了恢复就当作“刚有声音”：马上连上，之后照常按 5 分钟没声音断开
    lastLoudAt = timers.now()
    if (!fatalStopped) return
    fatalStopped = false
    clearAsrAlert()
  }

  let wasLive: boolean | null = null
  /** 在不在直播；开播那一刻当作“刚有声音”，马上连上 */
  const liveNow = (now: number): boolean => {
    let live = true
    if (options.isLive) {
      try {
        live = options.isLive() === true
      } catch (err) {
        // 拿不准就当没开播：宁可漏听，不白花钱
        emit({ type: 'internalError', where: 'isLive', message: errText(err) })
        live = false
      }
    }
    if (live && wasLive === false) lastLoudAt = now
    wasLive = live
    return live
  }

  const wantIdle = (now: number): 'notLive' | 'paused' | 'silent' | null => {
    if (!liveNow(now)) return 'notLive'
    if (pausedFor(now) >= idleCfg.pausedMs) return 'paused'
    if (now - lastLoudAt >= idleCfg.silentMs) return 'silent'
    return null
  }

  // 换模型时只结束旧识别任务，保留麦克风和直播状态。断开后再按最新设置决定是否连接。
  const disconnect = (reason: 'notLive' | 'paused' | 'silent' | null): void => {
    if (switching || !asrActive) return
    cancelJudge('识别会话已结束')
    dropTalking()
    if (reason === 'notLive') {
      recent.length = 0
      stream.reset()
    }
    idleReason = reason
    asrActive = false
    asrOpen = false
    clearOfflineTimer()
    offlineAlerted = false
    if (reason) emit({ type: 'idle', idle: true, reason })
    updateStatus()
    switching = (async () => {
      try {
        await provider.stop()
      } catch (err) {
        emit({ type: 'internalError', where: 'provider.stop', message: errText(err) })
      }
      // 断线类告警跟着收掉；欠费类不会走到这里
      clearAsrAlert()
    })().finally(() => {
      switching = null
      if (running) evaluate()
    })
  }

  let asrSession = 0
  const startAsr = (): Promise<void> => {
    activeModel = asrModel
    partialId = interruptedId = undefined
    const session = ++asrSession
    return provider.start({
      onResult: (r) => { if (session === asrSession) asrListeners.onResult(r) },
      onState: (s) => { if (session === asrSession) asrListeners.onState(s) },
      onError: (e) => { if (session === asrSession) asrListeners.onError(e) }
    }, activeModel)
  }

  const wake = (reason: 'live' | 'resume' | 'sound'): void => {
    if (switching || asrActive || fatalStopped || !running) return
    asrActive = true
    asrOpen = false
    emit({ type: 'idle', idle: false, reason })
    updateStatus()
    switching = (async () => {
      try {
        await startAsr()
      } catch (err) {
        asrActive = false
        idleReason = null
        raiseAsrAlert(`语音识别重新连接失败：${errText(err)}`)
        updateStatus()
        // 失败后至少等一个检查周期再试，免得每帧都连
        lastLoudAt = timers.now() - idleCfg.silentMs
      }
    })().finally(() => {
      switching = null
      if (running) evaluate()
    })
  }

  /** 看该断还是该连。每秒一次，引擎状态变了、有声音了也马上看一次 */
  const evaluate = (trigger: 'sound' | 'check' = 'check'): void => {
    if (!running || !useIdle) return
    const now = timers.now()
    const before = idleReason
    const idle = wantIdle(now)
    if (asrActive && (idle || activeModel !== asrModel)) disconnect(idle)
    else if (idle && !asrActive && !switching && idle !== idleReason) {
      // 已经断开，只是原因变了（比如下播后又暂停）：更新显示
      idleReason = idle
      updateStatus()
    } else if (!idle && !asrActive) wake(trigger === 'sound' ? 'sound' : before === 'notLive' ? 'live' : 'resume')
  }

  const scheduleIdleCheck = (): void => {
    idleTimer = timers.setTimeout(
      guard('idleTimer', () => {
        idleTimer = null
        if (!running) return
        evaluate()
        scheduleIdleCheck()
      }),
      idleCfg.checkMs
    )
  }

  // ───────── 麦克风看门狗（RD-0036）：采集失效时自己重新接 ─────────
  // 告警统一交给电平监测提和收（同一条“声音回来了”规则），控制台状态格和告警对得上
  const watchdog: ReturnType<typeof createMicWatchdog> | null =
    mic && provider.needsAudio
      ? createMicWatchdog({
          timers,
          config: options.micWatch,
          // 只在直播中、没暂停时动手；麦克风是本机的，重新接也不会去连语音识别
          canAct: () => running && liveForJudge() && engineMode() !== 'paused',
          restart: async () => {
            try {
              await mic.stop()
            } catch (err) {
              emit({ type: 'internalError', where: 'mic.stop', message: errText(err) })
            }
            await openMic(mic)
          },
          onAlert: (message, gaveUp) => {
            emit({ type: 'micError', message })
            guard('micAlert', () => monitor?.raise(message, gaveUp))()
          },
          onState: (state, problem): void => emit({ type: 'micWatch', state, ...(problem ? { problem } : {}), reconnects: watchdog?.diagnostics().reconnects ?? 0 })
        })
      : null

  const onFrame = (pcm: Int16Array): void => {
    monitor?.frame(pcm)
    watchdog?.frame(pcm)
    if (!useIdle) {
      provider.sendAudio(pcm)
      return
    }
    const now = timers.now()
    if (analyzeFrame(pcm).dbfs >= idleCfg.loudDb) {
      if (loudRunStart === null) loudRunStart = now
      // 一帧 100 毫秒：这一帧本身也算进去
      if (now - loudRunStart + pcm.length / 16 >= idleCfg.loudMinMs) lastLoudAt = now
    } else {
      loudRunStart = null
    }
    if (asrActive && asrOpen) {
      provider.sendAudio(pcm)
      return
    }
    pending.push(pcm, asrActive ? idleCfg.connectBufferMs : idleCfg.prerollMs)
    if (!asrActive && lastLoudAt === now) evaluate('sound')
  }

  /** “选中的麦克风没找到，已改用系统默认”现在挂着的文字；没这回事为 '' */
  let defaultMicText = ''
  let usedDefault = false
  const clearDefaultMic = (): void => {
    if (!defaultMicText) return
    defaultMicText = ''
    safeEngine('clearAlert', () => engine.clearAlert('micSilent', DEFAULT_MIC_ALERT_KEY))
  }
  /** 打开麦克风；这次用的不是系统默认顶替的，就收掉“已改用系统默认” */
  const openMic = async (source: MicSource): Promise<void> => {
    usedDefault = false
    await source.start(device)
    if (!usedDefault) clearDefaultMic()
  }

  /** 麦克风打不开不抛错：告警（micSilent 码，由电平监测统一提和收），识别照常连着 */
  const startMic = async (): Promise<void> => {
    if (!mic || !provider.needsAudio) return
    monitor?.start()
    watchdog?.started()
    try {
      await openMic(mic)
    } catch (err) {
      onMicError(`打开麦克风失败：${errText(err)}`)
    }
  }
  const onMicError = (message: string, kind?: 'fallback'): void => {
    emit({ type: 'micError', message })
    if (kind !== 'fallback') {
      guard('micAlert', () => monitor?.openFailed(message))()
      return
    }
    usedDefault = true
    // 重新接的时候又报一样的：已经提过（或运营已经关掉），不再提
    if (message === defaultMicText) return
    defaultMicText = message
    safeEngine('raiseAlert', () => engine.raiseAlert({ code: 'micSilent', feature: 'F2', key: DEFAULT_MIC_ALERT_KEY, message }))
  }
  const cleanup = async (): Promise<void> => {
    cancelJudge('识别会话已结束')
    dropTalking()
    if (idleTimer) timers.clearTimeout(idleTimer)
    idleTimer = null
    if (switching) await switching.catch(() => undefined)
    asrActive = false
    asrOpen = false
    pending.drain()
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
    clearDefaultMic()
    guard('watchdog.stop', () => watchdog?.stopped())()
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
      recent.length = 0
      finalReceived.clear()
      ignoredSentences.clear()
      if (mic && provider.needsAudio) {
        unsubs.push(
          mic.onFrame(
            guard('micFrame', (pcm: Int16Array) => {
              if (!running) return
              onFrame(pcm)
            })
          ),
          mic.onError(guard('micError', onMicError))
        )
        if (mic.onStatus) unsubs.push(mic.onStatus(guard('micStatus', (r: MicStatusReport) => watchdog?.status(r))))
      }
      fatalStopped = false
      lastLoudAt = timers.now()
      loudRunStart = null
      pausedSince = null
      lastMode = undefined
      wasLive = null
      lastAsrState = 'idle'
      lastStatusCode = null
      asrOpen = false
      // 一开始就该断开（没开播、暂停太久）：不连识别，只开麦克风看电平
      const initialIdle = useIdle ? wantIdle(timers.now()) : null
      asrActive = initialIdle === null
      activeModel = asrModel
      idleReason = initialIdle
      if ((useIdle || judge) && typeof engine.subscribe === 'function') {
        let prevSubscribedMode = engineMode()
        let lastShown = verifiedCurrentExplain()
        /**
         * 还不知道页面上谁在讲解：一直没读到、列表只读到一部分，或者恢复后还在等着核对。这之后第一次读到的是本来就在讲的，不算换品。
         * 整份列表都读到了、没有商品在讲解的不在内：接着冒出来的是有人刚点的
         */
        const unknownExplain = (state: EngineState): boolean =>
          state.keepWaiting !== undefined || (lastShown === undefined && state.currentExplain === undefined && (!state.cart?.length || state.cartPartial === true))
        let wasUnknown = unknownExplain(engine.getState())
        let lastCart = engine.getState().cart
        /** 口令点了没点成的，看到哪一条了 */
        let failedSeen = timers.now()
        /** 页面换到这个商品，是不是软件刚点的 */
        const bySoftware = (state: EngineState, cartIndex: number, at: number): boolean =>
          state.recent?.some(
            (r) =>
              r.kind === 'explain' &&
              r.cartIndex === cartIndex &&
              r.reason.type !== 'manual' &&
              (r.status === 'executing' || (r.status === 'succeeded' && r.statusAt >= at - 15_000))
          ) ?? false
        try {
          unsubs.push(engine.subscribe(guard('engineState', (state) => {
            if (prevSubscribedMode === 'paused' && state.mode !== 'paused') stream.clearDedupe()
            prevSubscribedMode = state.mode
            if (state.mode === 'paused' && partialId) interruptedId = partialId
            if (state.mode === 'paused') watchdog?.paused()
            if (state.mode === 'paused' || !liveForJudge()) dropTalking()
            // “再弹一次讲解卡”不算换品，主播刚说的号照样切
            for (const r of state.recent ?? []) if (r.reason.type === 'manual' && r.kind === 'explain') mid.operatorActed(r.createdAt)
            const failed = state.recent?.find((r) => r.kind === 'explain' && r.reason.type === 'voice' && r.status === 'failed' && r.statusAt > failedSeen)
            if (failed?.cartIndex !== undefined) {
              // 告警会叫主播再说一遍：再说就得算新的一次
              failedSeen = failed.statusAt
              stream.clearDedupe(failed.cartIndex)
              mid.failed(failed.cartIndex)
            }
            const shown = state.currentExplain?.unverifiedSince === undefined ? state.currentExplain?.cartIndex : undefined
            // 从没读到过谁在讲解、但这一行刚才读到过还没在讲：是有人刚点的，不是第一次读到
            const wasIdleRow = lastShown === undefined && lastCart?.some((c) => c.cartIndex === shown && !c.explaining) === true
            // 页面换了商品，又不是软件刚点的：运营在百应页面上换的
            const operatorChanged = shown !== undefined && shown !== lastShown && (!wasUnknown || wasIdleRow) && !bySoftware(state, shown, timers.now())
            lastCart = state.cart
            if (shown !== undefined && shown !== lastShown) {
              lastShown = shown
              clearMisheard()
              if (operatorChanged) mid.operatorActed(timers.now())
            }
            wasUnknown = unknownExplain(state)
            const pendingJudge = judging
            if (pendingJudge) {
              if (state.mode === 'paused' || !liveForJudge()) cancelJudge(state.mode === 'paused' ? '等模型时已暂停' : '等模型时已下播')
              else if (state.recent?.some((r) => r.createdAt >= pendingJudge.firstAt && r.reason.type === 'manual' && r.kind === 'explain')) {
                cancelJudge('已人工操作')
              } else if (operatorChanged && shown !== pendingJudge.current) cancelJudge(`已换品（页面切到 ${shown} 号）`)
            }
            evaluate()
          })))
        } catch (err) {
          emit({ type: 'internalError', where: 'subscribe', message: errText(err) })
        }
      }
      if (asrActive) {
        try {
          await startAsr()
        } catch (err) {
          running = false
          await cleanup()
          throw err
        }
      } else {
        emit({ type: 'idle', idle: true, reason: initialIdle ?? 'notLive' })
      }
      updateStatus()
      await startMic()
      if (useIdle) {
        evaluate()
        scheduleIdleCheck()
      }
    },
    async stop() {
      if (!running) return
      running = false
      await cleanup()
      updateStatus()
    },
    setAsrModel(model) {
      if (!useIdle || model === asrModel) return
      asrModel = model
      fatalStopped = false
      evaluate()
    },
    async setDevice(next) {
      device = next
      if (running && mic && provider.needsAudio) {
        try {
          await mic.stop()
        } catch (err) {
          emit({ type: 'internalError', where: 'mic.stop', message: errText(err) })
        }
        // 运营换了麦克风：上一个的告警都不算了，从头看
        guard('monitor.stop', () => monitor?.stop())()
        clearDefaultMic()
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
    isRunning: () => running,
    getStatus: () => statusOf(computeStatus()),
    getMicDiagnostics: () => watchdog?.diagnostics() ?? null
  }
}
