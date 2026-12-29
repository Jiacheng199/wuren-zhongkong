import { memo, useEffect, useState } from 'react'
import type { ConsoleComment } from '@shared/consoleComments'
import type { CommentAssistantState } from '../../main/comments/types'
import { CommentList, newerThan } from './CommentList'
import { formatClock } from './format'
import './commentActivity.css'

type Snapshot = Pick<CommentAssistantState, 'record' | 'activity' | 'replyModel'>

interface Props {
  live: boolean
  paused: boolean
  stalled: boolean
  /** 配置里回复要不要带“@昵称 ”：手动回复默认跟着它 */
  mentionAuthor?: boolean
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

/** 控制台自己的评论通道，带原话和昵称。旧版主程序没有这个接口时一直是 null */
function useConsoleComments(): ConsoleComment[] | null {
  const [rows, setRows] = useState<ConsoleComment[] | null>(null)
  useEffect(() => {
    const api = window.wzk
    if (!api?.getConsoleComments || !api.onConsoleComments) return
    let initial = true
    const off = api.onConsoleComments((next) => {
      initial = false
      setRows(next)
    })
    void api.getConsoleComments().then((next) => { if (initial) setRows(next) }, () => undefined)
    return () => { initial = false; off() }
  }, [])
  return rows
}

/** 一条固定摘要，不带原话和昵称；展开看最近的评论，可以逐条手动回复 */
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
  const comments = useConsoleComments()
  const [open, setOpen] = useState(false)
  // 写回复、鼠标在上面动的时候列表停在这一刻：新评论不往上顶，正在写的那条不会跳走、挤掉
  const [held, setHeld] = useState<ConsoleComment[] | null>(null)
  const listed = props.live && !!comments?.length
  useEffect(() => {
    if (!listed) setHeld(null)
  }, [listed])
  if (listed) {
    const newer = held ? newerThan(held, comments) : 0
    return (
      <details className="comment-activity" open={open} onToggle={(e) => setOpen(e.currentTarget.open)}>
        <summary className={open && held ? 'is-held' : undefined}>
          <strong>最近评论</strong> {open && held ? `列表先不动${newer ? ` · 又来了 ${newer} 条` : ''}` : commentSummary(state, props)}
        </summary>
        {(open || held) && <CommentList comments={comments} held={held} onHold={setHeld} paused={props.paused} mentionAuthor={props.mentionAuthor === true} />}
      </details>
    )
  }
  // 旧版主程序：只有时间和处理结果
  const rows = props.live && !comments ? state?.activity ?? [] : []
  const summary = <><strong>最近评论</strong> {commentSummary(state, props)}</>
  return rows.length > 1 ? (
    <details className="comment-activity">
      <summary>{summary}</summary>
      {rows.slice(1).map((r, i) => <div key={i}>{formatClock(r.at)} · {r.status}</div>)}
    </details>
  ) : <div className="comment-activity">{summary}</div>
})
