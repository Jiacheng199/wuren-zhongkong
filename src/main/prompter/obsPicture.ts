/**
 * OBS 画面（RD-0088）：有人在看时向 OBS 要某个场景或来源的截图。只读，不切场景、不改来源、不动推流。
 *
 * - 复用素材设置里的那个 OBS 连接，不另外连。没开、没人看、没连上时一个请求都不发。
 * - 同一时间只有一个请求在路上。截图要占 OBS 的渲染线程，OBS 可能正在推流：回得慢就少要几张，恢复了再加回来。
 * - 主进程里没人接的异常会触发一键接管，所以请求、定时器、回调里的错误都就地接住。
 */
import { DEFAULT_PROMPTER_SCREEN, OBS_PICTURE_FPS, type ObsPictureFrame, type ObsPictureStatus, type ObsSourceList, type PrompterScreenConfig } from '@shared/prompterScreen'
import { realTimers, type Timers } from '../media/controller'
import { ObsRequestError, withoutRetry } from '../media/obs/connection'
import { STATUS } from '../media/obs/protocol'
import { sceneNames, type ObsService } from '../media/obs/service'

export interface ObsPicture {
  getStatus(): ObsPictureStatus
  setConfig(config: PrompterScreenConfig['obs']): void
  /** 有没有提词屏正在显示 OBS 画面 */
  setWatching(watching: boolean): void
  /** OBS 连接状态、场景变了（media/app.ts 转告） */
  obsChanged(): void
  listSources(): Promise<ObsSourceList>
  dispose(): void
}

/** 只用到 OBS 服务里“读”的部分 */
export type ObsReader = Pick<ObsService, 'connection' | 'view'>

/** 只许发这几个请求，都是只读的 */
type ReadRequest = 'GetVersion' | 'GetSceneList' | 'GetCurrentProgramScene' | 'GetInputList' | 'GetSourceScreenshot' | 'GetSourceActive'

/** 图的长边。抖音的画布多半是竖的，只限宽的话一张图有横屏的三倍大，OBS 白受累 */
const MAX_SIDE = 960
const JPEG_QUALITY = 60
const MAX_IMAGE_CHARS = 8_000_000
/** 来源不存在、OBS 没回应：隔这么久再试 */
const RETRY_MS = 3000
/** 单看一个场景或来源时，隔这么久问一次它在 OBS 里有没有显示出来 */
const ACTIVE_CHECK_MS = 3000
/** 来源暂时没有画面（视频没在播、OBS 正在切场景集合）：早点再试 */
const BLANK_RETRY_MS = 1000

/** 一张图超过这么久才回来就算慢（间隔短的时候按间隔的 1.5 倍算） */
const SLOW_MS = 150
const SLOW_TIMES = 3
const SLOWEST_INTERVAL_MS = 1000
/** 回得快了，稳这么久才加回一档；刚加回去又变慢就等得更久，免得来回跳 */
const HOLD_MS = 5000
const HOLD_MAX_MS = 60_000

/** 看文件头认格式和宽高（JPEG、PNG）；认不出来就是坏图 */
export function sniffImage(d: Uint8Array): { mime: string; width: number; height: number } | undefined {
  const u16 = (i: number): number => ((d[i] ?? 0) << 8) | (d[i + 1] ?? 0)
  const ok = (mime: string, width: number, height: number) => (width > 0 && height > 0 ? { mime, width, height } : undefined)
  if (d.length > 24 && u16(0) === 0x8950 && u16(2) === 0x4e47) return ok('image/png', u16(18), u16(22))
  if (u16(0) !== 0xffd8) return undefined
  for (let i = 2; i + 8 < d.length && d[i] === 0xff; i += 2 + u16(i + 2)) {
    const marker = d[i + 1]!
    // SOF 段里有宽高；C4、C8、CC 不是 SOF
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) return ok('image/jpeg', u16(i + 7), u16(i + 5))
  }
  return undefined
}

/** OBS 给的 data:URL → 图片字节 */
export function decodeImage(imageData: unknown): { mime: string; data: Uint8Array; width: number; height: number } | undefined {
  if (typeof imageData !== 'string' || imageData.length > MAX_IMAGE_CHARS) return undefined
  const head = /^data:image\/[\w.+-]+;base64,/.exec(imageData)?.[0]
  if (!head) return undefined
  const data = new Uint8Array(Buffer.from(imageData.slice(head.length), 'base64'))
  const info = sniffImage(data)
  return info && { ...info, data }
}

interface InputItem {
  inputName?: string
  inputKind?: string
  /** OBS 的 output flags，第 0 位是“有画面”。老版本没有这一项 */
  inputKindCaps?: number
}

/** 有画面的来源，去掉麦克风、桌面声音这些 */
export function pictureInputs(inputs: InputItem[] | undefined): string[] {
  return (inputs ?? [])
    .filter((i) => (typeof i.inputKindCaps === 'number' ? (i.inputKindCaps & 1) === 1 : !/^(wasapi|coreaudio|pulse|alsa|jack|asio)_|audio_capture/.test(i.inputKind ?? '')))
    .flatMap((i) => (typeof i.inputName === 'string' && i.inputName ? [i.inputName] : []))
}

/** 没连上时给运营看的话；连上了返回 undefined */
function connectionProblem(obs: ObsReader | undefined): string | undefined {
  const s = obs?.connection.status()
  if (s?.state === 'connected') return undefined
  if (s?.state === 'off') return '软件还没打开 OBS 连接。到“开播配置 → 播素材”的“声音和画面”里选“用 OBS”，保存后就会连。'
  if (!s?.message) return '正在连接 OBS…'
  const why = withoutRetry(s.message)
  return s.state === 'authFailed' ? `${why}。到“开播配置 → 播素材”的“OBS 连接”里改。` : `${why}。会自动重连。`
}

const errText = (e: unknown): string => (e instanceof Error ? e.message : String(e))

export function createObsPicture(options: {
  /** 素材模块还没装好时是 undefined */
  getObs(): ObsReader | undefined
  onStatus(status: ObsPictureStatus): void
  onFrame(frame: ObsPictureFrame): void
  timers?: Timers
}): ObsPicture {
  const timers = options.timers ?? realTimers
  let config = DEFAULT_PROMPTER_SCREEN.obs
  let watching = false
  let disposed = false
  let status: ObsPictureStatus = { state: 'off' }

  /** 正在看的目标；undefined = 没在要图 */
  let target: string | undefined
  /** 换来源、停看、断线后加一：还在路上的旧请求回来时认得出来，不用它 */
  let gen = 0
  let inFlight = false
  let timer: unknown

  /** 这次连接能用的图片格式，断线后重新读 */
  let format: string | undefined
  let imageWidth = MAX_SIDE
  /** 跟着节目场景时，OBS 说不存在的那个名字（场景改名后软件记的还是旧的） */
  let staleScene: string | undefined

  /** 单看的那个来源在 OBS 里有没有显示；没显示时 OBS 会停掉浏览器源的动画，截图照样成功 */
  let showing = true
  let activeCheckedAt = -Infinity

  /** 降了几档，每档间隔翻倍 */
  let level = 0
  let slowTimes = 0
  let fastSince: number | undefined
  let raisedAt = -Infinity
  let holdMs = HOLD_MS

  const emit = (fn: () => void): void => {
    try {
      fn()
    } catch (e) {
      console.error('[提词屏] OBS 画面通知出错:', errText(e))
    }
  }
  const setStatus = (next: ObsPictureStatus): void => {
    if (next.state === status.state && next.message === status.message && next.sourceName === status.sourceName) return
    status = next
    emit(() => options.onStatus(next))
  }

  const baseMs = (): number => 1000 / Math.min(OBS_PICTURE_FPS.max, Math.max(OBS_PICTURE_FPS.min, config.fps || OBS_PICTURE_FPS.default))
  const intervalMs = (): number => Math.min(SLOWEST_INTERVAL_MS, baseMs() * 2 ** level)
  const slowMs = (): number => Math.min(SLOW_MS, intervalMs() * 1.5)

  const resetPace = (): void => {
    level = 0
    slowTimes = 0
    fastSince = undefined
    raisedAt = -Infinity
    holdMs = HOLD_MS
  }
  /** 按这张图用了多久调快慢 */
  const pace = (took: number): void => {
    const now = timers.now()
    if (took > slowMs()) {
      fastSince = undefined
      if (++slowTimes < SLOW_TIMES || intervalMs() >= SLOWEST_INTERVAL_MS) return
      slowTimes = 0
      holdMs = now - raisedAt < HOLD_MS * 2 ? Math.min(HOLD_MAX_MS, holdMs * 2) : HOLD_MS
      level++
      return
    }
    slowTimes = 0
    fastSince ??= now
    if (level === 0 || now - fastSince < holdMs) return
    level--
    raisedAt = now
    fastSince = now
  }

  const clearTimer = (): void => {
    if (timer !== undefined) timers.clearTimeout(timer)
    timer = undefined
  }
  const schedule = (ms: number): void => {
    clearTimer()
    timer = timers.setTimeout(() => {
      timer = undefined
      void run()
    }, ms)
  }
  const halt = (): void => {
    gen++
    target = undefined
    clearTimer()
    resetPace()
  }

  const ask = <T>(obs: ObsReader, type: ReadRequest, data?: Record<string, unknown>): Promise<T> => obs.connection.request<T>(type, data)

  /** 要一张图；返回隔多久要下一张。中途换了来源就返回 undefined */
  async function shoot(obs: ObsReader, mine: number): Promise<number | undefined> {
    let name = config.source
    try {
      if (!format) {
        const supported = (await ask<{ supportedImageFormats?: string[] }>(obs, 'GetVersion')).supportedImageFormats
        format = ['jpg', 'jpeg'].find((f) => Array.isArray(supported) && supported.includes(f)) ?? 'png'
        if (mine !== gen) return undefined
      }
      if (!name) {
        name = obs.view().currentScene ?? ''
        if (!name || name === staleScene) {
          name = (await ask<{ sceneName?: string }>(obs, 'GetCurrentProgramScene')).sceneName ?? ''
          if (mine !== gen) return undefined
        }
      }
      if (config.source && timers.now() - activeCheckedAt >= ACTIVE_CHECK_MS) {
        activeCheckedAt = timers.now()
        // 旧版 OBS 没有这个请求、问失败：按显示着算，不影响看画面；来源不存在由下面的截图请求报
        showing = await ask<{ videoShowing?: boolean }>(obs, 'GetSourceActive', { sourceName: name }).then(
          (r) => r.videoShowing !== false,
          () => true
        )
        if (mine !== gen) return undefined
      }
      const startedAt = timers.now()
      const shot = await ask<{ imageData?: unknown }>(obs, 'GetSourceScreenshot', {
        sourceName: name,
        imageFormat: format,
        imageWidth,
        ...(format === 'png' ? {} : { imageCompressionQuality: JPEG_QUALITY })
      })
      if (mine !== gen) return undefined
      const image = decodeImage(shot.imageData)
      if (!image) {
        setStatus({ state: 'waiting', message: `OBS 给的“${name}”的画面打不开，正在重试。`, sourceName: name })
        return BLANK_RETRY_MS
      }
      const at = timers.now()
      const took = at - startedAt
      const late = took > slowMs()
      pace(took)
      imageWidth = image.height > image.width ? Math.max(8, Math.round((MAX_SIDE * image.width) / image.height)) : MAX_SIDE
      setStatus(
        !showing
          ? { state: 'notShowing', message: `“${name}”现在没在 OBS 的画面里显示，动画不会动。在 OBS 里右键它，打开“投影”到新窗口，开着就行。`, sourceName: name }
          : level > 0
          ? { state: 'slow', message: `OBS 回得慢，已降到每秒约 ${Math.max(1, Math.round(1000 / intervalMs()))} 张，免得影响推流。`, sourceName: name }
          : { state: 'ok', sourceName: name }
      )
      emit(() => options.onFrame({ at, mime: image.mime, data: image.data }))
      // 慢的时候至少歇和要图一样久，不让 OBS 一直忙着给图
      return Math.max(intervalMs() - took, late ? took : 0)
    } catch (e) {
      if (mine !== gen) return undefined
      const code = e instanceof ObsRequestError ? e.code : 0
      if (code === STATUS.ResourceNotFound) {
        if (!config.source) staleScene = name
        setStatus({ state: 'sourceMissing', message: `OBS 里没有叫“${name}”的场景或来源。名字要和 OBS 里的一模一样。`, sourceName: name })
        return RETRY_MS
      }
      const who = name ? { sourceName: name } : {}
      if (code === 0) {
        setStatus({ state: 'waiting', message: 'OBS 没有回应，正在重试。', ...who })
        return RETRY_MS
      }
      setStatus({ state: 'waiting', message: `“${name || 'OBS'}”现在没有画面（比如视频没在播）。有了会自动显示。`, ...who })
      return BLANK_RETRY_MS
    }
  }

  async function run(): Promise<void> {
    // 上一个还在路上：它回来以后会接着来
    if (inFlight || target === undefined || disposed) return
    const obs = options.getObs()
    if (!obs) return
    clearTimer()
    inFlight = true
    const mine = gen
    const next = await shoot(obs, mine)
    inFlight = false
    if (target === undefined || disposed) return
    if (mine !== gen || next === undefined) void run()
    else schedule(next)
  }

  /** 设置、有没有人看、OBS 连接、节目场景，哪个变了都走这里 */
  const sync = (): void => {
    if (disposed) return
    if (!config.enabled || config.mode === 'camera') {
      halt()
      setStatus({ state: config.enabled ? 'camera' : 'off' })
      return
    }
    const obs = options.getObs()
    const problem = connectionProblem(obs)
    if (!obs || problem) {
      halt()
      format = undefined
      staleScene = undefined
      setStatus({ state: 'notConnected', message: problem ?? '正在连接 OBS…' })
      return
    }
    if (!watching) {
      halt()
      setStatus({ state: 'waiting' })
      return
    }
    const name = config.source || obs.view().currentScene
    const next = `${config.source ? 'source' : 'program'}:${name ?? ''}`
    if (next === target) return
    target = next
    gen++
    showing = true
    activeCheckedAt = -Infinity
    // 画面正常时换来源：旧图留到新的第一张来，不先黑一下
    if (status.state !== 'ok' && status.state !== 'slow') setStatus({ state: 'waiting', message: '正在等 OBS 的画面…', ...(name ? { sourceName: name } : {}) })
    void run()
  }

  return {
    getStatus: () => status,
    setConfig(next) {
      if (next.fps !== config.fps) resetPace()
      config = next
      sync()
    },
    setWatching(next) {
      watching = next
      sync()
    },
    obsChanged: sync,
    async listSources() {
      const obs = options.getObs()
      const problem = connectionProblem(obs)
      if (!obs || problem) return { ok: false, message: problem ?? '正在连接 OBS…', scenes: [], inputs: [] }
      try {
        const [scenes, inputs] = await Promise.all([ask<Parameters<typeof sceneNames>[0]>(obs, 'GetSceneList'), ask<{ inputs?: InputItem[] }>(obs, 'GetInputList')])
        return { ok: true, scenes: sceneNames(scenes), inputs: pictureInputs(inputs.inputs) }
      } catch (e) {
        return { ok: false, message: `没读到 OBS 的场景和来源：${errText(e)}`, scenes: [], inputs: [] }
      }
    },
    dispose() {
      halt()
      disposed = true
    }
  }
}
