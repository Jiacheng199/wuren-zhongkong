/**
 * 回复评论（CLAUDE.md 第 9 条）在控制台上的显示：待确认卡片的文案、待处理列表的排序、最近操作里的一行。
 * 纯函数，不碰 React、不碰 window。
 */
import type { ActionRecord } from '@shared/types'
import { reasonLabel, remainingSec } from './format'
import { directExplainLines, isDirectExplain } from './direct'
import { plainText } from './notices'

/** 回复文字的上限（约定：1–100 字） */
export const REPLY_MAX_CHARS = 100

/** 按字符数（不是 UTF-16 码元）数字数，表情算 1 个 */
export function charCount(text: string): number {
  return [...text].length
}

/** 回复从哪来：运营自己写的、模型按知识库起草，还是标准答案库原文 */
export interface ReplySource {
  kind: 'operator' | 'model' | 'answer'
  label: string
  /** 模型起草的要提醒运营先看内容 */
  hint?: string
}

export function replySource(reason: ActionRecord['reason']): ReplySource {
  if (reason.type === 'comment' && reason.byOperator) return { kind: 'operator', label: '运营手动' }
  if (reason.type === 'comment' && reason.byModel) {
    return { kind: 'model', label: '模型起草', hint: '模型按知识库起草的，先看一眼内容再点确认' }
  }
  return { kind: 'answer', label: '标准答案' }
}

export interface ReplyCardView {
  /** 模型起草 / 标准答案 */
  source: ReplySource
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
  /** 取消按钮的文字：自动发送倒数中写“取消自动发送” */
  cancelLabel: string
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
    source: replySource(record.reason),
    nickname: reason?.nickname?.trim() || '观众',
    question: reason?.text ?? '（没有记下原话）',
    replyText,
    length: `${n} 字`,
    tooLong: n > REPLY_MAX_CHARS,
    auto,
    deadline: auto ? `${sec} 秒后自动发送` : `${sec} 秒后作废`,
    confirmLabel: '确认发送',
    cancelLabel: auto ? '取消自动发送' : '取消'
  }
}

/** 待处理列表里的先后：讲解（包括再弹）更急排上面，回复评论排下面；同一档里快到期的在前 */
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
    // 自动发送档发出去的（没经过逐条确认）前面标“自动发送”
    const source = `${record.level === 'auto' ? '自动发送 · ' : ''}${replySource(record.reason).label}`
    return {
      text: `回复评论：${record.replyText ?? record.summary}`,
      sub: reason ? `${source} · 回复 ${who}：“${reason.text}”` : `${source} · ${reasonLabel(record.reason)}`
    }
  }
  if (isDirectExplain(record)) return directExplainLines(record)
  // 再弹讲解卡的 summary 里没有别的话，只换叫法
  return { text: record.kind === 'explainPop' ? plainText(record.summary) : record.summary, sub: reasonLabel(record.reason) }
}
