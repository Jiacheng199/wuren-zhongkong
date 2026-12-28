/** 素材列表里的一条：收起时一行看完，点开编辑 */
import { useId } from 'react'
import { cueCountdownSec, type CountdownSettings } from '../../main/media/countdown'
import { AUDIO_EXTS, CUE_LIMITS, TTS_VOICES, VIDEO_EXTS, type CueKind, type MediaCue, type MediaCueSettings, type PlayMode, type TtsVoiceId } from '../../main/media/types'
import { WordList } from '../config/fields'
import { countdownOptions } from './CountdownSection'
import { LimitedNumber } from './LimitedNumber'
import { KIND_LABEL, changeKind, changePlayMode, cueModeLabel, cueTags, formatTriggers, playBlocker } from './logic'
import type { Note } from './useMediaSettings'

export interface CuePreview {
  cueId: string
  url: string
  video: boolean
}

export interface CueRowProps {
  cue: MediaCue
  open: boolean
  first: boolean
  last: boolean
  saved: MediaCueSettings | null
  issues: { errors: string[]; warnings: string[] }
  /** 素材文件在这台电脑上找不到了 */
  fileProblem?: string
  obsEnabled: boolean
  /** 提词屏倒计时的统一设置 */
  countdown?: CountdownSettings
  ttsAvailable: boolean
  /** 能不能点“重新合成”（没有别的改动、没在保存时） */
  canResynthesize: boolean
  playing: boolean
  /** 正在选文件或合成试听 */
  busy: boolean
  preview: CuePreview | null
  notes: Note[]
  onToggle(): void
  onChange(change: (c: MediaCue) => MediaCue): void
  onRemove(): void
  onMove(d: -1 | 1): void
  onChooseFile(kind: 'audio' | 'video'): void
  onPlay(): void
  onStop(): void
  onPreviewVoice(voice: TtsVoiceId, text?: string): void
  onPreviewFile(file: string, video: boolean): void
  onClosePreview(): void
  onResynthesize(): void
}

export function CueRow(props: CueRowProps) {
  const { cue, open, onChange } = props
  const bodyId = useId()
  const name = cue.name.trim() || '没起名字'
  const tags = cueTags(cue, props.issues, { obsEnabled: props.obsEnabled, ...(props.fileProblem ? { fileProblem: props.fileProblem } : {}) })
  const blocker = playBlocker(cue, props.saved)
  return (
    <li className={`mc-cue${open ? ' open' : ''}${cue.enabled ? '' : ' off'}${props.playing ? ' playing' : ''}`} data-cue={cue.id}>
      <div className="mc-cue-head">
        <input type="checkbox" role="switch" className="ui-switch" aria-label={`启用“${name}”`} title="没启用时语音不会触发，仍可以手动播放" checked={cue.enabled} onChange={(e) => onChange((c) => ({ ...c, enabled: e.target.checked }))} />
        <button type="button" className="mc-cue-main" aria-expanded={open} aria-controls={bodyId} onClick={props.onToggle}>
          <span className="ui-fold-arrow" aria-hidden>
            ▸
          </span>
          <b title={name}>{name}</b>
          <span className="mc-cue-triggers" title={formatTriggers(cue.triggers)}>
            {formatTriggers(cue.triggers)}
          </span>
          <span className="mc-cue-tags">
            {tags.map((t) => (
              <span key={t.text} className={`mc-tag ${t.kind}`}>
                {t.text}
              </span>
            ))}
          </span>
          <span className="mc-cue-mode" title={cueModeLabel(cue)}>
            {cueModeLabel(cue)}
          </span>
        </button>
        {props.playing ? (
          <button className="primary" aria-label={`停止播放“${name}”`} onClick={props.onStop}>
            ■ 停止
          </button>
        ) : (
          <button disabled={!!blocker} aria-label={`播放“${name}”`} title={blocker ?? '马上播放，会进直播间'} onClick={props.onPlay}>
            ▶ 播放
          </button>
        )}
        <button className="danger" aria-label={`删除“${name}”`} onClick={props.onRemove}>
          删除
        </button>
      </div>
      {props.notes.map((n, i) => (
        <p key={i} className={`mc-cue-note ${n.kind}`}>
          {n.text}
        </p>
      ))}
      {open && (
        <div className="mc-cue-body" id={bodyId}>
          <CueFields {...props} blocker={blocker} />
        </div>
      )}
    </li>
  )
}

function CueFields(props: CueRowProps & { blocker: string | null }) {
  const { cue, onChange } = props
  const id = useId()
  const s = cue.source
  const isObs = cue.playMode === 'obs'
  const setEcho = (text: string): void =>
    onChange((c) => {
      const next: MediaCue = { ...c, echoText: text }
      if (!text) delete next.echoText
      return next
    })
  const echoField = (
    <div className="mc-field">
      <label htmlFor={`${id}-echo`}>素材里说的话</label>
      <div>
        <input id={`${id}-echo`} className="mc-wide" maxLength={CUE_LIMITS.maxEchoChars} placeholder="可以不填" value={cue.echoText ?? ''} onChange={(e) => setEcho(e.target.value)} />
        <p className="hint">素材里有人说话就填上，麦克风收到这段话不会触发素材。</p>
      </div>
    </div>
  )
  const unsynthesized = !isObs && s.type === 'tts' && !!s.text.trim() && (!s.file || !!props.fileProblem)
  return (
    <>
      <div className="mc-field">
        <label htmlFor={`${id}-name`}>名字</label>
        <input id={`${id}-name`} className={cue.name.trim() ? 'mc-name' : 'mc-name invalid'} placeholder="比如：已备注加急" maxLength={CUE_LIMITS.maxNameChars} value={cue.name} onChange={(e) => onChange((c) => ({ ...c, name: e.target.value }))} />
      </div>
      <div className="mc-field">
        <span className="mc-label">触发词</span>
        <div>
          <WordList words={cue.triggers} placeholder="输入后按回车添加" onChange={(words) => onChange((c) => ({ ...c, triggers: words.slice(0, CUE_LIMITS.maxTriggers) }))} />
          <p className="hint">
            主播的话里有其中一个就播。每个 {CUE_LIMITS.minTriggerChars}–{CUE_LIMITS.maxTriggerChars} 个字，最多 {CUE_LIMITS.maxTriggers} 个。
          </p>
        </div>
      </div>
      <div className="mc-field">
        <label htmlFor={`${id}-mode`}>播放方式</label>
        <div className="mc-inline">
          <select id={`${id}-mode`} title="播放方式" value={isObs ? 'obs' : 'window'} onChange={(e) => onChange((c) => changePlayMode(c, e.target.value as PlayMode))}>
            <option value="window">播放窗口</option>
            <option value="obs">OBS 切场景</option>
          </select>
          {!isObs && (
            <select title="播什么" value={s.type} onChange={(e) => onChange((c) => changeKind(c, e.target.value as CueKind))}>
              {(['tts', 'audio', 'video'] as const).map((k) => (
                <option key={k} value={k} disabled={k === 'tts' && !props.ttsAvailable && s.type !== 'tts'}>
                  {KIND_LABEL[k]}
                  {k === 'tts' && !props.ttsAvailable ? '（现在用不了）' : ''}
                </option>
              ))}
            </select>
          )}
        </div>
      </div>

      {isObs ? (
        <ObsCueFields cue={cue} counts={cueCountdownSec(cue, props.countdown) !== undefined} onChange={onChange} />
      ) : s.type === 'tts' ? (
        <div className="mc-field">
          <label htmlFor={`${id}-text`}>要说的话</label>
          <div>
            <div className="mc-inline">
              <input
                id={`${id}-text`}
                className={s.text.trim() ? 'mc-wide' : 'mc-wide invalid'}
                maxLength={CUE_LIMITS.maxTtsChars}
                placeholder="比如：已备注加急"
                value={s.text}
                onChange={(e) => onChange((c) => (c.source.type === 'tts' ? { ...c, source: { ...c.source, text: e.target.value } } : c))}
              />
              <select title="用谁的声音" value={s.voice} onChange={(e) => onChange((c) => (c.source.type === 'tts' ? { ...c, source: { ...c.source, voice: e.target.value as TtsVoiceId } } : c))}>
                {TTS_VOICES.map((v) => (
                  <option key={v.id} value={v.id}>
                    {v.label}
                  </option>
                ))}
              </select>
              <button disabled={!props.ttsAvailable || props.busy} title="只在这个窗口里听，不进直播间" onClick={() => props.onPreviewVoice(s.voice, s.text.trim() || undefined)}>
                {props.busy ? '合成中…' : '试听'}
              </button>
            </div>
            {unsynthesized && (
              <p className="warn">
                {props.blocker?.startsWith('文字还没合成') || props.fileProblem ? '这段话还没合成声音，播不了。' : '保存时会合成声音。'}
                {props.canResynthesize && props.ttsAvailable && (
                  <button className="mc-inline-button" onClick={props.onResynthesize}>
                    重新合成
                  </button>
                )}
              </p>
            )}
          </div>
        </div>
      ) : (
        <>
          <div className="mc-field">
            <span className="mc-label">{s.type === 'audio' ? '音频文件' : '视频文件'}</span>
            <div>
              <div className="mc-inline">
                <button disabled={props.busy} onClick={() => props.onChooseFile(s.type)}>
                  {s.file ? '换一个文件…' : '选择文件…'}
                </button>
                {s.file ? <span className="mc-file">{s.originalName || s.file}</span> : <span className="error">还没选文件</span>}
                {s.file && (
                  <button title="只在这个窗口里播，不进直播间" onClick={() => props.onPreviewFile(s.file, s.type === 'video')}>
                    {s.type === 'video' ? '试看' : '试听'}
                  </button>
                )}
              </div>
              {props.fileProblem && <p className="error">{props.fileProblem}，请重新选一个。</p>}
              <p className="hint">
                支持 {(s.type === 'audio' ? AUDIO_EXTS : VIDEO_EXTS).map((x) => x.slice(1)).join('、')}，最大 {(s.type === 'audio' ? CUE_LIMITS.maxAudioBytes : CUE_LIMITS.maxVideoBytes) / 1024 / 1024} MB。软件会自己留一份。
              </p>
            </div>
          </div>
          {echoField}
        </>
      )}
      {isObs && echoField}

      <div className="mc-field">
        <span className="mc-label">多久能再触发</span>
        <div className="mc-inline">
          <LimitedNumber title="多少秒内不重复触发" value={cue.cooldownSec} min={CUE_LIMITS.minCooldownSec} max={CUE_LIMITS.maxCooldownSec} onCommit={(v) => onChange((c) => ({ ...c, cooldownSec: Math.round(v) }))} />
          <span className="muted">秒内说到触发词不重复播</span>
        </div>
      </div>
      {!isObs && (
        <div className="mc-field">
          <label htmlFor={`${id}-volume`}>音量</label>
          <div className="mc-inline">
            <input id={`${id}-volume`} type="range" min={0} max={100} value={cue.volume} onChange={(e) => onChange((c) => ({ ...c, volume: Number(e.target.value) }))} />
            <span className="nowrap">{cue.volume}</span>
          </div>
        </div>
      )}
      <div className="mc-field">
        <span className="mc-label">循环</span>
        <div>
          <label className="mc-check">
            <input
              type="checkbox"
              checked={cue.loop === true}
              onChange={(e) => {
                const loop = e.target.checked
                onChange((c) => {
                  const next: MediaCue = { ...c, loop }
                  if (!loop) delete next.loop
                  return next
                })
              }}
            />
            循环播放，直到停止
          </label>
          <p className="hint">主播离开时用。说停止口令、点停止、一键接管、下播或到最长时间都会停。</p>
        </div>
      </div>
      <div className="mc-field">
        <label htmlFor={`${id}-countdown`}>提词屏倒计时</label>
        <div className="mc-inline">
          <select
            id={`${id}-countdown`}
            value={cue.countdownSec ?? ''}
            onChange={(e) => {
              const v = e.target.value
              onChange((c) => {
                const next: MediaCue = { ...c, countdownSec: Number(v) }
                if (v === '') delete next.countdownSec
                return next
              })
            }}
          >
            <option value="">按统一设置</option>
            {countdownOptions(cue.countdownSec).map((n) => (
              <option key={n} value={n}>
                最后 {n} 秒放大
              </option>
            ))}
            <option value={0}>不显示</option>
          </select>
        </div>
      </div>
      <div className="mc-field">
        <span className="mc-label">排序</span>
        <div className="mc-inline">
          <button disabled={props.first} onClick={() => props.onMove(-1)}>
            ↑ 上移
          </button>
          <button disabled={props.last} onClick={() => props.onMove(1)}>
            ↓ 下移
          </button>
        </div>
      </div>

      {props.preview && (
        <div className="mc-preview">
          {props.preview.video ? <video src={props.preview.url} controls autoPlay /> : <audio src={props.preview.url} controls autoPlay />}
          <button onClick={props.onClosePreview}>关闭</button>
        </div>
      )}
      {props.issues.errors.map((m) => (
        <p key={m} className="error">
          {m}
        </p>
      ))}
      {props.issues.warnings.map((m) => (
        <p key={m} className="warn">
          {m}
        </p>
      ))}
    </>
  )
}

/** 播放方式选“OBS 切场景”时的设置 */
function ObsCueFields(props: { cue: MediaCue; /** 提词屏会不会倒数这一条 */ counts: boolean; onChange(change: (c: MediaCue) => MediaCue): void }) {
  const { cue, onChange } = props
  const id = useId()
  const blank: NonNullable<MediaCue['obs']> = { scene: '', durationSec: CUE_LIMITS.defaultObsDurationSec }
  const target = cue.obs ?? blank
  const set = (patch: Partial<typeof blank>): void =>
    onChange((c) => {
      const next = { ...(c.obs ?? blank), ...patch }
      if (!next.mediaInput) delete next.mediaInput
      return { ...c, obs: next }
    })
  return (
    <>
      <div className="mc-field">
        <label htmlFor={`${id}-scene`}>切到场景</label>
        <div>
          <input id={`${id}-scene`} className={target.scene ? 'mc-wide' : 'mc-wide invalid'} list="mc-obs-scenes" maxLength={CUE_LIMITS.maxObsNameChars} placeholder="从列表里选，或填 OBS 里的场景名" value={target.scene} onChange={(e) => set({ scene: e.target.value })} />
          <p className="hint">连上 OBS 后这里有列表。停下时切回触发前的场景。</p>
        </div>
      </div>
      <div className="mc-field">
        <label htmlFor={`${id}-input`}>媒体源</label>
        <div>
          <input id={`${id}-input`} className="mc-wide" maxLength={CUE_LIMITS.maxObsNameChars} placeholder="可以不填。场景里放视频的“媒体源”的名字" value={target.mediaInput ?? ''} onChange={(e) => set({ mediaInput: e.target.value.trim() })} />
          <p className="hint">{cue.loop ? '填了会从头播。要一直循环，请在 OBS 里给它勾上“循环”。' : '填了会从头播，播完自动切回。'}</p>
        </div>
      </div>
      {!cue.loop && !target.mediaInput && (
        <div className="mc-field">
          <span className="mc-label">多久切回</span>
          <div className="mc-inline">
            <LimitedNumber title="多少秒后切回" value={target.durationSec} min={CUE_LIMITS.minObsDurationSec} max={CUE_LIMITS.maxObsDurationSec} onCommit={(v) => set({ durationSec: Math.round(v) })} />
            <span className="muted">{props.counts ? '秒，提词屏按这个时间倒数' : '秒'}</span>
          </div>
        </div>
      )}
    </>
  )
}
