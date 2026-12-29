/**
 * 弹窗遮挡的人话提示格式化助手（RD-0066）。
 * 所有输出仅基于脱敏枚举 PageBlockerKind，绝不拼接任何页面原文。
 */
import type { PageBlockerKind } from '../../preload/page/protocol'

export const IDLE_MODAL_HINT = '请先在百应原页点弹窗里的“恢复”，再点控制台“恢复”'
export const IDLE_MODAL_ALERT_MESSAGE =
  `百应弹出“检测到您长时间未操作”保护弹窗，挡住了商品列表和讲解按钮。${IDLE_MODAL_HINT}`
export const IDLE_MODAL_PAUSED_ALERT_MESSAGE =
  '百应弹出“检测到您长时间未操作”保护弹窗（当前已暂停，软件未点击）。点控制台“恢复”后会自动尝试点击弹窗“恢复”，也可先在百应原页手动点击'
export const IDLE_MODAL_NOT_LIVE_ALERT_MESSAGE =
  '百应弹出“检测到您长时间未操作”保护弹窗。还没开播，软件不会点，请在百应原页点弹窗里的“恢复”'
/** 点过一次、还没等到弹窗关掉就被别的原因暂停了：不能说“未点击”（RD-0098） */
export const IDLE_MODAL_CLICKED_PAUSED_ALERT_MESSAGE =
  `百应“检测到您长时间未操作”保护弹窗还在。软件已经点过一次“恢复”，没等到它关掉就暂停了。${IDLE_MODAL_HINT}`
export const IDLE_MODAL_AUTO_FAIL_ALERT_MESSAGE =
  `自动点击百应“检测到您长时间未操作”保护弹窗“恢复”未成功，已切回百应原页并暂停。${IDLE_MODAL_HINT}`
/** 页面一直没有刷新，等到最后也没点（RD-0026） */
export const IDLE_MODAL_UNDRAWN_ALERT_MESSAGE =
  `百应弹出“检测到您长时间未操作”保护弹窗，但百应页面一直没有刷新，软件没有点，已切回百应原页并暂停。${IDLE_MODAL_HINT}；弹窗点不动就先点标签栏左边的重新加载`
export const IDLE_MODAL_COOLDOWN_ALERT_MESSAGE =
  `百应“检测到您长时间未操作”保护弹窗短时间内再次弹出，为防止循环点击已切回百应原页并暂停。${IDLE_MODAL_HINT}`
export const IDLE_MODAL_SUMMON_MESSAGE =
  '百应弹出“检测到您长时间未操作”保护弹窗，已切回百应原页并暂停。请先点弹窗里的“恢复”，再点控制台“恢复”'

/** 原页藏着时运营碰不到菜单，要先回到原页（RD-0104） */
const SIDE_MENU_HINT = '请回到百应原页，把鼠标移开菜单，等它收起来再切走'

export function formatCoveredMessage(options: {
  label: string
  waitedSec: string
  blockerKind?: PageBlockerKind
  diag?: string
}): string {
  const { label, waitedSec, blockerKind, diag } = options
  if (blockerKind === 'idleProtection') {
    return `百应弹出“检测到您长时间未操作”保护弹窗，挡住了${label}，等了 ${waitedSec} 秒还在，没有点。${IDLE_MODAL_HINT}`
  }
  if (blockerKind === 'sideMenu') {
    return `${label}被百应左边展开的菜单挡住了，等了 ${waitedSec} 秒还没收起来，没有点。${SIDE_MENU_HINT}`
  }
  const why = diag ? `（${diag}）` : ''
  return `${label}被页面上的弹窗或浮层挡住了，等了 ${waitedSec} 秒还在，没有点${why}。请先在百应页面上把它关掉`
}

/** 列表没被东西挡住，只是画出来的行都不在可视区。不能带“遮住”，否则会被当成弹窗遮挡而暂停（RD-0085） */
export const LIST_OFFSCREEN_MESSAGE = '商品列表不在屏幕内，没法滚动'

/** 商品列表真的被东西挡住时才用 */
export function formatListCoveredMessage(blockerKind?: PageBlockerKind): string {
  if (blockerKind === 'idleProtection') {
    return `百应弹出“检测到您长时间未操作”保护弹窗，挡住了商品列表，没法滚动。${IDLE_MODAL_HINT}`
  }
  return '商品列表被遮住了，没法滚动'
}

/** blocker：挡着的东西的形状，认不出是什么时写进去，排查用 */
export function formatReplyCoveredMessage(blockerKind?: PageBlockerKind, blocker?: string): string {
  if (blockerKind === 'idleProtection') {
    return `百应弹出“检测到您长时间未操作”保护弹窗，挡住了评论回复框，没有发。${IDLE_MODAL_HINT}`
  }
  if (blockerKind === 'sideMenu') return `评论回复框被百应左边展开的菜单挡住了，没有发。${SIDE_MENU_HINT}`
  return `评论回复框被页面上的弹窗或浮层挡住了，没有发${blocker ? `（挡着的是 ${blocker}）` : ''}。请先在百应页面上把它关掉`
}

export function formatRecheckCoveredMessage(blockerKind?: PageBlockerKind, targetLabel = '讲解按钮'): string {
  if (blockerKind === 'idleProtection') {
    return `百应弹出“检测到您长时间未操作”保护弹窗，挡住了${targetLabel}，未点击`
  }
  if (blockerKind === 'sideMenu') return `${targetLabel}被百应左边展开的菜单挡住了（${SIDE_MENU_HINT}）`
  return `${targetLabel}被页面弹窗挡住，未点击`
}

export function isModalBlockedReason(reason: string): boolean {
  return (
    reason.includes('长时间未操作') ||
    reason.includes('被页面上的弹窗或浮层挡住了') ||
    reason.includes('被页面弹窗挡住') ||
    reason.includes('商品列表被遮住了')
  )
}
