/** 提词屏左侧「近 5 分钟商品榜 / 实时商品榜」卡片（RD-0068 / RD-0082）：深色高对比大字，2–3 米远扫一眼能看清，支持前置 UI 动态切换列、排序口径与实时大盘概况条。 */
import type { ProductRankColumnKey, ProductRankRowView, ProductRankView } from './productRankLogic'

export interface ProductRankCardProps {
  view: ProductRankView
}

const COL_TRACK: Record<ProductRankColumnKey, string> = {
  clicks5m: 'minmax(4.6em, 0.32fr)',
  clickRate: 'minmax(3.3em, 0.22fr)',
  conversionRate: 'minmax(3.6em, 0.24fr)',
  gmv: 'minmax(4.0em, 0.27fr)',
  stock: 'minmax(2.8em, 0.18fr)'
}

function renderCell(
  colKey: ProductRankColumnKey,
  item: ProductRankRowView,
  showFallbackSub: boolean
) {
  switch (colKey) {
    case 'clicks5m':
      return (
        <div key={colKey} className="pp-rank-metric pp-rank-clicks">
          <span className="pp-rank-val pp-num">{item.clicks5m}</span>
          {item.delta && (
            <span className={`pp-rank-delta pp-rank-delta-${item.delta.direction} pp-num`}>
              {item.delta.text}
            </span>
          )}
        </div>
      )
    case 'clickRate':
      return (
        <div key={colKey} className="pp-rank-metric">
          <span className="pp-rank-val pp-num">{item.clickRateText}</span>
        </div>
      )
    case 'conversionRate':
      return (
        <div key={colKey} className="pp-rank-metric pp-rank-conv">
          <span className="pp-rank-val pp-num">{item.conversionRateText}</span>
          {item.isConversionFallback && showFallbackSub && (
            <span className="pp-rank-sub">曝光转化</span>
          )}
        </div>
      )
    case 'gmv':
      return (
        <div key={colKey} className="pp-rank-metric">
          <span className="pp-rank-val pp-num">{item.gmvText}</span>
        </div>
      )
    case 'stock':
      return (
        <div key={colKey} className="pp-rank-metric">
          <span className="pp-rank-val pp-num">{item.stockText}</span>
        </div>
      )
  }
}

export function ProductRankCard({ view }: ProductRankCardProps) {
  if (!view.visible) return null

  const statusClass =
    view.status === 'stale'
      ? ' pp-rank-stale'
      : view.status === 'blocked'
        ? ' pp-rank-blocked'
        : ''
  const gridTemplateColumns = ['minmax(0, 1fr)', ...view.columns.map((c) => COL_TRACK[c.key])].join(' ')
  const colStyle = { gridTemplateColumns }
  const showOverview =
    view.overviewItems.length > 0 && view.status !== 'disconnected' && view.status !== 'blocked'

  return (
    <section
      className={`pp-card pp-rank${statusClass}`}
      aria-label={view.title}
      data-testid="prompter-product-rank"
      data-status={view.status}
      data-sort-by={view.sortBy}
      data-col-count={view.columns.length}
    >
      <header className="pp-rank-head">
        <span className="pp-label pp-rank-title">{view.title}</span>
        {view.sortBadge && (
          <span className="pp-rank-sort-badge" data-testid="prompter-rank-sort-badge">
            {view.sortBadge}
          </span>
        )}
        {view.status !== 'disconnected' && view.collectFields.conversionRate && (
          <span
            className={`pp-rank-conv-badge${view.conversionBadge.isFallback ? ' is-fallback' : ''}`}
          >
            {view.conversionBadge.label}
          </span>
        )}
        <span className="pp-spacer" />
        <span
          className={`pp-rank-fresh${view.freshness.stale ? ' is-stale' : ''}`}
          role={view.freshness.stale ? 'alert' : undefined}
        >
          {view.freshness.label}
        </span>
      </header>

      {showOverview && (
        <div className="pp-rank-overview" data-testid="prompter-rank-overview">
          {view.overviewItems.map((ov) => (
            <span key={ov.key} className="pp-rank-ov-item" data-overview-key={ov.key}>
              <span className="pp-rank-ov-label">{ov.label}</span>
              <span className="pp-rank-ov-val pp-num">{ov.value}</span>
            </span>
          ))}
        </div>
      )}

      {view.status === 'disconnected' && (
        <div className="pp-rank-state">
          打开主窗口「直播大屏」标签后自动显示近 5 分钟点击排行
        </div>
      )}

      {view.status === 'blocked' && (
        <div className="pp-rank-state pp-rank-state-warn" role="alert">
          直播大屏被平台弹窗遮挡或未登录，请切回「直播大屏」标签处理
        </div>
      )}

      {view.status === 'empty' && !showOverview && (
        <div className="pp-rank-state">大屏暂时没有可读到的商品数据</div>
      )}

      {view.status === 'empty' && showOverview && (
        <div className="pp-rank-state pp-rank-state-compact">已采到大盘数据，等待商品榜同步…</div>
      )}

      {view.items.length > 0 &&
        view.columns.length > 0 &&
        view.status !== 'disconnected' &&
        view.status !== 'empty' && (
          <div className="pp-rank-table">
            <div className="pp-rank-cols" style={colStyle} aria-hidden>
              <span className="pp-rank-col-name">商品</span>
              {view.columns.map((col) => (
                <span
                  key={col.key}
                  className="pp-rank-col-num"
                  data-testid={`prompter-rank-col-${col.key}`}
                >
                  {col.label}
                </span>
              ))}
            </div>

            <ol className="pp-rank-list">
              {view.items.map((item) => {
                const signalKind = item.signal?.kind ?? ''
                const signalClass =
                  signalKind === 'surging'
                    ? ' pp-rank-row-surging'
                    : signalKind === 'highClickLowConvert'
                      ? ' pp-rank-row-warn'
                      : ''
                return (
                  <li
                    key={`${item.rank}-${item.cartIndex}`}
                    className={`pp-rank-row${item.explaining ? ' pp-rank-row-explaining' : ''}${signalClass}`}
                    style={colStyle}
                    data-testid="prompter-rank-row"
                    data-cart-index={item.cartIndex}
                    data-signal={signalKind}
                  >
                    <div className="pp-rank-info">
                      <span className="pp-rank-no pp-num">#{item.rank}</span>
                      <span className="pp-rank-cart pp-num">{item.cartIndex}号</span>
                      <span className="pp-rank-name" title={item.name || undefined}>
                        {item.name || `${item.cartIndex}号商品`}
                      </span>
                      {item.explaining && (
                        <span className="pp-rank-pill pp-rank-pill-explaining">讲解中</span>
                      )}
                      {item.signal && (
                        <span
                          className={`pp-rank-pill ${
                            item.signal.kind === 'surging'
                              ? 'pp-rank-pill-surging'
                              : 'pp-rank-pill-warn'
                          }`}
                          title={item.signal.detail}
                        >
                          {item.signal.label}
                        </span>
                      )}
                    </div>

                    {view.columns.map((col) =>
                      renderCell(col.key, item, !view.conversionBadge.isFallback)
                    )}
                  </li>
                )
              })}
            </ol>
          </div>
        )}

      {view.missingColumnHint && (
        <div className="pp-rank-hint" data-testid="prompter-rank-hint">
          {view.missingColumnHint}
        </div>
      )}
    </section>
  )
}
