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
      return info.liveNow ? `新版${v} 已下载好（直播中不会自己弹提示，可以点‘现在安装’，或者下播后再装）` : `新版${v} 已下载好`
    case 'prompting':
      return `新版${v} 已下载好，请在弹出的提示框里选择`
    case 'installing':
      return '正在安装，软件会自己重开'
  }
}

/** 正在直播时的警告（2026-12-13 起直播中也能检查和安装，只是要提醒） */
export const LIVE_WARNING_TEXT = '正在直播：可以检查和下载；安装会让软件关掉约半分钟，重开后是已暂停。'

export const INSTALL_CONFIRM_TEXT = '软件会关掉，大约半分钟后自己重开，重开后是已暂停。'
export const INSTALL_CONFIRM_LIVE_TEXT =
  '现在正在直播。安装会让软件关掉约半分钟，重开后是‘已暂停’，持续讲解、评论回复、语音播素材都会停，需要你手动恢复。确定现在安装吗？'

export interface InstallConfirm {
  text: string
  /** 确认按钮上的字 */
  confirmLabel: string
  /** 用更重的告警样式，默认焦点放在“取消” */
  danger: boolean
}

/** “现在安装”的二次确认：直播中写明后果、换按钮文字 */
export function installConfirm(info: Pick<UpdateInfo, 'liveNow'> | null | undefined): InstallConfirm {
  return info?.liveNow
    ? { text: INSTALL_CONFIRM_LIVE_TEXT, confirmLabel: '直播中仍然安装', danger: true }
    : { text: INSTALL_CONFIRM_TEXT, confirmLabel: '现在安装', danger: false }
}

export interface UpdateButtons {
  /** “检查更新”能不能点 */
  canCheck: boolean
  /** “现在安装”要不要出现 */
  showInstall: boolean
  /** “现在安装”能不能点 */
  canInstall: boolean
}

/** 直播中不再禁用（blockedByLive 已废弃，不看它） */
export function updateButtons(info: UpdateInfo): UpdateButtons {
  const busy = info.phase === 'checking' || info.phase === 'downloading' || info.phase === 'installing'
  const showInstall = info.phase === 'ready' || info.phase === 'postponed'
  return { canCheck: info.phase !== 'disabled' && !busy, showInstall, canInstall: showInstall }
}

/** 是不是开发版：开发版的升级模块一律报“开发版不在线升级” */
export const isDevBuild = (info: UpdateInfo | null | undefined): boolean => info?.phase === 'disabled' && !!info.disabledReason?.startsWith('开发版')

/** 版本号。开发版报上来的可能是 Electron 自己的版本号，不显示 */
export const versionText = (info: UpdateInfo): string => (isDevBuild(info) ? '开发版' : info.currentVersion)

/** 点“现在安装”：先二次确认（直播中用更重的那一版），确认了才装。取消返回 null */
export async function runInstall(
  ask: (confirm: InstallConfirm) => Promise<boolean>,
  install: () => Promise<{ ok: boolean; message?: string }>,
  info?: Pick<UpdateInfo, 'liveNow'> | null
): Promise<{ ok: boolean; message?: string } | null> {
  if (!(await ask(installConfirm(info)))) return null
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

// ---------- 警告可以点掉（只是不显示，不影响任何逻辑） ----------

export interface WarningDismissals {
  /** 这次“正在直播”的警告点掉了 */
  live: boolean
  /** 上一次看到的是不是在直播：从没在直播变成在直播时，警告重新出现 */
  prevLive: boolean
  /** 点掉的那条错误原文：同一条不再显示，出现不同的错误再显示 */
  error?: string
}

export const INITIAL_DISMISSALS: WarningDismissals = { live: false, prevLive: false }

/** 每读到一次升级状态调一次；没变化时返回原对象 */
export function observeLive(d: WarningDismissals, liveNow: boolean | undefined): WarningDismissals {
  const live = !!liveNow
  if (live === d.prevLive) return d
  // 从“没在直播”变成“正在直播”：警告可以再出现一次
  return { ...d, prevLive: live, live: live ? false : d.live }
}

export const dismissLive = (d: WarningDismissals): WarningDismissals => ({ ...d, live: true })
export const dismissError = (d: WarningDismissals, error: string): WarningDismissals => ({ ...d, error })
/** 运营又点了“检查更新”：之前点掉的错误作废，这次失败（哪怕原文一样）会再显示 */
export const resetErrorDismissal = (d: WarningDismissals): WarningDismissals => (d.error === undefined ? d : { ...d, error: undefined })

export const showLiveWarning = (d: WarningDismissals, info: Pick<UpdateInfo, 'liveNow'>): boolean => !!info.liveNow && !d.live
export const showUpdateError = (d: WarningDismissals, info: Pick<UpdateInfo, 'lastError'>): boolean => !!info.lastError && info.lastError !== d.error
