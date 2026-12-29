/**
 * 回放识别：把一份带时间的文本当成识别结果喂进来。用于单元测试、没有密钥时联调、录播回放。
 *
 * 脚本格式（一行一句，# 开头是注释）：
 *   00:05 讲解 3 号链接
 *   00:12.5 弹一下五号链接
 *   75 停一下            ← 只写秒数也行
 *   来看 9 号链接        ← 不写时间：上一句之后 3 秒
 *   01:20 [5字/秒] 这双鞋里面是加厚的，……就挂在七号链接，……   ← 按真人语速一个字一个字地吐
 *
 * 每一句会先按字逐步吐出几次中间结果，再吐最终结果，模拟真实识别的节奏。
 * 不写语速的一次吐 3 个字、每秒 15 个字，比真人快得多；要看主播一口气说一分多钟时口令慢不慢，得写上语速：
 * 这样这句话在说完之前一直只有中间结果，和真的一样。
 */
import { realTimers, type AsrListeners, type AsrState, type StreamingAsr, type Timers } from './types'

export interface ReplayLine {
  /** 相对开始的毫秒数：这句话开始说的时间 */
  at: number
  text: string
  /** 每秒几个字；不写按 ReplayOptions 的步长和间隔 */
  charsPerSec?: number
}

export interface ReplayOptions {
  script: ReplayLine[] | string
  timers?: Timers
  /** 每次中间结果多吐几个字，默认 3 */
  interimStepChars?: number
  /** 两次中间结果的间隔，默认 200 毫秒 */
  interimIntervalMs?: number
  /** 放完以后自动变为 closed，默认 true */
  closeWhenDone?: boolean
}

const DEFAULT_GAP_MS = 3000

export function parseReplayScript(source: string): ReplayLine[] {
  const lines: ReplayLine[] = []
  let lastAt = -DEFAULT_GAP_MS
  for (const rawLine of source.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line || line.startsWith('#')) continue
    const m = /^(?:(\d+):)?(\d+(?:\.\d+)?)\s+(.+)$/.exec(line)
    let at: number
    let text: string
    if (m) {
      at = Math.round((Number(m[1] ?? 0) * 60 + Number(m[2])) * 1000)
      text = m[3]!.trim()
    } else {
      at = lastAt + DEFAULT_GAP_MS
      text = line
    }
    const speed = /^\[(\d+)字\/秒\]\s*(.+)$/.exec(text)
    lines.push(speed ? { at, text: speed[2]!, charsPerSec: Number(speed[1]) } : { at, text })
    lastAt = at
  }
  return lines.sort((a, b) => a.at - b.at)
}

export function createReplayAsr(options: ReplayOptions): StreamingAsr {
  const timers = options.timers ?? realTimers
  const step = Math.max(1, options.interimStepChars ?? 3)
  const interval = options.interimIntervalMs ?? 200
  const script = typeof options.script === 'string' ? parseReplayScript(options.script) : [...options.script].sort((a, b) => a.at - b.at)
  const handles: unknown[] = []
  let running = false
  let listeners: AsrListeners | null = null

  /** 定时器回调里的错误就地接住：主进程里没人接的异常会触发一键接管 */
  const safe = (fn: () => void) => (): void => {
    try {
      fn()
    } catch {
      // 上层回调出错不影响回放
    }
  }
  const setState = (s: AsrState): void => safe(() => listeners?.onState(s))()

  return {
    name: 'replay',
    needsAudio: false,
    async start(l) {
      if (running) return
      running = true
      listeners = l
      setState('open')
      let lastDone = 0
      script.forEach((line, i) => {
        const sentenceId = `replay-${i}`
        const chars = [...line.text]
        let t = line.at
        const perStep = line.charsPerSec ? 1 : step
        const gap = line.charsPerSec ? 1000 / line.charsPerSec : interval
        for (let n = perStep; n < chars.length; n += perStep) {
          const partial = chars.slice(0, n).join('')
          handles.push(timers.setTimeout(safe(() => listeners?.onResult({ sentenceId, text: partial, isFinal: false, at: timers.now() })), t))
          t += gap
        }
        handles.push(timers.setTimeout(safe(() => listeners?.onResult({ sentenceId, text: line.text, isFinal: true, at: timers.now() })), t))
        lastDone = Math.max(lastDone, t)
      })
      if (options.closeWhenDone ?? true) {
        handles.push(
          timers.setTimeout(() => {
            running = false
            setState('closed')
          }, lastDone + 1)
        )
      }
    },
    sendAudio() {
      // 回放不需要音频
    },
    async stop() {
      handles.splice(0).forEach((h) => timers.clearTimeout(h))
      if (running) setState('closed')
      running = false
      listeners = null
    }
  }
}
