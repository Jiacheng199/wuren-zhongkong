/** 控制台里极克制的“提词屏 · 直播大屏商品榜”快捷状态条：提示是否已连接大屏、缺列引导、独立商家会话登录与被动网络诊断，并可一键打开/切换商家大屏与达人版（只读不点，RD-0068 / RD-0074 / RD-0075） */
import { useEffect, useState } from 'react'
import type { LiveScreenVariant, ProductMetricsState, ScreenNetworkDiagnostic } from '@shared/productMetrics'

interface Props {
  enabled: boolean
  now: number
}

function formatNetworkDiagLine(diag: ScreenNetworkDiagnostic | undefined, showAll200Hint: boolean): string | null {
  if (!diag) return null
  if (diag.failCount > 0 && diag.recentErrors.length > 0) {
    const top = diag.recentErrors[0]!
    const code = top.statusCode !== undefined ? `HTTP ${top.statusCode}` : (top.netError || '网络错误')
    const shortPath = top.path.replace(/^compass\.jinritemai\.com/, '')
    return `接口诊断：异常 ${diag.failCount} 次（${code} ×${top.count} ${shortPath}），正常 ${diag.okCount} 次`
  }
  if (showAll200Hint && diag.okCount > 0 && diag.failCount === 0) {
    return `接口诊断：已观测 ${diag.okCount} 次 HTTP 200（无 4xx/5xx 或断连，疑似接口业务层返回空/拦截）`
  }
  return null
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
  const hasNetFailures = (metrics?.networkDiagnostic?.failCount ?? 0) > 0
  const warn = Boolean(metrics?.blocked || stale || metrics?.missingColumnHint || (metrics?.connected && metrics.ranking.length === 0 && hasNetFailures))
  const variant = metrics?.screenVariant
  const isolated = metrics?.isolatedShopSession === true

  let title = '提词屏商品榜 · 未开直播大屏'
  let sub = '优先打开罗盘「商家大屏」（独立商家会话，不与百应达人串号）同步近 5 分钟点击排行'
  let btnLabel = '打开商家大屏'
  let primaryVariant: LiveScreenVariant | undefined = 'shop'
  let secondaryBtn: { label: string; variant: LiveScreenVariant } | undefined = { label: '达人版', variant: 'talent' }

  if (metrics?.blocked) {
    if (metrics.blockedReason === 'loginRequired') {
      title = isolated ? '提词屏商品榜 · 商家大屏待登录抖店' : '提词屏商品榜 · 大屏登录已失效'
      sub = isolated
        ? '独立商家会话首次使用，请切到大屏登录一次抖店商家号（与左侧百应达人完全隔离）'
        : '请切到大屏重新登录后自动恢复同步'
      btnLabel = '去登录大屏'
      primaryVariant = undefined
      secondaryBtn = variant === 'shop' ? { label: '达人版', variant: 'talent' } : { label: '商家大屏', variant: 'shop' }
    } else if (metrics.blockedReason === 'roleMismatch') {
      title = '提词屏商品榜 · 罗盘提示账号身份不符'
      sub = isolated
        ? '当前独立商家会话账号类型与大屏不匹配，请改用店铺商家主/子号登录，或切「达人版」'
        : '当前会话混用了达人身份，请切「商家大屏」（独立会话）登录抖店，或切「达人版」'
      btnLabel = isolated ? '查看大屏' : '切商家大屏'
      primaryVariant = isolated ? undefined : 'shop'
      secondaryBtn = { label: '达人版', variant: 'talent' }
    } else if (metrics.blockedReason === 'loadFailed') {
      title = '提词屏商品榜 · 罗盘部分接口加载失败'
      sub = '请切回大屏点「重新加载」或核对下方脱敏接口诊断'
      btnLabel = '查看大屏'
      primaryVariant = undefined
      secondaryBtn = variant === 'shop' ? { label: '达人版', variant: 'talent' } : { label: '切商家大屏', variant: 'shop' }
    } else {
      title = '提词屏商品榜 · 大屏被弹窗遮挡'
      sub = '大屏数据已暂停更新，切回大屏处理弹窗后自动恢复'
      btnLabel = '查看大屏'
      primaryVariant = undefined
      secondaryBtn = undefined
    }
  } else if (stale) {
    const mins = Math.max(1, Math.floor((now - (metrics?.lastSampleAt ?? now)) / 60_000))
    title = `提词屏商品榜 · 数据已超过 ${mins} 分钟未更新`
    sub = '请确认直播大屏标签处于商品列表页并正常刷新'
    btnLabel = '查看大屏'
    primaryVariant = undefined
    secondaryBtn = variant === 'talent' ? { label: '切商家版', variant: 'shop' } : undefined
  } else if (metrics?.connected) {
    const kindText = metrics.conversionRateKind === 'click' ? '点击转化' : metrics.conversionRateKind === 'exposure' ? '曝光转化' : '待勾列'
    const variantTag = variant === 'shop' ? (isolated ? '商家大屏·独立会话' : '商家大屏') : variant === 'talent' ? '达人大屏' : '大屏'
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
        sub = '达人版购物车为空时，店铺自播请切「商家大屏」（独立会话），或在大屏点「商品推荐」'
        btnLabel = '切商家大屏'
        primaryVariant = 'shop'
        secondaryBtn = { label: '查看大屏', variant: 'talent' }
      } else if (metrics.tab === 'unknown') {
        sub = isolated
          ? '独立商家会话已就绪：若尚未登录请先扫码，已登录请在大屏左侧切到「商品」页'
          : '请在大屏左侧切到「商品」页以同步近 5 分钟商品榜'
        btnLabel = '查看大屏'
        primaryVariant = undefined
        secondaryBtn = variant === 'shop' ? { label: '达人版', variant: 'talent' } : undefined
      } else {
        sub = isolated
          ? '已连独立会话商品页，等待数据加载（未显示商品时可查看下方接口诊断）'
          : '已连商品页，等待数据加载（首次进商家版若需登录抖店请扫码一次）'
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

  const diagLine =
    metrics?.connected && (metrics.ranking.length === 0 || metrics.blocked)
      ? formatNetworkDiagLine(metrics.networkDiagnostic, metrics.blockedReason === 'loadFailed' || metrics.tab !== 'unknown')
      : null

  return (
    <section className={`ls-bar${warn ? ' ls-bar-warn' : metrics?.connected ? ' ls-bar-ok' : ''}`} data-testid="console-live-screen-bar" aria-label="直播大屏商品榜状态">
      <div className="ls-bar-main">
        <div className="ls-bar-title">{title}</div>
        <div className="ls-bar-sub">{error || sub}</div>
        {diagLine ? (
          <div className="ls-bar-diag" data-testid="console-live-screen-diag">
            {diagLine}
          </div>
        ) : null}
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
