/**
 * 快捷播放条（P 路）：每条启用的素材一个“播放”按钮，加“停止播放”。挂在播中控制台；素材设置窗口顶上也有一份。
 * - 没有启用的素材、也没在播放时，什么都不显示（不占控制台的地方）。
 * - 没有 window.wzkMedia（预加载脚本没暴露）时什么都不显示，不报错。
 */
import { useEffect, useState } from 'react'
import type { WzkMediaApi } from '../../main/media/preloadApi'
import type { MediaCueSettings, MediaStatus } from '../../main/media/types'
import { isPlayable } from '../../main/media/match'
import { countdownNumber, secondsLeft } from '../../main/media/countdown'
import { formatTimeLeft, mediaApi, originLabel, quickBarCues } from './logic'
import './media-config.css'

/** 素材还剩几秒（运营看）：最后几秒醒目（和提词屏同一个数）。拿不准结束时间时状态里没有 consoleEndsAt，就不显示 */
function TimeLeft(props: { endsAt: number; lastSec?: number }) {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 200)
    return () => clearInterval(t)
  }, [])
  const left = secondsLeft(props.endsAt, now)
  if (left === undefined) return null
  const last = countdownNumber(props.endsAt, now, props.lastSec) !== undefined
  return <span className={last ? 'mc-left mc-left-last' : 'mc-left muted'}>{formatTimeLeft(left)}</span>
}

export function NowPlaying(props: { status: MediaStatus | null }) {
  const { status } = props
  const api = mediaApi()
  if (!status || !api) return null
  return (
    <div className="mc-now">
      {status.playing ? (
        <>
          <span className="mc-dot" />
          <b>正在播放：{status.playing.name}</b>
          {status.playing.consoleEndsAt !== undefined && <TimeLeft endsAt={status.playing.consoleEndsAt} {...(status.playing.countdownSec !== undefined ? { lastSec: status.playing.countdownSec } : {})} />}
          {status.playing.loop && <span className="warn">循环中，说停止口令或点停止才停</span>}
          <span className="muted">{originLabel(status.playing.origin)}</span>
          <button className="primary" onClick={() => void api.stop()}>
            ■ 停止播放
          </button>
        </>
      ) : status.last ? (
        <span className={status.last.ok || status.last.stopped ? 'muted' : 'error'}>
          上一条：{status.last.name} {status.last.ok ? '已播完' : status.last.stopped ? `已停（${status.last.detail ?? ''}）` : `没播成（${status.last.detail ?? ''}）`}
        </span>
      ) : (
        <span className="muted">现在没在播放</span>
      )}
      {status.paused && <span className="warn">一键接管中：语音不触发，手动播放照常</span>}
      {!status.paused && !status.voiceTrigger && <span className="warn">语音触发已关闭</span>}
      {!status.playerOpen && (
        <button onClick={() => void api.openPlayer()} title="直播伴侣要采集这个窗口">
          打开播放窗口
        </button>
      )}
    </div>
  )
}

export function MediaQuickBar(props: { showSettingsButton?: boolean }) {
  const api = mediaApi()
  if (!api) return null
  return <MediaQuickBarInner {...props} api={api} />
}

function MediaQuickBarInner(props: { showSettingsButton?: boolean; api: WzkMediaApi }) {
  const { api } = props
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
  const cues = quickBarCues(settings.cues, status?.playing?.cueId)
  if (cues.length === 0 && !status?.playing) return null
  return (
    <div className="mc-quick">
      <div className="mc-quick-head">
        <b>素材</b>
        <NowPlaying status={status} />
        {status?.obs?.enabled && (
          <span className={status.obs.state === 'connected' ? 'muted' : 'warn'} title={status.obs.message ?? ''}>
            OBS {status.obs.state === 'connected' ? '已连上' : status.obs.state === 'connecting' ? '正在连接' : `没连上${status.obs.message ? `（${status.obs.message}）` : ''}`}
          </span>
        )}
        {props.showSettingsButton && (
          <button className="mc-link" onClick={() => void api.openSettings()}>
            素材设置
          </button>
        )}
      </div>
      <div className="mc-quick-list">
        {cues.map((c) => {
          const playing = status?.playing?.cueId === c.id
          return (
            <button
              key={c.id}
              className={playing ? 'primary' : ''}
              disabled={!isPlayable(c)}
              title={
                !isPlayable(c)
                  ? c.playMode === 'obs'
                    ? '还没填 OBS 场景'
                    : c.source.type === 'tts'
                      ? '文字还没合成成音频'
                      : '还没选文件'
                  : `${c.playMode === 'obs' ? `OBS 切到“${c.obs?.scene}”；` : ''}${c.triggers.length ? `触发词：${c.triggers.join('、')}` : '没有触发词，只能手动播放'}`
              }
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
