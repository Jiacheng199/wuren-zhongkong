/**
 * “软件版本”一块的纯逻辑：状态文案、按钮能不能点、二次确认、轮询。不碰 DOM，方便测试。
 */
import type { UpdateInfo } from '@shared/types'

/** 多久以前：刚刚 / N 分钟前 / N 小时前 / 月-日 时:分 */
export function agoText(at: number, now: number): string {
  const d = Math.max(0, now - at)
  if (d < 60_000) return '刚刚'
  if (d < 3_600_000) return `${Math.floor(d / 60_000)} 分钟前`
  if (d < 24 * 3_600_000) return `${Math.floor(d / 3_600_000)} 小时前`
  const t = new Date(at)
  const p = (n: number): string => String(n).padStart(2, '0')
  return `${t.getMonth() + 1}-${t.getDate()} ${p(t.getHours())}:${p(t.getMinutes())}`
}

/** 状态一句话 */
export function updateStatusText(info: UpdateInfo, now: number): string {
  const v = info.newVersion ? ` ${info.newVersion}` : ''
  switch (info.phase) {
    case 'disabled':
      return info.disabledReason || '这个版本不能在线升级'
    case 'idle':
      if (info.upToDate && info.lastCheckedAt !== undefined) return `已经是最新版本（${agoText(info.lastCheckedAt, now)}检查过）`
      if (info.lastCheckedAt === undefined) return '还没检查过'
      return `上次检查：${agoText(info.lastCheckedAt, now)}`
    case 'checking':
      return '正在检查…'
    case 'downloading':
      return `发现新版${v}，正在后台下载…`
    case 'ready':
    case 'postponed':
      return `新版${v} 已下载好`
    case 'prompting':
      return `新版${v} 已下载好，请在弹出的提示框里选择`
    case 'installing':
      return '正在安装，软件会自己重开'
  }
}

export const BLOCKED_BY_LIVE_TEXT = '直播中和下播后 10 分钟内不检查、不安装'

export const INSTALL_CONFIRM_TEXT = '软件会关掉，大约半分钟后自己重开，重开后是已暂停。'

export interface UpdateButtons {
  /** “检查更新”能不能点 */
  canCheck: boolean
  /** “现在安装”要不要出现 */
  showInstall: boolean
  /** “现在安装”能不能点 */
  canInstall: boolean
}

export function updateButtons(info: UpdateInfo): UpdateButtons {
  const busy = info.phase === 'checking' || info.phase === 'downloading' || info.phase === 'installing'
  const showInstall = info.phase === 'ready' || info.phase === 'postponed'
  return {
    canCheck: info.phase !== 'disabled' && !busy && !info.blockedByLive,
    showInstall,
    canInstall: showInstall && !info.blockedByLive
  }
}

/** 摘要那一行里的版本 */
export function versionSummary(info: UpdateInfo | null): string {
  if (!info) return ''
  const extra = info.phase === 'ready' || info.phase === 'postponed' || info.phase === 'prompting' ? `（新版 ${info.newVersion ?? ''} 已下载好）` : ''
  return `版本 ${info.currentVersion}${extra}`
}

/** 点“现在安装”：先二次确认，确认了才装。取消返回 null */
export async function runInstall(ask: (text: string) => Promise<boolean>, install: () => Promise<{ ok: boolean; message?: string }>): Promise<{ ok: boolean; message?: string } | null> {
  if (!(await ask(INSTALL_CONFIRM_TEXT))) return null
  return install()
}

/** 面板打开时每 intervalMs 读一次；stop 后不再读，晚到的结果也丢掉 */
export function createUpdatePoller(options: { read: () => Promise<UpdateInfo>; onInfo: (info: UpdateInfo) => void; intervalMs?: number }): { start(): void; stop(): void; running(): boolean } {
  const intervalMs = options.intervalMs ?? 2000
  let timer: ReturnType<typeof setInterval> | undefined
  let gen = 0
  const pull = (): void => {
    const my = gen
    options.read().then(
      (info) => {
        if (my === gen && timer !== undefined) options.onInfo(info)
      },
      () => undefined
    )
  }
  return {
    start() {
      if (timer !== undefined) return
      gen++
      timer = setInterval(pull, intervalMs)
      pull()
    },
    stop() {
      if (timer !== undefined) clearInterval(timer)
      timer = undefined
      gen++
    },
    running: () => timer !== undefined
  }
}
