/**
 * 在线升级的调度规则（不依赖 Electron，便于单元测试）。
 *
 * 自动：
 * - 直播进行中（引擎状态里有开播时间）：不检查、不下载、不弹提示、不重启；正在下载的立刻取消，正开着的提示框立刻关掉。
 * - 下播后再等一段安静期（默认 10 分钟）才继续，防止开播时间闪一下就弹框。
 * - 启动 1 分钟后查一次，之后每 4 小时查一次；有新版先在后台下载，下完、并且没开播时，才问“现在安装 / 以后再说”。
 * - 选“以后再说”：自动的不再问；下次启动软件、或运营手动点“检查更新”时再问。
 * - 点了“现在安装”的那一刻再查一次是否开播，开播了就不装。不在退出时偷偷安装。
 *
 * 手动（运营在“这台电脑的设置”里点的）：
 * - checkNow：不受“4 小时一次”“以后再说”的限制，立刻查；查完有没有新版就返回，下载在后台继续。直播中和下播 10 分钟内拒绝。
 * - installNow：只在新版已经下载好（ready / postponed）时可用；直播中拒绝。
 */
import type { UpdateInfo } from '@shared/types'
import { describeUpdateError } from './errors'

export type UpdateStatus =
  | { phase: 'idle' }
  | { phase: 'checking' }
  | { phase: 'downloading'; version: string }
  | { phase: 'ready'; version: string }
  | { phase: 'prompting'; version: string }
  /** 运营选了“以后再说”：自动的不再问 */
  | { phase: 'postponed'; version: string }
  | { phase: 'installing'; version: string }

/** 给界面看的状态：@shared/types 的 UpdateInfo 去掉 currentVersion（版本号由 index.ts 用 app.getVersion() 补） */
export type UpdateInfoView = Omit<UpdateInfo, 'currentVersion'>

export interface ActionResult {
  ok: boolean
  message?: string
}

/** 交给 src/main/index.ts 的句柄（它顶上的本地 interface UpdaterHandle） */
export interface UpdaterHandle {
  getInfo(): UpdateInfoView
  checkNow(): Promise<ActionResult>
  installNow(): ActionResult
}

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
  /** 两次自动检查之间至少隔多久，默认 4 小时 */
  checkIntervalMs?: number
  /** 软件启动后多久做第一次检查，默认 1 分钟 */
  firstCheckDelayMs?: number
  /** 下播后多久才恢复升级相关动作，默认 10 分钟 */
  quietAfterLiveMs?: number
  /** 检查或下载失败后多久重试，默认 30 分钟 */
  retryAfterErrorMs?: number
}

export interface UpdateController extends UpdaterHandle {
  start(): void
  stop(): void
  /** 跑一次自动判断（定时器会自动调；测试里手动调） */
  tick(): Promise<void>
  getStatus(): UpdateStatus
  /** 状态变化时回调；返回取消订阅 */
  subscribe(listener: (status: UpdateStatus) => void): () => void
  /** 后台的下载和提示都结束（测试用） */
  settled(): Promise<void>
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
  let lastCheckedAt: number | undefined
  let upToDate: boolean | undefined
  let lastError: string | undefined
  let handle: unknown = null
  let downloadAbort: AbortController | null = null
  let promptAbort: AbortController | null = null
  /** 正在跑的检查（同一时间只有一个） */
  let checking: Promise<{ version: string } | null | 'error'> | null = null
  /** 后台的下载 + 提示 */
  let background: Promise<void> | null = null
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

  const blockedMessage = (what: string): string => {
    if (options.isLive()) return `正在直播，直播中不${what}`
    const left = Math.max(1, Math.ceil((quietAfterLiveMs - (now() - (lastLiveAt ?? now()))) / MINUTE))
    return `刚下播，${left} 分钟后才能${what}`
  }

  /** 查一次；成功清掉 lastError，失败记下原因 */
  function runCheck(): Promise<{ version: string } | null | 'error'> {
    if (checking) return checking
    set({ phase: 'checking' })
    checking = (async () => {
      try {
        const found = await options.backend.check()
        lastCheckedAt = now()
        lastError = undefined
        upToDate = found === null
        nextCheckAt = now() + checkIntervalMs
        log(found ? `发现新版 ${found.version}` : '已经是最新版本')
        return found
      } catch (err) {
        lastCheckedAt = now()
        lastError = describeUpdateError(err, 'check')
        upToDate = undefined
        nextCheckAt = now() + retryAfterErrorMs
        log(`检查更新失败：${lastError}`)
        return 'error' as const
      } finally {
        checking = null
      }
    })()
    return checking
  }

  /** 后台下载，下完（没开播时）接着问 */
  function startDownload(version: string): void {
    set({ phase: 'downloading', version })
    const abort = new AbortController()
    downloadAbort = abort
    background = (async () => {
      try {
        await options.backend.download(abort.signal)
      } catch (err) {
        if (abort.signal.aborted) {
          log('开播了，停止下载新版')
          nextCheckAt = now()
        } else {
          lastError = describeUpdateError(err, 'download')
          nextCheckAt = now() + retryAfterErrorMs
          log(`下载新版失败：${lastError}`)
        }
        set({ phase: 'idle' })
        return
      } finally {
        downloadAbort = null
      }
      if (abort.signal.aborted) {
        set({ phase: 'idle' })
        return
      }
      lastError = undefined
      log(`新版 ${version} 下载好了`)
      set({ phase: 'ready', version })
      if (!blocked()) await runPrompt(version)
    })().finally(() => {
      background = null
    })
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
    doInstall(version)
  }

  function doInstall(version: string): ActionResult {
    // 点“现在安装”的那一刻再确认一次没在直播
    if (blocked()) {
      log('正在直播或刚下播，不安装新版')
      set({ phase: 'ready', version })
      return { ok: false, message: blockedMessage('安装新版') }
    }
    log(`退出并安装新版 ${version}`)
    set({ phase: 'installing', version })
    options.backend.install()
    return { ok: true, message: `正在退出并安装新版 ${version}，大约半分钟后自动重新打开` }
  }

  async function tick(): Promise<void> {
    if (blocked()) {
      // 开播了：正在下载的停掉，开着的提示关掉
      downloadAbort?.abort()
      promptAbort?.abort()
      return
    }
    if (checking || background) return
    if (status.phase === 'idle' && now() >= nextCheckAt) {
      const found = await runCheck()
      if (found === 'error' || found === null) {
        set({ phase: 'idle' })
        return
      }
      // 查的这一会儿可能开播了：开播就不下载，下次再查
      if (blocked()) {
        nextCheckAt = now()
        set({ phase: 'idle' })
        return
      }
      startDownload(found.version)
      return
    }
    if (status.phase === 'ready') {
      background = runPrompt(status.version).finally(() => {
        background = null
      })
      await background
    }
  }

  async function checkNow(): Promise<ActionResult> {
    if (blocked()) return { ok: false, message: blockedMessage('检查更新') }
    switch (status.phase) {
      case 'checking':
        return { ok: true, message: '正在检查更新' }
      case 'downloading':
        return { ok: true, message: `正在后台下载新版 ${status.version}` }
      case 'prompting':
        return { ok: true, message: `新版 ${status.version} 已经下载好，请在弹出的提示里选择` }
      case 'installing':
        return { ok: true, message: `正在安装新版 ${status.version}` }
      case 'ready':
      case 'postponed': {
        // 之前选了“以后再说”的，手动点检查就重新问
        const version = status.version
        log(`运营手动检查：新版 ${version} 已下载好，重新提示`)
        background = runPrompt(version).finally(() => {
          background = null
        })
        return { ok: true, message: `新版 ${version} 已经下载好，请在弹出的提示里选择` }
      }
      case 'idle':
        break
    }
    log('运营手动检查更新')
    const found = await runCheck()
    if (found === 'error') {
      set({ phase: 'idle' })
      return { ok: false, message: lastError }
    }
    if (found === null) {
      set({ phase: 'idle' })
      return { ok: true, message: '已经是最新版本' }
    }
    if (blocked()) {
      set({ phase: 'idle' })
      return { ok: false, message: `发现新版 ${found.version}，但${blockedMessage('下载')}` }
    }
    startDownload(found.version)
    return { ok: true, message: `发现新版 ${found.version}，正在后台下载，下载好会弹出提示` }
  }

  function installNow(): ActionResult {
    switch (status.phase) {
      case 'ready':
      case 'postponed':
        return doInstall(status.version)
      case 'prompting':
        return { ok: false, message: '升级提示已经弹出来了，请在提示里选择' }
      case 'downloading':
        return { ok: false, message: `新版 ${status.version} 还在下载，下载好会弹出提示` }
      case 'checking':
        return { ok: false, message: '正在检查更新，稍等' }
      case 'installing':
        return { ok: false, message: '已经在安装了' }
      case 'idle':
        return { ok: false, message: '还没有下载好的新版，先点“检查更新”' }
    }
  }

  function getInfo(): UpdateInfoView {
    const view: UpdateInfoView = { phase: status.phase, blockedByLive: blocked() }
    if ('version' in status) view.newVersion = status.version
    if (lastCheckedAt !== undefined) view.lastCheckedAt = lastCheckedAt
    if (upToDate !== undefined) view.upToDate = upToDate
    if (lastError !== undefined) view.lastError = lastError
    return view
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
    checkNow,
    installNow,
    getInfo,
    getStatus: () => status,
    subscribe(listener) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    async settled() {
      while (checking || background) await (checking ?? background)
    }
  }
}

/** 开发版、没配升级地址时给 index.ts 的句柄：什么都不做，说明原因 */
export function createDisabledHandle(reason: string): UpdaterHandle {
  return {
    getInfo: () => ({ phase: 'disabled', disabledReason: reason, blockedByLive: false }),
    checkNow: async () => ({ ok: false, message: reason }),
    installNow: () => ({ ok: false, message: reason })
  }
}
