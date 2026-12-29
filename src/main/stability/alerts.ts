/**
 * 稳定性这一路会发的告警，集中放在这里。
 *
 * 引擎按“告警码 + 功能 + key”去重（三样都相同的新告警会顶掉旧的）。
 * 本路的告警都用专用的码，运营点“恢复”后按 CLEAR_ON_RESUME 里的码清掉，不会碰到别的模块的告警；
 * 页面崩溃的每个页面一条（key 是页面编号），点恢复收掉哪几条由 crash.ts 的 settled 给。
 */
import type { Alert } from '@shared/types'

export type AlertInput = Omit<Alert, 'id' | 'at'>

export const offlineAlert = (): AlertInput => ({
  code: 'offline',
  feature: 'F5',
  message: '网络已断开，自动操作已暂停。网络恢复后请先检查页面，再手动点“恢复”'
})

/** 运营点“恢复”后收掉的告警码（断网告警不在里面：它跟着网络状态走） */
export const CLEAR_ON_RESUME: readonly Alert['code'][] = ['crashRecovery', 'flashNotRestored']

export const crashRecoveryAlert = (): AlertInput => ({
  code: 'crashRecovery',
  message: '上次异常退出，请检查后再恢复（先看中控台页面上的价格、福袋和讲解状态是否正常）'
})

export const renderGoneAlert = (label: string, reason: string, reloading: boolean, key: string): AlertInput => ({
  code: 'renderGone',
  feature: 'F5',
  key,
  message: reloading
    ? `${label}崩溃了（${reason}），自动操作已暂停，正在重新加载。请检查后再点“恢复”`
    : `${label}反复崩溃（${reason}），已停止自动重新加载，点“恢复”也不会再加载。请关掉软件重新打开`
})

export const flashNotRestoredAlert = (message: string): AlertInput => ({ code: 'flashNotRestored', feature: 'F1', message })

/** 主进程里没人接的 Promise 错误。带上 feature，免得和“上次异常退出”那条互相顶掉 */
export const internalErrorAlert = (): AlertInput => ({
  code: 'crashRecovery',
  feature: 'F5',
  message: '软件内部出错，自动操作已暂停。请检查页面后再点“恢复”；反复出现请重启软件'
})

/** 操作日志读不了，没法做“改价未恢复”的检查 */
export const flashCheckFailedAlert = (error: unknown): AlertInput => ({
  code: 'flashNotRestored',
  feature: 'F1',
  message: `读不了操作日志，没法检查上次的秒杀改价有没有恢复原价，请到中控台核对价格（${String(error)}）`
})
