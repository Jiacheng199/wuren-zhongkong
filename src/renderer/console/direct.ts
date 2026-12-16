/**
 * “不经确认、软件自己执行”的两件事在控制台上的显示（CLAUDE.md 第 13、14 条）：
 * - 听到口令直接讲解（voiceDirectExplain）：不出确认卡片，直接点“讲解”；
 * - 回复评论自动发送（commentReply.level 'auto'）：倒数 3 秒后自动发，可取消。
 * 这两样开没开在状态区的格子里看（tiles.ts），这里管卡片和最近操作。纯函数，不碰 React、不碰 window。
 */
import type { ActionRecord } from '@shared/types'
import { plainText } from './notices'

/** 语音触发、档位为 auto 的讲解：没经过确认，软件直接执行的 */
export function isDirectExplain(record: Pick<ActionRecord, 'kind' | 'level' | 'reason'>): boolean {
  return record.kind === 'explain' && record.level === 'auto' && record.reason.type === 'voice'
}

/**
 * 待处理卡片显示成哪种：
 * - confirm：等确认，有“确认 / 取消”；
 * - countdown：倒数中，只有醒目的“取消”；
 * - executing：正在执行（直接讲解点下去还没回读完），只显示状态，不给确认按钮。
 */
export type CardMode = 'confirm' | 'countdown' | 'executing'

export function cardMode(record: Pick<ActionRecord, 'status'>): CardMode {
  if (record.status === 'countdown') return 'countdown'
  if (record.status === 'executing') return 'executing'
  return 'confirm'
}

/** 最近操作里直接讲解的一行：标“直接执行”，写明哪句口令；成功或没对上由结果标签和 detail 显示 */
export function directExplainLines(record: ActionRecord): { text: string; sub: string } {
  const said = record.reason.type === 'voice' ? `口令“${record.reason.text}”` : ''
  return { text: record.summary, sub: `直接执行 · ${said}` }
}

/** 直接讲解的结果写成一句话：成功 / 没对上（带原因） */
export function directExplainResult(record: Pick<ActionRecord, 'status' | 'detail'>): string | undefined {
  switch (record.status) {
    case 'succeeded':
      return '已讲解，页面上核对过了'
    case 'failed':
      return `没对上${record.detail ? `：${plainText(record.detail)}` : ''}`
    case 'blocked':
      return `没执行${record.detail ? `：${plainText(record.detail)}` : ''}`
    case 'executing':
      return '正在点讲解…'
    default:
      return undefined
  }
}
