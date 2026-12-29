/**
 * 提词屏（F4）：给主播看的独立窗口，会拖到主播面前的显示器上。
 * 引擎状态、本场配置来自 window.wzk，货号素材提醒来自 window.wzkMedia。网址带 ?demo=1 时用会自己变化的假状态。
 */
import { useEffect, useState } from 'react'
import { createRoot } from 'react-dom/client'
import type { ProductMetricsState } from '@shared/productMetrics'
import type { SessionConfig } from '@shared/types'
import type { ProductHint } from '../../main/media/product/types'
import '../shared.css'
import './prompter.css'
import './comments/comments.css'
import { useEngineState } from '../useEngineState'
import { usePrompterMessages } from '../usePrompterMessages'
import { useProductCard } from '../useProductCard'
import { demoCommentState } from './comments/demo'
import { useCommentState } from './comments/useCommentState'
import { DEMO_CONFIG, demoProductCard, demoProductMetrics, demoPrompterMessages, demoPrompterScreen, demoState } from './demo'
import { mediaEndingOf, Prompter, type MediaEnding } from './Prompter'
import { usePrompterScreen } from './screen/usePrompterScreen'

/** 倒数、淡出都靠这个时钟刷新（素材倒计时的 3、2、1 也靠它，换数字最多晚 0.25 秒） */
const TICK_MS = 250

function useNow(): number {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), TICK_MS)
    return () => clearInterval(timer)
  }, [])
  return now
}

function useSessionConfig(): SessionConfig | null {
  const [config, setConfig] = useState<SessionConfig | null>(null)
  useEffect(() => {
    void window.wzk.getConfig().then(setConfig)
    return window.wzk.onConfig(setConfig)
  }, [])
  return config
}

function useProductMetrics(): ProductMetricsState | null {
  const [metrics, setMetrics] = useState<ProductMetricsState | null>(null)
  useEffect(() => {
    const api = window.wzk
    if (typeof api?.getProductMetrics === 'function') {
      void api.getProductMetrics().then(setMetrics).catch(() => undefined)
    }
    return api?.onProductMetrics?.(setMetrics)
  }, [])
  return metrics
}

/** 中控的话画出来了，告诉主进程；写在组件外面，每次渲染都是同一个函数 */
const reportShown = (ids: string[]): void => window.wzkPrompter?.messages?.shown(ids)
const reportCardShown = (id: string): void => window.wzkPrompter?.productCard?.shown(id)

function LiveApp() {
  const state = useEngineState()
  const config = useSessionConfig()
  const comments = useCommentState()
  const productMetrics = useProductMetrics()
  const screen = usePrompterScreen()
  const messages = usePrompterMessages()
  const productCard = useProductCard()
  const [productHint, setProductHint] = useState<ProductHint>()
  // 正在播的素材：整段显示还剩多久，最后几秒放大数数（RD-0037、RD-00xx）
  const [mediaEnding, setMediaEnding] = useState<MediaEnding>()
  useEffect(
    () =>
      window.wzkMedia?.onStatus((status) => {
        setProductHint(status.productHint)
        setMediaEnding(mediaEndingOf(status.playing))
      }),
    []
  )
  useEffect(() => {
    const toggle = (): void => window.wzkPrompter?.toggleFullScreen?.()
    window.addEventListener('dblclick', toggle)
    return () => window.removeEventListener('dblclick', toggle)
  }, [])
  const now = useNow()
  return (
    <Prompter
      state={state}
      config={config}
      comments={comments}
      productHint={productHint}
      mediaEnding={mediaEnding}
      productMetrics={productMetrics}
      screen={screen}
      messages={messages}
      onMessagesShown={reportShown}
      productCard={productCard}
      onCardShown={reportCardShown}
      now={now}
    />
  )
}

function DemoApp() {
  const [startedAt] = useState(() => Date.now())
  const now = useNow()
  return (
    <Prompter
      state={demoState(startedAt, now)}
      config={DEMO_CONFIG}
      comments={demoCommentState(startedAt, now)}
      productMetrics={demoProductMetrics(startedAt, now)}
      screen={demoPrompterScreen(startedAt, now)}
      messages={demoPrompterMessages(startedAt, now)}
      productCard={demoProductCard(startedAt, now)}
      now={now}
      demo
    />
  )
}

const demo = new URLSearchParams(window.location.search).get('demo') === '1'
document.title = demo ? '提词屏（演示）' : '提词屏'
createRoot(document.getElementById('root')!).render(demo ? <DemoApp /> : <LiveApp />)
