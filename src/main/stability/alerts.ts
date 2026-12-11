/**
 * 稳定性这一路会发的告警。集中放在这里，方便集成会话以后换成专用的告警码。
 *
 * 现在 @shared/types 的 AlertCode 里只有 'offline' 是专用的，其余只能用 'other'。
 * 引擎按“告警码 + 功能”去重（同码同功能的新告警会顶掉旧的），所以这里给三种 'other' 配了不同的 feature，免得互相顶掉。
 * 希望 AlertCode 增加 'crashRecovery' | 'renderGone' | 'flashNotRestored'（见汇报）。
 */
import type { Alert } from '@shared/types'

export type AlertInput = Omit<Alert, 'id' | 'at'>

export const offlineAlert = (): AlertInput => ({
  code: 'offline',
  feature: 'F5',
  message: '网络已断开，自动操作已暂停。网络恢复后请先检查页面，再手动点“恢复”'
})

export const crashRecoveryAlert = (): AlertInput => ({
  code: 'other',
  message: '上次异常退出，请检查后再恢复（先看中控台页面上的价格、福袋和讲解状态是否正常）'
})

export const renderGoneAlert = (label: string, reason: string, reloading: boolean): AlertInput => ({
  code: 'other',
  feature: 'F5',
  message: reloading
    ? `${label}崩溃了（${reason}），自动操作已暂停，正在重新加载。请检查后再点“恢复”`
    : `${label}反复崩溃（${reason}），已停止自动重新加载，自动操作保持暂停。请关掉软件重新打开`
})

export const flashNotRestoredAlert = (message: string): AlertInput => ({ code: 'other', feature: 'F1', message })
