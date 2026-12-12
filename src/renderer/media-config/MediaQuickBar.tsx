/**
 * 快捷播放条（P 路）：每条素材一个“播放”按钮，加“停止播放”。给集成会话挂到播中控制台用；
 * 在挂上之前，素材设置窗口的顶上也有一份。依赖 window.wzkMedia。
 */
import { useEffect, useState } from 'react'
import type { MediaCueSettings, MediaStatus } from '../../main/media/types'
import { originLabel } from './logic'
import './media-config.css'

export function NowPlaying(props: { status: MediaStatus | null }) {
  const { status } = props
  if (!status) return null
  return (
    <div className="mc-now">
      {status.playing ? (
        <>
          <span className="mc-dot" />
          <b>正在播放：{status.playing.name}</b>
          <span className="muted">{originLabel(status.playing.origin)}</span>
          <button className="primary" onClick={() => void window.wzkMedia.stop()}>
            ■ 停止播放
          </button>
        </>
      ) : status.last ? (
        <span className={status.last.ok ? 'muted' : 'error'}>
          上一条：{status.last.name} {status.last.ok ? '已播完' : `没播成（${status.last.detail ?? ''}）`}
        </span>
      ) : (
        <span className="muted">现在没在播放</span>
      )}
      {status.paused && <span className="warn">一键接管中：语音不触发，手动播放照常</span>}
      {!status.paused && !status.voiceTrigger && <span className="warn">语音触发已关闭</span>}
      {!status.playerOpen && (
        <button onClick={() => void window.wzkMedia.openPlayer()} title="直播伴侣要采集这个窗口">
          打开播放窗口
        </button>
      )}
    </div>
  )
}

export function MediaQuickBar(props: { showSettingsButton?: boolean }) {
  const api = window.wzkMedia
  const [settings, setSettings] = useState<MediaCueSettings | null>(null)
  const [status, setStatus] = useState<MediaStatus | null>(null)
  const [error, setError] = useState<string | null>(null)
  useEffect(() => {
    void api.getSettings().then(setSettings)
    const off1 = api.onSettings(setSettings)
    const off2 = api.onStatus(setStatus)
    return () => {
      off1()
      off2()
    }
  }, [api])
  if (!settings) return null
  return (
    <div className="mc-quick">
      <div className="mc-quick-head">
        <b>素材</b>
        <NowPlaying status={status} />
        {props.showSettingsButton && (
          <button className="mc-link" onClick={() => void api.openSettings()}>
            素材设置
          </button>
        )}
      </div>
      <div className="mc-quick-list">
        {settings.cues.length === 0 && <span className="muted">还没有素材</span>}
        {settings.cues.map((c) => {
          const playing = status?.playing?.cueId === c.id
          return (
            <button
              key={c.id}
              className={playing ? 'primary' : ''}
              disabled={!c.source.file}
              title={!c.source.file ? (c.source.type === 'tts' ? '文字还没合成成音频' : '还没选文件') : c.triggers.length ? `触发词：${c.triggers.join('、')}${c.enabled ? '' : '（语音触发没启用）'}` : '没有触发词，只能手动播放'}
              onClick={() =>
                void (playing ? api.stop() : api.play(c.id)).then((r) => setError(r && !r.ok ? (r.message ?? '播放失败') : null))
              }
            >
              {playing ? '■ ' : '▶ '}
              {c.name || '未命名'}
            </button>
          )
        })}
      </div>
      {error && <p className="error">{error}</p>}
    </div>
  )
}
