/**
 * 操作台：百应页面收到后台后，运营在这里看商品、点讲解（不用去页面上点）。
 * 放在可滚动区的最上面，待确认卡片和告警仍然固定在它上面。
 */
import { useEffect, useRef, useState } from 'react'
import { pageProductId } from '@shared/productCatalog'
import type { EngineState, PageWindowState } from '@shared/types'
import { afterExplainNow, cartFreshness, explainButton, filterCart, formatPrice, inflightOutcome, showOperator, stalledText, type Inflight, type RowMessage } from './operator'
import type { CartReadControl, ConsoleActions, PageWindowControl } from './source'
import { backgroundGuideView } from './backgroundGuide'
import { cartReadLine, readAllButton } from './cartRead'
import { plainText } from './notices'
import { foldToggle, loadFolded, operatorSections, operatorSummary, saveFolded, type FoldStorage } from './operatorFold'
import { ProductIds, useStyleNos } from './ProductIds'

/** 这台电脑上的 localStorage；用不了（比如被禁了）就不记 */
function foldStorage(): FoldStorage | null {
  try {
    return window.localStorage
  } catch {
    return null
  }
}

export function OperatorPanel({ state, page, pageControl, actions, readOnly, now, cartRead }: { state: EngineState; page: PageWindowState | null; pageControl?: PageWindowControl; actions: ConsoleActions; readOnly: boolean; now: number; cartRead: CartReadControl }) {
  const [query, setQuery] = useState('')
  const [inflight, setInflight] = useState<Inflight | null>(null)
  const [rowMsg, setRowMsg] = useState<RowMessage | null>(null)
  const inputRef = useRef<HTMLInputElement>(null)
  // 折叠只是不显示：面板一直挂着，搜索框的字、等讲解结果都不丢；读商品列表的轮询在上层，不受影响
  const [folded, setFolded] = useState(() => loadFolded(foldStorage()))
  const toggleFold = (): void => {
    setFolded((f) => {
      saveFolded(foldStorage(), !f)
      return !f
    })
  }

  const styleNos = useStyleNos(folded ? undefined : state.cart)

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
  const empty = cartRead.status?.complete && cartRead.status.known === 0
  const fresh = cartFreshness(cart, state.cartUpdatedAt, now)
  const rows = cart ? filterCart(cart, query, styleNos) : []
  const explainingRow = cart?.find((r) => r.explaining)
  const paused = state.mode === 'paused'
  const sections = operatorSections(folded)
  const toggle = foldToggle(folded)
  const guide = backgroundGuideView({
    live: state.liveStartedAt !== undefined,
    readOnly,
    background: page?.background
  })
  const enterBg = pageControl?.enterBackground
  const closeBg = pageControl?.closeBackgroundBrowse
  const pageBusy = pageControl?.busy ?? false
  const pageError = pageControl?.error ?? null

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
        <h2 className="section-title op-title-row">
          <button type="button" className="op-fold" aria-expanded={!folded} aria-label={toggle.aria} title={toggle.aria} onClick={toggleFold}>
            <span className="op-fold-arrow" aria-hidden>
              {toggle.arrow}
            </span>
            操作台
            <span className="op-fold-label">{toggle.label}</span>
          </button>
          {!folded && <span className="hint">直接在这里点讲解</span>}
        </h2>
        {!folded && !empty && <span className={`op-fresh${fresh.stale ? ' is-stale' : ''}`}>{fresh.text}</span>}
      </div>
      {sections.summary && <FoldedSummary state={state} cartRead={cartRead} paused={paused} readOnly={readOnly} inflight={inflight} rowMsg={rowMsg} onExplain={onExplain} />}
      {guide && (
        <div className={`op-bg-guide is-${guide.tone}`} role="status">
          <div className="op-bg-guide-main">
            <div className="op-bg-guide-title">{guide.title}</div>
            <div className="op-bg-guide-detail">{guide.detail}</div>
            {pageError && <div className="op-bg-guide-error">{pageError}</div>}
          </div>
          {guide.actionLabel && guide.actionKind === 'close' && closeBg && (
            <button
              type="button"
              className="btn btn-small op-bg-guide-btn"
              data-action="close-background-browse"
              disabled={pageBusy}
              onClick={() => closeBg()}
            >
              {pageBusy ? '请稍候…' : guide.actionLabel}
            </button>
          )}
          {guide.actionLabel && guide.actionKind !== 'close' && enterBg && (
            <button
              type="button"
              className="btn btn-small op-bg-guide-btn"
              data-action="enter-background-browse"
              disabled={pageBusy}
              onClick={() => enterBg()}
            >
              {pageBusy ? '请稍候…' : guide.actionLabel}
            </button>
          )}
        </div>
      )}
      {sections.readBar && cartRead.available && <CartReadBar control={cartRead} now={now} />}
      {sections.stalledWarning && page?.rendering === 'stalled' && (
        <div className="op-stalled" role="alert">
          <span>{stalledText(page)}</span>
          {page.hidden !== false && pageControl && (
            <button type="button" className="btn btn-small" disabled={pageBusy} onClick={() => pageControl.toggle(true)}>
              查看百应页面
            </button>
          )}
          {pageError && !guide && <div className="op-bg-guide-error">{pageError}</div>}
        </div>
      )}
      {!sections.list ? null : cart && cart.length > 0 ? (
        <>
          <div className="op-search">
            <input
              ref={inputRef}
              className="op-input"
              type="text"
              placeholder="序号、名称、货号或商品 ID"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Escape') setQuery('')
              }}
              aria-label="按序号、名称、货号或商品 ID 找商品"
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
              const id = pageProductId(r)
              return (
                <li key={r.cartIndex} className={`op-row${r.explaining ? ' is-explaining' : ''}`}>
                  <span className="op-idx">{r.cartIndex}</span>
                  <div className="op-main">
                    <div className="op-line">
                      <div className="op-title" title={r.title}>
                        {r.title}
                      </div>
                      <span className="op-price">{formatPrice(r.price)}</span>
                      {r.explaining && <span className="op-tag">讲解中</span>}
                    </div>
                    <div className="op-sub">
                      <ProductIds id={id} styleNos={id ? styleNos.get(id) : undefined} />
                    </div>
                    {msg && <div className={`op-msg${msg.tone === 'info' ? ' is-info' : ''}`}>{plainText(msg.text)}</div>}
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
        <p className="empty">{empty ? '本场暂无商品' : '等待百应登录并加载商品列表，随后自动读取。'}</p>
      )}
    </section>
  )
}

/** 折叠后的一行：正在讲解哪一个 + 商品读到多少；正在讲解的那一行在列表里时带“再弹一次” */
function FoldedSummary({ state, cartRead, paused, readOnly, inflight, rowMsg, onExplain }: { state: EngineState; cartRead: CartReadControl; paused: boolean; readOnly: boolean; inflight: Inflight | null; rowMsg: RowMessage | null; onExplain: (cartIndex: number, repop: boolean) => void }) {
  const sum = operatorSummary({ cart: state.cart, currentExplain: state.currentExplain, cartRead: cartRead.available ? cartRead.status : null })
  const row = sum.explainingIndex === undefined ? undefined : state.cart?.find((r) => r.cartIndex === sum.explainingIndex)
  const b = row ? explainButton({ cartIndex: row.cartIndex, paused, readOnly, inflight, explaining: true }) : null
  const msg = row && rowMsg?.cartIndex === row.cartIndex ? rowMsg : null
  return (
    <div className="op-summary" role="status">
      <div className="op-summary-main">
        <div className="op-summary-line">
          <span className={`op-summary-explain${sum.explainingIndex === undefined ? ' is-none' : ''}`} title={sum.explainTitle}>
            {sum.explainText}
          </span>
          <span className={`op-summary-count${sum.countWarn ? ' is-warn' : ''}`}>{sum.countText}</span>
        </div>
        {msg && <div className={`op-msg${msg.tone === 'info' ? ' is-info' : ''}`}>{plainText(msg.text)}</div>}
      </div>
      {row && b && (
        <button className={`btn btn-small op-btn${b.disabled ? '' : ' op-btn-repop'}`} disabled={b.disabled} title={b.title} onClick={() => onExplain(row.cartIndex, true)}>
          {b.label}
        </button>
      )}
    </div>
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
