/** 提词屏左侧「近 5 分钟商品榜」卡片（RD-0068）：深色高对比大字，2–3 米远扫一眼能看清。 */
import type { ProductRankView } from './productRankLogic'

export interface ProductRankCardProps {
  view: ProductRankView
}

export function ProductRankCard({ view }: ProductRankCardProps) {
  if (!view.visible) return null

  const statusClass =
    view.status === 'stale'
      ? ' pp-rank-stale'
      : view.status === 'blocked'
        ? ' pp-rank-blocked'
        : ''

  return (
    <section
      className={`pp-card pp-rank${statusClass}`}
      aria-label="近 5 分钟商品榜"
      data-testid="prompter-product-rank"
      data-status={view.status}
    >
      <header className="pp-rank-head">
        <span className="pp-label pp-rank-title">近 5 分钟商品榜</span>
        {view.status !== 'disconnected' && (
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

      {view.status === 'empty' && (
        <div className="pp-rank-state">大屏暂时没有可读到的商品数据</div>
      )}

      {view.items.length > 0 && view.status !== 'disconnected' && view.status !== 'empty' && (
        <div className="pp-rank-table">
          <div className="pp-rank-cols" aria-hidden>
            <span className="pp-rank-col-name">商品</span>
            <span className="pp-rank-col-num">近5分点击</span>
            <span className="pp-rank-col-num">点击率</span>
            <span className="pp-rank-col-num">
              {view.conversionBadge.isFallback ? '曝光转化' : '转化率'}
            </span>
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

                  <div className="pp-rank-metric pp-rank-clicks">
                    <span className="pp-rank-val pp-num">{item.clicks5m}</span>
                    {item.delta && (
                      <span className={`pp-rank-delta pp-rank-delta-${item.delta.direction} pp-num`}>
                        {item.delta.text}
                      </span>
                    )}
                  </div>

                  <div className="pp-rank-metric">
                    <span className="pp-rank-val pp-num">{item.clickRateText}</span>
                  </div>

                  <div className="pp-rank-metric pp-rank-conv">
                    <span className="pp-rank-val pp-num">{item.conversionRateText}</span>
                    {item.isConversionFallback && !view.conversionBadge.isFallback && (
                      <span className="pp-rank-sub">曝光转化</span>
                    )}
                  </div>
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
