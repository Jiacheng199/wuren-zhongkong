/**
 * 语音播素材的快捷播放条，挂在控制台里。完整的条用 P 路的 MediaQuickBar（只读引用）；
 * 素材都没启用、也没在播放时收成一行，一条素材都没有时不显示。没有 window.wzkMedia（演示模式）时不显示。
 */
import { useState } from 'react'
import { MediaQuickBar } from '../media-config/MediaQuickBar'
import { hasMediaApi, mediaBarMode, mediaCompactText } from './media'
import type { MediaSource } from './source'

export function MediaSection({ media, onOpenSettings }: { media: MediaSource; onOpenSettings: () => void }) {
  const { settings, status } = media
  const [expanded, setExpanded] = useState(false)
  const mode = mediaBarMode(settings, status, expanded)
  if (!hasMediaApi() || mode === 'hidden' || !settings) return null
  if (mode === 'compact') {
    return (
      <section className="wzk-media wzk-media-compact">
        <b>素材</b>
        <span className="muted">{mediaCompactText(settings)}</span>
        <button className="btn btn-small" onClick={() => setExpanded(true)}>
          展开
        </button>
        <button className="btn btn-small" onClick={onOpenSettings}>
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
