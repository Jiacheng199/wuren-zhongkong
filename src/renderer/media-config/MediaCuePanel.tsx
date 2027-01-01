/**
 * “播素材”这一页。从上到下：素材列表、（按商品找素材）、触发和停止、提词屏倒计时、声音和画面。
 * 素材配置单独存成一份，自己读写；挂在开播配置里时传 onHandle，由顶上唯一的“保存”来存，
 * 单独的素材窗口（main.tsx）不传，用页面自己的保存按钮。依赖 window.wzkMedia。
 */
import { useEffect, useState, type ReactNode } from 'react'
import type { WzkMediaApi } from '../../main/media/preloadApi'
import { checkSettings } from '../../main/media/settings'
import { CUE_LIMITS, type MediaCue, type MediaStatus } from '../../main/media/types'
import { Section } from '../config/fields'
import { CountdownSection } from './CountdownSection'
import { CueRow, type CuePreview } from './CueRow'
import { changePlayMode, cueIssues, exampleCue, mediaApi, newCue, plainText } from './logic'
import { NowPlaying } from './MediaQuickBar'
import { OutputSection } from './OutputSection'
import { TriggerSection } from './TriggerSection'
import { useMediaSettings, type MediaPanelHandle } from './useMediaSettings'
import './media-config.css'

export type { MediaPanelHandle } from './useMediaSettings'

export interface MediaCuePanelProps {
  /** 显示“正在播放”那一行。同一页上已经有快捷播放条时传 false，免得显示两遍 */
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
  /** 放在素材列表下面的一块（按当前讲解的商品找素材）。没传就什么都不显示 */
  extra?: ReactNode
}

/** 没有 window.wzkMedia（预加载脚本没暴露）时不报错，只显示一句说明 */
export function MediaCuePanel(props: MediaCuePanelProps) {
  const api = mediaApi()
  if (!api) return <p className="muted">播素材的接口没接上，暂时不能配置素材。请重开软件再试。</p>
  return <MediaCuePanelInner {...props} api={api} />
}

function MediaCuePanelInner(props: MediaCuePanelProps & { api: WzkMediaApi }) {
  const { api } = props
  const managed = !!props.onHandle
  const [status, setStatus] = useState<MediaStatus | null>(null)
  const [openIds, setOpenIds] = useState<ReadonlySet<string>>(new Set())
  const [preview, setPreview] = useState<CuePreview | null>(null)
  const [busyCue, setBusyCue] = useState<string | null>(null)
  const [removed, setRemoved] = useState<{ cue: MediaCue; index: number } | null>(null)
  /** “测试连接”读到的场景（还没保存、没连上时也能选） */
  const [testScenes, setTestScenes] = useState<string[]>([])
  const openCues = (ids: string[]): void => setOpenIds((prev) => new Set([...prev, ...ids]))
  const { saved, draft, dirty, saving, notes, setNotes, patch, updateCue, save, discard } = useMediaSettings(api, {
    ...(props.onDirtyChange ? { onDirtyChange: props.onDirtyChange } : {}),
    ...(props.onHandle ? { onHandle: props.onHandle } : {}),
    onInvalid: openCues
  })
  useEffect(() => api.onStatus(setStatus), [api])
  // 保存、放弃以后就没法再撤销删除了（文件可能已经清掉）
  useEffect(() => setRemoved(null), [saved])
  useEffect(() => {
    if (!dirty) setRemoved(null)
  }, [dirty])
  const missingFiles = useMissingFiles(api, draft?.cues)

  if (!draft) return <p className="muted">正在读取素材…</p>

  const issues = checkSettings(draft)
  const tts = status?.tts ?? { available: true }
  const needsTts = draft.cues.some((c) => c.playMode !== 'obs' && c.source.type === 'tts' && !c.source.file)

  const add = (cue: MediaCue): void => {
    // 加在最后（触发词重复时靠前的先播，不能插队），点开并滚到看得见的地方
    patch({ cues: [...draft.cues, cue] })
    openCues([cue.id])
    setTimeout(() => document.querySelector(`[data-cue="${cue.id}"]`)?.scrollIntoView?.({ block: 'nearest' }), 0)
  }
  const remove = (index: number): void => {
    setRemoved({ cue: draft.cues[index]!, index })
    patch({ cues: draft.cues.filter((_, i) => i !== index) })
  }
  const undoRemove = (): void => {
    if (!removed) return
    const cues = [...draft.cues]
    cues.splice(removed.index, 0, removed.cue)
    patch({ cues })
    setRemoved(null)
  }
  const move = (i: number, d: -1 | 1): void => {
    const cues = [...draft.cues]
    if (!cues[i + d]) return
    ;[cues[i], cues[i + d]] = [cues[i + d]!, cues[i]!]
    patch({ cues })
  }
  /** 做一件跟某条素材有关的事，出错就写在那条下面 */
  const forCue = async (cueId: string, run: () => Promise<string | undefined>): Promise<void> => {
    setNotes((n) => n.filter((x) => x.cueId !== cueId))
    let error: string | undefined
    try {
      error = await run()
    } catch (e) {
      error = e instanceof Error ? e.message : String(e)
    }
    if (error) setNotes((n) => [...n, { kind: 'error', text: plainText(error), cueId }])
  }
  const play = (id: string): Promise<void> =>
    forCue(id, async () => {
      const r = await api.play(id)
      return r.ok ? undefined : `播放失败：${r.message ?? '未知原因'}`
    })
  const showPreview = (cueId: string, video: boolean, run: () => Promise<{ ok: boolean; url?: string; message?: string }>): Promise<void> =>
    forCue(cueId, async () => {
      setBusyCue(cueId)
      try {
        const r = await run()
        if (!r.ok || !r.url) return `试听失败：${r.message ?? '未知原因'}`
        setPreview({ cueId, url: r.url, video })
        return undefined
      } finally {
        setBusyCue(null)
      }
    })
  const chooseFile = (cueId: string, kind: 'audio' | 'video'): Promise<void> =>
    forCue(cueId, async () => {
      setBusyCue(cueId)
      try {
        const r = await api.chooseFile(kind)
        if (!r.ok || !r.file || !r.kind) return r.message
        const { file, kind: type, originalName = '' } = r
        updateCue(cueId, (c) => ({ ...c, name: c.name || originalName.replace(/\.[^.]+$/, '').slice(0, CUE_LIMITS.maxNameChars), source: { type, file, originalName: originalName || file } }))
        return undefined
      } finally {
        setBusyCue(null)
      }
    })

  return (
    <div className="media-panel">
      {!managed && (
        <div className="mc-savebar">
          <span className={saving || !dirty ? 'muted' : 'warn'}>{saving ? '正在保存，要合成文字时会久一点…' : dirty ? '有没保存的修改' : '已是最新'}</span>
          <button disabled={!dirty || saving} onClick={discard}>
            放弃修改
          </button>
          <button className="primary" disabled={!dirty || saving} onClick={() => void save()}>
            {saving ? '保存中…' : '保存素材'}
          </button>
        </div>
      )}
      {notes
        .filter((n) => !n.cueId)
        .map((n, i) => (
          <p key={i} className={`mc-note ${n.kind}`}>
            {n.text}
          </p>
        ))}

      <Section
        title="素材"
        hint={draft.obs.enabled ? '新增素材默认用 OBS。要播本地音频、合成语音或视频，在这条素材的“播放方式”里选“播放窗口”。' : '主播说到触发词，就自动播准备好的声音或短视频。'}
        actions={
          <button
            className="primary"
            disabled={draft.cues.length >= CUE_LIMITS.maxCues}
            title={draft.cues.length >= CUE_LIMITS.maxCues ? `最多 ${CUE_LIMITS.maxCues} 条` : undefined}
            onClick={() => add(changePlayMode(newCue(tts.available ? 'tts' : 'audio'), draft.obs.enabled ? 'obs' : 'window'))}
          >
            + 添加素材
          </button>
        }
      >
        {props.showNowPlaying !== false && <NowPlaying status={status} />}
        {dirty && !saving && <p className="warn">素材有没保存的修改，{managed ? '点顶上的“保存”' : '点“保存素材”'}后才生效，现在播的还是原来的。</p>}
        {!tts.available && needsTts && <p className="warn">文字合成现在用不了：{plainText(tts.reason ?? '原因不明')}。音频和视频照常能播。</p>}
        {removed && (
          <p className="muted">
            已删掉“{removed.cue.name || '没起名字'}”，保存后才真正删除。
            <button className="mc-inline-button" onClick={undoRemove}>
              撤销
            </button>
          </p>
        )}
        {draft.cues.length === 0 ? (
          <div className="mc-empty">
            <p>
              还没有素材。举个例子：主播说“帮她<b>备注加急</b>”，软件就播一句“已备注加急”。
            </p>
            <button onClick={() => add(exampleCue())}>用这个例子</button>
          </div>
        ) : (
          <ul className="mc-cues">
            {draft.cues.map((cue, i) => {
              const fileProblem = cue.playMode !== 'obs' && cue.source.file ? missingFiles[cue.source.file] : undefined
              return (
                <CueRow
                  key={cue.id}
                  cue={cue}
                  open={openIds.has(cue.id)}
                  first={i === 0}
                  last={i === draft.cues.length - 1}
                  saved={saved}
                  issues={cueIssues(cue, issues)}
                  {...(fileProblem ? { fileProblem } : {})}
                  obsEnabled={draft.obs.enabled}
                  {...(draft.countdown ? { countdown: draft.countdown } : {})}
                  ttsAvailable={tts.available}
                  canResynthesize={!dirty && !saving}
                  playing={status?.playing?.cueId === cue.id}
                  busy={busyCue === cue.id}
                  preview={preview?.cueId === cue.id ? preview : null}
                  notes={notes.filter((n) => n.cueId === cue.id)}
                  onToggle={() =>
                    setOpenIds((prev) => {
                      const next = new Set(prev)
                      if (!next.delete(cue.id)) next.add(cue.id)
                      return next
                    })
                  }
                  onChange={(change) => updateCue(cue.id, change)}
                  onRemove={() => remove(i)}
                  onMove={(d) => move(i, d)}
                  onChooseFile={(kind) => void chooseFile(cue.id, kind)}
                  onPlay={() => void play(cue.id)}
                  onStop={() => void api.stop()}
                  onPreviewVoice={(voice, text) => void showPreview(cue.id, false, () => api.previewVoice(voice, text))}
                  onPreviewFile={(file, video) => void showPreview(cue.id, video, () => api.previewFile(file))}
                  onClosePreview={() => setPreview(null)}
                  onResynthesize={() => void save(true)}
                />
              )
            })}
          </ul>
        )}
      </Section>

      {props.extra}

      <TriggerSection draft={draft} onPatch={patch} />
      <CountdownSection draft={draft} onPatch={patch} />
      <OutputSection api={api} draft={draft} status={status} onPatch={patch} onScenes={setTestScenes} />
      <datalist id="mc-obs-scenes">
        {[...new Set([...(status?.obs?.scenes ?? []), ...testScenes])].map((n) => (
          <option key={n} value={n} />
        ))}
      </datalist>
    </div>
  )
}

/** 哪些素材文件在这台电脑上找不到了（被删、换了电脑）。只问主进程文件在不在，不播放 */
function useMissingFiles(api: WzkMediaApi, cues: readonly MediaCue[] | undefined): Record<string, string> {
  const [missing, setMissing] = useState<Record<string, string>>({})
  const key = [...new Set((cues ?? []).flatMap((c) => (c.playMode !== 'obs' && c.source.file ? [c.source.file] : [])))].sort().join('/')
  useEffect(() => {
    let live = true
    const files = key ? key.split('/') : []
    void Promise.all(
      files.map(async (f) => {
        const r = await api.previewFile(f).catch(() => null)
        // 问不到（接口出错）不当作文件没了
        return r && !r.ok ? ([f, r.message ?? '文件找不到了'] as const) : null
      })
    ).then((found) => {
      if (live) setMissing(Object.fromEntries(found.filter((x) => x !== null)))
    })
    return () => {
      live = false
    }
  }, [api, key])
  return missing
}
