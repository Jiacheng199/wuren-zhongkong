/** 提词屏上的 OBS 画面（RD-0088）：铺满父容器，没有画面时写明为什么、怎么办 */
import { useEffect, useRef, useState, type ReactNode } from 'react'
import type { ObsPictureStatus, PrompterScreenConfig } from '@shared/prompterScreen'
import { watchObsCamera, type ObsCameraView, type ObsCameraWatch } from './obsCamera'
import { createFramePainter } from './obsFrames'
import { lumaGrid } from './obsPlaceholder'
import './obsView.css'

export interface ObsViewProps {
  config: PrompterScreenConfig['obs']
  status: ObsPictureStatus | undefined
  /** 演示模式：不打开摄像头、不连 OBS，画一个会动的假画面 */
  demo?: boolean
}

/** 每隔这么久再说一次“在看”：主进程忘掉过这个窗口（重新加载、跳转没成）也能接着来 */
const WATCH_BEAT_MS = 5000

export function ObsView({ config, status, demo }: ObsViewProps) {
  if (demo) {
    return (
      <Frame mode={config.mode} state="ok">
        <div className="obsv-demo">
          <i />
          <i />
          <b>OBS 画面（演示）</b>
        </div>
      </Frame>
    )
  }
  if (!config.enabled) return null
  return config.mode === 'camera' ? <CameraPicture /> : <SourcePicture status={status} />
}

function Frame(props: { mode: PrompterScreenConfig['obs']['mode']; state: string; note?: string | false; children: ReactNode }) {
  return (
    <div className="obsv" data-testid="prompter-obs" data-mode={props.mode} data-state={props.state}>
      {props.children}
      {props.note && (
        <p className="obsv-note" role="status">
          {props.note}
        </p>
      )}
    </div>
  )
}

function CameraPicture() {
  const video = useRef<HTMLVideoElement>(null)
  const watch = useRef<ObsCameraWatch | null>(null)
  const [view, setView] = useState<ObsCameraView>({ state: 'waiting' })
  useEffect(() => {
    const w = watchObsCamera(navigator.mediaDevices, setView, () => (video.current ? lumaGrid(video.current) : undefined))
    watch.current = w
    return w.stop
  }, [])
  useEffect(() => {
    if (video.current) video.current.srcObject = view.stream ?? null
  }, [view.stream])
  const showing = view.state === 'ok'
  return (
    <Frame mode="camera" state={view.state} note={!showing && (view.message ?? '正在等 OBS 的画面…')}>
      <video ref={video} hidden={!showing} muted autoPlay playsInline onLoadedData={() => watch.current?.frame()} />
    </Frame>
  )
}

function SourcePicture({ status }: { status: ObsPictureStatus | undefined }) {
  const canvas = useRef<HTMLCanvasElement>(null)
  const [drawn, setDrawn] = useState(false)
  useEffect(() => {
    const api = window.wzkPrompter
    if (!api) return
    const painter = createFramePainter((bitmap) => {
      const el = canvas.current
      const ctx = el?.getContext('2d')
      if (!el || !ctx) return
      // 改尺寸会清空画布，只在真变了时改
      if (el.width !== bitmap.width || el.height !== bitmap.height) {
        el.width = bitmap.width
        el.height = bitmap.height
      } else ctx.clearRect(0, 0, el.width, el.height)
      ctx.drawImage(bitmap, 0, 0)
      setDrawn(true)
    })
    const off = api.onObsFrame(painter.push)
    // 窗口最小化、被完全挡住时不用要图
    const watch = (): void => api.watchObs(document.visibilityState !== 'hidden')
    watch()
    const beat = setInterval(watch, WATCH_BEAT_MS)
    document.addEventListener('visibilitychange', watch)
    return () => {
      clearInterval(beat)
      document.removeEventListener('visibilitychange', watch)
      off()
      painter.stop()
      api.watchObs(false)
    }
  }, [])
  // 没在 OBS 里显示的来源，不带动画的照样看得到：画面留着，说明压在底下
  const notShowing = status?.state === 'notShowing'
  const live = status?.state === 'ok' || status?.state === 'slow' || notShowing
  // 断过以后，新的一张来之前不把旧图拿出来
  useEffect(() => {
    if (!live && drawn) setDrawn(false)
  }, [live, drawn])
  const showing = live && drawn
  return (
    <Frame mode="source" state={status?.state ?? 'waiting'} note={notShowing ? status.message : !showing && ((!live && status?.message) || '正在等 OBS 的画面…')}>
      <canvas ref={canvas} hidden={!showing} />
    </Frame>
  )
}
