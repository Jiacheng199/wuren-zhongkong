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
 *   12-19 改成“累计”而不是“连续”：降噪会在字和字之间压出静音帧，要求连续 2 秒可能人在说话告警也一直不消。）
 * - 上报：speaking / ok 一变马上 reportMic，其余每 reportIntervalMs 报一次电平。
 * 音频只在内存里算一下就丢，不落盘。
 */
import type { Engine } from '@shared/engine'
import { realTimers, type Timers } from './asr/types'

export interface FrameLevel {
  dbfs: number
  /** 0–1 */
  level: number
}

const MIN_DB = -60

export function analyzeFrame(pcm: Int16Array): FrameLevel {
  if (pcm.length === 0) return { dbfs: -Infinity, level: 0 }
  let sum = 0
  for (let i = 0; i < pcm.length; i++) {
    const v = pcm[i]! / 32768
    sum += v * v
  }
  const rms = Math.sqrt(sum / pcm.length)
  const dbfs = rms > 0 ? 20 * Math.log10(rms) : -Infinity
  const level = dbfs <= MIN_DB ? 0 : Math.min(1, (dbfs - MIN_DB) / -MIN_DB)
  return { dbfs, level: Math.round(level * 100) / 100 }
}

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
}

/** 算恢复时看最近多久的帧 */
const RECOVER_WINDOW_MS = 4000

export interface MicMonitor {
  start(): void
  frame(pcm: Int16Array): void
  stop(): void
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

  let running = false
  /** 最近一次有真实信号（不是数字静音）的时间 */
  let lastSignalAt = 0
  let lastVoiceAt = -Infinity
  let lastReportAt = -Infinity
  let alerted = false
  /** 这一段连续有信号是从什么时候开始的 */
  /** 最近几秒里有信号的帧：[时间, 时长] */
  let recentSignal: Array<[number, number]> = []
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

  const check = (): void => {
    if (!running) return
    const now = timers.now()
    const silent = now - lastSignalAt >= silentAlertMs
    if (silent && !alerted) {
      alerted = true
      engine.raiseAlert({
        code: 'micSilent',
        feature: 'F2',
        message: `麦克风 ${Math.round(silentAlertMs / 1000)} 秒没有声音信号，请检查麦克风是否静音、拔掉或选错设备`
      })
      report({ ok: false, level: 0, speaking: false }, true)
    }
    checkTimer = timers.setTimeout(check, checkIntervalMs)
  }

  return {
    start() {
      if (running) return
      running = true
      alerted = false
      lastSignalAt = timers.now()
      recentSignal = []
      lastVoiceAt = -Infinity
      report({ ok: false, level: 0, speaking: false }, true)
      checkTimer = timers.setTimeout(check, checkIntervalMs)
    },
    frame(pcm) {
      if (!running) return
      const now = timers.now()
      const { dbfs, level } = analyzeFrame(pcm)
      const hasSignal = dbfs > noSignalDb
      if (hasSignal) {
        lastSignalAt = now
        recentSignal.push([now, pcm.length / 16])
        while (recentSignal.length > 0 && now - recentSignal[0]![0] >= RECOVER_WINDOW_MS) recentSignal.shift()
        const signalMs = recentSignal.reduce((sum, [, ms]) => sum + ms, 0)
        if (alerted && signalMs >= recoverMs) {
          alerted = false
          engine.clearAlert('micSilent')
        }
      }
      if (dbfs >= speakingDb) lastVoiceAt = now
      const ok = !alerted && now - lastSignalAt < silentAlertMs
      report({ ok, level, speaking: now - lastVoiceAt <= hangoverMs }, false)
    },
    stop() {
      if (!running) return
      running = false
      if (checkTimer) timers.clearTimeout(checkTimer)
      checkTimer = null
      if (alerted) engine.clearAlert('micSilent')
      alerted = false
      report({ ok: false, level: 0, speaking: false }, true)
    }
  }
}
