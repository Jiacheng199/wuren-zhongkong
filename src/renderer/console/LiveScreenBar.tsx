/** 控制台里极克制的“提词屏 · 直播大屏商品榜”快捷状态条：提示是否已连接大屏、缺列引导，并可一键在内置浏览器打开直播大屏（只读不点，RD-0068） */
import { useEffect, useState } from 'react'
import type { ProductMetricsState } from '@shared/productMetrics'

interface Props {
  enabled: boolean
  now: number
}

export function LiveScreenBar({ enabled, now }: Props) {
  const [metrics, setMetrics] = useState<ProductMetricsState | null>(null)
  const [error, setError] = useState<string | null>(null)
  const hasApi = typeof window !== 'undefined' && typeof window.wzk?.getProductMetrics === 'function'

  useEffect(() => {
    if (!hasApi || !enabled) return
    let alive = true
    void window.wzk.getProductMetrics?.().then((s) => {
      if (alive && s) setMetrics(s)
    }, () => undefined)
    const off = window.wzk.onProductMetrics?.((s) => {
      if (alive) setMetrics(s)
    })
    return () => {
      alive = false
      off?.()
    }
  }, [hasApi, enabled])

  if (!hasApi || !enabled) return null

  const openScreen = (): void => {
    setError(null)
    void window.wzk.openLiveScreen?.().then((res) => {
      if (res && !res.ok && res.message) setError(res.message)
    }, () => setError('暂时无法打开直播大屏'))
  }

  const stale = metrics?.lastSampleAt !== undefined && now - metrics.lastSampleAt >= metrics.staleAfterMs
  const warn = Boolean(metrics?.blocked || stale || metrics?.missingColumnHint)

  let title = '提词屏商品榜 · 未开直播大屏'
  let sub = '打开百应「直播大屏」后自动同步近 5 分钟点击排行'
  let btnLabel = '打开直播大屏'

  if (metrics?.blocked) {
    title = '提词屏商品榜 · 大屏被弹窗遮挡'
    sub = '大屏数据已暂停更新，切回大屏处理弹窗后自动恢复'
    btnLabel = '查看大屏'
  } else if (stale) {
    const mins = Math.max(1, Math.floor((now - (metrics?.lastSampleAt ?? now)) / 60_000))
    title = `提词屏商品榜 · 数据已超过 ${mins} 分钟未更新`
    sub = '请确认直播大屏标签处于商品列表页并正常刷新'
    btnLabel = '查看大屏'
  } else if (metrics?.connected) {
    const kindText = metrics.conversionRateKind === 'click' ? '点击转化' : metrics.conversionRateKind === 'exposure' ? '曝光转化' : '待勾列'
    title = metrics.ranking.length > 0 ? `提词屏商品榜 · 实时同步 Top ${metrics.ranking.length}（${kindText}）` : '提词屏商品榜 · 已连大屏，等待商品数据'
    sub =
      metrics.missingColumnHint ??
      (metrics.ranking.length === 0 && metrics.tab === 'unknown'
        ? '请在大屏左侧切到「商品」页以同步近 5 分钟商品榜'
        : '切回中控台/浏览页时后台持续只读同步，绝不点击大屏')
    btnLabel = metrics.missingColumnHint ? '去大屏配置' : '查看大屏'
  }

  return (
    <section className={`ls-bar${warn ? ' ls-bar-warn' : metrics?.connected ? ' ls-bar-ok' : ''}`} data-testid="console-live-screen-bar" aria-label="直播大屏商品榜状态">
      <div className="ls-bar-main">
        <div className="ls-bar-title">{title}</div>
        <div className="ls-bar-sub">{error || sub}</div>
      </div>
      <button type="button" className="btn btn-small ls-bar-btn" data-testid="console-open-live-screen" onClick={openScreen}>
        {btnLabel}
      </button>
    </section>
  )
}
