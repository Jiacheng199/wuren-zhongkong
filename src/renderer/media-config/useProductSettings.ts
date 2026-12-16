/**
 * 货号素材设置的草稿、保存、放弃（S 路）。和素材列表的 useMediaSettings 一个用法：
 * 挂在开播配置里时传 onHandle，由顶上唯一的“保存”来存；单独用时面板自己显示保存按钮。
 * 设置单独存一份（media-product.json），不和素材列表抢同一份草稿。
 */
import { useCallback, useEffect, useRef, useState } from 'react'
import type { WzkMediaApi } from '../../main/media/preloadApi'
import type { ProductMediaSettings } from '../../main/media/product/types'
import { sameJson } from './logic'
import type { MediaPanelHandle, SaveOutcome } from './useMediaSettings'

export type ProductNote = { kind: 'ok' | 'error' | 'warn'; text: string }

export interface ProductSettingsHooks {
  onDirtyChange?: (dirty: boolean) => void
  onHandle?: (handle: MediaPanelHandle | null) => void
}

export function useProductSettings(api: WzkMediaApi, hooks: ProductSettingsHooks) {
  const [saved, setSavedState] = useState<ProductMediaSettings | null>(null)
  const [draft, setDraftState] = useState<ProductMediaSettings | null>(null)
  const [saving, setSaving] = useState(false)
  const [notes, setNotes] = useState<ProductNote[]>([])
  const savedRef = useRef<ProductMediaSettings | null>(null)
  const draftRef = useRef<ProductMediaSettings | null>(null)
  const hooksRef = useRef(hooks)
  hooksRef.current = hooks
  const inflight = useRef<Promise<SaveOutcome> | null>(null)

  const setSaved = useCallback((s: ProductMediaSettings) => {
    savedRef.current = s
    setSavedState(s)
  }, [])
  const setDraft = useCallback((s: ProductMediaSettings) => {
    draftRef.current = s
    setDraftState(s)
  }, [])
  const isDirty = useCallback(() => !!draftRef.current && !sameJson(draftRef.current, savedRef.current), [])

  useEffect(() => {
    const accept = (s: ProductMediaSettings): void => {
      const keep = isDirty()
      setSaved(s)
      if (!keep) setDraft(s)
    }
    void api.productGetSettings().then(accept)
    return api.onProductSettings(accept)
  }, [api, isDirty, setDraft, setSaved])

  const patch = useCallback(
    (p: Partial<ProductMediaSettings>) => {
      if (draftRef.current) setDraft({ ...draftRef.current, ...p })
    },
    [setDraft]
  )

  const save = useCallback((): Promise<SaveOutcome> => {
    if (inflight.current) return inflight.current
    const sent = draftRef.current
    if (!sent || !isDirty()) return Promise.resolve({ ok: true })
    const run = async (): Promise<SaveOutcome> => {
      setSaving(true)
      setNotes([])
      try {
        const r = await api.productSaveSettings(sent)
        if (!r.ok) {
          setNotes(r.errors.map((e) => ({ kind: 'error', text: e.message })))
          return { ok: false, message: `货号素材没保存：${r.errors[0]?.message ?? '设置有问题'}${r.errors.length > 1 ? `（另外还有 ${r.errors.length - 1} 处要改）` : ''}` }
        }
        setSaved(r.settings)
        if (draftRef.current === sent) setDraft(r.settings)
        setNotes([{ kind: 'ok', text: `已保存 ${new Date().toLocaleTimeString('zh-CN', { hour12: false })}` }])
        return { ok: true }
      } catch (e) {
        const message = `货号素材没保存成功：${e instanceof Error ? e.message : String(e)}`
        setNotes([{ kind: 'error', text: message }])
        return { ok: false, message }
      } finally {
        inflight.current = null
        setSaving(false)
      }
    }
    inflight.current = run()
    return inflight.current
  }, [api, isDirty, setDraft, setSaved])

  const discard = useCallback(() => {
    if (savedRef.current) setDraft(savedRef.current)
    setNotes([])
  }, [setDraft])

  const dirty = !!draft && !sameJson(draft, saved)
  useEffect(() => {
    hooksRef.current.onDirtyChange?.(dirty)
  }, [dirty])
  useEffect(() => {
    hooksRef.current.onHandle?.({ dirty, saving, save, discard })
  }, [dirty, saving, save, discard])
  useEffect(
    () => () => {
      hooksRef.current.onDirtyChange?.(false)
      hooksRef.current.onHandle?.(null)
    },
    []
  )

  return { saved, draft, dirty, saving, notes, patch, save, discard }
}
