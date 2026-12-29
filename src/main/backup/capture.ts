/**
 * 收集报错的几个小工具，不依赖 Electron（electron.ts 把 Electron 的事件接到这里）。
 * 只收我们自己的东西：主进程的 console.error 和未捕获异常、我们自己界面窗口的报错、各进程崩溃。
 * 百应页面自己打的 console 不收（那是别人的页面，内容不可控），只记它崩没崩。
 */
import { format } from 'node:util'
import type { BackupErrorInput } from './backup'

export function describeError(error: unknown): { message: string; detail?: string } {
  if (error instanceof Error) return { message: `${error.name}: ${error.message}`, ...(error.stack ? { detail: error.stack } : {}) }
  if (typeof error === 'string') return { message: error }
  try {
    return { message: JSON.stringify(error) ?? String(error) }
  } catch {
    return { message: String(error) }
  }
}

export interface ConsoleLike {
  error: (...args: unknown[]) => void
}

/**
 * 把 console.error 包一层：照常打印，再记一条。返回还原的函数。
 * 记录的过程里如果又触发 console.error，不会套娃。
 */
export function captureConsoleError(target: ConsoleLike, record: (error: BackupErrorInput) => void): () => void {
  const original = target.error
  let busy = false
  const wrapped = (...args: unknown[]): void => {
    original.apply(target, args)
    if (busy) return
    busy = true
    try {
      const err = args.find((a): a is Error => a instanceof Error)
      record({ source: 'main', level: 'error', message: format(...args).slice(0, 4000), ...(err?.stack ? { detail: err.stack } : {}) })
    } catch {
      // 记不成不影响原来的打印
    } finally {
      busy = false
    }
  }
  target.error = wrapped
  return () => {
    if (target.error === wrapped) target.error = original
  }
}

/** 是不是我们自己的界面（打包后是 file://，开发时是本机的开发服务器）。百应、抖店的页面不算 */
export function isOwnPageUrl(url: string, devServerUrl?: string): boolean {
  if (!url) return false
  if (url.startsWith('file://')) return true
  if (devServerUrl && url.startsWith(devServerUrl)) return true
  try {
    const u = new URL(url)
    return u.hostname === 'localhost' || u.hostname === '127.0.0.1' || u.hostname === '[::1]'
  } catch {
    return false
  }
}

/** 界面地址里只留是哪个窗口：…/console/index.html → console */
export function windowLabel(url: string): string {
  const m = /\/([a-z-]+)\/index\.html/.exec(url) ?? /\/([a-z-]+)\/?(?:[?#].*)?$/.exec(url)
  return m?.[1] ?? '界面'
}

/** 自己的界面给人看的叫法，按“界面 ”加 windowLabel 查（标签条的目录名带大写，windowLabel 认成“界面”） */
export const UI_LABEL: Record<string, string> = {
  '界面 console': '控制台',
  '界面 navigation': '顶部导航',
  '界面 界面': '标签条',
  '界面 prompter': '提词屏',
  '界面 player': '播放窗口',
  '界面 voice': '麦克风采集',
  '界面 feedback': '反馈',
  '界面 config': '开播配置',
  '界面 media-config': '素材设置',
  '界面 recap': '复盘'
}

/**
 * Electron 的 console-message 事件新旧两种形状都认：
 * 新的是 (event) ，event 上有 level（'error' 等）、message、lineNumber、sourceId；
 * 旧的是 (event, level 数字, message, line, sourceId)，3 是 error。
 */
export function readConsoleMessage(args: unknown[]): { isError: boolean; message: string; where?: string } {
  const e = (args[0] ?? {}) as { level?: unknown; message?: unknown; lineNumber?: unknown; sourceId?: unknown }
  if (typeof e.level === 'string') {
    return { isError: e.level === 'error', message: String(e.message ?? ''), ...(typeof e.sourceId === 'string' && e.sourceId ? { where: `${e.sourceId}:${String(e.lineNumber ?? '')}` } : {}) }
  }
  const level = typeof args[1] === 'number' ? args[1] : -1
  return { isError: level >= 3, message: String(args[2] ?? ''), ...(typeof args[4] === 'string' && args[4] ? { where: `${args[4]}:${String(args[3] ?? '')}` } : {}) }
}
