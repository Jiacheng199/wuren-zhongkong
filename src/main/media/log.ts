/** 播放记录 → 操作日志（LogStore）。安全护栏第 5 条“可追溯” */
import type { LogEntry } from '@shared/types'
import type { MediaLogEntry } from './controller'
import type { ProductLogInfo } from './product/types'

/** product：货号素材的那几条带上哪号链接、商品 ID、货号、文件（app 层补上） */
export function toLogInput(e: MediaLogEntry & { product?: ProductLogInfo }): Omit<LogEntry, 'id' | 'at'> & { at: number } {
  if (e.judge) return judgeLogInput(e, e.judge)
  const how = e.origin.type === 'voice' ? `语音“${e.origin.text}”命中“${e.origin.trigger}”` : '手动'
  const result = e.judgeCancelled ? '没播' : { succeeded: '播完', failed: '失败', blocked: '没播', cancelled: '中途停止' }[e.status]
  const p = e.product
  // 货号素材：写明哪号链接、商品 ID、货号、文件
  const productDetail = p
    ? [p.productId ? `商品 ID ${p.productId}` : '', p.code ? `货号 ${p.code}` : '', p.type ? `类型 ${p.type}` : '', p.file ? `文件 ${p.file}` : ''].filter(Boolean).join('，')
    : ''
  const detail = [productDetail, e.detail ?? ''].filter(Boolean).join('；')
  return {
    at: e.at,
    feature: 'F5',
    kind: 'mediaCue',
    reason: e.origin.type === 'voice' ? { type: 'voice', text: e.origin.text, verb: e.origin.trigger } : { type: 'manual', by: 'operator' },
    summary: `${p ? '播放货号素材' : '播放素材'}“${e.name}”（${how}）：${result}`,
    status: e.status,
    ...(detail ? { detail } : {}),
    ...(p?.productId ? { productId: p.productId } : {}),
    ...(p?.cartIndex !== undefined ? { cartIndex: p.cartIndex } : {}),
    ...(e.judgeCancelled ? { mediaJudge: 'cancelled' as const } : {})
  }
}

/** 模型判断的那一条：模型怎么判、用时、最后按谁走 */
function judgeLogInput(e: MediaLogEntry, j: NonNullable<MediaLogEntry['judge']>): Omit<LogEntry, 'id' | 'at'> & { at: number } {
  const text = e.origin.type === 'voice' ? e.origin.text : ''
  const trigger = e.origin.type === 'voice' ? e.origin.trigger : ''
  const decision =
    j.by === 'model'
      ? `模型判断${j.play ? '要播' : '不播'}${j.why ? `（${j.why}）` : ''}，用时 ${j.ms} 毫秒，按模型${j.play ? '播' : '不播'}`
      : `模型没给出判断（${j.error ?? '出错'}，用时 ${j.ms} 毫秒），按规则直接播`
  return {
    at: e.at,
    feature: 'F5',
    kind: 'mediaCue',
    reason: { type: 'voice', text, verb: trigger },
    summary: `素材“${e.name}”要不要播：${decision}`,
    status: e.status,
    detail: `主播说：“${text}”，命中触发词“${trigger}”`,
    mediaJudge: j.by === 'rule' ? 'rule' : j.play ? 'play' : 'skip'
  }
}
