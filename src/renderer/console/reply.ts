/**
 * 回复评论（CLAUDE.md 第 9 条）在控制台上的显示：待确认卡片的文案、待处理列表的排序、最近操作里的一行。
 * 纯函数，不碰 React、不碰 window。
 */
import type { ActionRecord } from '@shared/types'
import { reasonLabel, remainingSec } from './format'

/** 回复文字的上限（约定：1–100 字） */
export const REPLY_MAX_CHARS = 100

/** 按字符数（不是 UTF-16 码元）数字数，表情算 1 个 */
export function charCount(text: string): number {
  return [...text].length
}

export interface ReplyCardView {
  /** 观众昵称；没有就写“观众” */
  nickname: string
  /** 观众的原话 */
  question: string
  /** 要发出去的全文，不截断 */
  replyText: string
  /** “36 字” */
  length: string
  /** 超过 100 字（约定不允许，引擎应当拦下；界面照样全文显示并标红提醒） */
  tooLong: boolean
  /** 倒数中（自动发送档）为 true */
  auto: boolean
  /** “8 秒后作废” / “3 秒后自动发送” */
  deadline: string
  /** 确认按钮的文字：写全“确认发送”，避免误点 */
  confirmLabel: string
}

export function isReply(record: Pick<ActionRecord, 'kind'>): boolean {
  return record.kind === 'replyComment'
}

export function replyCardView(record: ActionRecord, now: number): ReplyCardView {
  const auto = record.status === 'countdown'
  const sec = remainingSec(record.deadlineAt, now)
  const reason = record.reason.type === 'comment' ? record.reason : undefined
  const replyText = record.replyText ?? ''
  const n = charCount(replyText)
  return {
    nickname: reason?.nickname?.trim() || '观众',
    question: reason?.text ?? '（没有记下原话）',
    replyText,
    length: `${n} 字`,
    tooLong: n > REPLY_MAX_CHARS,
    auto,
    deadline: auto ? `${sec} 秒后自动发送` : `${sec} 秒后作废`,
    confirmLabel: '确认发送'
  }
}

/** 待处理列表里的先后：讲解（包括续弹）更急排上面，回复评论排下面；同一档里快到期的在前 */
function urgency(record: Pick<ActionRecord, 'kind'>): number {
  return isReply(record) ? 1 : 0
}

export function sortPending(pending: ActionRecord[]): ActionRecord[] {
  return [...pending].sort((a, b) => urgency(a) - urgency(b) || (a.deadlineAt ?? Infinity) - (b.deadlineAt ?? Infinity))
}

/** 最近操作里一条记录的两行文字：回复评论显示发出去的全文和原评论，其余照旧 */
export function recentLines(record: ActionRecord): { text: string; sub: string } {
  if (isReply(record)) {
    const reason = record.reason.type === 'comment' ? record.reason : undefined
    const who = reason?.nickname?.trim() || '观众'
    return {
      text: `回复评论：${record.replyText ?? record.summary}`,
      sub: reason ? `回复 ${who}：“${reason.text}”` : reasonLabel(record.reason)
    }
  }
  return { text: record.summary, sub: reasonLabel(record.reason) }
}
