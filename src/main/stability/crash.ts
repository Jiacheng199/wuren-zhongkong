/**
 * 崩溃处理的判断逻辑。不 import electron：重启、退出、重新加载页面都由调用方传进来。
 *
 * - 主进程未捕获的错误：先接管 → 写日志 → 在标记文件里记一笔 → 重启（短时间内反复崩溃就不再自动重启，弹框后退出）。
 * - 主进程里没人接的 Promise 错误：接管 + 告警 + 写日志，不重启。
 * - 页面 / 界面进程崩溃：先接管 → 告警 → 稍等一下重新加载那个页面（短时间内反复崩溃就不再重新加载）。
 * 任何一步出错都不能挡住后面的步骤。
 */
import type { Engine, LogStore } from '@shared/engine'
import { internalErrorAlert, renderGoneAlert } from './alerts'

/** 崩溃的那个页面（webContents 的最小形状） */
export interface CrashedPage {
  id: number
  isDestroyed(): boolean
  reload(): void
  /** 进程现在还是没了的（webContents.isCrashed） */
  isCrashed?(): boolean
  getURL?(): string
}

export interface RenderGoneDetails {
  reason: string
  exitCode?: number
}

export interface CrashGuardDeps {
  engine: Pick<Engine, 'takeover' | 'raiseAlert'>
  logStore?: Pick<LogStore, 'append'>
  /** 记一次崩溃，返回时间窗口内一共几次（runMarker 的 recordCrash） */
  recordCrash: (reason: string) => number
  /** 安排“退出后重新启动”（app.relaunch） */
  relaunch: () => void
  /** 立刻退出（app.exit） */
  exit: (code: number) => void
  /** 弹一个错误框（dialog.showErrorBox）；不再自动重启时用 */
  showError?: (title: string, message: string) => void
  /** 给页面起个运营看得懂的名字：中控台页面 / 控制台界面 / 提词屏 / 界面窗口 */
  labelOf?: (page: CrashedPage) => string
  /** 只读、不参与执行的页面：崩了只记日志，由打开它的模块自己重开 */
  readOnlyPage?: (page: CrashedPage) => boolean
  now?: () => number
  /** 时间窗口内（见 runMarker 的 crashWindowMs，默认 10 分钟）最多自动重启几次，默认 3 */
  maxRestarts?: number
  /** 页面崩溃后等多久重新加载，默认 1 秒 */
  reloadDelayMs?: number
  /** 同一个页面在 reloadWindowMs 内最多自动重新加载几次，默认 3 次 / 1 分钟 */
  maxReloads?: number
  reloadWindowMs?: number
}

export interface CrashGuard {
  onUncaughtException(error: unknown): void
  onUnhandledRejection(reason: unknown): void
  onRenderGone(page: CrashedPage, details: RenderGoneDetails): void
  /** GPU 等子进程没了：只写日志（Electron 会自己把它拉起来） */
  onChildGone(details: { type: string; reason: string; name?: string }): void
  /** 运营点了“恢复”：哪几条页面崩溃的告警（key）可以收掉。不再重新加载、还没活过来的那个页面不算，它的告警要留着 */
  settled(): string[]
  dispose(): void
}

const REASON_LABEL: Record<string, string> = {
  crashed: '进程崩溃',
  oom: '内存不足',
  killed: '进程被结束',
  'abnormal-exit': '异常退出',
  'launch-failed': '启动失败',
  'integrity-failure': '完整性检查失败',
  'memory-eviction': '内存不足被系统回收'
}

export function describeError(error: unknown): string {
  if (error instanceof Error) return error.stack ?? `${error.name}: ${error.message}`
  try {
    return typeof error === 'string' ? error : JSON.stringify(error)
  } catch {
    return String(error)
  }
}

const STDIO_STACK_RE = /\b(?:console|Socket\._write|WriteStream|stdout|stderr)\b/i
const STDIO_MESSAGE_RE = /\bwrite (?:EIO|EPIPE)\b/

/**
 * 判断是否为主进程退出或终端管道断开时写 stdout/stderr 触发的良性 EIO/EPIPE 错误。
 * 文件/磁盘 EIO（带文件路径或非 1/2 fd）以及普通业务错误一律返回 false。
 */
export function isBenignStdioError(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false
  const err = error as NodeJS.ErrnoException & { fd?: unknown }
  if (err.code !== 'EIO' && err.code !== 'EPIPE') return false
  if (typeof err.path === 'string' && err.path.length > 0) return false
  if (typeof err.fd === 'number' && err.fd !== 1 && err.fd !== 2) return false
  if (err.syscall === 'write') return true
  if (typeof err.message === 'string' && STDIO_MESSAGE_RE.test(err.message)) return true
  return typeof err.stack === 'string' && STDIO_STACK_RE.test(err.stack)
}

export function createCrashGuard(deps: CrashGuardDeps): CrashGuard {
  const now = deps.now ?? (() => Date.now())
  const maxRestarts = deps.maxRestarts ?? 3
  const reloadDelayMs = deps.reloadDelayMs ?? 1000
  const maxReloads = deps.maxReloads ?? 3
  const reloadWindowMs = deps.reloadWindowMs ?? 60_000

  const attempt = (fn: () => void): void => {
    try {
      fn()
    } catch {
      // 兜底代码自己不能再抛错
    }
  }
  const log = (summary: string, detail?: string): void =>
    attempt(() => deps.logStore?.append({ feature: 'F5', kind: 'alert', summary, detail: detail?.slice(0, 4000) }))

  let fatalHandled = false
  const reloadTimes = new Map<number, number[]>()
  const reloadTimers = new Map<number, ReturnType<typeof setTimeout>>()
  /** 告警还没收掉的页面；stuck 是反复崩溃、已经不再重新加载的 */
  const gone = new Map<string, { page: CrashedPage; stuck: boolean }>()

  return {
    onUncaughtException(error) {
      // 退出或终端断开后写 stdout/stderr 触发的 EIO/EPIPE 不算主进程崩溃，也不阻断后续真实异常
      if (isBenignStdioError(error)) return
      // 退出过程中可能连着抛好几个，只处理第一个
      if (fatalHandled) return
      fatalHandled = true
      const text = describeError(error)
      attempt(() => deps.engine.takeover('crashRecovery'))
      let count = 1
      attempt(() => {
        count = deps.recordCrash(text)
      })
      if (count <= maxRestarts) {
        log('主进程出现未捕获的错误，已暂停自动操作，软件即将自动重启', text)
        attempt(deps.relaunch)
      } else {
        log(`主进程短时间内第 ${count} 次出现未捕获的错误，不再自动重启`, text)
        attempt(() => deps.showError?.('无人中控台', `软件连续出错 ${count} 次，已停止自动重启。\n自动操作已全部停止，请先手动操作中控台，再重新打开软件。\n\n${text.slice(0, 600)}`))
      }
      attempt(() => deps.exit(1))
    },

    onUnhandledRejection(reason) {
      if (fatalHandled) return
      const text = describeError(reason)
      attempt(() => deps.engine.takeover('crashRecovery'))
      // raiseAlert 会顺带写一条日志；这里再单独记一条带完整错误信息的
      attempt(() => deps.engine.raiseAlert(internalErrorAlert()))
      log('主进程有未处理的错误（Promise），已暂停自动操作', text)
    },

    onRenderGone(page, details) {
      // 正常关闭窗口也会触发，不算崩溃
      if (details.reason === 'clean-exit') return
      let label = '界面窗口'
      attempt(() => {
        label = deps.labelOf?.(page) ?? label
      })
      const reason = REASON_LABEL[details.reason] ?? details.reason
      let readOnly = false
      attempt(() => {
        readOnly = deps.readOnlyPage?.(page) === true
      })
      if (readOnly) return log(`直播大屏崩溃了（${reason}），没有暂停`)
      attempt(() => deps.engine.takeover('crashRecovery'))

      const at = now()
      const times = (reloadTimes.get(page.id) ?? []).filter((t) => at - t < reloadWindowMs)
      const reloading = times.length < maxReloads
      const key = String(page.id)
      gone.set(key, { page, stuck: !reloading })
      attempt(() => deps.engine.raiseAlert(renderGoneAlert(label, reason, reloading, key)))
      if (!reloading) {
        reloadTimes.set(page.id, times)
        return
      }
      times.push(at)
      reloadTimes.set(page.id, times)
      if (reloadTimers.has(page.id)) return
      reloadTimers.set(
        page.id,
        setTimeout(() => {
          reloadTimers.delete(page.id)
          attempt(() => {
            if (!page.isDestroyed()) page.reload()
          })
        }, reloadDelayMs)
      )
    },

    onChildGone(details) {
      if (details.reason === 'clean-exit') return
      log(`子进程退出：${details.type}${details.name ? `（${details.name}）` : ''}，${REASON_LABEL[details.reason] ?? details.reason}`)
    },

    settled() {
      const keys = [...gone].filter(([, { page, stuck }]) => !stuck || page.isDestroyed() || page.isCrashed?.() === false).map(([key]) => key)
      for (const key of keys) gone.delete(key)
      return keys
    },

    dispose() {
      for (const timer of reloadTimers.values()) clearTimeout(timer)
      reloadTimers.clear()
      reloadTimes.clear()
    }
  }
}
