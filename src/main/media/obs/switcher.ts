/**
 * “OBS 切场景”这种播放方式：调度那边看来和播放窗口一样是一个播放端口（play / stop），播放结果用同样的报告回去。
 *
 * 播放：记下 OBS 现在的节目场景 → 切到素材的场景 →（填了媒体来源）让它从头播 → 报“开始了”。
 * 停下：切回刚才记下的场景。停下的原因和播放窗口一样由调度决定（停止口令、点停止、一键接管、下播、到最长时长），
 * 这里只负责切回。另外这几种情况由这里报给调度：
 * - 不循环、填了媒体来源：OBS 报这个来源播完（MediaInputPlaybackEnded）→ 切回，报“播完”。
 * - 不循环、没填媒体来源：到设定秒数 → 切回，报“播完”。
 * - 循环：画面循环靠 OBS 里媒体来源自己勾“循环”。万一没勾、它播完了，这里再让它从头播一次，画面不会停在最后一帧。
 * - 运营自己在 OBS 里切到了别的场景：当作已停止（报“中途停止”），不再切回去抢。
 * - 播放中 OBS 断了：报“中途停止”并告警，请运营在 OBS 里手动切回。
 * OBS 没连上、场景不存在：不切，报失败（调度会告警一句人话），不会悄悄退回播放窗口。
 * OBS 卡住没回话，不等于没做：它缓过来以后会照做。所以切场景、换文件没等到回话的，都补一条切回去、换回去的。
 *
 * 货号素材（指令里带 obs.localFile）多一步：切过去之前，先读出指定媒体源（只认 OBS 的“媒体源” ffmpeg_source）的设置记下原值
 *（GetInputSettings），再把它的 local_file 换成找到的文件、looping 关掉、is_local_file 打开（SetInputSettings，overlay）；
 * 停下切回原场景以后，把这三项换回原来的值，OBS 里的工程保持运营原来的样子。只改这一个媒体源的这三项，别的什么都不动。
 * 运营在 OBS 里自己切走了：画面已经不在这个场景上，照样换回原值；OBS 说切不回（场景还停在素材场景）时不换回，免得画面突变；
 * 和 OBS 断了：换不回，记日志。
 *
 * 只做“读 / 切节目场景、重启媒体来源、读媒体时长、读 / 改那一个媒体源的文件、听事件”，不改推流设置、不开始或停止推流。
 */
import type { Timers } from '../controller'
import { realTimers } from '../controller'
import { readableDuration } from '../countdown'
import type { createMediaPins } from '../product/mediaPins'
import type { PlayCommand, PlayerReport } from '../types'
import { withoutRetry, type ObsConnection } from './connection'
import { MEDIA_RESTART, STATUS } from './protocol'

/** OBS 的“媒体源” */
export const FFMPEG_SOURCE = 'ffmpeg_source'
/** 换文件时动的字段在 OBS 里的默认值（obs-ffmpeg-source.c 的 obs_data_set_default_*；GetInputSettings 不返回默认值） */
const MEDIA_DEFAULTS = { local_file: '', is_local_file: true, looping: false }
type MediaFileSettings = typeof MEDIA_DEFAULTS

const fileName = (p: string): string => p.split(/[\\/]/).pop() ?? p

export interface ObsSwitchLog {
  at: number
  /** 给人看的一句话，比如：OBS 切场景“直播” → “离开画面”（语音触发） */
  summary: string
  ok: boolean
  detail?: string
}

export interface ObsSwitcherOptions {
  connection: ObsConnection
  mediaPins?: Pick<ReturnType<typeof createMediaPins>, 'hold' | 'reconcile'>
  onReport(report: PlayerReport): void
  /** 每次切换（切过去、切回来）记一条 */
  onSwitchLog?(entry: ObsSwitchLog): void
  /** 切回失败这类要运营处理的事 */
  onAlert?(message: string): void
  /** 画面确认已经不在素材场景上了（软件切回、运营手动切走）：上面那条告警可以收掉 */
  onAlertSettled?(): void
  timers?: Timers
}

interface Current {
  playId: string
  name: string
  scene: string
  mediaInput?: string
  loop: boolean
  durationSec: number
  /** 切过去之前的节目场景（停下时切回它） */
  prev?: string
  /** 已经切到素材场景了 */
  switched: boolean
  /** 切的过程中被叫停了：切完马上切回 */
  stopRequested: boolean
  timer?: unknown
  /** 有它时“播完”不算：自己刚发了“从头播”，OBS 重启媒体时可能报一次。用定时器清，不比时刻，系统时间被改了也不影响 */
  ignoreEnded?: unknown
  /** 货号素材：要换成的文件 */
  localFile?: string
  /** 换文件之前媒体源的原值（换过了、或者可能换了才有） */
  restore?: MediaFileSettings
  settleFile?(restored: boolean): void
  /** 读真实播放位置的定时器（算倒计时用） */
  progressTimers?: unknown[]
  /** 隔一会儿读一次的那个 */
  progressTick?: unknown
}

export interface ObsSwitcher {
  play(command: PlayCommand): void
  stop(playId?: string): void
  /** 现在在不在用 OBS 播（给状态用） */
  activePlayId(): string | undefined
  /** 和 OBS 的连接断了（app 层在状态从“已连上”变成别的时调）：播放中就报“中途停止”并告警 */
  connectionLost(): void
  dispose(): void
}

const errText = (e: unknown): string => (e instanceof Error ? e.message : String(e))
const codeOf = (e: unknown): number => (typeof e === 'object' && e !== null && 'code' in e ? Number((e as { code: unknown }).code) : 0)

export function createObsSwitcher(options: ObsSwitcherOptions): ObsSwitcher {
  const { connection, mediaPins } = options
  const pendingFiles = new Map<string, Promise<void>>()
  const timers = options.timers ?? realTimers
  let current: Current | undefined
  /** 最近一条让 OBS 切走、还没确认切回来的。紧接着播下一条时，读到的“现在的场景”可能是它的素材场景，不能当成该切回的场景 */
  let away: Current | undefined
  /** 提过“画面可能还停在素材场景”，还没确认切走 */
  let stuck = false

  const report = (r: PlayerReport): void => {
    try {
      options.onReport(r)
    } catch (e) {
      console.error('[obs] 报告回调出错:', errText(e))
    }
  }
  const log = (summary: string, ok: boolean, detail?: string): void => {
    try {
      options.onSwitchLog?.({ at: timers.now(), summary, ok, ...(detail ? { detail } : {}) })
    } catch (e) {
      console.error('[obs] 写日志出错:', errText(e))
    }
  }
  const alert = (message: string): void => {
    stuck = true
    try {
      options.onAlert?.(message)
    } catch (e) {
      console.error('[obs] 告警出错:', errText(e))
    }
  }
  /** 画面不在素材场景上了 */
  const leftScene = (): void => {
    away = undefined
    if (!stuck) return
    stuck = false
    try {
      options.onAlertSettled?.()
    } catch (e) {
      console.error('[obs] 收告警出错:', errText(e))
    }
  }
  const clearTimer = (c: Current): void => {
    if (c.timer !== undefined) timers.clearTimeout(c.timer)
    c.timer = undefined
    for (const t of c.progressTimers ?? []) timers.clearTimeout(t)
    c.progressTimers = undefined
    if (c.progressTick !== undefined) timers.clearTimeout(c.progressTick)
    c.progressTick = undefined
    if (c.ignoreEnded !== undefined) timers.clearTimeout(c.ignoreEnded)
    c.ignoreEnded = undefined
  }
  const restartMedia = (c: Current): Promise<unknown> => {
    if (c.ignoreEnded !== undefined) timers.clearTimeout(c.ignoreEnded)
    c.ignoreEnded = timers.setTimeout(() => (c.ignoreEnded = undefined), 1000)
    return connection.request('TriggerMediaInputAction', { inputName: c.mediaInput, mediaAction: MEDIA_RESTART })
  }

  /**
   * 倒计时（RD-0037）：听媒体源播完再切回的，播放中隔一会儿读一次真实播放位置报给调度，让结束时间跟着 OBS 实际播到哪里走。
   * OBS 的“从头播”要到下一帧才生效，切过去后马上读常常还是“播完了”、没有时长：没读到时长就每秒再读，读到了每 5 秒读一次，
   * 结束前 5 秒、2.5 秒各再读一次。读不到、或者媒体没在播（卡住、播完）就报“拿不准”，界面不显示还剩多久；
   * 运营在 OBS 里按了暂停的单独报，暂停的时间不算。
   * 按设定秒数切回的，结束时间就是切回的时间，不用读。
   */
  const watchProgress = (c: Current, firstMs: number | undefined): void => {
    const input = c.mediaInput
    if (!input) return
    const poll = (): void => {
      if (current !== c) return
      connection
        .request<{ mediaState?: string; mediaDuration?: number | null; mediaCursor?: number | null }>('GetMediaInputStatus', { inputName: input })
        .then((st) => {
          if (current !== c) return
          const durationMs = readableDuration(st.mediaDuration)
          const positionMs = st.mediaCursor
          if (st.mediaState === 'OBS_MEDIA_STATE_PAUSED') {
            report({ type: 'progress', playId: c.playId, paused: true })
            return
          }
          if (st.mediaState !== 'OBS_MEDIA_STATE_PLAYING' || typeof positionMs !== 'number' || durationMs === undefined) {
            report({ type: 'progress', playId: c.playId })
            return
          }
          if (!known) {
            known = true
            nearEnd(durationMs - positionMs)
          }
          report({ type: 'progress', playId: c.playId, positionMs, durationMs })
        })
        .catch(() => {
          if (current === c) report({ type: 'progress', playId: c.playId })
        })
    }
    const nearEnd = (leftMs: number): void => {
      c.progressTimers = [Math.min(1500, leftMs / 2), leftMs - 5000, leftMs - 2500].filter((ms) => ms > 0).map((ms) => timers.setTimeout(poll, ms))
    }
    const tick = (): void => {
      c.progressTick = timers.setTimeout(() => {
        if (current !== c) return
        poll()
        tick()
      }, known ? 5000 : 1000)
    }
    let known = firstMs !== undefined
    if (firstMs !== undefined) nearEnd(firstMs)
    tick()
  }

  const programScene = async (): Promise<string | undefined> => {
    const r = await connection.request<{ sceneName?: string; currentProgramSceneName?: string }>('GetCurrentProgramScene')
    return r.sceneName ?? r.currentProgramSceneName
  }

  /** 货号素材：把媒体源的文件换回原来的（画面已经不在素材场景上时才调） */
  const restoreFile = (c: Current): void => {
    const original = c.restore
    if (!original || !c.mediaInput) return
    c.restore = undefined
    const input = c.mediaInput
    connection
      .request('SetInputSettings', { inputName: input, inputSettings: { ...original }, overlay: true })
      .then(() => {
        c.settleFile?.(true)
        log(`OBS 媒体源“${input}”换回原来的文件${original.local_file ? `“${fileName(original.local_file)}”` : '（原来没有文件）'}`, true)
      })
      .catch((e: unknown) => {
        c.settleFile?.(false)
        log(`OBS 媒体源“${input}”没换回原来的文件`, false, errText(e))
      })
  }

  /** OBS 已经不在上一条的素材场景上了（切回请求没等到回话、断线后运营自己切走的）：忘掉它，以后停在那个场景是运营自己切过去的 */
  const forgetAway = (scene?: string): void => {
    if (away && away !== current && scene && scene !== away.scene) leftScene()
  }

  /** 切回记下的场景，切回成功后换回媒体源的文件。reason 写进日志 */
  const switchBack = (c: Current, reason: string): void => {
    if (!c.switched || !c.prev) {
      restoreFile(c)
      return
    }
    const prev = c.prev
    c.switched = false
    connection
      .request('SetCurrentProgramScene', { sceneName: prev })
      .then(() => {
        if (away === c) leftScene()
        log(`OBS 切回场景“${prev}”（${reason}）`, true)
        restoreFile(c)
      })
      .catch((e: unknown) => {
        const why = codeOf(e) === STATUS.ResourceNotFound ? `OBS 里已经没有场景“${prev}”了` : errText(e)
        log(`OBS 切回场景“${prev}”失败（${reason}）`, false, why)
        alert(`OBS 没切回“${prev}”：${why}。画面可能还停在“${c.scene}”，请在 OBS 里手动切回`)
        // 没回话的排在后面换回；明确没切回的画面还在素材场景上，换了会突变
        if (codeOf(e) === 0) restoreFile(c)
        else c.settleFile?.(false)
      })
  }

  const finish = (c: Current, r: PlayerReport, backReason?: string): void => {
    if (current !== c) return
    clearTimer(c)
    current = undefined
    if (backReason) switchBack(c, backReason)
    else if (!c.switched) restoreFile(c)
    report(r)
  }

  const readFileSettings = async (input: string): Promise<MediaFileSettings> => {
    let got: { inputSettings?: Record<string, unknown>; inputKind?: string }
    try {
      got = await connection.request<{ inputSettings?: Record<string, unknown>; inputKind?: string }>('GetInputSettings', { inputName: input })
    } catch (e) {
      throw new Error(codeOf(e) === STATUS.ResourceNotFound ? `OBS 里没有叫“${input}”的来源，画面没切` : `读不到 OBS 里“${input}”的设置，画面没切：${errText(e)}`)
    }
    if (got.inputKind && got.inputKind !== FFMPEG_SOURCE) throw new Error(`OBS 里的“${input}”不是“媒体源”（是 ${got.inputKind}），换不了文件，画面没切。请在素材场景里加一个“媒体源”`)
    const s = got.inputSettings
    if (!got.inputKind || !s || typeof s !== 'object' || Array.isArray(s) || ('local_file' in s && typeof s['local_file'] !== 'string')) {
      throw new Error(`读不到 OBS 里“${input}”的文件设置，画面没切`)
    }
    return {
      local_file: typeof s['local_file'] === 'string' ? s['local_file'] : MEDIA_DEFAULTS.local_file,
      is_local_file: typeof s['is_local_file'] === 'boolean' ? s['is_local_file'] : MEDIA_DEFAULTS.is_local_file,
      looping: typeof s['looping'] === 'boolean' ? s['looping'] : MEDIA_DEFAULTS.looping
    }
  }

  /** 货号素材：读原值、换文件。失败时抛出给运营看的话 */
  const setFile = async (c: Current, localFile: string): Promise<void> => {
    const input = c.mediaInput
    if (!input) throw new Error('没填 OBS 里媒体源的名字，换不了文件，画面没切')
    // 同一来源连续换片，等上一条换回后再读原值，免得播完又挂上上一条缓存。
    const pending = pendingFiles.get(input)
    if (pending) await pending
    if (current !== c) return
    const original = await readFileSettings(input)
    if (current !== c) return
    const release = mediaPins?.hold(connection.status().url, input, original.local_file, localFile)
    if (release) {
      const settled = new Promise<void>((resolve) => {
        c.settleFile = (restored) => {
          c.settleFile = undefined
          pendingFiles.delete(input)
          resolve()
          if (restored) release()
        }
      })
      pendingFiles.set(input, settled)
    }
    c.restore = original
    try {
      await connection.request('SetInputSettings', { inputName: input, inputSettings: { local_file: localFile, is_local_file: true, looping: false }, overlay: true })
    } catch (e) {
      // OBS 明确说没换成的不用换回；没回话的留着原值，由调用的地方补一条换回去的
      if (codeOf(e) !== 0) {
        c.restore = undefined
        c.settleFile?.(true)
      }
      throw new Error(`OBS 里“${input}”的文件没换成，画面没切：${errText(e)}`)
    }
    log(`OBS 媒体源“${input}”换成文件“${fileName(localFile)}”（播放素材“${c.name}”）`, true)
  }

  const start = async (c: Current): Promise<void> => {
    const fail = (message: string): void => {
      restoreFile(c)
      if (current !== c) return
      clearTimer(c)
      current = undefined
      log(`OBS 切到场景“${c.scene}”失败`, false, message)
      report({ type: 'error', playId: c.playId, message })
    }
    if (connection.status().state !== 'connected') {
      const why = connection.status().message
      fail(`OBS 没连上，画面没切。${why ? withoutRetry(why) : '请在素材设置里打开 OBS 连接并点“测试连接”'}`)
      return
    }
    try {
      // 问之前就记下：等回话的时候上一条可能刚好切回来了，读到的却还是它的素材场景
      const last = away
      const now = await programScene()
      if (current !== c) return
      const prev = now === last?.scene ? last?.prev : now
      if (!prev) return fail('读不到 OBS 现在的场景，画面没切')
      if (prev === c.scene) return fail(`OBS 现在就在“${c.scene}”这个场景，不知道播完该切回哪个场景，所以没切。请先在 OBS 里切回平时直播的场景`)
      c.prev = prev
      if (c.localFile) {
        try {
          await setFile(c, c.localFile)
        } catch (e) {
          return fail(errText(e))
        }
        if (current !== c || c.stopRequested) {
          restoreFile(c)
          return
        }
      }
      const before = away
      away = c
      try {
        await connection.request('SetCurrentProgramScene', { sceneName: c.scene })
      } catch (e) {
        if (codeOf(e) !== 0) away = before
        else if (connection.status().state === 'connected') {
          c.switched = true
          switchBack(c, 'OBS 没回应，怕它晚点才切过去')
        }
        throw e
      }
      c.switched = true
      log(`OBS 切场景“${prev}” → “${c.scene}”（播放素材“${c.name}”）`, true)
      if (current !== c || c.stopRequested) {
        // 切的过程中被叫停（一键接管等）：马上切回
        switchBack(c, '切的过程中被停止')
        return
      }
      let durationMs: number | undefined
      /** 听媒体源播完再切回（没有按秒数切回的定时器） */
      let followMedia = !c.loop && !!c.mediaInput
      if (c.mediaInput) {
        try {
          await restartMedia(c)
        } catch (e) {
          const why = codeOf(e) === STATUS.ResourceNotFound ? `OBS 里没有叫“${c.mediaInput}”的来源` : errText(e)
          report({ type: 'warn', playId: c.playId, message: `素材“${c.name}”：媒体来源没能从头播（${why}），画面已经切过去了` })
        }
        if (current !== c) return
        if (!c.loop) {
          // 刚换了文件时 OBS 可能还没读出时长，过一会儿再读一次
          for (let i = 0; i < (c.localFile ? 2 : 1) && durationMs === undefined; i++) {
            if (i > 0) await new Promise<void>((ok) => timers.setTimeout(ok, 800))
            if (current !== c) return
            try {
              const st = await connection.request<{ mediaDuration?: number | null }>('GetMediaInputStatus', { inputName: c.mediaInput })
              durationMs = readableDuration(st.mediaDuration)
            } catch {
              // 读不到时长不要紧，等“播完”事件
            }
          }
        }
        // 货号素材（换了文件）读不到时长：按设置的最长秒数切回，不等调度那边的 10 分钟兜底
        if (c.localFile && !c.loop && durationMs === undefined && current === c) {
          followMedia = false
          durationMs = c.durationSec * 1000
          c.timer = timers.setTimeout(() => finish(c, { type: 'ended', playId: c.playId, detail: `读不到素材时长，到了设定的 ${c.durationSec} 秒，切回“${c.prev}”` }, '到了设定时长'), durationMs)
        }
      } else if (!c.loop) {
        durationMs = c.durationSec * 1000
        c.timer = timers.setTimeout(() => finish(c, { type: 'ended', playId: c.playId, detail: `到了设定的 ${c.durationSec} 秒，切回“${c.prev}”` }, '到了设定时长'), durationMs)
      }
      if (current !== c) return
      report({ type: 'started', playId: c.playId, ...(durationMs !== undefined ? { durationMs } : {}), ...(followMedia || c.loop ? {} : { timed: true }) })
      if (followMedia) watchProgress(c, durationMs)
    } catch (e) {
      if (codeOf(e) === STATUS.ResourceNotFound) fail(`OBS 里没有场景“${c.scene}”，画面没切`)
      else fail(`OBS 切场景失败，画面没切：${errText(e)}`)
    }
  }

  // 断线那会儿运营切场景收不到事件，连上后问一次
  const offConnected = connection.onConnected(() => {
    if (away) programScene().then(forgetAway).catch(() => undefined)
    mediaPins?.reconcile(connection.status().url, async (input) => (await readFileSettings(input)).local_file)
  })
  const offEvent = connection.onEvent((type, data) => {
    if (type === 'CurrentProgramSceneChanged') forgetAway(String(data['sceneName'] ?? ''))
    const c = current
    if (!c || !c.switched) return
    if (type === 'CurrentProgramSceneChanged') {
      const scene = String(data['sceneName'] ?? '')
      if (scene && scene !== c.scene) {
        // 运营自己在 OBS 里切走了：当作已停止，不再切回
        c.switched = false
        if (away === c) leftScene()
        log(`OBS 里运营切到了“${scene}”，素材“${c.name}”当作已停止`, true)
        finish(c, { type: 'interrupted', playId: c.playId, message: `运营在 OBS 里切到了“${scene}”，当作已停止，不再切回` })
      }
    } else if (type === 'MediaInputPlaybackEnded') {
      if (!c.mediaInput || data['inputName'] !== c.mediaInput || c.ignoreEnded !== undefined) return
      if (c.loop) {
        // OBS 里没勾“循环”：自己让它再从头播，画面不停在最后一帧
        restartMedia(c).catch(() => undefined)
        return
      }
      finish(c, { type: 'ended', playId: c.playId, detail: `媒体来源“${c.mediaInput}”播完，切回“${c.prev}”` }, '播完')
    } else if (type === 'ExitStarted') {
      c.switched = false
      finish(c, { type: 'interrupted', playId: c.playId, message: 'OBS 正在退出' })
    }
  })

  return {
    play(command) {
      const target = command.obs
      if (!target) {
        report({ type: 'error', playId: command.playId, message: '没有填 OBS 场景' })
        return
      }
      if (current) {
        // 调度保证同一时间只播一条；万一有残留，先按停止处理
        const old = current
        finish(old, { type: 'interrupted', playId: old.playId, message: '被新的一条替换' }, '换成另一条素材')
      }
      const c: Current = {
        playId: command.playId,
        name: command.name,
        scene: target.scene,
        ...(target.mediaInput ? { mediaInput: target.mediaInput } : {}),
        loop: command.loop,
        durationSec: target.durationSec,
        ...(target.localFile ? { localFile: target.localFile } : {}),
        switched: false,
        stopRequested: false
      }
      current = c
      void start(c)
    },
    stop(playId) {
      const c = current
      if (!c || (playId && playId !== c.playId)) return
      clearTimer(c)
      current = undefined
      if (c.switched) switchBack(c, '停止播放')
      else c.stopRequested = true
    },
    activePlayId: () => current?.playId,
    connectionLost() {
      const c = current
      if (!c) return
      const wasSwitched = c.switched
      c.switched = false
      if (wasSwitched) alert(`播放素材“${c.name}”时和 OBS 断开了，画面可能还停在“${c.scene}”，请在 OBS 里手动切回“${c.prev}”`)
      finish(c, { type: 'interrupted', playId: c.playId, message: '和 OBS 的连接断了' })
    },
    dispose() {
      offConnected()
      offEvent()
      if (current) {
        clearTimer(current)
        current = undefined
      }
    }
  }
}
