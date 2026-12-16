/**
 * 提词屏（F4）：给主播看的独立窗口，会拖到主播面前的显示器上。
 * 引擎状态、本场配置来自 window.wzk，货号素材提醒来自 window.wzkMedia。网址带 ?demo=1 时用会自己变化的假状态。
 */
import { useEffect, useState } from 'react'
import { createRoot } from 'react-dom/client'
import type { SessionConfig } from '@shared/types'
import type { ProductHint } from '../../main/media/product/types'
import '../shared.css'
import './prompter.css'
import './comments/comments.css'
import { useEngineState } from '../useEngineState'
import { demoCommentState } from './comments/demo'
import { useCommentState } from './comments/useCommentState'
import { DEMO_CONFIG, demoState } from './demo'
import { Prompter } from './Prompter'

/** 倒数、淡出都靠这个时钟刷新 */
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

function LiveApp() {
  const state = useEngineState()
  const config = useSessionConfig()
  const comments = useCommentState()
  const [productHint, setProductHint] = useState<ProductHint>()
  useEffect(() => window.wzkMedia?.onStatus((status) => setProductHint(status.productHint)), [])
  const now = useNow()
  return <Prompter state={state} config={config} comments={comments} productHint={productHint} now={now} />
}

function DemoApp() {
  const [startedAt] = useState(() => Date.now())
  const now = useNow()
  return <Prompter state={demoState(startedAt, now)} config={DEMO_CONFIG} comments={demoCommentState(startedAt, now)} now={now} demo />
}

const demo = new URLSearchParams(window.location.search).get('demo') === '1'
document.title = demo ? '提词屏（演示）' : '提词屏'
createRoot(document.getElementById('root')!).render(demo ? <DemoApp /> : <LiveApp />)
