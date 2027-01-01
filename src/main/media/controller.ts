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
 * - 没收到“播完”也停得下来：按时长 + 3 秒停；超过 10 分钟的，要看到播放位置一直往前走才继续等，
 *   10 分钟没往前走就停（不知道时长的也是 10 分钟）。按设定秒数切回的（多久切回）等到点。
 *   运营在 OBS 里暂停、往回拖、重新播放的跟着他：暂停的时间不算（停着不动最多 10 分钟），往回跳了按新位置重新算。
 *   快播完时位置又回到前面的是媒体源自己在循环，不算还没播完。
 * - 停止口令：正在播放时，识别结果（先挖掉素材自己说的话）里包含停止口令就停。回声保护期不挡它，暂停期间也认
 *   （停比播安全）；中间结果一出现就停，不等一句话说完。每次因口令停止记一条日志，写明听到的是哪个词。
 * - 下播：引擎的开播时间变成“没开播”并且持续 10 秒（页面刷新时会短暂读不到），停止正在播的。
 * - 模型判断（CLAUDE.md 第 28 条，开关默认关）：语音命中触发词、过了暂停和冷却这些规则以后，问模型“是不是真要播”，
 *   模型说不播就不播；超时（1.5 秒）、出错按原来的规则直接播；没填接口、没开播不问，直接播。停止口令、手动播放不问。
 *   等模型的时候算“忙”：别的触发词不排队；被接管、点停止、手动播放、说停止口令的，这一条不再播。
 *   说到触发词就播（中间结果提前触发）时，拿已经说出来的半句去问、并告诉模型“还没说完”，不等这句话说完：
 *   等说完要多等约 0.8 秒，再加上模型最多 1.5 秒就太慢了；而“不用”“有人问”这类决定播不播的话大多在触发词前面或就在半句里。
 *   每次问模型记一条操作日志（模型怎么判、用时、按谁走）。
 *
 * 错误处理：主进程里没人接的异常会触发一键接管，所以这里所有对外回调都包了 try/catch。
 */
import { createCueTrigger, type CueAsrResult } from './trigger'
import { isPlayable, matchStopWord, type CueMatch } from './match'
import { cueCountdownSec, readableDuration } from './countdown'
import type { MediaJudgeInput, MediaJudgeOutcome } from './intentJudge'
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
  /** 有这个就是一条“模型判断”的日志：模型怎么判、用时、最后按谁走 */
  judge?: { play: boolean; by: 'model' | 'rule'; ms: number; why?: string; error?: string }
  /** 等模型时就被接管、停止了：没播过，别和“播到一半停了”混在一起 */
  judgeCancelled?: boolean
}

/** 模型判断（app 层把开关和模型接进来） */
export interface ControllerJudge {
  /** 开播配置里“判断主播意思 · 播素材”开着没有（每次现读） */
  enabled(): boolean
  configured(): boolean
  judge(input: MediaJudgeInput, signal?: AbortSignal): Promise<MediaJudgeOutcome>
}

export interface PlayerPort {
  /** 把指令发给播放窗口；窗口没开时负责打开（打开期间的指令要排着，开好再发） */
  play(command: PlayCommand): void
  stop(playId?: string): void
  isOpen(): boolean
  /** 播放窗口是不是在“调整”状态 */
  isAdjusting?(): boolean
}

export interface VoiceMatch extends CueMatch {
  /** 只有动态挑选的素材才需要等模型后再核对。 */
  stillCurrent?(): boolean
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
  /** 交给播放器前保留本机文件令牌，结束后释放，供货号素材在换库期间继续读取。 */
  onPlayingFile?(token: string | undefined): void
  timers?: Timers
  /** 发出播放指令后多久还没开始就算失败，默认 5000 */
  startTimeoutMs?: number
  /** 没看到素材在往前播，最多等多久就停，默认 10 分钟。位置一直往前走的、按设定秒数切回的不受它限制 */
  maxPlayMs?: number
  /** 模型判断“是不是真要播”；不传就不问 */
  judge?: ControllerJudge
  /**
   * 货号素材（S 路，见 product/voice.ts）：每条识别结果在素材触发词处理完以后都问一下，taken 是这句话已经命中了素材。
   * 返回一条现做的素材条目时，和命中触发词的素材走同一条路（暂停、模型判断、冷却、开始播放）。
   */
  voiceExtra?(result: CueAsrResult, info: { guarded: boolean; taken: boolean }): VoiceMatch | null
}

interface Current {
  playId: string
  cue: MediaCue
  origin: PlayOrigin
  since: number
  started: boolean
  timer?: unknown
  /** 预计播完的时间（算倒计时用，见 countdown.ts）；拿不准为 undefined */
  endsAt?: number
  /** 播到哪了（报上来的位置，只跟着往前走；确认是运营往回拖的才往回） */
  position: number
  /** 快播完了：这之后位置又回到前面，是媒体源自己在循环 */
  nearEnd?: boolean
  nearEndTimer?: unknown
  /** 往回跳过几次 */
  rewinds: number
  /** 上次暂停时播到哪：停在同一个地方只宽限一次 */
  pausedAt?: number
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

/** 到了该播完的时候，再多等这么久还没报“播完”就自己停 */
const END_SLACK_MS = 3000
/** 离播完只剩这么久就算“快播完了” */
const NEAR_END_MS = 1000
/** 往回跳最多跟这么多次。时长读错的又在循环，看起来就像一直有人往回拖，不能永远跟下去 */
const MAX_REWINDS = 10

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
  /** 正在等模型判断的那一条 */
  let pending: { cue: MediaCue; origin: PlayOrigin; ctrl: AbortController; sentenceId: string } | undefined
  /** 最近说完的几句（给模型当上下文） */
  const history: Array<{ sentenceId: string; text: string; at: number }> = []
  const HISTORY_MS = 30_000
  const HISTORY_MAX = 5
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
            playing: {
              playId: current.playId,
              cueId: current.cue.id,
              name: current.cue.name,
              kind: current.cue.source.type,
              origin: current.origin,
              since: current.since,
              started: current.started,
              loop: current.cue.loop === true,
              ...countdownView(current)
            }
          }
        : {}),
      paused,
      voiceTrigger,
      tts,
      playerOpen,
      ...(playerAdjusting ? { playerAdjusting } : {}),
      ...(transparencyProblem ? { transparencyProblem } : {}),
      ...(obs ? { obs } : {}),
      ...(pending ? { judging: { cueId: pending.cue.id, name: pending.cue.name } } : {}),
      ...(last ? { last } : {})
    }
  }
  const notify = (): void => safe('推送状态', () => deps.onStatus?.(getStatus()))

  const clearTimer = (c: Current): void => {
    if (c.timer !== undefined) timers.clearTimeout(c.timer)
    c.timer = undefined
    if (c.nearEndTimer !== undefined) timers.clearTimeout(c.nearEndTimer)
    c.nearEndTimer = undefined
  }

  /** 到这么久还没收到“播完”就停。只传时间段、不传时刻：系统时间被改了也不影响 */
  const armEnd = (c: Current, ms: number, status: MediaLogStatus = 'succeeded', detail = '没收到播放结束的消息，按时长算播完'): void => {
    clearTimer(c)
    c.timer = timers.setTimeout(() => {
      if (current !== c) return
      safe('停止播放', () => deps.player.stop(c.playId))
      finish(c, status, detail)
    }, ms)
  }

  /** 知道还剩多久：到点再多等一会儿就停。超过 10 分钟的先只等 10 分钟，看到它在往前播再往后挪 */
  const armLeft = (c: Current, left: number): void => {
    armEnd(c, Math.min(left, maxPlayMs) + END_SLACK_MS)
    c.nearEnd = left <= NEAR_END_MS
    if (!c.nearEnd) c.nearEndTimer = timers.setTimeout(() => (c.nearEnd = true), left - NEAR_END_MS)
  }

  const setEndsAt = (c: Current, endsAt: number | undefined): void => {
    // 只在变化明显（超过 200 毫秒）时推一次状态，免得每次进度都推
    if (endsAt === c.endsAt || (endsAt !== undefined && c.endsAt !== undefined && Math.abs(endsAt - c.endsAt) <= 200)) return
    c.endsAt = endsAt
    notify()
  }

  const release = (c: Current): void => {
    if (current !== c) return
    clearTimer(c)
    current = undefined
    if (c.cue.playMode !== 'obs' || c.cue.obs?.localFile) safe('释放播放文件', () => deps.onPlayingFile?.(undefined))
  }

  const finish = (c: Current, status: MediaLogStatus, detail?: string): void => {
    if (current !== c) return
    release(c)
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
    // 只有按货号换文件才用本机路径。和播放窗口一样，在交给 OBS 前重新核对扫描令牌。
    if (target.localFile && (!cue.source.file || deps.resolveFile(cue.source.file) !== target.localFile)) {
      return fail(cue, origin, '货号素材文件已变化或无法读取，请重新扫描，画面没切')
    }
    const c: Current = { playId: `play-${++seq}`, cue, origin, since: timers.now(), started: false, position: -1, rewinds: 0 }
    current = c
    lastPlayedAt.set(cue.id, c.since)
    try {
      if (target.localFile) deps.onPlayingFile?.(cue.source.file)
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
      release(c)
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
    // OBS 没连上或场景不存在时由 OBS 那边报失败，不会退回播放窗口
    if (cue.playMode === 'obs') return startObs(cue, origin)
    const file = cue.source.file
    if (!file) return fail(cue, origin, cue.source.type === 'tts' ? '文字还没合成成音频（检查语音合成密钥和网络后重新保存）' : '没有选素材文件')
    const path = deps.resolveFile(file)
    if (!path) return fail(cue, origin, `素材文件找不到了（${cue.source.type === 'tts' ? '合成的音频' : cue.source.originalName || file}），请重新选择或重新保存`)
    let url: string
    try {
      url = deps.urlFor(file)
    } catch (e) {
      // 素材播放服务的问题，不是播放窗口打不开
      return fail(cue, origin, errText(e))
    }
    const settings = deps.getSettings()
    const c: Current = { playId: `play-${++seq}`, cue, origin, since: timers.now(), started: false, position: -1, rewinds: 0 }
    current = c
    lastPlayedAt.set(cue.id, c.since)
    try {
      deps.onPlayingFile?.(file)
      deps.player.play({
        playId: c.playId,
        cueId: cue.id,
        name: cue.name,
        kind: cue.source.type === 'video' ? 'video' : 'audio',
        url,
        volume: Math.min(1, Math.max(0, cue.volume / 100)),
        output: { ...settings.output },
        loop: cue.loop === true
      })
    } catch (e) {
      release(c)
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

  /** 不再等模型：这一条不播，记一条日志 */
  const cancelPending = (detail: string): void => {
    const p = pending
    if (!p) return
    pending = undefined
    p.ctrl.abort()
    log({ at: timers.now(), cueId: p.cue.id, name: p.cue.name, kind: p.cue.source.type, origin: p.origin, status: 'cancelled', judgeCancelled: true, detail: `等模型判断时${detail}，这一条不播` })
    notify()
  }

  const contextFor = (sentenceId: string, now: number): string[] =>
    history
      .filter((h) => h.sentenceId !== sentenceId && now - h.at <= HISTORY_MS)
      .slice(-HISTORY_MAX)
      .map((h) => h.text)

  /** 语音命中、规则都过了：要不要先问模型 */
  const voiceStart = ({ cue, stillCurrent }: VoiceMatch, origin: PlayOrigin & { type: 'voice' }, result: CueAsrResult): void => {
    const judge = deps.judge
    let ask = false
    safe('读模型判断开关', () => {
      // 没开播不问（CLAUDE.md 第 16、28 条）；没填接口不问，直接按规则播
      ask = !!judge && judge.enabled() && judge.configured() && lastLive === true
    })
    if (!ask || !judge) {
      start(cue, origin)
      return
    }
    const p = { cue, origin, ctrl: new AbortController(), sentenceId: result.sentenceId }
    pending = p
    notify()
    const input: MediaJudgeInput = { text: result.text, partial: !result.isFinal, context: contextFor(result.sentenceId, timers.now()), cueName: cue.name, trigger: origin.trigger }
    const run = async (): Promise<void> => {
      const since = timers.now()
      let r: MediaJudgeOutcome
      try {
        r = await judge.judge(input, p.ctrl.signal)
      } catch {
        // 接口异常和超时共用同一条回退路径，不能跳过接管和商品核对。
        r = { ok: false, kind: 'error', error: '模型判断出错', ms: timers.now() - since }
      }
      if (pending !== p) return // 等的时候被接管、停止、换了，已经记过
      if (!r.ok && r.kind === 'aborted') return cancelPending('判断被取消')
      if (deps.isPaused()) return cancelPending('一键接管')
      if (!deps.getSettings().voiceTrigger) return cancelPending('已关闭语音触发')
      if (stillCurrent && (!lastLive || !stillCurrent())) return cancelPending('讲解商品或可用素材已变化')
      pending = undefined
      const base = { at: timers.now(), cueId: cue.id, name: cue.name, kind: cue.source.type, origin }
      if (r.ok) {
        log({ ...base, status: r.play ? 'succeeded' : 'blocked', judge: { play: r.play, by: 'model', ms: r.ms, ...(r.why ? { why: r.why } : {}) } })
        if (!r.play) {
          notify()
          return
        }
      } else {
        log({ ...base, status: 'succeeded', judge: { play: true, by: 'rule', ms: r.ms, error: r.error } })
      }
      start(cue, origin)
    }
    void run().catch((e: unknown) => {
      if (pending === p) cancelPending('无法核对播放条件')
      console.error('[media] 核对或播放素材出错:', e)
    })
  }

  /** 状态里的倒计时：提词屏那两个这条没开就不给，开了但拿不准还剩多久就只给 countdownSec；控制台的知道就给 */
  const countdownView = (c: Current): { countdownSec?: number; endsAt?: number; consoleEndsAt?: number } => {
    let sec: number | undefined
    safe('读倒计时设置', () => {
      sec = cueCountdownSec(c.cue, deps.getSettings().countdown)
    })
    return {
      ...(sec !== undefined ? { countdownSec: sec } : {}),
      ...(c.endsAt !== undefined ? { ...(sec !== undefined ? { endsAt: c.endsAt } : {}), consoleEndsAt: c.endsAt } : {})
    }
  }

  /** 从 at 到现在还没过 ms。系统时间往回调过（at 跑到后面去了）就算过了，不然要等到时间追上来 */
  const within = (at: number, now: number, ms: number): boolean => now >= at && now - at < ms
  const inEchoWindow = (now: number, settings: MediaCueSettings): boolean => current !== undefined || within(lastEndedAt, now, settings.echoGuardMs)

  const findCue = (id: string): MediaCue | undefined => deps.getSettings().cues.find((c) => c.id === id)

  return {
    pushAsr(result) {
      safe('处理识别结果', () => {
        if (!result || typeof result.text !== 'string' || typeof result.sentenceId !== 'string') return
        const settings = deps.getSettings()
        if (result.isFinal && result.text.trim()) {
          history.push({ sentenceId: result.sentenceId, text: result.text, at: timers.now() })
          if (history.length > 20) history.splice(0, history.length - 20)
        }
        // 停止口令：只在正在播放（或在等模型判断）时认；不管语音触发开没开、引擎暂没暂停、在不在回声保护期
        if (current || pending) {
          const word = matchStopWord(result.text, settings.stopWords, settings.cues)
          if (word) {
            cancelPending(`听到停止口令“${word}”`)
            stopCurrent(`听到停止口令“${word}”（主播说：“${result.text}”）`)
            // 这句话剩下的结果不再拿去匹配触发词
            trigger.push(result, settings.cues, { guarded: true, stableInterims: settings.stableInterims })
            deps.voiceExtra?.(result, { guarded: true, taken: true })
            return
          }
        }
        if (!settings.voiceTrigger) return
        const now = timers.now()
        const guarded = inEchoWindow(now, settings)
        const own = trigger.push(result, settings.cues, { guarded, stableInterims: settings.stableInterims })
        const extra = deps.voiceExtra?.(result, { guarded, taken: !!own }) ?? null
        const hit = own ?? extra
        if (!hit) return
        const origin: PlayOrigin = { type: 'voice', text: result.text, trigger: hit.trigger }
        const base = { at: now, cueId: hit.cue.id, name: hit.cue.name, kind: hit.cue.source.type, origin, status: 'blocked' as const }
        if (deps.isPaused()) {
          log({ ...base, detail: '已暂停（一键接管中），语音不触发' })
          return
        }
        if (pending) {
          log({ ...base, detail: `正在等模型判断“${pending.cue.name}”，这一条不排队` })
          return
        }
        const prev = lastPlayedAt.get(hit.cue.id)
        const cooldownMs = hit.cue.cooldownSec * 1000
        if (prev !== undefined && within(prev, now, cooldownMs)) {
          log({ ...base, detail: `冷却中，还要 ${Math.ceil((cooldownMs - (now - prev)) / 1000)} 秒` })
          return
        }
        if (!isPlayable(hit.cue)) return
        voiceStart(hit, origin as PlayOrigin & { type: 'voice' }, result)
      })
    },

    play(cueId) {
      const cue = findCue(cueId)
      if (!cue) return { ok: false, message: '找不到这条素材（可能还没保存）' }
      cancelPending('运营手动播放了另一条')
      stopCurrent('被手动播放的另一条打断')
      return start(cue, { type: 'manual' })
    },

    stop() {
      cancelPending('运营点了停止播放')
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
        if (report.type === 'progress') {
          // 循环的结束时间是“循环最长时长”，不跟着视频位置走
          if (c.cue.loop || !c.started) return
          if (report.paused) {
            if (c.pausedAt !== c.position) {
              c.pausedAt = c.position
              c.nearEnd = false
              armEnd(c, maxPlayMs, 'cancelled', `在 OBS 里暂停了 ${Math.round(maxPlayMs / 60_000)} 分钟没接着播，已停`)
            }
            return setEndsAt(c, undefined)
          }
          const d = readableDuration(report.durationMs)
          const p = report.positionMs
          // 拿不准还剩多久。停的时间不动
          if (d === undefined || p === undefined || !Number.isFinite(p)) return setEndsAt(c, undefined)
          if (p <= c.position) {
            // 卡着不动的、循环又从头来的，不能把停的时间往后挪，不然永远停不下来。离播完还远就往回跳了一截的，才是运营在 OBS 里往回拖
            if (c.nearEnd || c.position - p < 1000 || c.rewinds >= MAX_REWINDS) return
            c.rewinds++
          }
          c.position = p
          const left = Math.max(0, d - p)
          if (left > 0 || !c.nearEnd) armLeft(c, left)
          setEndsAt(c, timers.now() + left)
          return
        }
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
            c.endsAt = timers.now() + minutes * 60_000
          } else {
            const d = readableDuration(report.durationMs)
            const fallback = c.cue.unknownDurationSec ? Math.min(c.cue.unknownDurationSec * 1000, maxPlayMs) : maxPlayMs
            // 知道时长：开始 + 时长；不知道但设了“最多播多久”：到那时调度会停，也算确定；只有 10 分钟兜底时不显示倒计时
            c.endsAt = d !== undefined ? timers.now() + d : c.cue.unknownDurationSec ? timers.now() + fallback : undefined
            if (d === undefined) armEnd(c, fallback)
            // 按设定秒数切回的后面不报进度，直接等到点
            else if (report.timed) armEnd(c, d + END_SLACK_MS)
            else armLeft(c, d)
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
      // OBS 切场景的不在播放窗口里放，窗口关了、崩了和它无关。当成停了的话，就没人再让 OBS 切回去了
      if (current && current.cue.playMode !== 'obs') finish(current, 'cancelled', '播放窗口被关掉了')
      else notify()
    },

    onEngineMode(mode) {
      const prev = lastMode
      lastMode = mode
      if (mode === 'paused' && prev !== 'paused') {
        cancelPending('一键接管')
        stopCurrent('一键接管，停止播放')
      }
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
        if (lastLive === false) {
          cancelPending('下播')
          stopCurrent('下播，停止播放')
        }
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
      if (pending) {
        pending.ctrl.abort()
        pending = undefined
      }
      if (offlineTimer !== undefined) timers.clearTimeout(offlineTimer)
      offlineTimer = undefined
      if (current) {
        const c = current
        safe('停止播放', () => deps.player.stop(c.playId))
        release(c)
      }
      trigger.reset()
    }
  }
}
