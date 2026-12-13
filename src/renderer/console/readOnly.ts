/**
 * 只读模式（CLAUDE.md 第 11 条）在控制台上的显示：顶部提示条、哪些卡片的“确认”要禁用。
 * 安装版在真实百应页面上默认只读：点“确认”不会点击、输入、发送。控制台要一直看得出来，
 * 并且不能让运营点了“确认”没反应。纯函数，不碰 React、不碰 window。
 */
import type { ActionKind, AppSettingsStatus } from '@shared/types'

export type AppMode = Pick<AppSettingsStatus, 'pageActionsActive' | 'needsRestart'>

/** 要在百应页面上点击、输入、发送的动作。提词提醒只在提词屏显示，不碰页面 */
const PAGE_KINDS: ReadonlySet<ActionKind> = new Set<ActionKind>(['explain', 'explainPop', 'flashStart', 'flashEnd', 'grantLuckyBag', 'grantCoupon', 'replyComment'])

export function needsPage(kind: ActionKind): boolean {
  return PAGE_KINDS.has(kind)
}

/** 只读：明确拿到 pageActionsActive === false 才算；取不到设置（演示、老版本）不当只读 */
export function isReadOnly(mode: AppMode | null | undefined): boolean {
  return mode?.pageActionsActive === false
}

/** 这张卡片的“确认”要不要禁用：只读 + 要在页面上执行 */
export function confirmBlocked(kind: ActionKind, mode: AppMode | null | undefined): boolean {
  return isReadOnly(mode) && needsPage(kind)
}

export const READ_ONLY_CONFIRM_LABEL = '只读模式，不能执行'
export const READ_ONLY_COUNTDOWN_NOTE = '只读模式：倒数结束也不会在页面上执行'

export interface AppModeBanner {
  kind: 'readOnly' | 'restart'
  title: string
  detail: string
  /** 带“打开开播配置”按钮 */
  openConfig: boolean
}

export function appModeBanner(mode: AppMode | null | undefined): AppModeBanner | null {
  if (!mode) return null
  if (mode.pageActionsActive === false) {
    if (mode.needsRestart) {
      return {
        kind: 'readOnly',
        title: '只读模式：设置已改，重开软件后生效',
        detail: '这次运行软件仍不会在百应页面上操作，点“确认”不会有动作。',
        openConfig: false
      }
    }
    return {
      kind: 'readOnly',
      title: '只读模式：软件不会在百应页面上操作，点“确认”不会有动作。',
      detail: '到“开播配置 → 这台电脑的设置”里打开，再重开软件。',
      openConfig: true
    }
  }
  if (mode.needsRestart) {
    return { kind: 'restart', title: '设置已改，重开软件后生效', detail: '这次运行仍按启动时的设置工作。', openConfig: false }
  }
  return null
}
