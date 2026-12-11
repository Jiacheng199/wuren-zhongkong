/**
 * 在线升级的调度规则（不依赖 Electron，便于单元测试）。
 *
 * 规则：
 * - 直播进行中（引擎状态里有开播时间）：不检查、不下载、不弹提示、不重启；正在下载的立刻取消，正开着的提示框立刻关掉。
 * - 下播后再等一段安静期（默认 10 分钟）才继续，防止开播时间闪一下就弹框。
 * - 有新版：先在后台下载，下完、并且没开播时，才问运营“现在重启安装 / 以后再说”。
 * - 选“以后再说”：这次运行不再问；下次启动软件（没开播时）再问。
 * - 点了“现在安装”的那一刻再查一次是否开播，开播了就不装。
 * - 不在退出时偷偷安装：只有运营点了“现在安装”才装。
 */

export type UpdateStatus =
  | { phase: 'idle' }
  | { phase: 'checking' }
  | { phase: 'downloading'; version: string }
  | { phase: 'ready'; version: string }
  | { phase: 'prompting'; version: string }
  /** 运营选了“以后再说”，这次运行不再问 */
  | { phase: 'postponed'; version: string }
  | { phase: 'installing'; version: string }

export interface UpdaterBackend {
  /** 查有没有新版；没有返回 null */
  check(): Promise<{ version: string } | null>
  /** 下载新版；signal 中止时要停止下载并让 Promise 失败 */
  download(signal: AbortSignal): Promise<void>
  /** 退出并安装 */
  install(): void
}

export type PromptAnswer = 'install' | 'later'

export interface Timers {
  setInterval(fn: () => void, ms: number): unknown
  clearInterval(handle: unknown): void
}

export interface UpdateControllerOptions {
  backend: UpdaterBackend
  /** 现在是不是在直播：引擎状态里有 liveStartedAt 就算 */
  isLive: () => boolean
  /** 问运营要不要现在安装；signal 中止时（开播了）要关掉提示，按“以后再说”处理 */
  prompt: (version: string, signal: AbortSignal) => Promise<PromptAnswer>
  now?: () => number
  timers?: Timers
  log?: (message: string) => void
  /** 每隔多久跑一次判断，默认 1 分钟 */
  tickMs?: number
  /** 两次检查之间至少隔多久，默认 4 小时 */
  checkIntervalMs?: number
  /** 软件启动后多久做第一次检查，默认 1 分钟 */
  firstCheckDelayMs?: number
  /** 下播后多久才恢复升级相关动作，默认 10 分钟 */
  quietAfterLiveMs?: number
  /** 检查或下载失败后多久重试，默认 30 分钟 */
  retryAfterErrorMs?: number
}

export interface UpdateController {
  start(): void
  stop(): void
  /** 跑一次判断（定时器会自动调；测试里手动调） */
  tick(): Promise<void>
  getStatus(): UpdateStatus
  /** 状态变化时回调（给控制台显示“有新版，下播后提示”之类）；返回取消订阅 */
  subscribe(listener: (status: UpdateStatus) => void): () => void
}

const MINUTE = 60_000
const HOUR = 60 * MINUTE

export function createUpdateController(options: UpdateControllerOptions): UpdateController {
  const now = options.now ?? Date.now
  const timers: Timers = options.timers ?? {
    setInterval: (fn, ms) => {
      const h = setInterval(fn, ms)
      ;(h as { unref?: () => void }).unref?.()
      return h
    },
    clearInterval: (h) => clearInterval(h as ReturnType<typeof setInterval>)
  }
  const log = options.log ?? (() => {})
  const tickMs = options.tickMs ?? MINUTE
  const checkIntervalMs = options.checkIntervalMs ?? 4 * HOUR
  const quietAfterLiveMs = options.quietAfterLiveMs ?? 10 * MINUTE
  const retryAfterErrorMs = options.retryAfterErrorMs ?? 30 * MINUTE

  let status: UpdateStatus = { phase: 'idle' }
  let nextCheckAt = now() + (options.firstCheckDelayMs ?? MINUTE)
  let lastLiveAt: number | null = null
  let busy = false
  let handle: unknown = null
  let downloadAbort: AbortController | null = null
  let promptAbort: AbortController | null = null
  const listeners = new Set<(s: UpdateStatus) => void>()

  const set = (next: UpdateStatus): void => {
    status = next
    listeners.forEach((l) => l(status))
  }

  /** 直播中或刚下播的安静期内 */
  const blocked = (): boolean => {
    if (options.isLive()) {
      lastLiveAt = now()
      return true
    }
    return lastLiveAt !== null && now() - lastLiveAt < quietAfterLiveMs
  }

  async function runCheckAndDownload(): Promise<void> {
    set({ phase: 'checking' })
    let found: { version: string } | null
    try {
      found = await options.backend.check()
    } catch (err) {
      log(`检查升级失败：${String(err)}`)
      nextCheckAt = now() + retryAfterErrorMs
      set({ phase: 'idle' })
      return
    }
    nextCheckAt = now() + checkIntervalMs
    if (!found) {
      set({ phase: 'idle' })
      return
    }
    // 查的这一会儿可能开播了：开播就不下载，下次再查
    if (blocked()) {
      set({ phase: 'idle' })
      return
    }
    log(`发现新版 ${found.version}，后台下载`)
    set({ phase: 'downloading', version: found.version })
    const abort = new AbortController()
    downloadAbort = abort
    try {
      await options.backend.download(abort.signal)
    } catch (err) {
      log(abort.signal.aborted ? '开播了，停止下载新版' : `下载新版失败：${String(err)}`)
      nextCheckAt = now() + (abort.signal.aborted ? 0 : retryAfterErrorMs)
      set({ phase: 'idle' })
      return
    } finally {
      downloadAbort = null
    }
    if (abort.signal.aborted) {
      set({ phase: 'idle' })
      return
    }
    set({ phase: 'ready', version: found.version })
  }

  async function runPrompt(version: string): Promise<void> {
    set({ phase: 'prompting', version })
    const abort = new AbortController()
    promptAbort = abort
    let answer: PromptAnswer
    try {
      answer = await options.prompt(version, abort.signal)
    } catch {
      answer = 'later'
    } finally {
      promptAbort = null
    }
    if (abort.signal.aborted) {
      // 提示开着的时候开播了：关掉提示，这次不算运营的选择，下播后再问
      set({ phase: 'ready', version })
      return
    }
    if (answer !== 'install') {
      log(`运营选了以后再说（${version}）`)
      set({ phase: 'postponed', version })
      return
    }
    // 点“现在安装”的那一刻再确认一次没在直播
    if (options.isLive()) {
      log('正在直播，不安装新版')
      lastLiveAt = now()
      set({ phase: 'ready', version })
      return
    }
    log(`退出并安装新版 ${version}`)
    set({ phase: 'installing', version })
    options.backend.install()
  }

  async function tick(): Promise<void> {
    if (blocked()) {
      // 开播了：正在下载的停掉，开着的提示关掉
      downloadAbort?.abort()
      promptAbort?.abort()
      return
    }
    if (busy) return
    busy = true
    try {
      if (status.phase === 'idle' && now() >= nextCheckAt) await runCheckAndDownload()
      // 刚下完也要再看一眼是否开播，再决定弹不弹
      if (status.phase === 'ready' && !blocked()) await runPrompt(status.version)
    } finally {
      busy = false
    }
  }

  return {
    start() {
      if (handle !== null) return
      handle = timers.setInterval(() => void tick(), tickMs)
    },
    stop() {
      if (handle !== null) timers.clearInterval(handle)
      handle = null
      downloadAbort?.abort()
      promptAbort?.abort()
    },
    tick,
    getStatus: () => status,
    subscribe(listener) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    }
  }
}
