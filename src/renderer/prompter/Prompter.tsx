/** 提词屏的界面：只负责显示，数据由 main.tsx 传进来（真实状态或演示状态）。 */
import { useRef } from 'react'
import type { EngineState, SessionConfig } from '@shared/types'
import {
  activeNotices,
  currentProduct,
  formatCount,
  formatElapsed,
  formatUpcoming,
  nextUpcoming,
  onlineTrend,
  pendingViews,
  pushSample,
  sparklinePoints,
  type OnlineSample
} from './logic'

/** 观众高频问题。评论助手（L 路）接入后填；约定还没进 src/shared，先在这里定义 */
export interface AudienceQuestion {
  text: string
  count: number
}

export interface PrompterProps {
  state: EngineState | null
  config: SessionConfig | null
  questions: AudienceQuestion[]
  now: number
  demo?: boolean
}

export function Prompter({ state, config, questions, now, demo }: PrompterProps) {
  const samples = useRef<OnlineSample[]>([])
  if (!state) {
    return (
      <main className="pp pp-loading">
        <p>正在连接…</p>
      </main>
    )
  }
  samples.current = pushSample(samples.current, now, state.onlineCount)

  const paused = state.mode === 'paused'
  const current = currentProduct(state, config)
  const next = nextUpcoming(state.upcoming, now)
  const pending = pendingViews(state.pending, now)
  const notices = activeNotices(state, config, now).slice(0, 2)
  const trend = onlineTrend(samples.current, now)

  return (
    <main className={`pp${paused ? ' pp-paused' : ''}`}>
      <header className="pp-top">
        {paused ? (
          <span className="pp-badge pp-badge-paused" role="status">
            <span className="pp-pause-icon" aria-hidden />
            已暂停 · 软件不会自动操作
          </span>
        ) : (
          <span className="pp-badge pp-badge-running" role="status">
            <span className="pp-dot" aria-hidden />
            自动运行中
          </span>
        )}
        {demo && <span className="pp-badge pp-badge-demo">演示</span>}
        <span className="pp-spacer" />
        {state.onlineCount !== undefined && (
          <span className="pp-online" title="在线人数">
            <span className="pp-online-label">在线</span>
            <span className="pp-num">{formatCount(state.onlineCount)}</span>
            {trend && (
              <span className={`pp-trend pp-trend-${trend.direction}`}>
                {trend.direction === 'up' ? '▲' : trend.direction === 'down' ? '▼' : '–'}
                {trend.direction !== 'flat' && <span className="pp-num">{formatCount(Math.abs(trend.delta))}</span>}
              </span>
            )}
            {samples.current.length >= 3 && (
              <svg className="pp-spark" viewBox="0 0 100 24" preserveAspectRatio="none" aria-hidden>
                <polyline points={sparklinePoints(samples.current, 100, 24)} />
              </svg>
            )}
          </span>
        )}
        {state.liveStartedAt !== undefined && (
          <span className="pp-elapsed" title="开播时长">
            <span className="pp-num">{formatElapsed(now - state.liveStartedAt)}</span>
          </span>
        )}
      </header>

      <section className="pp-current" aria-label="当前讲解">
        <div className="pp-label">正在讲解</div>
        {current ? (
          <div className="pp-product" key={current.cartIndex}>
            <span className="pp-index">
              <span className="pp-num">{current.cartIndex}</span>
              <small>号</small>
            </span>
            {current.name && <span className="pp-name">{current.name}</span>}
          </div>
        ) : (
          <div className="pp-product pp-empty-product">暂无讲解商品</div>
        )}
      </section>

      <section className="pp-notices" aria-label="提醒" aria-live="polite">
        {notices.map((n) => (
          <div key={n.id} className={`pp-notice pp-notice-${n.type}`} style={{ opacity: n.opacity }}>
            {n.text}
          </div>
        ))}
      </section>

      <aside className="pp-side">
        {pending.map((p) => (
          <section key={p.id} className={`pp-card pp-pending pp-pending-${p.phase}`} aria-label={p.phaseText}>
            <div className="pp-label">{p.phaseText}</div>
            <div className="pp-pending-row">
              <span className="pp-pending-text">{p.summary}</span>
              <span className="pp-pending-sec">
                <span className="pp-num">{p.seconds}</span>
                <small>秒</small>
              </span>
            </div>
          </section>
        ))}

        <section className="pp-card pp-next" aria-label="下一个脚本动作">
          <div className="pp-label">下一个脚本动作</div>
          {next ? (
            (() => {
              const u = formatUpcoming(next, now)
              return (
                <div className="pp-next-row">
                  <span className="pp-next-when pp-num">{u.when}</span>
                  <span className="pp-next-what">{u.what}</span>
                </div>
              )
            })()
          ) : (
            <div className="pp-muted">5 分钟内没有脚本动作</div>
          )}
        </section>

        <section className="pp-card pp-questions" aria-label="观众在问什么">
          <div className="pp-label">观众在问什么</div>
          {questions.length > 0 ? (
            <ol className="pp-q-list">
              {questions.slice(0, 4).map((q) => (
                <li key={q.text}>
                  <span className="pp-q-text">{q.text}</span>
                  <span className="pp-q-count pp-num">×{q.count}</span>
                </li>
              ))}
            </ol>
          ) : (
            <div className="pp-muted">暂时没有集中的问题</div>
          )}
        </section>
      </aside>
    </main>
  )
}
