/** 素材配置的草稿、保存、放弃。面板自己的按钮和开播配置顶栏（onHandle）走的是同一份逻辑 */
import { useCallback, useEffect, useRef, useState } from 'react'
import type { WzkMediaApi } from '../../main/media/preloadApi'
import { checkSettings } from '../../main/media/settings'
import type { MediaCue, MediaCueSettings } from '../../main/media/types'
import { plainText, sameJson, saveErrorText } from './logic'

/** cueId 有值的显示在那条素材下面，没有的显示在页面顶上 */
export type Note = { kind: 'ok' | 'error' | 'warn'; text: string; cueId?: string }
export type SaveOutcome = { ok: boolean; message?: string }

export interface MediaPanelHandle {
  dirty: boolean
  saving: boolean
  /**
   * 没有改动时直接返回 ok。失败时 message 给顶栏显示，详细的错误面板自己显示。
   * 保存成功但有文字没合成好时，ok 为 true，message 是提醒。
   */
  save(): Promise<SaveOutcome>
  discard(): void
}

export interface MediaSettingsHooks {
  onDirtyChange?: (dirty: boolean) => void
  onHandle?: (handle: MediaPanelHandle | null) => void
  /** 保存没通过：把有问题的素材点开 */
  onInvalid?: (cueIds: string[]) => void
}

export function useMediaSettings(api: WzkMediaApi, hooks: MediaSettingsHooks) {
  const [saved, setSavedState] = useState<MediaCueSettings | null>(null)
  const [draft, setDraftState] = useState<MediaCueSettings | null>(null)
  const [saving, setSaving] = useState(false)
  const [notes, setNotes] = useState<Note[]>([])
  // 最新的值同步留一份：等文件框、等合成的时候运营可能又改了别的，外面拿着的 save 也可能是早先那一份
  const savedRef = useRef<MediaCueSettings | null>(null)
  const draftRef = useRef<MediaCueSettings | null>(null)
  const hooksRef = useRef(hooks)
  hooksRef.current = hooks
  const inflight = useRef<Promise<SaveOutcome> | null>(null)

  const setSaved = useCallback((s: MediaCueSettings) => {
    savedRef.current = s
    setSavedState(s)
  }, [])
  const setDraft = useCallback((s: MediaCueSettings) => {
    draftRef.current = s
    setDraftState(s)
  }, [])
  const isDirty = useCallback(() => !!draftRef.current && !sameJson(draftRef.current, savedRef.current), [])

  useEffect(() => {
    const accept = (s: MediaCueSettings): void => {
      const keep = isDirty()
      setSaved(s)
      if (!keep) setDraft(s)
    }
    void api.getSettings().then(accept)
    return api.onSettings(accept)
  }, [api, isDirty, setDraft, setSaved])

  const patch = useCallback(
    (p: Partial<MediaCueSettings>) => {
      if (draftRef.current) setDraft({ ...draftRef.current, ...p })
    },
    [setDraft]
  )
  const updateCue = useCallback(
    (id: string, change: (c: MediaCue) => MediaCue) => {
      if (draftRef.current) patch({ cues: draftRef.current.cues.map((c) => (c.id === id ? change(c) : c)) })
    },
    [patch]
  )

  /** force：没有改动也存一次，用来重新合成没合成好的文字 */
  const save = useCallback(
    (force = false): Promise<SaveOutcome> => {
      if (inflight.current) return inflight.current
      const sent = draftRef.current
      if (!sent || (!force && !isDirty())) return Promise.resolve({ ok: true })
      const run = async (): Promise<SaveOutcome> => {
        setSaving(true)
        setNotes([])
        try {
          const r = await api.saveSettings(sent)
          if (!r.ok) {
            setNotes(r.errors.map((e) => ({ kind: 'error', text: plainText(e.message) })))
            hooksRef.current.onInvalid?.([...new Set(r.errors.flatMap((e) => (e.cueId ? [e.cueId] : [])))])
            return { ok: false, message: saveErrorText(r.errors, sent.cues) }
          }
          setSaved(r.settings)
          // 合成的这一两秒里又改了东西：留着新改的，等下一次保存
          if (draftRef.current === sent) setDraft(r.settings)
          // 配置本身的提醒一直显示在素材那一行，这里只说这次保存才知道的（文字没合成成功）
          const known = new Set(checkSettings(r.settings).warnings.map((w) => w.message))
          const fresh = r.warnings.filter((w) => !known.has(w.message)).map((w) => plainText(w.message))
          setNotes([{ kind: 'ok', text: `已保存 ${new Date().toLocaleTimeString('zh-CN', { hour12: false })}` }, ...fresh.map((text) => ({ kind: 'warn' as const, text }))])
          return fresh.length ? { ok: true, message: `素材已保存，但${fresh[0]}${fresh.length > 1 ? `（还有 ${fresh.length - 1} 条）` : ''}` } : { ok: true }
        } catch (e) {
          const message = `素材没保存成功：${e instanceof Error ? e.message : String(e)}`
          setNotes([{ kind: 'error', text: message }])
          return { ok: false, message }
        } finally {
          inflight.current = null
          setSaving(false)
        }
      }
      inflight.current = run()
      return inflight.current
    },
    [api, isDirty, setDraft, setSaved]
  )

  const discard = useCallback(() => {
    if (savedRef.current) setDraft(savedRef.current)
    setNotes([])
  }, [setDraft])

  const dirty = !!draft && !sameJson(draft, saved)
  useEffect(() => {
    hooksRef.current.onDirtyChange?.(dirty)
  }, [dirty])
  // 只在 dirty、saving 变了才回调：外面通常拿它 setState，每次渲染都回调会没完没了
  useEffect(() => {
    hooksRef.current.onHandle?.({ dirty, saving, save: () => save(), discard })
  }, [dirty, saving, save, discard])
  useEffect(
    () => () => {
      hooksRef.current.onDirtyChange?.(false)
      hooksRef.current.onHandle?.(null)
    },
    []
  )

  return { saved, draft, dirty, saving, notes, setNotes, patch, updateCue, save, discard }
}
