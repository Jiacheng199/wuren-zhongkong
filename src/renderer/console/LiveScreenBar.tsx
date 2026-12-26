/** 控制台里极克制的“提词屏 · 直播大屏商品榜”快捷状态条：提示是否已连接大屏、缺列引导，并可一键打开/切换商家大屏与达人版（只读不点，RD-0068 / RD-0074） */
import { useEffect, useState } from 'react'
import type { LiveScreenVariant, ProductMetricsState } from '@shared/productMetrics'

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

  const openScreen = (variant?: LiveScreenVariant): void => {
    setError(null)
    void window.wzk.openLiveScreen?.(variant).then((res) => {
      if (res && !res.ok && res.message) setError(res.message)
    }, () => setError('暂时无法打开直播大屏'))
  }

  const stale = metrics?.lastSampleAt !== undefined && now - metrics.lastSampleAt >= metrics.staleAfterMs
  const warn = Boolean(metrics?.blocked || stale || metrics?.missingColumnHint)
  const variant = metrics?.screenVariant

  let title = '提词屏商品榜 · 未开直播大屏'
  let sub = '优先打开罗盘「商家大屏」（店铺自播）自动同步近 5 分钟点击排行'
  let btnLabel = '打开商家大屏'
  let primaryVariant: LiveScreenVariant | undefined = 'shop'
  let secondaryBtn: { label: string; variant: LiveScreenVariant } | undefined = { label: '达人版', variant: 'talent' }

  if (metrics?.blocked) {
    title = '提词屏商品榜 · 大屏被弹窗遮挡'
    sub = '大屏数据已暂停更新，切回大屏处理弹窗后自动恢复'
    btnLabel = '查看大屏'
    primaryVariant = undefined
    secondaryBtn = undefined
  } else if (stale) {
    const mins = Math.max(1, Math.floor((now - (metrics?.lastSampleAt ?? now)) / 60_000))
    title = `提词屏商品榜 · 数据已超过 ${mins} 分钟未更新`
    sub = '请确认直播大屏标签处于商品列表页并正常刷新'
    btnLabel = '查看大屏'
    primaryVariant = undefined
    secondaryBtn = variant === 'talent' ? { label: '切商家版', variant: 'shop' } : undefined
  } else if (metrics?.connected) {
    const kindText = metrics.conversionRateKind === 'click' ? '点击转化' : metrics.conversionRateKind === 'exposure' ? '曝光转化' : '待勾列'
    const variantTag = variant === 'shop' ? '商家大屏' : variant === 'talent' ? '达人大屏' : '大屏'
    title =
      metrics.ranking.length > 0
        ? `提词屏商品榜 · 实时同步 Top ${metrics.ranking.length}（${kindText}）`
        : `提词屏商品榜 · 已连${variantTag}，等待商品数据`
    if (metrics.missingColumnHint) {
      sub = metrics.missingColumnHint
      btnLabel = '去大屏配置'
      primaryVariant = undefined
      secondaryBtn = undefined
    } else if (metrics.ranking.length === 0) {
      if (variant === 'talent') {
        sub = '达人版购物车为空时，店铺自播请切「商家大屏」，或在大屏点「商品推荐」'
        btnLabel = '切商家大屏'
        primaryVariant = 'shop'
        secondaryBtn = { label: '查看大屏', variant: 'talent' }
      } else if (metrics.tab === 'unknown') {
        sub = '请在大屏左侧切到「商品」页以同步近 5 分钟商品榜'
        btnLabel = '查看大屏'
        primaryVariant = undefined
        secondaryBtn = variant === 'shop' ? { label: '达人版', variant: 'talent' } : undefined
      } else {
        sub = '已连商品页，等待数据加载（首次进商家版若需登录抖店请扫码一次）'
        btnLabel = '查看大屏'
        primaryVariant = undefined
        secondaryBtn = variant === 'shop' ? { label: '达人版', variant: 'talent' } : undefined
      }
    } else {
      sub = '切回中控台/浏览页时后台持续只读同步，绝不点击大屏'
      btnLabel = '查看大屏'
      primaryVariant = undefined
      secondaryBtn = undefined
    }
  }

  return (
    <section className={`ls-bar${warn ? ' ls-bar-warn' : metrics?.connected ? ' ls-bar-ok' : ''}`} data-testid="console-live-screen-bar" aria-label="直播大屏商品榜状态">
      <div className="ls-bar-main">
        <div className="ls-bar-title">{title}</div>
        <div className="ls-bar-sub">{error || sub}</div>
      </div>
      <div className="ls-bar-actions">
        <button type="button" className="btn btn-small ls-bar-btn" data-testid="console-open-live-screen" onClick={() => openScreen(primaryVariant)}>
          {btnLabel}
        </button>
        {secondaryBtn ? (
          <button
            type="button"
            className="btn btn-small ls-bar-btn ls-bar-btn-sub"
            data-testid={`console-open-live-screen-${secondaryBtn.variant}`}
            onClick={() => openScreen(secondaryBtn.variant)}
          >
            {secondaryBtn.label}
          </button>
        ) : null}
      </div>
    </section>
  )
}
