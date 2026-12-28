/** 提词屏上的实时评论（RD-0090）：新的在最下面，放不下的旧评论从上面出去。只显示，不能操作。 */
import type { LiveCommentsState } from '@shared/prompterScreen'

/** 最多画几条：再大的屏幕也排不下这么多 */
export const LIVE_COMMENTS_SHOW = 30
/** 刚到的才有入场效果；窗口刚打开时已有的评论不跟着动 */
const FRESH_MS = 3_000

export function LiveComments({ state, now }: { state: LiveCommentsState | undefined; now: number }) {
  if (!state?.enabled) return null
  const comments = state.comments.slice(-LIVE_COMMENTS_SHOW)
  return (
    <section className="pp-card ps-comments" aria-label="实时评论" data-testid="prompter-live-comments">
      <div className="pp-label">实时评论</div>
      {comments.length > 0 ? (
        <ol className="ps-comment-list">
          {comments.map((c, i) => (
            <li key={c.id} style={{ order: -i }} className={`ps-comment${now - c.at < FRESH_MS ? ' ps-comment-fresh' : ''}`} data-testid="prompter-live-comment">
              <div className="ps-comment-body">
                {c.user && <span className="ps-comment-user">{c.user}</span>}
                {c.text}
              </div>
            </li>
          ))}
        </ol>
      ) : (
        <div className="pp-muted ps-comment-empty">{state.live ? '还没有观众评论' : '还没开播，开播后这里显示观众评论'}</div>
      )}
    </section>
  )
}
