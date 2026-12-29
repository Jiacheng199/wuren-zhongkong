/**
 * 麦克风电平和“有没有信号”。
 *
 * - 音量：每帧算 RMS → dBFS，-60 dB 以下算 0，0 dB 算 1。
 * - 在说话：电平高于 speakingDb，并且保留 hangoverMs 的拖尾，免得字和字之间来回跳。
 * - 没信号：持续 silentAlertMs 收不到音频帧，或者音频是数字静音（低于 noSignalDb，比安静的房间底噪还低很多，
 *   一般是麦克风被静音、拔掉、或者选错了设备）。主播只是不说话不算没信号。
 *   没信号时 engine.raiseAlert({ code: 'micSilent' })，只提一次；最近 4 秒里累计有 recoverMs（默认 2 秒）的信号
 *   才 clearAlert('micSilent')，之后再次没信号才再提。
 *   （12-13 实测：安静房间里偶尔一帧过阈值就清掉、10 秒后又提，一晚上记了 1627 次。
 *   12-19 改成“累计”而不是“连续”：降噪会在字和字之间压出静音帧，要求连续 2 秒可能人在说话告警也一直不消。
 *   同一天又加：声音回来、告警收掉以后 realertMs（默认 5 分钟）内再安静，不再提这条“没有声音信号”，
 *   状态也按有信号报——刚证明麦克风是好的，主播停一停不说话不该每次都告警。
 *   麦克风看门狗发现的采集问题（raise）不受这条限制。）
 * - 没打开（没权限、被独占、找不到设备，openFailed）：原因是确定的，比“没有声音”“正在重新接上”都具体，
 *   收到音频帧（真的打开了）之前一直写这个原因，别的文字不顶掉它。
 * - 上报：speaking / ok 一变马上 reportMic，其余每 reportIntervalMs 报一次电平。
 * 音频只在内存里算一下就丢，不落盘。
 */
import type { Engine } from '@shared/engine'
import { realTimers, type Timers } from './asr/types'
import { analyzeFrame, createSignalTracker } from './signal'

export { analyzeFrame, type FrameLevel } from './signal'

export interface MicMonitorOptions {
  engine: Pick<Engine, 'reportMic' | 'raiseAlert' | 'clearAlert'>
  timers?: Timers
  /** 默认 10 秒 */
  silentAlertMs?: number
  /** 默认 -42 dBFS */
  speakingDb?: number
  /** 默认 -75 dBFS */
  noSignalDb?: number
  /** 默认 400 毫秒 */
  hangoverMs?: number
  /** 默认 250 毫秒 */
  reportIntervalMs?: number
  /** 多久检查一次有没有帧，默认 1000 毫秒 */
  checkIntervalMs?: number
  /** 告警后最近 4 秒里累计要有多久的信号才收掉，默认 2000 毫秒 */
  recoverMs?: number
  /** 收掉告警后多久内不再提“没有声音信号”，默认 5 分钟 */
  realertMs?: number
}


export interface MicMonitor {
  start(): void
  frame(pcm: Int16Array): void
  stop(): void
  /**
   * 别处（麦克风看门狗）发现了问题、要换告警文字：照样用 micSilent，由这里统一提和收——
   * 收的条件只有一条（声音回来了，见 signal.ts），控制台状态格（reportMic 的 ok）和告警始终一致。
   * gaveUp：重试到上限，不再自己试了
   */
  raise(message: string, gaveUp?: boolean): void
  /** 麦克风没打开。同一个原因只提一次（重试时又报一样的、或者运营已经关掉了，都不再提） */
  openFailed(message: string): void
}

export function createMicMonitor(options: MicMonitorOptions): MicMonitor {
  const { engine } = options
  const timers = options.timers ?? realTimers
  const silentAlertMs = options.silentAlertMs ?? 10_000
  const speakingDb = options.speakingDb ?? -42
  const noSignalDb = options.noSignalDb ?? -75
  const hangoverMs = options.hangoverMs ?? 400
  const reportIntervalMs = options.reportIntervalMs ?? 250
  const checkIntervalMs = options.checkIntervalMs ?? 1000
  const recoverMs = options.recoverMs ?? 2000
  const realertMs = options.realertMs ?? 5 * 60_000

  let running = false
  /** 最近一次有真实信号（不是数字静音）的时间 */
  let lastSignalAt = 0
  let lastVoiceAt = -Infinity
  let lastReportAt = -Infinity
  let alerted = false
  /** 现在挂着的告警文字（同样的文字不重复提） */
  let alertText = ''
  /** 没打开的原因；收到音频帧就清掉 */
  let openError = ''
  /** 上次收掉告警的时间 */
  let lastClearAt: number | undefined
  /** 开始以后收到过有信号的帧 */
  let hadSignal = false
  const signal = createSignalTracker({ noSignalDb, recoverMs })
  let checkTimer: unknown = null
  let mic = { ok: false, level: 0, speaking: false }

  const report = (next: typeof mic, force: boolean): void => {
    const now = timers.now()
    const changed = next.ok !== mic.ok || next.speaking !== mic.speaking
    mic = next
    if (force || changed || now - lastReportAt >= reportIntervalMs) {
      lastReportAt = now
      engine.reportMic({ ...mic })
    }
  }

  const raiseWith = (message: string): void => {
    const wasAlerted = alerted
    alerted = true
    if (message !== alertText) {
      alertText = message
      engine.raiseAlert({ code: 'micSilent', feature: 'F2', message })
    }
    if (!wasAlerted || mic.ok) report({ ok: false, level: 0, speaking: false }, true)
  }

  const check = (): void => {
    if (!running) return
    const now = timers.now()
    const silent = now - lastSignalAt >= silentAlertMs
    const justRecovered = lastClearAt !== undefined && now - lastClearAt < realertMs
    if (silent && !alerted && !justRecovered) raiseWith(`麦克风 ${Math.round(silentAlertMs / 1000)} 秒没有声音信号，请检查麦克风是否静音、拔掉或选错设备`)
    checkTimer = timers.setTimeout(check, checkIntervalMs)
  }

  return {
    start() {
      if (running) return
      running = true
      alerted = false
      alertText = ''
      openError = ''
      lastClearAt = undefined
      hadSignal = false
      lastSignalAt = timers.now()
      signal.reset()
      lastVoiceAt = -Infinity
      report({ ok: false, level: 0, speaking: false }, true)
      checkTimer = timers.setTimeout(check, checkIntervalMs)
    },
    frame(pcm) {
      if (!running) return
      const now = timers.now()
      if (openError) {
        // 有音频了，说明已经打开：打不开的告警收掉，有没有声音从现在重新看
        openError = ''
        alerted = false
        alertText = ''
        lastClearAt = undefined
        hadSignal = false
        lastSignalAt = now
        signal.reset()
        engine.clearAlert('micSilent')
      }
      const { dbfs, level } = analyzeFrame(pcm)
      const { hasSignal, good } = signal.push(now, pcm)
      if (hasSignal) {
        lastSignalAt = now
        hadSignal = true
      }
      if (alerted && good) {
        alerted = false
        alertText = ''
        lastClearAt = now
        engine.clearAlert('micSilent')
      }
      if (dbfs >= speakingDb) lastVoiceAt = now
      // 状态格和告警对得上：挂着告警就是没信号；没告警（包括刚恢复的那几分钟里主播停一停）就是有信号
      const ok = !alerted && hadSignal
      report({ ok, level, speaking: now - lastVoiceAt <= hangoverMs }, false)
    },
    stop() {
      if (!running) return
      running = false
      if (checkTimer) timers.clearTimeout(checkTimer)
      checkTimer = null
      if (alerted) engine.clearAlert('micSilent')
      alerted = false
      alertText = ''
      report({ ok: false, level: 0, speaking: false }, true)
    },
    raise(message, gaveUp = false) {
      if (!running) return
      if (!openError) raiseWith(message)
      else if (gaveUp) raiseWith(`${openError}。软件试了几次都打不开，不再自己试：弄好后点“一键接管”再点“恢复”，软件会再试`)
    },
    openFailed(message) {
      if (!running) return
      openError = message
      raiseWith(message)
    }
  }
}
