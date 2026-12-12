/**
 * 提词屏右栏的“观众在问什么”（F4 评论助手）。
 * 主播离屏幕两三米：每条只给三样东西——观众问的原话（最大）、几个人问、怎么答。
 * 敏感评论只标红提示，不做任何动作。
 *
 * 集成：在 Prompter.tsx 里用 <AudienceQuestions state={commentState} now={now} /> 替换原来的
 * <section className="pp-card pp-questions"> 那一块，并在 main.tsx 里 import './comments/comments.css'。
 */
import type { CommentAssistantState } from './types'
import { commentsView } from './view'

export interface AudienceQuestionsProps {
  state: CommentAssistantState | null
  now: number
}

export function AudienceQuestions({ state, now }: AudienceQuestionsProps) {
  const view = commentsView(state, now)
  return (
    <section className="pp-card pp-questions pc" aria-label="观众在问什么">
      <div className="pp-label">观众在问什么</div>
      {view.questions.length > 0 ? (
        <ol className="pc-list">
          {view.questions.map((q, i) => (
            <li key={q.key} className={`pc-q${i === 0 ? ' pc-q-top' : ''}${q.fresh ? ' pc-q-fresh' : ''}`}>
              <div className="pc-q-head">
                <span className={`pc-tag pc-tag-${q.category}`}>{q.tag}</span>
                <span className="pc-count pp-num">{q.count}</span>
              </div>
              <div className="pc-q-text">{q.text}</div>
              {q.reply ? (
                <div className={`pc-reply${q.reply.review ? ' pc-reply-review' : ''}`}>
                  <span className="pc-badge">{q.reply.badge}</span>
                  <span className="pc-reply-text">{q.reply.text}</span>
                </div>
              ) : (
                <div className="pc-noreply">{q.noReply}</div>
              )}
            </li>
          ))}
        </ol>
      ) : (
        <div className="pp-muted">暂时没有集中的问题</div>
      )}
      {view.notice && <div className="pc-noreply">{view.notice}</div>}
      {view.flags.length > 0 && (
        <div className="pc-flags" role="note" aria-label="标红评论">
          {view.flags.map((f) => (
            <div key={f.id} className="pc-flag">
              <span className="pc-flag-mark" aria-hidden>
                !
              </span>
              <span className="pc-flag-text">{f.text}</span>
              <span className="pc-flag-reason">{f.reason}</span>
            </div>
          ))}
        </div>
      )}
    </section>
  )
}
