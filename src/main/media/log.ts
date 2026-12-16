/** 播放记录 → 操作日志（LogStore）。安全护栏第 5 条“可追溯” */
import type { LogEntry } from '@shared/types'
import type { MediaLogEntry } from './controller'

/** 操作日志：LogEntry.kind 现在没有“播放素材”，先用 'mediaCue'（已在交接里提出要加进 src/shared/types.ts） */
export function toLogInput(e: MediaLogEntry): Omit<LogEntry, 'id' | 'at'> & { at: number } {
  const how = e.origin.type === 'voice' ? `语音“${e.origin.text}”命中“${e.origin.trigger}”` : '手动'
  const result = { succeeded: '播完', failed: '失败', blocked: '没播', cancelled: '中途停止' }[e.status]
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
    ...(p?.cartIndex !== undefined ? { cartIndex: p.cartIndex } : {})
  }
}

