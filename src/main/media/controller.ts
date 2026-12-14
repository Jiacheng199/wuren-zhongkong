/**
 * 播放调度：识别结果 / 手动点“播放” → 播放窗口。纯逻辑，时间、文件、窗口都由外面传进来，单元测试用假的。
 *
 * P 路定的做法：
 * - 同一时间只播一个。
 *   · 语音触发时正在播（或刚播完、还在回声保护期）：丢弃，不排队。排队会在几秒后突然冒出一段和当下无关的声音，
 *     而且正在播的时候麦克风收到的话很可能就是素材自己的回声。被丢掉的那句话本来就不会被交出来（见 trigger.ts）。
 *   · 手动点“播放”时正在播：打断当前的，播新点的。运营亲手点的，以运营为准。
 * - 暂停（一键接管中，读引擎的 mode）时语音不触发，手动照常。
 *   引擎从运行变成暂停的那一刻，正在播的立刻停（发给播放窗口的停止指令是同步发出的，远小于 1 秒）。
 *   启动时引擎就是暂停，所以启动后语音不触发，要运营在控制台点“恢复”。
 * - 冷却：同一条语音触发后 cooldownSec 秒内不再语音触发（从开始播放算）；手动播放也会刷新冷却。
 * - 回声保护期：正在播放、以及播完后 echoGuardMs 毫秒内收到的识别结果所在的整句话都不触发。
 * - 播放失败（文件被删、格式不支持、播放窗口 5 秒没开始）：告警、记日志、立刻释放，不卡后面的触发。
 * - 每次播放（以及语音命中但被拦下）记一条日志。
 * - 循环播放（素材勾了“循环播放”）：播放窗口无缝重播，直到停止口令、运营点停止、一键接管、下播，
 *   或者到了“循环最长时长”（到了就停并告警）。
 * - 停止口令：正在播放时，识别结果（先挖掉素材自己说的话）里包含停止口令就停。回声保护期不挡它，暂停期间也认
 *   （停比播安全）；中间结果一出现就停，不等一句话说完。每次因口令停止记一条日志，写明听到的是哪个词。
 * - 下播：引擎的开播时间变成“没开播”并且持续 10 秒（页面刷新时会短暂读不到），停止正在播的。
 *
 * 错误处理：主进程里没人接的异常会触发一键接管，所以这里所有对外回调都包了 try/catch。
 */
import { createCueTrigger, type CueAsrResult } from './trigger'
import { isPlayable, matchStopWord } from './match'
import { CUE_LIMITS, type CueKind, type MediaCue, type MediaCueSettings, type MediaStatus, type PlayCommand, type PlayOrigin, type PlayerReport } from './types'

export interface Timers {
  now(): number
  setTimeout(fn: () => void, ms: number): unknown
  clearTimeout(handle: unknown): void
}

export const realTimers: Timers = {
  now: () => Date.now(),
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (h) => clearTimeout(h as ReturnType<typeof setTimeout>)
}

export type MediaLogStatus = 'succeeded' | 'failed' | 'blocked' | 'cancelled'

export interface MediaLogEntry {
  at: number
  cueId: string
  name: string
  kind: CueKind
  origin: PlayOrigin
  status: MediaLogStatus
  detail?: string
}

export interface PlayerPort {
  /** 把指令发给播放窗口；窗口没开时负责打开（打开期间的指令要排着，开好再发） */
  play(command: PlayCommand): void
  stop(playId?: string): void
  isOpen(): boolean
  /** 播放窗口是不是在“调整”状态 */
  isAdjusting?(): boolean
}

export interface MediaControllerDeps {
  getSettings(): MediaCueSettings
  isPaused(): boolean
  player: PlayerPort
  /** media 文件夹里的文件存在时返回绝对路径，否则 null */
  resolveFile(name: string): string | null
  /** 播放窗口用来取文件的地址 */
  urlFor(name: string): string
  log(entry: MediaLogEntry): void
  alert(message: string): void
  tts(): MediaStatus['tts']
  /** 透明窗口在这台电脑上可能是黑的原因；没问题返回 undefined */
  transparencyProblem?(): string | undefined
  /** OBS 连接状态（给界面看） */
  obsStatus?(): MediaStatus['obs']
  onStatus?(status: MediaStatus): void
  timers?: Timers
  /** 发出播放指令后多久还没开始就算失败，默认 5000 */
  startTimeoutMs?: number
  /** 拿不到时长时最多等多久算播完，默认 10 分钟 */
  maxPlayMs?: number
}

interface Current {
  playId: string
  cue: MediaCue
  origin: PlayOrigin
  since: number
  started: boolean
  timer?: unknown
}

export interface MediaController {
  /** 喂一条识别结果（中间结果、一句话说完的结果都喂） */
  pushAsr(result: CueAsrResult): void
  /** 运营手动播放 */
  play(cueId: string): { ok: boolean; message?: string }
  /** 运营点“停止播放” */
  stop(): void
  onPlayerReport(report: PlayerReport): void
  /** 播放窗口被关掉了 */
  onPlayerClosed(): void
  /** 引擎状态每次变化都调；从运行变成暂停时停止播放 */
  onEngineMode(mode: 'running' | 'paused'): void
  /** 引擎状态每次变化都调：在不在直播（liveStartedAt 有没有值）。从直播变成没直播并持续一会儿，停止播放 */
  onLive(live: boolean): void
  getStatus(): MediaStatus
  /**
   * 现在是不是回声保护期：正在播放（包括已发出指令、还没开始响），或者播完后 echoGuardMs 之内。
   * 这段时间里麦克风收到的话可能是素材自己的声音，语音口令（讲解等）也应该不解析。
   */
  isEchoWindow(): boolean
  /** 设置改了（界面要刷新） */
  notify(): void
  dispose(): void
}

const errText = (e: unknown): string => (e instanceof Error ? e.message : String(e))

export function createMediaController(deps: MediaControllerDeps): MediaController {
  const timers = deps.timers ?? realTimers
  const startTimeoutMs = deps.startTimeoutMs ?? 5000
  const maxPlayMs = deps.maxPlayMs ?? 10 * 60_000
  const trigger = createCueTrigger()
  const lastPlayedAt = new Map<string, number>()
  let current: Current | undefined
  let lastEndedAt = -Infinity
  let lastMode: 'running' | 'paused' | undefined
  let lastLive: boolean | undefined
  let offlineTimer: unknown
  let last: MediaStatus['last']
  let seq = 0

  const safe = (where: string, fn: () => void): void => {
    try {
      fn()
    } catch (e) {
      console.error(`[media] ${where} 出错:`, e)
    }
  }
  const log = (entry: MediaLogEntry): void => safe('写日志', () => deps.log(entry))
  const alert = (message: string): void => safe('告警', () => deps.alert(message))

  const getStatus = (): MediaStatus => {
    let paused = true
    let voiceTrigger = false
    let playerOpen = false
    let playerAdjusting = false
    let transparencyProblem: string | undefined
    let obs: MediaStatus['obs']
    let tts: MediaStatus['tts'] = { available: false }
    safe('读状态', () => {
      paused = deps.isPaused()
      voiceTrigger = deps.getSettings().voiceTrigger
      playerOpen = deps.player.isOpen()
      playerAdjusting = deps.player.isAdjusting?.() === true
      transparencyProblem = deps.transparencyProblem?.()
      obs = deps.obsStatus?.()
      tts = deps.tts()
    })
    return {
      ...(current
        ? {
            playing: { playId: current.playId, cueId: current.cue.id, name: current.cue.name, kind: current.cue.source.type, origin: current.origin, since: current.since, started: current.started, loop: current.cue.loop === true }
          }
        : {}),
      paused,
      voiceTrigger,
      tts,
      playerOpen,
      ...(playerAdjusting ? { playerAdjusting } : {}),
      ...(transparencyProblem ? { transparencyProblem } : {}),
      ...(obs ? { obs } : {}),
      ...(last ? { last } : {})
    }
  }
  const notify = (): void => safe('推送状态', () => deps.onStatus?.(getStatus()))

  const clearTimer = (c: Current): void => {
    if (c.timer !== undefined) timers.clearTimeout(c.timer)
    c.timer = undefined
  }

  const finish = (c: Current, status: MediaLogStatus, detail?: string): void => {
    if (current !== c) return
    clearTimer(c)
    current = undefined
    lastEndedAt = timers.now()
    log({ at: timers.now(), cueId: c.cue.id, name: c.cue.name, kind: c.cue.source.type, origin: c.origin, status, ...(detail ? { detail } : {}) })
    last = { name: c.cue.name, ok: status === 'succeeded', ...(status === 'cancelled' ? { stopped: true } : {}), ...(detail ? { detail } : {}), at: timers.now() }
    notify()
  }

  const stopCurrent = (detail: string): void => {
    const c = current
    if (!c) return
    safe('停止播放', () => deps.player.stop(c.playId))
    finish(c, 'cancelled', detail)
  }

  const fail = (cue: MediaCue, origin: PlayOrigin, detail: string): { ok: false; message: string } => {
    alert(`素材“${cue.name}”播放失败：${detail}`)
    log({ at: timers.now(), cueId: cue.id, name: cue.name, kind: cue.source.type, origin, status: 'failed', detail })
    last = { name: cue.name, ok: false, detail, at: timers.now() }
    notify()
    return { ok: false, message: detail }
  }

  const startObs = (cue: MediaCue, origin: PlayOrigin): { ok: boolean; message?: string } => {
    const target = cue.obs
    if (!target?.scene) return fail(cue, origin, '选了“OBS 切场景”但没填场景，画面没切')
    const c: Current = { playId: `play-${++seq}`, cue, origin, since: timers.now(), started: false }
    current = c
    lastPlayedAt.set(cue.id, c.since)
    try {
      deps.player.play({
        playId: c.playId,
        cueId: cue.id,
        name: cue.name,
        kind: 'video',
        url: '',
        volume: 1,
        output: {},
        loop: cue.loop === true,
        obs: { ...target }
      })
    } catch (e) {
      current = undefined
      return fail(cue, origin, `OBS 切场景出错，画面没切：${errText(e)}`)
    }
    c.timer = timers.setTimeout(() => {
      if (current === c && !c.started) {
        safe('停止播放', () => deps.player.stop(c.playId))
        finish(c, 'failed', `OBS ${startTimeoutMs / 1000} 秒没回应，画面可能没切`)
        alert(`素材“${cue.name}”：OBS ${startTimeoutMs / 1000} 秒没回应，画面可能没切`)
      }
    }, startTimeoutMs)
    notify()
    return { ok: true }
  }

  const start = (cue: MediaCue, origin: PlayOrigin): { ok: boolean; message?: string } => {
    // OBS 切场景：素材在 OBS 里，不检查文件；OBS 没连上、场景不存在时由 OBS 那边报失败（告警），不会退回播放窗口
    if (cue.playMode === 'obs') return startObs(cue, origin)
    const file = cue.source.file
    if (!file) return fail(cue, origin, cue.source.type === 'tts' ? '文字还没合成成音频（检查语音合成密钥和网络后重新保存）' : '没有选素材文件')
    const path = deps.resolveFile(file)
    if (!path) return fail(cue, origin, `素材文件找不到了（${cue.source.type === 'tts' ? '合成的音频' : cue.source.originalName || file}），请重新选择或重新保存`)
    const settings = deps.getSettings()
    const c: Current = { playId: `play-${++seq}`, cue, origin, since: timers.now(), started: false }
    current = c
    lastPlayedAt.set(cue.id, c.since)
    try {
      deps.player.play({
        playId: c.playId,
        cueId: cue.id,
        name: cue.name,
        kind: cue.source.type === 'video' ? 'video' : 'audio',
        url: deps.urlFor(file),
        volume: Math.min(1, Math.max(0, cue.volume / 100)),
        output: { ...settings.output },
        loop: cue.loop === true
      })
    } catch (e) {
      current = undefined
      return fail(cue, origin, `播放窗口打不开：${errText(e)}`)
    }
    c.timer = timers.setTimeout(() => {
      if (current === c && !c.started) {
        safe('停止播放', () => deps.player.stop(c.playId))
        finish(c, 'failed', `播放窗口 ${startTimeoutMs / 1000} 秒没开始播放`)
        alert(`素材“${cue.name}”播放失败：播放窗口 ${startTimeoutMs / 1000} 秒没开始播放`)
      }
    }, startTimeoutMs)
    notify()
    return { ok: true }
  }

  const inEchoWindow = (now: number, settings: MediaCueSettings): boolean => current !== undefined || now - lastEndedAt < settings.echoGuardMs

  const findCue = (id: string): MediaCue | undefined => deps.getSettings().cues.find((c) => c.id === id)

  return {
    pushAsr(result) {
      safe('处理识别结果', () => {
        if (!result || typeof result.text !== 'string' || typeof result.sentenceId !== 'string') return
        const settings = deps.getSettings()
        // 停止口令：只在正在播放时认；不管语音触发开没开、引擎暂没暂停、在不在回声保护期
        if (current) {
          const word = matchStopWord(result.text, settings.stopWords, settings.cues)
          if (word) {
            stopCurrent(`听到停止口令“${word}”（主播说：“${result.text}”）`)
            // 这句话剩下的结果不再拿去匹配触发词
            trigger.push(result, settings.cues, { guarded: true, stableInterims: settings.stableInterims })
            return
          }
        }
        if (!settings.voiceTrigger) return
        const now = timers.now()
        const guarded = inEchoWindow(now, settings)
        const hit = trigger.push(result, settings.cues, { guarded, stableInterims: settings.stableInterims })
        if (!hit) return
        const origin: PlayOrigin = { type: 'voice', text: result.text, trigger: hit.trigger }
        const base = { at: now, cueId: hit.cue.id, name: hit.cue.name, kind: hit.cue.source.type, origin, status: 'blocked' as const }
        if (deps.isPaused()) {
          log({ ...base, detail: '已暂停（一键接管中），语音不触发' })
          return
        }
        const prev = lastPlayedAt.get(hit.cue.id)
        const cooldownMs = hit.cue.cooldownSec * 1000
        if (prev !== undefined && now - prev < cooldownMs) {
          log({ ...base, detail: `冷却中，还要 ${Math.ceil((cooldownMs - (now - prev)) / 1000)} 秒` })
          return
        }
        if (!isPlayable(hit.cue)) return
        start(hit.cue, origin)
      })
    },

    play(cueId) {
      const cue = findCue(cueId)
      if (!cue) return { ok: false, message: '找不到这条素材（可能还没保存）' }
      stopCurrent('被手动播放的另一条打断')
      return start(cue, { type: 'manual' })
    },

    stop() {
      stopCurrent('运营点了停止播放')
    },

    onPlayerReport(report) {
      safe('处理播放窗口消息', () => {
        const c = current
        if (report.type === 'outputFallback' || report.type === 'warn') {
          alert(report.message)
          return
        }
        if (!c || report.playId !== c.playId) return
        if (report.type === 'started') {
          c.started = true
          clearTimer(c)
          if (c.cue.loop) {
            // 循环：到最长时长就停并告警
            let minutes = 15
            safe('读设置', () => {
              minutes = deps.getSettings().maxLoopMinutes
            })
            c.timer = timers.setTimeout(() => {
              if (current !== c) return
              safe('停止播放', () => deps.player.stop(c.playId))
              finish(c, 'cancelled', `循环播放到了最长时长（${minutes} 分钟），已停`)
              alert(`素材“${c.cue.name}”循环播放到了最长时长（${minutes} 分钟），已停`)
            }, minutes * 60_000)
          } else {
            const d = report.durationMs
            const wait = d !== undefined && Number.isFinite(d) && d > 0 ? Math.min(d + 3000, maxPlayMs) : maxPlayMs
            c.timer = timers.setTimeout(() => {
              if (current !== c) return
              safe('停止播放', () => deps.player.stop(c.playId))
              finish(c, 'succeeded', '没收到播放结束的消息，按时长算播完')
            }, wait)
          }
          notify()
        } else if (report.type === 'ended') {
          finish(c, 'succeeded', report.detail)
        } else if (report.type === 'interrupted') {
          finish(c, 'cancelled', report.message)
        } else if (report.type === 'error') {
          finish(c, 'failed', report.message)
          alert(`素材“${c.cue.name}”播放失败：${report.message}`)
        }
      })
    },

    onPlayerClosed() {
      if (current) finish(current, 'cancelled', '播放窗口被关掉了')
      else notify()
    },

    onEngineMode(mode) {
      const prev = lastMode
      lastMode = mode
      if (mode === 'paused' && prev !== 'paused') stopCurrent('一键接管，停止播放')
      if (mode !== prev) notify()
    },

    onLive(live) {
      const prev = lastLive
      lastLive = live
      if (live) {
        if (offlineTimer !== undefined) timers.clearTimeout(offlineTimer)
        offlineTimer = undefined
        return
      }
      if (prev !== true || offlineTimer !== undefined) return
      offlineTimer = timers.setTimeout(() => {
        offlineTimer = undefined
        if (lastLive === false) stopCurrent('下播，停止播放')
      }, CUE_LIMITS.offlineStopDelayMs)
    },

    getStatus,
    notify,

    isEchoWindow() {
      try {
        return inEchoWindow(timers.now(), deps.getSettings())
      } catch {
        // 读不到设置时按“正在播放”判断，不抛错
        return current !== undefined
      }
    },

    dispose() {
      if (offlineTimer !== undefined) timers.clearTimeout(offlineTimer)
      offlineTimer = undefined
      if (current) {
        safe('停止播放', () => deps.player.stop(current?.playId))
        clearTimer(current)
        current = undefined
      }
      trigger.reset()
    }
  }
}
