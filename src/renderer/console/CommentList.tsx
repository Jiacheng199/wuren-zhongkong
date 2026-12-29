/** “最近评论”展开以后的列表：原话、处理结果，每条可以原地写一句回复（RD-0026） */
import { useEffect, useRef, useState } from 'react'
import { composeReply, PLATFORM_REPLY_MAX, type ConsoleComment, type ManualReplyResult } from '@shared/consoleComments'
import { formatClock } from './format'
import { isComposing } from './PrompterMessageBar'

interface Draft {
  text: string
  mention: boolean
}

/** 鼠标停下不动这么久，列表接着更新 */
export const HOVER_HOLD_MS = 3000

/** held 之后又来了几条 */
export function newerThan(held: readonly ConsoleComment[], comments: readonly ConsoleComment[]): number {
  const known = new Set(held.map((r) => r.id))
  const at = comments.findIndex((r) => known.has(r.id))
  return at < 0 ? comments.length : at
}

export interface CommentListProps {
  comments: ConsoleComment[]
  /** 正在写回复时停住的那一份；没在写是 null */
  held: ConsoleComment[] | null
  onHold(rows: ConsoleComment[] | null): void
  paused: boolean
  mentionAuthor: boolean
}

export function CommentList({ comments, held, onHold, paused, mentionAuthor }: CommentListProps) {
  const latest = new Map(comments.map((r) => [r.id, r]))
  // 停住的是哪几条、怎么排；处理结果照常更新
  const rows = held ? held.map((r) => latest.get(r.id) ?? r) : comments
  const [writing, setWriting] = useState<string | null>(null)
  const [drafts, setDrafts] = useState<Record<string, Draft>>({})
  const [sending, setSending] = useState<string | null>(null)
  /** early：暂停着点的，一下都没发。sent：发的是哪句。was：这时候这条评论自己的 problem */
  const [problem, setProblem] = useState<{ id: string; text: string; early: boolean; sent: string; was: string | undefined } | null>(null)
  /** 评论编号 → 到页面上发过、当时没看到的那句。后来的结论看这条评论自己的 problem 和 replied */
  const [posted, setPosted] = useState<Record<string, string>>({})
  const current = useRef(writing)
  current.current = writing
  const newest = useRef(latest)
  newest.current = latest
  // “已暂停”这类没发之前的原因，恢复以后就不对了。发到一半被停的要留着：运营得去看一眼发没发出去
  useEffect(() => {
    if (!paused) setProblem((p) => (p?.early ? null : p))
  }, [paused])
  const seen = Object.keys(posted).filter((id) => latest.get(id)?.replied)
  // 当时说没看到，后来在百应评论区看到了：写的那句已经发出去了，收起来，免得再发一遍。已经改成别的话的不动
  useEffect(() => {
    if (seen.length === 0) return
    const done = (id: string, text: string | undefined): boolean => seen.includes(id) && posted[id] === text
    setPosted((p) => Object.fromEntries(Object.entries(p).filter(([id]) => !seen.includes(id))))
    setProblem((p) => (p && done(p.id, p.sent) ? null : p))
    setDrafts((d) => Object.fromEntries(Object.entries(d).filter(([id, draft]) => !done(id, draft.text))))
    const open = current.current
    if (open !== null && done(open, drafts[open]?.text)) stop()
  }, [seen.join()])
  // 鼠标在列表上动的时候先停住，不然刚要点“回复”就被新评论往下推一行，点成别人的
  const idle = useRef<ReturnType<typeof setTimeout>>(undefined)
  useEffect(() => () => clearTimeout(idle.current), [])
  const release = (): void => {
    clearTimeout(idle.current)
    if (current.current === null) onHold(null)
  }
  const linger = (): void => {
    if (!held) onHold(rows)
    clearTimeout(idle.current)
    idle.current = setTimeout(release, HOVER_HOLD_MS)
  }

  const start = (row: ConsoleComment): void => {
    onHold(rows)
    setWriting(row.id)
    setProblem(null)
    setDrafts((d) => (d[row.id] ? d : { ...d, [row.id]: { text: '', mention: mentionAuthor && row.mention !== undefined && !row.mentionRisky } }))
  }
  const stop = (): void => {
    setWriting(null)
    onHold(null)
  }
  const send = (row: ConsoleComment, draft: Draft): void => {
    const { body, length } = composeReply(draft.text, draft.mention ? row.mention : undefined)
    if (sending || !body || length > PLATFORM_REPLY_MAX || !window.wzk.replyComment) return
    setSending(row.id)
    setProblem(null)
    void window.wzk
      .replyComment({ id: row.id, text: draft.text, mention: draft.mention })
      .catch((): ManualReplyResult => ({ ok: false, message: '没发成，再试一次' }))
      .then((r) => {
        setSending(null)
        if (!r.ok) {
          if (r.tried) setPosted((p) => ({ ...p, [row.id]: draft.text }))
          return setProblem({ id: row.id, text: r.message ?? '没发成，再试一次', early: paused, sent: draft.text, was: newest.current.get(row.id)?.problem })
        }
        setDrafts(({ [row.id]: _sent, ...rest }) => rest)
        // 等结果的时候已经去写别的那条了，就不收
        if (current.current === row.id) stop()
      })
  }

  return (
    <ul className="ca-list" onPointerMove={linger} onPointerLeave={release}>
      {rows.map((row) => {
        const draft = drafts[row.id]
        const open = writing === row.id && draft !== undefined
        return (
          <li key={row.id} className="ca-row">
            <div className="ca-main">
              <div className="ca-head">
                <span className="ca-time">{formatClock(row.at)}</span>
                <span className="ca-user">{row.user ?? '观众'}</span>
              </div>
              <div className="ca-text">{row.text}</div>
              <div className={`ca-status${row.replied ? ' tone-ok' : ''}`}>{row.status}</div>
            </div>
            {!open && (
              <button type="button" className="btn btn-small" onClick={() => start(row)}>
                回复
              </button>
            )}
            {open && (
              <ReplyForm
                row={row}
                draft={draft}
                sending={sending}
                onChange={(next) => setDrafts((d) => ({ ...d, [row.id]: next }))}
                onSend={() => send(row, draft)}
                onClose={stop}
              />
            )}
            {problem?.id === row.id && (
              <div className="ca-problem" role="alert">
                {posted[row.id] === problem.sent && row.problem && row.problem !== problem.was ? row.problem : problem.text}
              </div>
            )}
          </li>
        )
      })}
    </ul>
  )
}

function ReplyForm({ row, draft, sending, onChange, onSend, onClose }: { row: ConsoleComment; draft: Draft; sending: string | null; onChange(draft: Draft): void; onSend(): void; onClose(): void }) {
  const box = useRef<HTMLTextAreaElement>(null)
  const form = useRef<HTMLDivElement>(null)
  useEffect(() => {
    // 放不下整个输入区时，先保证看得见正在打的字
    const reveal = (): void => {
      form.current?.scrollIntoView?.({ block: 'nearest' })
      box.current?.scrollIntoView?.({ block: 'nearest' })
    }
    box.current?.focus()
    reveal()
    // 上面出了确认卡片、告警，留给这里的地方会变小：正在写的不能被挤到看不见
    const area = form.current?.closest('.wzk-scroll')
    if (!area || typeof ResizeObserver === 'undefined') return
    const watch = new ResizeObserver(() => {
      if (form.current?.contains(document.activeElement)) reveal()
    })
    watch.observe(area)
    return () => watch.disconnect()
  }, [])
  const { body, length } = composeReply(draft.text, draft.mention ? row.mention : undefined)
  const tooLong = length > PLATFORM_REPLY_MAX
  const mine = sending === row.id
  return (
    <div className="ca-form" ref={form}>
      <textarea
        ref={box}
        className="op-input"
        rows={2}
        value={draft.text}
        readOnly={mine}
        placeholder="写一句回复，回车就发"
        aria-label={`回复这条评论：${row.text}`}
        onChange={(e) => onChange({ ...draft, text: e.target.value })}
        onKeyDown={(e) => {
          if (e.key !== 'Enter' || isComposing(e)) return
          e.preventDefault()
          onSend()
        }}
      />
      <div className="ca-line">
        <label className="ca-mention" title={row.mention === undefined ? '这位观众的昵称读不到或太长，@ 不了' : `前面加上“@${row.mention} ”`}>
          <input type="checkbox" checked={draft.mention} disabled={mine || row.mention === undefined} onChange={(e) => onChange({ ...draft, mention: e.target.checked })} />带 @昵称
        </label>
        <span className={`ca-count${tooLong ? ' tone-danger' : ''}`}>
          {length} / {PLATFORM_REPLY_MAX} 字
        </span>
        <button type="button" className="btn btn-small" onClick={onClose}>
          收起
        </button>
        <button type="button" className="btn btn-small ca-send" disabled={sending !== null || !body || tooLong} title={tooLong ? `连“@昵称 ”最多 ${PLATFORM_REPLY_MAX} 个字` : undefined} onClick={onSend}>
          {mine ? '发送中…' : '发送'}
        </button>
      </div>
      {row.mentionRisky && <div className="ca-status">昵称里有一长串数字，带 @ 可能发不出去，默认不带</div>}
    </div>
  )
}
