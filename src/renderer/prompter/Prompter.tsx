/** 提词屏的界面：只负责显示，数据由 main.tsx 传进来（真实状态或演示状态）。 */
import { useEffect, useRef, useState, type RefObject } from 'react'
import type { ProductCardState } from '@shared/productCard'
import type { ProductMetricsState } from '@shared/productMetrics'
import { visibleMessages, type PrompterMessagesState } from '@shared/prompterMessage'
import { DEFAULT_PROMPTER_SCREEN, explainKey, type PrompterScreenState } from '@shared/prompterScreen'
import type { EngineState, SessionConfig } from '@shared/types'
import { countdownNumber, formatRemain, secondsLeft } from '../../main/media/countdown'
import type { MediaStatus, ProductHint } from '../../main/media/types'
import { AudienceQuestions } from './comments/AudienceQuestions'
import type { CommentAssistantState } from './comments/types'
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
import { ProductRankCard } from './ProductRankCard'
import { buildProductRankView } from './productRankLogic'
import { ProductDetails } from './screen/ProductDetails'
import { OperatorMessages } from './screen/OperatorMessages'
import { ObsView } from './screen/ObsView'
import { OrderAlertBanner } from './screen/OrderAlertBanner'
import { ProductCardView } from './screen/ProductCardView'
import './screen/screen.css'

export interface PrompterProps {
  state: EngineState | null
  config: SessionConfig | null
  /** 评论助手的状态（高频问题、建议回复、标红评论）；还没拿到为 null */
  comments: CommentAssistantState | null
  productHint?: ProductHint
  /** 正在播的素材（只有这条开了倒计时才有） */
  mediaEnding?: MediaEnding
  /** 直播大屏近 5 分钟商品榜（可选，缺省时按未连接大屏展示） */
  productMetrics?: ProductMetricsState | null
  /** OBS 画面、下单提示、当前商品资料；还没拿到、或旧版主程序没有时为 null */
  screen?: PrompterScreenState | null
  /** 中控发来的话；还没拿到、或旧版主程序没有时为 null */
  messages?: PrompterMessagesState | null
  /** 中控的话真的画出来以后回报；要传固定的函数，别每次渲染新建 */
  onMessagesShown?(ids: string[]): void
  /** 弹商品信息；还没拿到、或旧版主程序没有时为 null */
  productCard?: ProductCardState | null
  /** 商品信息真的画出来以后回报；要传固定的函数 */
  onCardShown?(id: string): void
  now: number
  demo?: boolean
}

/** 正在播的素材什么时候播完（来自 window.wzkMedia 的状态） */
export interface MediaEnding {
  playId: string
  name: string
  /** 拿不准就没有：只显示“正在播”，不显示还剩多久 */
  endsAt?: number
  /** 最后几秒放大数数，没有按 3 秒 */
  lastSec?: number
  loop?: boolean
}

/** 状态里的“正在播” → 提词屏上要显示的；没在播、还没开始、这条没开倒计时都不显示 */
export function mediaEndingOf(p: MediaStatus['playing']): MediaEnding | undefined {
  // 旧版主程序没有 countdownSec，只看 endsAt
  if (!p?.started || (p.countdownSec === undefined && p.endsAt === undefined)) return undefined
  return { playId: p.playId, name: p.name, loop: p.loop, ...(p.endsAt !== undefined ? { endsAt: p.endsAt } : {}), ...(p.countdownSec !== undefined ? { lastSec: p.countdownSec } : {}) }
}

/** OBS 画面是不是横的；画布还没画过时是默认的 300×150，不能算数 */
export function isWidePicture(width: number, height: number): boolean | undefined {
  if (!(width > 0 && height > 0) || (width === 300 && height === 150)) return undefined
  return width > height
}

/** 看已经画出来的 OBS 画面是横是竖，排版跟着变；还没有画面时按竖屏排 */
function usePictureWide(box: RefObject<HTMLDivElement | null>): boolean {
  const [wide, setWide] = useState(false)
  // 不写依赖：界面每 0.25 秒重画一次，每次顺带看一眼就够了
  useEffect(() => {
    for (const el of box.current?.querySelectorAll<HTMLVideoElement | HTMLCanvasElement>('video, canvas') ?? []) {
      const next = el instanceof HTMLVideoElement ? isWidePicture(el.videoWidth, el.videoHeight) : isWidePicture(el.width, el.height)
      if (next !== undefined) return setWide(next)
    }
  })
  return wide
}

/** 竖屏和接近方形的窗口。界面每 0.25 秒重画一次，不用另外听窗口大小 */
const isPortrait = (): boolean => typeof window !== 'undefined' && window.matchMedia('(max-aspect-ratio: 6/5)').matches

export function Prompter({ state, config, comments, productHint, mediaEnding, productMetrics, screen, messages, onMessagesShown, productCard, onCardShown, now, demo }: PrompterProps) {
  const samples = useRef<OnlineSample[]>([])
  const obsBox = useRef<HTMLDivElement>(null)
  const obsWide = usePictureWide(obsBox)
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
  const hint = productHint && now < productHint.until ? productHint : null
  const notices = activeNotices(state, config, now).slice(0, hint ? 1 : 2)
  const trend = onlineTrend(samples.current, now)
  const countdown = mediaEnding ? countdownNumber(mediaEnding.endsAt, now, mediaEnding.lastSec) : undefined
  const mediaLeft = mediaEnding ? secondsLeft(mediaEnding.endsAt, now) : undefined
  const rankView = buildProductRankView(productMetrics, config, current?.cartIndex, now)

  // 旧版主程序没有这几块的状态（screen 为 null），一律不显示
  const screenConfig = config?.prompterScreen ?? DEFAULT_PROMPTER_SCREEN
  const obsOn = Boolean(screen) && screenConfig.obs.enabled
  const productOn = screen?.product !== undefined
  const product = screen?.product
  const matched = product && state.currentExplain && product.key === explainKey(state.currentExplain) && (product.until === undefined || now <= product.until) ? product : null
  const name = matched?.name || current?.name
  const orderOn = Boolean(screen) && screenConfig.orderAlert.enabled
  const card = productCard?.card && now < productCard.card.until ? productCard.card : null
  const said = visibleMessages(messages?.messages ?? [], now)
  const saidList = <OperatorMessages messages={said} now={now} onShown={onMessagesShown} />

  const top = (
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
      {!card && saidList}
    </header>
  )

  const currentBlock = (
    <section className="pp-current" aria-label="当前讲解">
      <div className="pp-label">正在讲解</div>
      {current ? (
        <div className="pp-product" key={current.cartIndex}>
          <span className="pp-index">
            <span className="pp-num">{current.cartIndex}</span>
            <small>号</small>
          </span>
          {name && <span className="pp-name">{name}</span>}
        </div>
      ) : (
        <div className="pp-product pp-empty-product">暂无讲解商品</div>
      )}
      {mediaEnding && (
        <div className="pp-media-now">
          <span className="pp-media-now-label">{mediaEnding.loop ? '循环播放' : '正在播'}</span>
          <span className="pp-media-now-name">{mediaEnding.name}</span>
          {mediaLeft !== undefined && (
            <span className="pp-media-now-left">
              {mediaEnding.loop ? '最多还有' : '还剩'} <b className="pp-num">{formatRemain(mediaLeft)}</b>
            </span>
          )}
        </div>
      )}
    </section>
  )

  const rankCard = <ProductRankCard view={rankView} />

  const mediaCountdown = countdown !== undefined && mediaEnding && (
    <div className="pp-media-countdown" role="timer" aria-label={`素材还剩 ${countdown} 秒`}>
      <span className="pp-media-countdown-label">素材快播完</span>
      <span key={countdown} className="pp-media-countdown-num pp-num">
        {countdown}
      </span>
      <span className="pp-media-countdown-name">{mediaEnding.name}</span>
    </div>
  )

  // 弹商品信息时盖住整个窗口：底下的照常走（OBS 画面不用重新接），中控的话和素材倒数挪到它上面来
  const cardLayer = card && <ProductCardView card={card} now={now} paused={paused} messages={saidList} countdown={mediaCountdown} onShown={onCardShown} />

  const noticeList = (
    <section className="pp-notices" aria-label="提醒" aria-live="polite">
      {hint && <div key={hint.id} className="pp-notice pp-notice-product">{hint.text}</div>}
      {notices.map((n) => (
        <div key={n.id} className={`pp-notice pp-notice-${n.type}`} style={{ opacity: n.opacity }}>
          {n.text}
        </div>
      ))}
    </section>
  )

  const pendingCards = pending.map((p) => (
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
  ))

  const nextCard = (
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
  )

  const questions = <AudienceQuestions state={comments} now={now} />

  // 旧版主程序没有常驻资料，其他两块也没开时用原来的排版
  if (!obsOn && !productOn && !orderOn) {
    return (
      <main className={`pp${paused ? ' pp-paused' : ''}${rankView.visible ? '' : ' pp-no-rank'}`}>
        {top}
        {currentBlock}
        {rankCard}
        {!card && mediaCountdown}
        {noticeList}
        <aside className="pp-side">
          {pendingCards}
          {nextCard}
          {questions}
        </aside>
        {cardLayer}
      </main>
    )
  }

  const orderBanner = orderOn && <OrderAlertBanner state={screen?.orders} now={now} />
  const pendingList = pending.length > 0 && <div className="ps-pendings">{pendingCards}</div>
  /** 老版本主程序还没有常驻商品资料，这里照旧放商品榜 */
  const body = (
    <div className="ps-body">
      {productOn ? <ProductDetails product={matched} /> : rankCard}
      {!obsOn && !card && mediaCountdown}
    </div>
  )
  const picture = obsOn && (
    <div className="ps-obs" ref={obsBox}>
      <ObsView config={screenConfig.obs} status={screen?.obs} demo={demo} />
      {!card && mediaCountdown}
    </div>
  )
  const obsClass = obsOn ? (obsWide ? ' ps-obs-wide' : ' ps-obs-tall') : ''
  const mainClass = `pp pp-screen${paused ? ' pp-paused' : ''}${productOn || rankView.visible ? '' : ' pp-no-rank'}${obsClass}`

  // 横屏分两三列，竖屏一列排下来。窗口从横拉成竖时 OBS 画面会重新接一次
  if (isPortrait()) {
    return (
      <main className={`${mainClass} ps-portrait`}>
        {top}
        <div className="ps-flow">
          <div className="ps-hero">
            {currentBlock}
            {orderBanner}
            {noticeList}
            {pendingList}
            {body}
            {picture}
          </div>
          {productOn && rankCard}
          {questions}
          {nextCard}
        </div>
        {cardLayer}
      </main>
    )
  }

  // 横的画面矮：它下面空出来的地方放商品榜；竖的画面自己占一整列
  const rankUnderObs = obsOn && obsWide && productOn && rankView.visible
  return (
    <main className={`${mainClass}${rankUnderObs ? ' ps-rank-under' : ''}`}>
      {top}
      <div className="ps-col ps-main">
        {currentBlock}
        {orderBanner}
        {body}
        {noticeList}
      </div>
      <aside className="ps-col ps-side">
        {pendingList}
        <div className="ps-flow">
          {productOn && !rankUnderObs && rankCard}
          {questions}
          {nextCard}
        </div>
      </aside>
      {picture && (
        <div className="ps-col ps-right">
          {picture}
          {rankUnderObs && rankCard}
        </div>
      )}
      {cardLayer}
    </main>
  )
}
