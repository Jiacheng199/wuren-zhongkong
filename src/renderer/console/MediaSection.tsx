/**
 * 语音播素材的快捷播放条，挂在控制台里。完整的条用 P 路的 MediaQuickBar（只读引用）；
 * 没有启用的素材、也没在播放时，收成一行，不占地方。没有 window.wzkMedia（演示模式）时不显示。
 */
import { useEffect, useState } from 'react'
import type { MediaCueSettings, MediaStatus } from '../../main/media/types'
import { MediaQuickBar } from '../media-config/MediaQuickBar'
import { mediaBarMode, mediaCompactText } from './media'

export function hasMediaApi(): boolean {
  return typeof window !== 'undefined' && 'wzkMedia' in window && !!window.wzkMedia
}

export function MediaSection() {
  if (!hasMediaApi()) return null
  return <MediaSectionInner />
}

function MediaSectionInner() {
  const api = window.wzkMedia
  const [settings, setSettings] = useState<MediaCueSettings | null>(null)
  const [status, setStatus] = useState<MediaStatus | null>(null)
  const [expanded, setExpanded] = useState(false)
  useEffect(() => {
    let alive = true
    void api
      .getSettings()
      .then((s) => alive && setSettings(s))
      .catch(() => undefined)
    void api
      .getStatus()
      .then((s) => alive && setStatus(s))
      .catch(() => undefined)
    const off1 = api.onSettings(setSettings)
    const off2 = api.onStatus(setStatus)
    return () => {
      alive = false
      off1()
      off2()
    }
  }, [api])

  const mode = mediaBarMode(settings, status, expanded)
  if (mode === 'hidden' || !settings) return null
  if (mode === 'compact') {
    return (
      <section className="wzk-media wzk-media-compact">
        <b>素材</b>
        <span className="muted">{mediaCompactText(settings)}</span>
        {settings.cues.length > 0 && (
          <button className="btn btn-small" onClick={() => setExpanded(true)}>
            展开
          </button>
        )}
        <button className="btn btn-small" onClick={() => void api.openSettings()}>
          素材设置
        </button>
      </section>
    )
  }
  return (
    <section className="wzk-media">
      <MediaQuickBar showSettingsButton />
      {expanded && !settings.cues.some((c) => c.enabled) && !status?.playing && (
        <button className="btn btn-small wzk-media-fold" onClick={() => setExpanded(false)}>
          收起
        </button>
      )}
    </section>
  )
}
