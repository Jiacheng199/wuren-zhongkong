/**
 * 操作台：百应页面收到后台后，运营在这里看商品、点讲解（不用去页面上点）。
 * 只在百应页面放在独立窗口时显示。放在可滚动区的最上面：待确认卡片和告警仍然固定在它上面，最显眼。
 */
import { useEffect, useRef, useState } from 'react'
import type { EngineState, PageWindowState } from '@shared/types'
import { afterExplainNow, cartFreshness, explainButton, filterCart, formatPrice, inflightOutcome, showOperator, type Inflight, type RowMessage } from './operator'
import type { CartReadControl, ConsoleActions } from './source'
import { cartReadLine, readAllButton } from './cartRead'

export function OperatorPanel({ state, page, actions, readOnly, now, cartRead }: { state: EngineState; page: PageWindowState | null; actions: ConsoleActions; readOnly: boolean; now: number; cartRead: CartReadControl }) {
  const [query, setQuery] = useState('')
  const [inflight, setInflight] = useState<Inflight | null>(null)
  const [rowMsg, setRowMsg] = useState<RowMessage | null>(null)
  const inputRef = useRef<HTMLInputElement>(null)

  // 点了讲解以后，从最近操作里等结果
  useEffect(() => {
    if (!inflight) return
    const out = inflightOutcome(inflight, state.recent, now)
    if (!out.done) return
    setInflight(null)
    // 成功时保留 explainNow 返回的说明（如果有），失败时换成失败原因
    setRowMsg((m) => (out.ok ? (m?.cartIndex === inflight.cartIndex ? m : null) : { cartIndex: inflight.cartIndex, text: out.message ?? '没点成', tone: 'error' }))
  }, [inflight, state.recent, now])

  if (!showOperator(page)) return null

  const cart = state.cart
  const fresh = cartFreshness(cart, state.cartUpdatedAt, now)
  const rows = cart ? filterCart(cart, query) : []
  const explainingRow = cart?.find((r) => r.explaining)
  const paused = state.mode === 'paused'

  const onExplain = (cartIndex: number, repop: boolean): void => {
    if (inflight) return // 防连点
    const started: Inflight = { cartIndex, startedAt: Date.now(), repop }
    setInflight(started)
    setRowMsg(null)
    void actions.explainNow(cartIndex).then((r) => {
      const next = afterExplainNow(started, r)
      if (!next.keepWaiting) setInflight(null)
      setRowMsg(next.msg)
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
      {cartRead.available && <CartReadBar control={cartRead} now={now} />}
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
              const b = explainButton({ cartIndex: r.cartIndex, paused, readOnly, inflight, explaining: r.explaining })
              const msg = rowMsg?.cartIndex === r.cartIndex ? rowMsg : null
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
                    {msg && <div className={`op-msg${msg.tone === 'info' ? ' is-info' : ''}`}>{msg.text}</div>}
                  </div>
                  <button className={`btn op-btn${b.disabled ? '' : r.explaining ? ' op-btn-repop' : ' op-btn-go'}`} disabled={b.disabled} title={b.title} onClick={() => onExplain(r.cartIndex, r.explaining)}>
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

/** 商品列表读到哪了 + “读全部商品”。读的时候列表会自己变长，搜索框里的字不动 */
function CartReadBar({ control, now }: { control: CartReadControl; now: number }) {
  const line = cartReadLine(control.status, now)
  const btn = readAllButton(control.busy)
  return (
    <div className={`op-read op-read-${line?.tone ?? 'info'}`}>
      <div className="op-read-main">
        <div className="op-read-text">{line ? line.text : '还不知道商品列表读到哪了'}</div>
        {line?.sub && <div className="op-read-sub">{line.sub}</div>}
        {control.result && <div className={`op-read-result is-${control.result.tone}`}>{control.result.text}</div>}
      </div>
      <button className="btn btn-small op-read-btn" disabled={btn.disabled} title={btn.title} onClick={control.readAll}>
        {btn.label}
      </button>
    </div>
  )
}
