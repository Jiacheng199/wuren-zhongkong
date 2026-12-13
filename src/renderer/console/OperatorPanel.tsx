/**
 * 操作台：百应页面收到后台后，运营在这里看商品、点讲解（不用去页面上点）。
 * 只在百应页面放在独立窗口时显示。放在可滚动区的最上面：待确认卡片和告警仍然固定在它上面，最显眼。
 */
import { useEffect, useRef, useState } from 'react'
import type { EngineState, PageWindowState } from '@shared/types'
import { cartFreshness, explainButton, filterCart, formatPrice, inflightOutcome, showOperator, type Inflight } from './operator'
import type { ConsoleActions } from './source'

export function OperatorPanel({ state, page, actions, readOnly, now }: { state: EngineState; page: PageWindowState | null; actions: ConsoleActions; readOnly: boolean; now: number }) {
  const [query, setQuery] = useState('')
  const [inflight, setInflight] = useState<Inflight | null>(null)
  const [rowMsg, setRowMsg] = useState<{ cartIndex: number; text: string } | null>(null)
  const inputRef = useRef<HTMLInputElement>(null)

  // 点了讲解以后，从最近操作里等结果
  useEffect(() => {
    if (!inflight) return
    const out = inflightOutcome(inflight, state.recent, now)
    if (!out.done) return
    setInflight(null)
    setRowMsg(out.ok ? null : { cartIndex: inflight.cartIndex, text: out.message ?? '没点成' })
  }, [inflight, state.recent, now])

  if (!showOperator(page)) return null

  const cart = state.cart
  const fresh = cartFreshness(cart, state.cartUpdatedAt, now)
  const rows = cart ? filterCart(cart, query) : []
  const explainingRow = cart?.find((r) => r.explaining)
  const paused = state.mode === 'paused'

  const onExplain = (cartIndex: number): void => {
    if (inflight) return // 防连点
    const startedAt = Date.now()
    setInflight({ cartIndex, startedAt })
    setRowMsg(null)
    void actions.explainNow(cartIndex).then((r) => {
      if (!r.ok) {
        setInflight(null)
        setRowMsg({ cartIndex, text: r.message ?? '没点成' })
      }
    })
  }

  return (
    <section className="panel op">
      <div className="op-head">
        <h2 className="section-title">
          操作台 <span className="hint">直接在这里点讲解</span>
        </h2>
        <span className={`op-fresh${fresh.stale ? ' is-stale' : ''}`}>{fresh.text}</span>
      </div>
      {page?.rendering === 'stalled' && (
        <div className="op-stalled" role="alert">
          后台页面停止刷新了：列表可能不是最新，代点讲解可能点不准。点下面的“查看百应页面”看一眼。
        </div>
      )}
      {cart && cart.length > 0 ? (
        <>
          <div className="op-search">
            <input
              ref={inputRef}
              className="op-input"
              type="text"
              placeholder="输入序号或名称，比如 37"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Escape') setQuery('')
              }}
              aria-label="按序号或名称找商品"
            />
            {query ? (
              <button className="btn btn-small" onClick={() => (setQuery(''), inputRef.current?.focus())}>
                清空
              </button>
            ) : (
              explainingRow && (
                <button className="btn btn-small" onClick={() => setQuery(String(explainingRow.cartIndex))} title="只看正在讲解的那一个">
                  讲解中 {explainingRow.cartIndex} 号
                </button>
              )
            )}
          </div>
          <ul className="op-list">
            {rows.length === 0 && <li className="op-empty">没有“{query.trim()}”这个商品</li>}
            {rows.map((r) => {
              const b = explainButton({ cartIndex: r.cartIndex, paused, readOnly, inflight })
              const msg = rowMsg?.cartIndex === r.cartIndex ? rowMsg.text : null
              return (
                <li key={r.cartIndex} className={`op-row${r.explaining ? ' is-explaining' : ''}`}>
                  <span className="op-idx">{r.cartIndex}</span>
                  <div className="op-main">
                    <div className="op-title" title={r.title}>
                      {r.title}
                    </div>
                    <div className="op-sub">
                      {formatPrice(r.price)}
                      {r.explaining && <span className="op-tag">讲解中</span>}
                    </div>
                    {msg && <div className="op-msg">{msg}</div>}
                  </div>
                  <button className={`btn op-btn${b.disabled ? '' : ' op-btn-go'}`} disabled={b.disabled} title={b.title} onClick={() => onExplain(r.cartIndex)}>
                    {b.label}
                  </button>
                </li>
              )
            })}
          </ul>
        </>
      ) : (
        <p className="empty">还没读到商品列表：确认百应中控台已经打开、已登录，商品列表会自动读进来。</p>
      )}
    </section>
  )
}
