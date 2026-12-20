import { memo, useEffect, useState } from 'react'
import type { CommentAssistantState } from '../../main/comments/types'
import { formatClock } from './format'
import './commentActivity.css'

type Snapshot = Pick<CommentAssistantState, 'record' | 'activity' | 'replyModel'>

interface Props {
  live: boolean
  paused: boolean
  stalled: boolean
}

export function commentSummary(state: Snapshot | null, { live, paused, stalled }: Props): string {
  if (!live) return '未开播，等待采集'
  if (!state) return '暂未获取采集状态'
  if (!state.record) return '等待本场评论记录就绪'
  const { count, failing } = state.record
  const last = state.activity?.[0]
  const received = last ? `收到 ${formatClock(last.at)} · ${last.status}` : '暂未收到新的观众评论'
  const notes = [received]
  if (stalled) notes.push('页面停止刷新，采集待查')
  if (failing) notes.push('保存异常，正在重试')
  if (paused && last?.status !== '已暂停') notes.push('回复已暂停')
  if (state.replyModel === 'notConfigured' && last?.status !== '回复模型未配置') notes.push('回复模型未配置')
  notes.push(`已保存 ${count} 条`)
  return notes.join(' · ')
}

/** 一条固定摘要，展开看最近五条。只显示采集时间和处理结果。 */
export const CommentActivity = memo(function CommentActivity(props: Props) {
  const [state, setState] = useState<Snapshot | null>(null)
  useEffect(() => {
    const api = window.wzk
    if (!api?.getComments || !api.onComments) return
    let initial = true
    const update = ({ activity, record, replyModel }: Snapshot): void => {
      initial = false
      setState({ activity, record, replyModel })
    }
    const off = api.onComments(update)
    void api.getComments().then((s) => { if (initial) update(s) }, () => undefined)
    return () => { initial = false; off() }
  }, [])
  const rows = props.live ? state?.activity ?? [] : []
  const summary = <><strong>最近评论</strong> {commentSummary(state, props)}</>
  return rows.length > 1 ? (
    <details className="comment-activity">
      <summary>{summary}</summary>
      {rows.slice(1).map((r, i) => <div key={i}>{formatClock(r.at)} · {r.status}</div>)}
    </details>
  ) : <div className="comment-activity">{summary}</div>
})
