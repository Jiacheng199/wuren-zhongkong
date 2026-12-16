/**
 * 语音播素材的配置面板（P 路）。自己读写、自己保存（素材配置单独存，保存时要合成文字），
 * 所以挂进开播配置时也是带着自己的“保存”按钮的一个整块。依赖 window.wzkMedia（src/preload/player.ts 暴露）。
 */
import { useCallback, useEffect, useRef, useState } from 'react'
import { triggerProblem } from '../../main/media/match'
import { checkCue, checkSettings } from '../../main/media/settings'
import { AUDIO_EXTS, CUE_LIMITS, IDLE_LOOKS, TTS_VOICES, type ObsSettings, type ObsStatusView, type ObsTestResult, type PlayMode, VIDEO_EXTS, type CueKind, type MediaCue, type MediaCueSettings, type MediaStatus, type OutputDevice, type TtsVoiceId } from '../../main/media/types'
import type { WzkMediaApi } from '../../main/media/preloadApi'
import { obsUrlProblem } from '../../main/media/obs/url'
import { KIND_LABEL, changeKind, changePlayMode, formatTriggers, mediaApi, newCue, parseTriggers, playBlocker, sameJson } from './logic'
import { NowPlaying } from './MediaQuickBar'
import './media-config.css'

type Note = { kind: 'ok' | 'error' | 'warn'; text: string }

export interface MediaCuePanelProps {
  /** 面板顶上显示“正在播放”那一行。同一页上已经有快捷播放条时传 false，免得显示两遍 */
  showNowPlaying?: boolean
  /**
   * 有没有没保存的素材改动，变了就回调（开播配置在离开标签、关窗口前据此提醒）。
   * 面板卸载时回调一次 false：草稿随面板一起丢掉了，外面不该再以为有没保存的改动。
   */
  onDirtyChange?: (dirty: boolean) => void
  /**
   * 保存和放弃由外面的顶栏来点（整个开播配置只有一个“保存”）。dirty、saving 变了就回调最新的一份；卸载时回调 null。
   * 传了这个，面板自己就不再显示“保存素材”“放弃修改”。
   */
  onHandle?: (handle: MediaPanelHandle | null) => void
}

export interface MediaPanelHandle {
  dirty: boolean
  saving: boolean
  /** 没有改动时直接返回 ok。失败时 message 给顶栏显示，详细的错误面板自己显示 */
  save(): Promise<{ ok: boolean; message?: string }>
  discard(): void
}

/** 没有 window.wzkMedia（预加载脚本没暴露）时不报错，只显示一句说明 */
export function MediaCuePanel(props: MediaCuePanelProps) {
  const api = mediaApi()
  if (!api) return <p className="muted">语音播素材的接口没接上（这个窗口的预加载脚本没有暴露 window.wzkMedia），暂时不能配置素材。</p>
  return <MediaCuePanelInner {...props} api={api} />
}

function MediaCuePanelInner(props: MediaCuePanelProps & { api: WzkMediaApi }) {
  const { api } = props
  const [saved, setSaved] = useState<MediaCueSettings | null>(null)
  const [draft, setDraft] = useState<MediaCueSettings | null>(null)
  const [status, setStatus] = useState<MediaStatus | null>(null)
  const [outputs, setOutputs] = useState<OutputDevice[] | null>(null)
  const [notes, setNotes] = useState<Note[]>([])
  const [saving, setSaving] = useState(false)
  const [preview, setPreview] = useState<{ key: string; url: string; video: boolean } | null>(null)
  const [busy, setBusy] = useState<string | null>(null)
  /** “测试连接”读到的场景（还没保存、没连上时也能选） */
  const [testScenes, setTestScenes] = useState<string[]>([])
  const dirtyRef = useRef(false)
  const dirty = !!draft && !sameJson(draft, saved)
  dirtyRef.current = dirty
  const onDirtyRef = useRef(props.onDirtyChange)
  onDirtyRef.current = props.onDirtyChange
  useEffect(() => {
    onDirtyRef.current?.(dirty)
  }, [dirty])
  useEffect(() => () => onDirtyRef.current?.(false), [])

  useEffect(() => {
    void api.getSettings().then((s) => {
      setSaved(s)
      setDraft(s)
    })
    const offS = api.onSettings((s) => {
      setSaved(s)
      if (!dirtyRef.current) setDraft(s)
    })
    const offStatus = api.onStatus(setStatus)
    return () => {
      offS()
      offStatus()
    }
  }, [api])

  const refreshOutputs = useCallback(() => {
    setOutputs(null)
    void api.listOutputs().then(setOutputs, () => setOutputs([]))
  }, [api])
  useEffect(refreshOutputs, [refreshOutputs])

  const save = async (): Promise<void> => {
    if (!draft) return
    setSaving(true)
    setNotes([])
    try {
      const r = await api.saveSettings(draft)
      if (!r.ok) {
        setNotes(r.errors.map((e) => ({ kind: 'error', text: e.message })))
        return
      }
      setSaved(r.settings)
      setDraft(r.settings)
      setNotes([{ kind: 'ok', text: `已保存 ${new Date().toLocaleTimeString('zh-CN', { hour12: false })}` }, ...r.warnings.map((w) => ({ kind: 'warn' as const, text: w.message }))])
    } catch (e) {
      setNotes([{ kind: 'error', text: `保存失败：${e instanceof Error ? e.message : String(e)}` }])
    } finally {
      setSaving(false)
    }
  }

  if (!draft) return <p className="muted">正在读取素材配置…</p>

  const patch = (p: Partial<MediaCueSettings>): void => setDraft({ ...draft, ...p })
  const patchCue = (id: string, next: MediaCue): void => patch({ cues: draft.cues.map((c) => (c.id === id ? next : c)) })
  const removeCue = (id: string): void => patch({ cues: draft.cues.filter((c) => c.id !== id) })
  const move = (id: string, d: -1 | 1): void => {
    const i = draft.cues.findIndex((c) => c.id === id)
    const j = i + d
    if (i < 0 || j < 0 || j >= draft.cues.length) return
    const cues = [...draft.cues]
    ;[cues[i], cues[j]] = [cues[j]!, cues[i]!]
    patch({ cues })
  }
  const issues = checkSettings(draft)
  const tts = status?.tts ?? { available: true }
  const outputMissing = !!draft.output.deviceId && outputs !== null && outputs.length > 0 && !outputs.some((o) => o.deviceId === draft.output.deviceId || o.label === draft.output.label)

  const playPreview = async (key: string, run: () => Promise<{ ok: boolean; url?: string; message?: string }>, video = false): Promise<void> => {
    setBusy(key)
    try {
      const r = await run()
      if (!r.ok || !r.url) setNotes([{ kind: 'error', text: `试听失败：${r.message ?? '未知原因'}` }])
      else setPreview({ key, url: r.url, video })
    } finally {
      setBusy(null)
    }
  }

  const chooseFile = async (cue: MediaCue, kind: 'audio' | 'video'): Promise<void> => {
    setBusy(`file-${cue.id}`)
    try {
      const r = await api.chooseFile(kind)
      if (r.ok && r.file && r.kind) {
        patchCue(cue.id, { ...cue, name: cue.name || (r.originalName ?? '').replace(/\.[^.]+$/, '').slice(0, CUE_LIMITS.maxNameChars), source: { type: r.kind, file: r.file, originalName: r.originalName ?? r.file } })
      } else if (r.message) setNotes([{ kind: 'error', text: r.message }])
    } finally {
      setBusy(null)
    }
  }

  return (
    <div className="media-panel">
      <section className="section">
        <div className="section-head">
          <div>
            <h2>语音播素材</h2>
            <p className="hint">
              主播说到触发词时，自动播放预留的音频、文字合成的语音或短视频（比如主播说“帮她备注加急”，软件播“已备注加急”）。只在本机播放，不碰中控台页面。
              一键接管后立刻停止，接管期间语音不触发（手动播放照常）；软件启动后默认是接管状态，要在控制台点“恢复”。
            </p>
          </div>
          <div className="actions">
            <button onClick={() => void api.openPlayer()}>打开播放窗口</button>
            <button
              className={status?.playerAdjusting ? 'primary' : ''}
              title="透明、隐藏这两种样子平时鼠标点不到播放窗口（不挡别的窗口）。要挪位置、改大小时点这里，调好再点“锁定”"
              onClick={() => void api.adjustPlayer(!status?.playerAdjusting)}
            >
              {status?.playerAdjusting ? '锁定播放窗口' : '调整播放窗口'}
            </button>
            <button disabled={!dirty} onClick={() => saved && setDraft(saved)}>
              放弃修改
            </button>
            <button className="primary" disabled={!dirty || saving} onClick={() => void save()}>
              {saving ? '保存中（合成文字）…' : '保存素材'}
            </button>
          </div>
        </div>
        {props.showNowPlaying !== false && <NowPlaying status={status} />}
        {dirty && !saving && <p className="warn">素材有未保存的修改。手动“播放”和语音触发都按已保存的来。</p>}
        {notes.map((n, i) => (
          <p key={i} className={n.kind === 'ok' ? 'ok' : n.kind === 'warn' ? 'warn' : 'error'}>
            {n.text}
          </p>
        ))}

        <div className="mc-settings">
          <label className="mc-check">
            <input type="checkbox" checked={draft.voiceTrigger} onChange={(e) => patch({ voiceTrigger: e.target.checked })} />
            语音触发（关掉后只能手动播放）
          </label>
          <label>
            声音输出到
            <select
              value={draft.output.deviceId ?? ''}
              onChange={(e) => {
                const d = outputs?.find((o) => o.deviceId === e.target.value)
                patch({ output: d ? { deviceId: d.deviceId, label: d.label } : {} })
              }}
            >
              <option value="">系统默认输出设备</option>
              {draft.output.deviceId && !outputs?.some((o) => o.deviceId === draft.output.deviceId) && <option value={draft.output.deviceId}>{draft.output.label ?? '已选的设备'}（现在找不到）</option>}
              {(outputs ?? []).map((o) => (
                <option key={o.deviceId} value={o.deviceId}>
                  {o.label}
                </option>
              ))}
            </select>
            <button className="icon" title="重新读取设备列表" onClick={refreshOutputs}>
              ↻
            </button>
          </label>
          <label title="正在播放、以及播完后这么久之内，麦克风听到的话都不触发（防止素材的声音被收进去再触发）">
            播完后
            <input type="number" min={0} max={CUE_LIMITS.maxEchoGuardMs / 1000} step={0.5} value={draft.echoGuardMs / 1000} onChange={(e) => patch({ echoGuardMs: Math.round(Number(e.target.value || 0) * 1000) })} style={{ width: 64 }} />
            秒内不触发
          </label>
          <label title="中间结果：主播说到触发词、识别连续两次都认出来就播，更快；一句说完：等主播这句话说完（约停顿 0.8 秒）再播，更稳">
            什么时候播
            <select value={draft.stableInterims > 0 ? 'early' : 'final'} onChange={(e) => patch({ stableInterims: e.target.value === 'early' ? CUE_LIMITS.defaultStableInterims : 0 })}>
              <option value="early">说到触发词就播（快）</option>
              <option value="final">等这句话说完再播（稳）</option>
            </select>
          </label>
        </div>
        {outputMissing && <p className="warn">选的输出设备现在找不到，播放时会改从系统默认设备出。</p>}
        <p className="hint">
          想让素材的声音进直播：在直播伴侣里加“窗口采集”选“素材播放”窗口（画面），声音选到直播伴侣能收的设备（比如虚拟声卡）。如果声音从音箱放出来，麦克风会再收一遍，软件已经做了防回声：播放期间和播完后几秒内不触发，素材自己说的话也不会触发。
        </p>
        {!tts.available && <p className="warn">文字合成用不了：{tts.reason}</p>}
      </section>

      <section className="section">
        <div className="section-head">
          <div>
            <h2>播放窗口和停止</h2>
            <p className="hint">
              主播离开时用：说一句话把直播画面换成预留视频，勾了“循环播放”的会一直循环，主播回来说停止口令就停。直播伴侣里用“窗口采集”采“素材播放”窗口，叠在摄像头上面。
            </p>
          </div>
        </div>
        <div className="mc-field">
          <label>没在播时的样子</label>
          <div className="mc-looks">
            {IDLE_LOOKS.map((l) => (
              <label key={l.id} className={draft.idleLook === l.id ? 'mc-look on' : 'mc-look'}>
                <input type="radio" name="idleLook" checked={draft.idleLook === l.id} onChange={() => patch({ idleLook: l.id })} />
                <span>
                  <b>{l.label}</b>
                  <span className="muted"> {l.desc}</span>
                  {l.id === 'transparent' && status?.transparencyProblem && <span className="warn"> {status.transparencyProblem}</span>}
                </span>
              </label>
            ))}
            <p className="hint">
              透明、隐藏这两种，播放窗口平时“鼠标穿透”：点不到它，也不会挡住后面的控制台和百应页面。要挪位置、改大小时点上面的“调整播放窗口”，窗口出现蓝色虚线框，拖最上面的蓝条移动、右键选大小，调好点“锁定播放窗口”（开始播放或 3 分钟后也会自动锁回去）。
              哪种能用要在直播伴侣里试：透明、隐藏这两种取决于直播伴侣的窗口采集怎么处理，在 Windows 上还没试过。最稳的是“绿幕”加直播伴侣的抠图。保存后马上换，不用重开软件（换成透明或从透明换回来时，播放窗口会重新打开一次，正在播的会停）。
            </p>
          </div>
        </div>
        <div className="mc-field">
          <label>停止播放口令</label>
          <div>
            <StopWordsInput words={draft.stopWords} onChange={(stopWords) => patch({ stopWords })} />
            <p className="hint">正在播放时主播说到其中一个就停（循环播放也停）。播放期间、一键接管期间都认。可以清空（清空后只能点“停止播放”或一键接管来停）。用顿号隔开。</p>
          </div>
        </div>
        <div className="mc-field">
          <label>循环最长</label>
          <div className="mc-inline">
            <input
              type="number"
              min={CUE_LIMITS.minLoopMinutes}
              max={CUE_LIMITS.maxLoopMinutes}
              value={draft.maxLoopMinutes}
              style={{ width: 70 }}
              onChange={(e) => patch({ maxLoopMinutes: Number(e.target.value || 0) })}
            />
            <span className="muted">分钟（1–60）。循环播放到这么久还没人停，就自动停下并在控制台告警。</span>
          </div>
        </div>
        {issues.errors
          .filter((e) => !e.cueId)
          .map((e, i) => (
            <p key={i} className="error">
              {e.message}
            </p>
          ))}
      </section>

      <ObsSection api={api} value={draft.obs} status={status?.obs} onChange={(obs) => patch({ obs })} onScenes={setTestScenes} />
      <datalist id="mc-obs-scenes">
        {[...new Set([...(status?.obs?.scenes ?? []), ...testScenes])].map((n) => (
          <option key={n} value={n} />
        ))}
      </datalist>

      {draft.cues.map((cue, idx) => (
        <CueCard
          key={cue.id}
          cue={cue}
          all={draft.cues}
          index={idx}
          count={draft.cues.length}
          saved={saved}
          ttsAvailable={tts.available}
          playing={status?.playing?.cueId === cue.id}
          busy={busy}
          preview={preview}
          onChange={(c) => patchCue(cue.id, c)}
          onRemove={() => removeCue(cue.id)}
          onMove={(d) => move(cue.id, d)}
          onChooseFile={(k) => void chooseFile(cue, k)}
          onPlay={() =>
            void api.play(cue.id).then((r) => {
              if (!r.ok) setNotes([{ kind: 'error', text: `播放失败：${r.message ?? ''}` }])
            })
          }
          onStop={() => void api.stop()}
          onPreviewVoice={(voice, text) => void playPreview(`voice-${cue.id}`, () => api.previewVoice(voice, text))}
          onPreviewFile={(file, video) => void playPreview(`file-${cue.id}`, () => api.previewFile(file), video)}
          onClosePreview={() => setPreview(null)}
        />
      ))}

      <div className="mc-add">
        <button disabled={draft.cues.length >= CUE_LIMITS.maxCues} onClick={() => patch({ cues: [...draft.cues, newCue(tts.available ? 'tts' : 'audio')] })}>
          + 添加素材
        </button>
        {issues.errors.length > 0 && <span className="error">还有 {issues.errors.length} 处要改才能保存</span>}
        <span className="muted">
          音频支持 {AUDIO_EXTS.join(' ')}（最大 {CUE_LIMITS.maxAudioBytes / 1024 / 1024} MB），视频支持 {VIDEO_EXTS.join(' ')}（最大 {CUE_LIMITS.maxVideoBytes / 1024 / 1024} MB）。选的文件会复制一份到软件自己的文件夹。
        </span>
      </div>
    </div>
  )
}

function CueCard(props: {
  cue: MediaCue
  all: MediaCue[]
  index: number
  count: number
  saved: MediaCueSettings | null
  ttsAvailable: boolean
  playing: boolean
  busy: string | null
  preview: { key: string; url: string; video: boolean } | null
  onChange(c: MediaCue): void
  onRemove(): void
  onMove(d: -1 | 1): void
  onChooseFile(kind: 'audio' | 'video'): void
  onPlay(): void
  onStop(): void
  onPreviewVoice(voice: TtsVoiceId, text?: string): void
  onPreviewFile(file: string, video: boolean): void
  onClosePreview(): void
}) {
  const { cue, onChange } = props
  const [triggerText, setTriggerText] = useState(formatTriggers(cue.triggers))
  // 别处（保存后、放弃修改）改了触发词时跟上
  useEffect(() => {
    if (!sameJson(parseTriggers(triggerText), cue.triggers)) setTriggerText(formatTriggers(cue.triggers))
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [cue.triggers])
  const check = checkCue(cue, props.all)
  const badTriggers = cue.triggers.filter((t) => triggerProblem(t))
  const blocker = playBlocker(cue, props.saved)
  const s = cue.source
  const previewKeyVoice = `voice-${cue.id}`
  const previewKeyFile = `file-${cue.id}`
  const shownPreview = props.preview && (props.preview.key === previewKeyVoice || props.preview.key === previewKeyFile) ? props.preview : null
  const isObs = cue.playMode === 'obs'

  return (
    <section className={`section mc-card${cue.enabled ? '' : ' off'}${props.playing ? ' playing' : ''}`}>
      <div className="mc-row">
        <label className="mc-check" title="不启用时语音不会触发，手动播放仍然可以">
          <input type="checkbox" checked={cue.enabled} onChange={(e) => onChange({ ...cue, enabled: e.target.checked })} />
          启用
        </label>
        <input className={cue.name ? 'mc-name' : 'mc-name invalid'} placeholder="名称，比如：已备注加急" maxLength={CUE_LIMITS.maxNameChars} value={cue.name} onChange={(e) => onChange({ ...cue, name: e.target.value })} />
        <select value={isObs ? 'obs' : 'window'} title="播放方式" onChange={(e) => onChange(changePlayMode(cue, e.target.value as PlayMode))}>
          <option value="window">播放窗口</option>
          <option value="obs">OBS 切场景</option>
        </select>
        {!isObs && (
          <select value={s.type} onChange={(e) => onChange(changeKind(cue, e.target.value as CueKind))}>
            {(['tts', 'audio', 'video'] as const).map((k) => (
              <option key={k} value={k} disabled={k === 'tts' && !props.ttsAvailable && s.type !== 'tts'}>
                {KIND_LABEL[k]}
                {k === 'tts' && !props.ttsAvailable ? '（没有密钥，不可用）' : ''}
              </option>
            ))}
          </select>
        )}
        <span className="mc-spacer" />
        {props.playing ? (
          <button className="primary" onClick={props.onStop}>
            ■ 停止
          </button>
        ) : (
          <button className="primary" disabled={!!blocker} title={blocker ?? '在播放窗口里播放（会进直播）'} onClick={props.onPlay}>
            ▶ 播放
          </button>
        )}
        <button className="icon" disabled={props.index === 0} title="上移" onClick={() => props.onMove(-1)}>
          ↑
        </button>
        <button className="icon" disabled={props.index === props.count - 1} title="下移" onClick={() => props.onMove(1)}>
          ↓
        </button>
        <button className="danger" onClick={props.onRemove}>
          删除
        </button>
      </div>

      <div className="mc-field">
        <label>触发词</label>
        <div>
          <input
            className={badTriggers.length ? 'mc-wide invalid' : 'mc-wide'}
            placeholder="主播说的话里包含其中一个就播，用顿号隔开，比如：备注加急、加急"
            value={triggerText}
            onChange={(e) => {
              setTriggerText(e.target.value)
              onChange({ ...cue, triggers: parseTriggers(e.target.value) })
            }}
          />
        </div>
      </div>

      {isObs ? (
        <ObsCueFields cue={cue} onChange={onChange} />
      ) : s.type === 'tts' ? (
        <div className="mc-field">
          <label>要说的话</label>
          <div className="mc-inline">
            <input className={s.text.trim() ? 'mc-wide' : 'mc-wide invalid'} maxLength={CUE_LIMITS.maxTtsChars} placeholder="比如：已备注加急" value={s.text} onChange={(e) => onChange({ ...cue, source: { ...s, text: e.target.value } })} />
            <select value={s.voice} onChange={(e) => onChange({ ...cue, source: { ...s, voice: e.target.value as TtsVoiceId } })}>
              {TTS_VOICES.map((v) => (
                <option key={v.id} value={v.id}>
                  {v.label}
                </option>
              ))}
            </select>
            <button disabled={!props.ttsAvailable || props.busy === previewKeyVoice} title="在本窗口试听，不进直播" onClick={() => props.onPreviewVoice(s.voice, s.text.trim() || undefined)}>
              {props.busy === previewKeyVoice ? '合成中…' : '试听'}
            </button>
            {s.file ? <span className="ok nowrap">已合成</span> : <span className="muted nowrap">保存时合成</span>}
          </div>
        </div>
      ) : (
        <>
          <div className="mc-field">
            <label>{s.type === 'audio' ? '音频文件' : '视频文件'}</label>
            <div className="mc-inline">
              <button disabled={props.busy === previewKeyFile} onClick={() => props.onChooseFile(s.type)}>
                选择文件…
              </button>
              {s.file ? <span className="mc-file">{s.originalName || s.file}</span> : <span className="error">还没选文件</span>}
              {s.file && (
                <button title="在本窗口试听，不进直播" onClick={() => props.onPreviewFile(s.file, s.type === 'video')}>
                  试听
                </button>
              )}
            </div>
          </div>
          <div className="mc-field">
            <label>素材里说的话</label>
            <div>
              <input
                className="mc-wide"
                maxLength={CUE_LIMITS.maxEchoChars}
                placeholder="可不填。填了以后，麦克风收到这段话时不会触发任何素材（防回声）"
                value={cue.echoText ?? ''}
                onChange={(e) => {
                  const next: MediaCue = { ...cue, echoText: e.target.value }
                  if (!e.target.value) delete next.echoText
                  onChange(next)
                }}
              />
            </div>
          </div>
        </>
      )}

      <div className="mc-field">
        <label>{isObs ? '冷却' : '冷却、音量'}</label>
        <div className="mc-inline">
          <input type="number" min={CUE_LIMITS.minCooldownSec} max={CUE_LIMITS.maxCooldownSec} value={cue.cooldownSec} style={{ width: 70 }} onChange={(e) => onChange({ ...cue, cooldownSec: Number(e.target.value || 0) })} />
          <span className="muted">秒内不重复触发</span>
          {!isObs && (
            <>
              <span className="mc-spacer-s" />
              <input type="range" min={0} max={100} value={cue.volume} onChange={(e) => onChange({ ...cue, volume: Number(e.target.value) })} />
              <span className="nowrap">音量 {cue.volume}</span>
            </>
          )}
        </div>
      </div>

      <div className="mc-field">
        <label>循环</label>
        <label className="mc-check" title="主播离开时用：播完自动从头再播，直到停止口令、点“停止播放”、一键接管、下播或到循环最长时长">
          <input
            type="checkbox"
            checked={cue.loop === true}
            onChange={(e) => {
              const next: MediaCue = { ...cue, loop: e.target.checked }
              if (!e.target.checked) delete next.loop
              onChange(next)
            }}
          />
          循环播放，直到停止（停止口令、点“停止播放”、一键接管、下播，或到循环最长时长）
        </label>
      </div>

      {shownPreview && (
        <div className="mc-preview">
          {shownPreview.video ? <video src={shownPreview.url} controls autoPlay /> : <audio src={shownPreview.url} controls autoPlay />}
          <button onClick={props.onClosePreview}>关闭试听</button>
        </div>
      )}
      {check.errors.map((m, i) => (
        <p key={`e${i}`} className="error">
          {m}
        </p>
      ))}
      {check.warnings.map((m, i) => (
        <p key={`w${i}`} className="warn">
          {m}
        </p>
      ))}
    </section>
  )
}

/** 停止口令输入框：用顿号隔开；边打字边解析，显示的原文留在本地，免得打到一半的顿号被吃掉 */
function StopWordsInput(props: { words: string[]; onChange(words: string[]): void }) {
  const [text, setText] = useState(formatTriggers(props.words))
  useEffect(() => {
    if (!sameJson(parseTriggers(text), props.words)) setText(formatTriggers(props.words))
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [props.words])
  const bad = props.words.filter((w) => triggerProblem(w))
  return (
    <input
      className={bad.length ? 'mc-wide invalid' : 'mc-wide'}
      placeholder="比如：我回来了、回来了宝宝们（可以不填）"
      value={text}
      onChange={(e) => {
        setText(e.target.value)
        props.onChange(parseTriggers(e.target.value))
      }}
    />
  )
}

const OBS_STATE_LABEL: Record<ObsStatusView['state'], string> = {
  off: '没打开',
  connecting: '正在连接…',
  connected: '已连上',
  reconnecting: '没连上，正在重连',
  authFailed: '没连上'
}

/** OBS 连接：开关、地址（随“保存素材”生效）；密码单独保存（只写不读）；测试连接 */
function ObsSection(props: { api: WzkMediaApi; value: ObsSettings; status: ObsStatusView | undefined; onChange(v: ObsSettings): void; onScenes(scenes: string[]): void }) {
  const { api, value, status } = props
  const [password, setPassword] = useState('')
  const [pwNote, setPwNote] = useState<{ ok: boolean; text: string } | null>(null)
  const [testing, setTesting] = useState(false)
  const [result, setResult] = useState<ObsTestResult | null>(null)
  const urlProblem = obsUrlProblem(value.url)
  const savePassword = async (pw: string): Promise<void> => {
    const r = await api.obsSetPassword(pw)
    setPwNote(r.ok ? { ok: true, text: pw ? '密码已保存（加密存在这台电脑上）' : '密码已清空' } : { ok: false, text: r.message ?? '没保存' })
    if (r.ok) setPassword('')
  }
  const test = async (): Promise<void> => {
    setTesting(true)
    setResult(null)
    try {
      const r = await api.obsTest(value.url)
      setResult(r)
      if (r.scenes) props.onScenes(r.scenes)
    } finally {
      setTesting(false)
    }
  }
  return (
    <section className="section">
      <div className="section-head">
        <div>
          <h2>OBS</h2>
          <p className="hint">
            直播画面是 OBS 出的时候用：素材的“播放方式”选“OBS 切场景”，触发时软件让 OBS 切到素材场景，停下时切回原来的场景。软件只读场景列表、切节目场景、让媒体来源从头播，不改推流设置、不开始或停止推流。这是本机连接，不收费。
          </p>
        </div>
      </div>
      <div className="mc-field">
        <label>连接 OBS</label>
        <label className="mc-check">
          <input type="checkbox" checked={value.enabled} onChange={(e) => props.onChange({ ...value, enabled: e.target.checked })} />
          打开（开关和地址点“保存素材”后生效）
        </label>
      </div>
      <div className="mc-field">
        <label>地址</label>
        <div>
          <input className={urlProblem ? 'mc-wide invalid' : 'mc-wide'} value={value.url} placeholder="ws://127.0.0.1:4455" onChange={(e) => props.onChange({ ...value, url: e.target.value.trim() })} />
          <p className="hint">OBS 和软件在同一台电脑上就用 ws://127.0.0.1:4455（端口在 OBS 的“工具 → WebSocket 服务器设置”里看）。{urlProblem ? <span className="error"> {urlProblem}</span> : null}</p>
        </div>
      </div>
      <div className="mc-field">
        <label>密码</label>
        <div>
          <div className="mc-inline">
            <span className={status?.hasPassword ? 'ok nowrap' : 'muted nowrap'}>{status?.hasPassword ? '已填' : '没填'}</span>
            <input type="password" className="mc-wide" autoComplete="off" value={password} placeholder={status?.hasPassword ? '要换密码就在这里重新填' : 'OBS 里“启用身份验证”时填那里的密码'} onChange={(e) => setPassword(e.target.value)} />
            <button disabled={!password || status?.canStorePassword === false} onClick={() => void savePassword(password)}>
              保存密码
            </button>
            <button disabled={!status?.hasPassword} onClick={() => void savePassword('')}>
              清空
            </button>
          </div>
          <p className="hint">密码用系统的加密存储保存在这台电脑上，保存后谁都看不到原文（包括这里）；不进配置文件、不进日志。{status?.canStorePassword === false ? <span className="warn"> 这台电脑现在不能加密保存密码。</span> : null}</p>
          {pwNote && <p className={pwNote.ok ? 'ok' : 'error'}>{pwNote.text}</p>}
        </div>
      </div>
      <div className="mc-field">
        <label>状态</label>
        <div>
          <div className="mc-inline">
            <span className={status?.state === 'connected' ? 'ok' : status?.enabled ? 'warn' : 'muted'}>
              {status ? OBS_STATE_LABEL[status.state] : '没打开'}
              {status?.state === 'connected' && status.obsVersion ? `（OBS ${status.obsVersion}${status.wsVersion ? `，WebSocket ${status.wsVersion}` : ''}）` : ''}
              {status?.state !== 'connected' && status?.message ? `：${status.message}` : ''}
            </span>
            <button disabled={testing || !!urlProblem} onClick={() => void test()}>
              {testing ? '测试中…' : '测试连接'}
            </button>
          </div>
          {result && (
            <p className={result.ok ? 'ok' : 'error'}>
              {result.message}
              {result.obsVersion ? `；OBS ${result.obsVersion}` : ''}
              {result.wsVersion ? `，WebSocket ${result.wsVersion}` : ''}
              {result.scenes ? `；场景：${result.scenes.join('、') || '（没有）'}` : ''}
              {result.currentScene ? `；现在在“${result.currentScene}”` : ''}
            </p>
          )}
        </div>
      </div>
    </section>
  )
}

/** 播放方式选“OBS 切场景”时的设置 */
function ObsCueFields(props: { cue: MediaCue; onChange(c: MediaCue): void }) {
  const { cue, onChange } = props
  const target = cue.obs ?? { scene: '', durationSec: CUE_LIMITS.defaultObsDurationSec }
  const set = (patch: Partial<typeof target>): void => {
    const next = { ...target, ...patch }
    if (!next.mediaInput) delete next.mediaInput
    onChange({ ...cue, obs: next })
  }
  return (
    <>
      <div className="mc-field">
        <label>切到场景</label>
        <div>
          <input className={target.scene ? 'mc-wide' : 'mc-wide invalid'} list="mc-obs-scenes" maxLength={CUE_LIMITS.maxObsNameChars} placeholder="从列表里选，也可以手填（和 OBS 里的场景名一字不差）" value={target.scene} onChange={(e) => set({ scene: e.target.value })} />
          <p className="hint">列表是连上 OBS（或点“测试连接”）后读到的场景。停下时切回触发前 OBS 正在用的那个场景。</p>
        </div>
      </div>
      <div className="mc-field">
        <label>媒体来源（可选）</label>
        <div>
          <input className="mc-wide" maxLength={CUE_LIMITS.maxObsNameChars} placeholder="这个场景里放视频的“媒体源”的名字，比如：离开视频" value={target.mediaInput ?? ''} onChange={(e) => set({ mediaInput: e.target.value.trim() })} />
          <p className="hint">
            填了：切过去时让它从头播{cue.loop ? '' : '，它播完就切回'}。{cue.loop ? '勾了“循环播放”：请在 OBS 里给这个媒体源勾上“循环”，画面才会一直循环。' : ''}
          </p>
        </div>
      </div>
      {!cue.loop && !target.mediaInput && (
        <div className="mc-field">
          <label>多久切回</label>
          <div className="mc-inline">
            <input type="number" min={CUE_LIMITS.minObsDurationSec} max={CUE_LIMITS.maxObsDurationSec} value={target.durationSec} style={{ width: 80 }} onChange={(e) => set({ durationSec: Number(e.target.value || 0) })} />
            <span className="muted">秒（没填媒体来源、又没勾循环时用，默认 30 秒）</span>
          </div>
        </div>
      )}
      <div className="mc-field">
        <label>素材里说的话</label>
        <div>
          <input
            className="mc-wide"
            maxLength={CUE_LIMITS.maxEchoChars}
            placeholder="可不填。素材视频里有人说话时填上，麦克风收到这段话不会触发任何素材（防回声）"
            value={cue.echoText ?? ''}
            onChange={(e) => {
              const next: MediaCue = { ...cue, echoText: e.target.value }
              if (!e.target.value) delete next.echoText
              onChange(next)
            }}
          />
        </div>
      </div>
    </>
  )
}
