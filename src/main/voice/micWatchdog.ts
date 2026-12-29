/**
 * 麦克风看门狗（RD-0036，2026-12-19）：软件连续开很久以后麦克风采集可能失效，
 * 主进程收到的是数字静音或者干脆没有帧，控制台一直“麦克风无信号”、口令也听不到。以前没人去重新接。
 *
 * 判断（每秒看一次，刚接上的 graceMs 内不判）：
 * - 采集失效：track 断了（ended）、noFrameMs 收不到帧、track 被系统静音（muted）超过 mutedMs、
 *   AudioContext 挂起超过 suspendedMs。→ 重新接（关掉采集窗口重开、重新 getUserMedia）。
 *   退避 2 秒、5 秒、15 秒、30 秒、1 分钟、2 分钟、5 分钟，最多 maxAttempts 次；还不行就停，告警写原因和怎么办。
 * - 一直没有声音（声音回来的判断和电平监测同一条规则，见 signal.ts：最近 4 秒累计 2 秒有信号；偶尔蹦一帧不算）
 *   超过 silenceMs：可能是采集失效，也可能是设备真的没声音，或者只是安静（降噪把安静压成数字静音）。
 *   先重新接 maxSilentAttempts 次，接上还是这样就认定“设备没声音”，不再重开、只告警。
 *   声音回来时回到 ok，但静音的重试次数要健康满 silentResetMs（默认 10 分钟）才清零——
 *   安静和说话交替时最多重开 maxSilentAttempts 次，之后只告警不重开。
 * - 停下来以后（设备没声音 / 接不上），只在有变化时再试：插拔设备（devicechange）、运营换麦克风、
 *   开播或点恢复（canAct 由 false 变 true）、声音自己回来。
 * - 没开播、已暂停（canAct 为 false）时只看不动，不重开采集，也不会因此去连语音识别。
 * - 好了满 healthyResetMs，采集失效的重试次数清零。
 * - 告警不自己提和收：通过 onAlert 交给电平监测（mic.ts 的 raise）统一提，收也由电平监测按同一条规则收，
 *   控制台状态格和告警对得上。同一种告警 realertMs（默认 5 分钟）内不重复提。
 *
 * 纯逻辑：时间用注入的 timers，重开由调用方给的 restart 去做，方便用假时钟测连续运行很久的情况。
 */
import { realTimers, type Timers } from './asr/types'
import { createSignalTracker } from './signal'
import type { MicStatusReport } from './channels'

export interface MicWatchdogConfig {
  checkMs: number
  /** 刚（重新）接上多久内不判，默认 5 秒 */
  graceMs: number
  noFrameMs: number
  mutedMs: number
  suspendedMs: number
  /** 数字静音多久算有问题，默认 15 秒（电平那边 10 秒先告警） */
  silenceMs: number
  /** 数字静音的门槛，默认 -75 dBFS（和电平监测一致） */
  noSignalDb: number
  backoffMs: number[]
  maxAttempts: number
  maxSilentAttempts: number
  healthyResetMs: number
  /** 静音的重试次数健康多久才清零，默认 10 分钟 */
  silentResetMs: number
  /** 同一种告警多久内不重复提，默认 5 分钟 */
  realertMs: number
}

export const DEFAULT_MIC_WATCH: MicWatchdogConfig = {
  checkMs: 1000,
  graceMs: 5000,
  noFrameMs: 5000,
  mutedMs: 5000,
  suspendedMs: 5000,
  silenceMs: 15_000,
  noSignalDb: -75,
  backoffMs: [2000, 5000, 15_000, 30_000, 60_000, 120_000, 300_000],
  maxAttempts: 8,
  maxSilentAttempts: 2,
  healthyResetMs: 60_000,
  silentResetMs: 10 * 60_000,
  realertMs: 5 * 60_000
}

export type MicProblem = 'ended' | 'noFrames' | 'muted' | 'suspended' | 'silence' | 'startFailed'

export const MIC_PROBLEM_TEXT: Record<MicProblem, string> = {
  ended: '断开了',
  noFrames: '收不到声音数据了',
  muted: '被系统静音了',
  suspended: '被挂起了',
  silence: '一直是静音',
  startFailed: '打不开'
}

export type MicWatchState =
  /** 没在采集 */
  | 'off'
  | 'ok'
  /** 发现问题，等退避时间到了重新接 */
  | 'waiting'
  | 'restarting'
  /** 重新接了也一直没声音：设备本身的问题，不再重开 */
  | 'deviceSilent'
  /** 重试到上限还接不上 */
  | 'failed'

export interface MicDiagnostics {
  state: MicWatchState
  /** 设备名（采集页报的 track.label），不带账号类信息 */
  device?: string
  trackState?: string
  muted?: boolean
  audioContext?: string
  lastFrameAt?: number
  lastSignalAt?: number
  /** 这次软件运行里重新接了几次 */
  reconnects: number
  lastReconnectAt?: number
  /** 最近一次发现的问题 */
  lastProblem?: MicProblem
  /** 现在这一轮连着重试了几次 */
  attempts: number
}

export interface MicWatchdogOptions {
  /** 重新接麦克风（关掉采集窗口重开、重新 getUserMedia）。出错就抛，由看门狗记一次失败 */
  restart: () => Promise<void>
  /** 现在能不能动手（在直播、没暂停） */
  canAct: () => boolean
  timers?: Timers
  config?: Partial<MicWatchdogConfig>
  /** 要告警（换告警文字）；同一种 realertMs 内只调一次；文字里不带设备 ID；gaveUp 是接不上、不再自己试了。收告警由电平监测按 signal.ts 的规则做 */
  onAlert?: (message: string, gaveUp: boolean) => void
  /** 状态变了（给日志用） */
  onState?: (state: MicWatchState, problem?: MicProblem) => void
}

export interface MicWatchdog {
  /** 麦克风开始采集（第一次或运营换设备）：清零重来 */
  started(): void
  /** 麦克风停了（语音停止） */
  stopped(): void
  frame(pcm: Int16Array): void
  status(report: MicStatusReport): void
  /** 运营换了麦克风等：停下来的也重新试 */
  reset(): void
  /** 暂停了：两次检查之间就恢复的也算恢复过，停下来的重新试 */
  paused(): void
  diagnostics(): MicDiagnostics
}

export function createMicWatchdog(options: MicWatchdogOptions): MicWatchdog {
  const timers = options.timers ?? realTimers
  const cfg: MicWatchdogConfig = { ...DEFAULT_MIC_WATCH, ...options.config }
  const safe = (fn: () => void): void => {
    try {
      fn()
    } catch {
      // 回调出错不影响看门狗
    }
  }

  let state: MicWatchState = 'off'
  let timer: unknown = null
  let startedAt = 0
  let lastFrameAt: number | undefined
  /** 最后一帧有信号（哪怕只蹦一帧）的时间，排查用 */
  let lastSignalAt: number | undefined
  /** 最后一次“声音回来了”（最近 4 秒累计 2 秒有信号）的时间，判断一直没声音用 */
  let lastGoodAt: number | undefined
  const signal = createSignalTracker({ noSignalDb: cfg.noSignalDb })
  let mutedSince: number | null = null
  let suspendedSince: number | null = null
  let ended = false
  let device: string | undefined
  let trackState: string | undefined
  let muted: boolean | undefined
  let audioContext: string | undefined
  let reconnects = 0
  let lastReconnectAt: number | undefined
  let lastProblem: MicProblem | undefined
  let attempts = 0
  let silentAttempts = 0
  let nextAttemptAt = 0
  /** 每种告警最后一次提的时间 */
  const alertedAt = new Map<string, number>()
  let healthySince: number | null = null
  let couldAct = false

  const setState = (next: MicWatchState, problem?: MicProblem): void => {
    if (state === next) return
    state = next
    safe(() => options.onState?.(next, problem))
  }
  /** kind：同一种告警 realertMs 内只提一次 */
  const alert = (kind: string, message: string): void => {
    const now = timers.now()
    const last = alertedAt.get(kind)
    if (last !== undefined && now - last < cfg.realertMs) return
    alertedAt.set(kind, now)
    safe(() => options.onAlert?.(message, kind === 'failed'))
  }

  /** 刚接上：重新计时 */
  const freshStart = (): void => {
    startedAt = timers.now()
    lastFrameAt = undefined
    ended = false
    mutedSince = null
    suspendedSince = null
  }

  const detect = (now: number): MicProblem | null => {
    if (now - startedAt < cfg.graceMs) return null
    if (ended) return 'ended'
    if (now - (lastFrameAt ?? startedAt) >= cfg.noFrameMs) return 'noFrames'
    if (mutedSince !== null && now - mutedSince >= cfg.mutedMs) return 'muted'
    if (suspendedSince !== null && now - suspendedSince >= cfg.suspendedMs) return 'suspended'
    if (now - Math.max(lastGoodAt ?? 0, startedAt) >= cfg.silenceMs) return 'silence'
    return null
  }

  const doRestart = (problem: MicProblem): void => {
    setState('restarting', problem)
    reconnects++
    lastReconnectAt = timers.now()
    freshStart()
    signal.reset()
    options
      .restart()
      .then(
        () => {
          if (state === 'restarting') setState('ok')
        },
        () => {
          // 重开本身失败：按“打不开”再排下一次
          if (state === 'restarting') schedule('startFailed')
        }
      )
      .catch(() => undefined)
  }

  /** 发现问题：排一次重开，或者认定停下 */
  const schedule = (problem: MicProblem): void => {
    lastProblem = problem
    healthySince = null
    if (problem === 'silence') {
      silentAttempts++
      if (silentAttempts > cfg.maxSilentAttempts) {
        setState('deviceSilent', problem)
        alert(
          'deviceSilent',
          `麦克风接着，但一直没有声音（重新接了 ${cfg.maxSilentAttempts} 次也一样）：请检查麦克风的静音开关、线有没有插好、` +
            'Windows 设置 → 系统 → 声音 → 输入里选的是不是主播用的那个麦克风；插拔或换了设备后软件会自己再试'
        )
        return
      }
    } else {
      attempts++
      if (attempts > cfg.maxAttempts) {
        setState('failed', problem)
        alert(
          'failed',
          `麦克风接不上（${MIC_PROBLEM_TEXT[problem]}，已经重试了 ${cfg.maxAttempts} 次）：请检查麦克风有没有插好、有没有被别的软件独占，` +
            '接好后点“一键接管”再点“恢复”，软件会再试'
        )
        return
      }
    }
    const n = problem === 'silence' ? silentAttempts : attempts
    const delay = cfg.backoffMs[Math.min(n - 1, cfg.backoffMs.length - 1)] ?? 0
    nextAttemptAt = timers.now() + delay
    setState('waiting', problem)
    alert(problem, `麦克风采集${MIC_PROBLEM_TEXT[problem]}，正在重新接上（第 ${reconnects + 1} 次）`)
  }

  /** 停下来的（设备没声音 / 接不上）有了新情况：清零重试 */
  const retryFromScratch = (): void => {
    attempts = 0
    silentAttempts = 0
    if (state === 'deviceSilent' || state === 'failed') setState('ok')
    freshStart()
  }

  const check = (): void => {
    if (state === 'off') return
    const now = timers.now()
    let act = false
    try {
      act = options.canAct() === true
    } catch {
      act = false
    }
    // 开播、点恢复：停下来的也重新试；没开播、暂停时只看不动
    if (act && !couldAct) retryFromScratch()
    couldAct = act
    if (!act || state === 'restarting') return
    if (state === 'waiting') {
      if (now >= nextAttemptAt && lastProblem) doRestart(lastProblem)
      return
    }
    if (state === 'deviceSilent' || state === 'failed') return
    const problem = detect(now)
    if (problem) {
      schedule(problem)
      if (now >= nextAttemptAt && (state as MicWatchState) === 'waiting') doRestart(problem)
      return
    }
    if (healthySince === null) healthySince = now
    if (now - healthySince >= cfg.healthyResetMs) attempts = 0
    if (now - healthySince >= cfg.silentResetMs) silentAttempts = 0
  }

  const loop = (): void => {
    timer = timers.setTimeout(() => {
      timer = null
      if (state === 'off') return
      safe(check)
      loop()
    }, cfg.checkMs)
  }

  return {
    started() {
      attempts = 0
      silentAttempts = 0
      lastSignalAt = undefined
      lastGoodAt = undefined
      signal.reset()
      healthySince = null
      couldAct = false
      freshStart()
      const wasOff = state === 'off'
      setState('ok')
      if (wasOff || !timer) loop()
    },
    stopped() {
      if (timer) timers.clearTimeout(timer)
      timer = null
      setState('off')
    },
    frame(pcm) {
      if (state === 'off') return
      const now = timers.now()
      lastFrameAt = now
      const sample = signal.push(now, pcm)
      if (sample.hasSignal) lastSignalAt = now
      if (sample.good) {
        lastGoodAt = now
        // 声音真的回来了（不是蹦一帧）：回到 ok。重试次数不在这里清零，等健康够久再清（见 check）。
        // 等着重试的只有“静音”这一种能被声音直接证明好了；track 断了、被静音、挂起的要重新接才算
        if (state === 'deviceSilent' || state === 'failed' || (state === 'waiting' && lastProblem === 'silence')) setState('ok')
      }
    },
    status(report) {
      if (report.label) device = report.label
      if (report.trackState) trackState = report.trackState
      if (report.muted !== undefined) muted = report.muted
      if (report.audioContext) audioContext = report.audioContext
      const now = timers.now()
      if (report.event === 'ended' || report.trackState === 'ended') ended = true
      if (report.event === 'started') {
        ended = false
        mutedSince = null
        suspendedSince = null
      }
      if (report.muted === true) mutedSince ??= now
      else if (report.muted === false) mutedSince = null
      if (report.audioContext === 'suspended' || report.audioContext === 'interrupted') suspendedSince ??= now
      else if (report.audioContext) suspendedSince = null
      // 插拔了设备：停下来的重新试
      if (report.event === 'devicechange' && (state === 'deviceSilent' || state === 'failed')) retryFromScratch()
    },
    reset() {
      if (state === 'off') return
      attempts = 0
      silentAttempts = 0
      freshStart()
      // 正在重开的让它做完；停下来的、等着重试的都清零重来
      if (state !== 'restarting') setState('ok')
    },
    paused() {
      couldAct = false
    },
    diagnostics() {
      return {
        state,
        ...(device !== undefined ? { device } : {}),
        ...(trackState !== undefined ? { trackState } : {}),
        ...(muted !== undefined ? { muted } : {}),
        ...(audioContext !== undefined ? { audioContext } : {}),
        ...(lastFrameAt !== undefined ? { lastFrameAt } : {}),
        ...(lastSignalAt !== undefined ? { lastSignalAt } : {}),
        reconnects,
        ...(lastReconnectAt !== undefined ? { lastReconnectAt } : {}),
        ...(lastProblem !== undefined ? { lastProblem } : {}),
        attempts
      }
    }
  }
}
