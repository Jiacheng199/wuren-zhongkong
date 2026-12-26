/** 控制台里极克制的“提词屏 · 直播大屏商品榜”快捷状态条：提示是否已连接大屏、空白/0商品告警、缺列引导、独立商家会话登录与被动网络诊断，并可一键打开/切换商家大屏与达人版（只读不点，RD-0068 / RD-0074 / RD-0075 / RD-0078） */
import { useEffect, useState } from 'react'
import type { LiveScreenVariant, ProductMetricsState, ScreenNetworkDiagnostic } from '@shared/productMetrics'

interface Props {
  enabled: boolean
  now: number
}

/** 刚打开大屏且尚未收到首帧快照时的温和等待窗口（超过后转黄色空白提醒） */
export const LIVE_SCREEN_BLANK_GRACE_MS = 5_000

export interface LiveScreenBarSecondaryAction {
  label: string
  variant?: LiveScreenVariant
  testId?: string
}

export interface LiveScreenBarView {
  tone: 'neutral' | 'ok' | 'warn'
  title: string
  sub: string
  btnLabel: string
  primaryVariant?: LiveScreenVariant
  secondaryBtn?: LiveScreenBarSecondaryAction
  diagLine: string | null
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

export function deriveLiveScreenBarView(
  metrics: ProductMetricsState | null,
  now: number,
  connectedSince?: number
): LiveScreenBarView {
  const stale = metrics?.lastSampleAt !== undefined && now - metrics.lastSampleAt >= metrics.staleAfterMs
  const hasNetFailures = (metrics?.networkDiagnostic?.failCount ?? 0) > 0
  const variant = metrics?.screenVariant
  const isolated = metrics?.isolatedShopSession === true
  const variantTag = variant === 'shop' ? (isolated ? '商家罗盘·独立会话' : '商家大屏') : variant === 'talent' ? '直播大屏' : '大屏'

  const connectedEmpty = Boolean(metrics?.connected && metrics.ranking.length === 0 && metrics.totalRows === 0)
  const waitedTooLongWithoutSample =
    connectedEmpty &&
    metrics?.lastSampleAt === undefined &&
    connectedSince !== undefined &&
    now - connectedSince >= LIVE_SCREEN_BLANK_GRACE_MS
  const emptyConfirmed = connectedEmpty && (metrics?.lastSampleAt !== undefined || waitedTooLongWithoutSample || hasNetFailures)
  const rowsWithoutMetrics = Boolean(metrics?.connected && metrics.ranking.length === 0 && metrics.totalRows > 0)
  const hasRanking = Boolean(metrics?.connected && metrics.ranking.length > 0)

  const warn = Boolean(
    metrics?.blocked ||
      stale ||
      metrics?.missingColumnHint ||
      emptyConfirmed ||
      rowsWithoutMetrics
  )

  let title = '提词屏商品榜 · 未开直播大屏'
  let sub = '点「打开直播大屏」复用百应登录一键同步近 5 分钟点击排行，或切独立会话「商家罗盘」'
  let btnLabel = '打开直播大屏'
  let primaryVariant: LiveScreenVariant | undefined = 'talent'
  let secondaryBtn: LiveScreenBarSecondaryAction | undefined = { label: '商家罗盘', variant: 'shop' }

  if (metrics?.blocked) {
    if (metrics.blockedReason === 'loginRequired') {
      title = isolated ? '提词屏商品榜 · 商家罗盘待登录抖店' : '提词屏商品榜 · 大屏登录已失效'
      sub = isolated
        ? '独立商家会话首次使用，请切到商家罗盘登录一次抖店（与左侧百应达人完全隔离）'
        : '请切到大屏重新登录后自动恢复同步'
      btnLabel = '去登录大屏'
      primaryVariant = undefined
      secondaryBtn = variant === 'shop' ? { label: '达人版', variant: 'talent' } : { label: '商家罗盘', variant: 'shop' }
    } else if (metrics.blockedReason === 'roleMismatch') {
      title = '提词屏商品榜 · 罗盘提示账号身份不符'
      sub = isolated
        ? '当前独立商家会话账号类型与大屏不匹配，请改用店铺商家主/子号登录，或切「达人版」'
        : '当前会话混用了达人身份，请切「商家罗盘」（独立会话）登录抖店，或切「达人版」'
      btnLabel = isolated ? '查看大屏' : '切商家罗盘'
      primaryVariant = isolated ? undefined : 'shop'
      secondaryBtn = { label: '达人版', variant: 'talent' }
    } else if (metrics.blockedReason === 'loadFailed') {
      title = '提词屏商品榜 · 罗盘部分接口加载失败'
      sub = '请切回大屏点「重新加载」或核对下方脱敏接口诊断，也可切「商家罗盘」从直播列表重进'
      btnLabel = '查看大屏'
      primaryVariant = undefined
      secondaryBtn = variant === 'shop' ? { label: '达人版', variant: 'talent' } : { label: '商家罗盘', variant: 'shop' }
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
    sub = '请确认直播大屏标签处于商品列表页并正常刷新，或切「商家罗盘」从直播列表重新点进'
    btnLabel = '查看大屏'
    primaryVariant = undefined
    secondaryBtn = variant === 'talent' ? { label: '商家罗盘', variant: 'shop' } : { label: '达人版', variant: 'talent' }
  } else if (metrics?.connected) {
    const kindText = metrics.conversionRateKind === 'click' ? '点击转化' : metrics.conversionRateKind === 'exposure' ? '曝光转化' : '待勾列'
    if (metrics.missingColumnHint) {
      title =
        metrics.ranking.length > 0
          ? `提词屏商品榜 · 实时同步 Top ${metrics.ranking.length}（${kindText}）`
          : `提词屏商品榜 · 大屏缺少关键指标列`
      sub = metrics.missingColumnHint
      btnLabel = '去大屏配置'
      primaryVariant = undefined
      secondaryBtn = undefined
    } else if (hasRanking) {
      title = `提词屏商品榜 · 实时同步 Top ${metrics.ranking.length}（${kindText}）`
      sub = '切回中控台/浏览页时后台持续只读同步，绝不点击大屏'
      btnLabel = '查看大屏'
      primaryVariant = undefined
      secondaryBtn = undefined
    } else if (rowsWithoutMetrics) {
      title = `提词屏商品榜 · 已读到 ${metrics.totalRows} 个商品，等待点击数据`
      sub = '商品列表已加载但暂无近 5 分钟点击指标，请确认大屏已勾选点击列并切到「商品」页'
      btnLabel = '查看大屏'
      primaryVariant = undefined
      secondaryBtn = variant === 'shop' ? { label: '切达人版', variant: 'talent' } : { label: '商家罗盘', variant: 'shop' }
    } else if (emptyConfirmed) {
      // 绝不在 0/0 商品时呈现绿色就绪态，明确区分空白/未进商品页并给出从罗盘重进的一键路径（RD-0078）
      if (variant === 'shop') {
        title =
          metrics.tab === 'unknown' || metrics.conversionRateKind === 'none'
            ? '提词屏商品榜 · 商家罗盘暂无商品数据（请进直播大屏）'
            : '提词屏商品榜 · 商家大屏暂无商品数据'
        sub = isolated
          ? '请在左侧罗盘直播列表点「直播大屏」进入并切到「商品」页；若页面空白请在左侧大屏标签点刷新'
          : '请在大屏左侧切到「商品」页，或在左侧大屏标签点刷新'
        btnLabel = '查看大屏'
        primaryVariant = undefined
        secondaryBtn = { label: '切达人版', variant: 'talent' }
      } else {
        const likelyBlank =
          metrics.lastNonEmptyAt === undefined || metrics.tab === 'unknown' || metrics.conversionRateKind === 'none'
        title = likelyBlank
          ? '提词屏商品榜 · 大屏暂无商品数据（页面可能空白或未进商品页）'
          : '提词屏商品榜 · 大屏当前暂无商品数据'
        sub = '建议点「商家罗盘」从罗盘直播列表重新点进「直播大屏」，或在左侧大屏标签点刷新并切到「商品」页'
        btnLabel = '商家罗盘'
        primaryVariant = 'shop'
        secondaryBtn = { label: '查看大屏', testId: 'console-open-live-screen-view' }
      }
    } else {
      // 刚打开大屏的前几秒且尚未收到首帧快照：保持中性态（绝不显示绿色 ls-bar-ok）
      title = `提词屏商品榜 · 正在打开${variantTag}…`
      sub =
        variant === 'shop'
          ? '独立商家会话加载中：进入罗盘直播列表后请点「直播大屏」并切到「商品」页'
          : '正在等待页面加载并同步商品数据；若页面长时间空白，请点「商家罗盘」从直播列表进入或点刷新'
      btnLabel = '查看大屏'
      primaryVariant = undefined
      secondaryBtn = variant === 'shop' ? { label: '切达人版', variant: 'talent' } : { label: '商家罗盘', variant: 'shop' }
    }
  }

  const diagLine =
    metrics?.connected && (metrics.ranking.length === 0 || metrics.blocked)
      ? formatNetworkDiagLine(
          metrics.networkDiagnostic,
          Boolean(metrics.blockedReason === 'loadFailed' || metrics.tab !== 'unknown' || emptyConfirmed)
        )
      : null

  const tone: LiveScreenBarView['tone'] = warn ? 'warn' : hasRanking ? 'ok' : 'neutral'
  return { tone, title, sub, btnLabel, primaryVariant, secondaryBtn, diagLine }
}

export function LiveScreenBar({ enabled, now }: Props) {
  const [metrics, setMetrics] = useState<ProductMetricsState | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [connectedSince, setConnectedSince] = useState<number | undefined>(undefined)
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

  const isConnected = metrics?.connected === true
  const currentVariant = metrics?.screenVariant
  useEffect(() => {
    if (!isConnected) {
      setConnectedSince(undefined)
      return
    }
    setConnectedSince(Date.now())
  }, [isConnected, currentVariant])

  if (!hasApi || !enabled) return null

  const openScreen = (variant?: LiveScreenVariant): void => {
    setError(null)
    void window.wzk.openLiveScreen?.(variant).then((res) => {
      if (res && !res.ok && res.message) setError(res.message)
    }, () => setError('暂时无法打开直播大屏'))
  }

  const view = deriveLiveScreenBarView(metrics, now, connectedSince)
  const toneClass = view.tone === 'warn' ? ' ls-bar-warn' : view.tone === 'ok' ? ' ls-bar-ok' : ''

  return (
    <section className={`ls-bar${toneClass}`} data-testid="console-live-screen-bar" aria-label="直播大屏商品榜状态">
      <div className="ls-bar-main">
        <div className="ls-bar-title">{view.title}</div>
        <div className="ls-bar-sub">{error || view.sub}</div>
        {view.diagLine ? (
          <div className="ls-bar-diag" data-testid="console-live-screen-diag">
            {view.diagLine}
          </div>
        ) : null}
      </div>
      <div className="ls-bar-actions">
        <button
          type="button"
          className="btn btn-small ls-bar-btn"
          data-testid="console-open-live-screen"
          onClick={() => openScreen(view.primaryVariant)}
        >
          {view.btnLabel}
        </button>
        {view.secondaryBtn ? (
          <button
            type="button"
            className="btn btn-small ls-bar-btn ls-bar-btn-sub"
            data-testid={view.secondaryBtn.testId ?? `console-open-live-screen-${view.secondaryBtn.variant ?? 'alt'}`}
            onClick={() => openScreen(view.secondaryBtn!.variant)}
          >
            {view.secondaryBtn.label}
          </button>
        ) : null}
      </div>
    </section>
  )
}
