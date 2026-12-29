/**
 * 开播配置（F0）：左边菜单八页，右上角一个“保存”，同时管本场配置和素材（CLAUDE.md 第 29 条）。
 * 密钥、这台电脑的开关是各自那一块自己存的，不归这个“保存”管。
 */
import { useCallback, useEffect, useRef, useState } from 'react'
import { CONFIG_SECTIONS, type ConfigSection } from '@shared/ipc'
import type { SessionConfig } from '@shared/types'
import { checkProductList } from '../../main/config/products'
import { ANSWER_MAX_CHARS } from '../../main/config/sanitize'
import { MediaCuePanel, type MediaPanelHandle } from '../media-config/MediaCuePanel'
import { ProductMediaPanel } from '../media-config/ProductMediaPanel'
import { AiPanel } from './AiPanel'
import { CommentsPanel } from './CommentsPanel'
import { ComputerPanel } from './ComputerPanel'
import { ExplainPanel } from './ExplainPanel'
import { SECTION_LABEL, adjustedOnSave, checkAnswer, dirtySections, hasMediaApi, ipcErrorText, ruleProblem, sameValue, sectionNames, unsavedOnClose } from './logic'
import { ProductsPanel } from './ProductsPanel'
import { PrompterPanel } from './PrompterPanel'
import { saveSections, type SideResult } from './save'
import { TimelinePanel } from './TimelinePanel'

function useMediaHandle() {
  const ref = useRef<MediaPanelHandle | null>(null)
  const [dirty, setDirty] = useState(false)
  const onHandle = useCallback((handle: MediaPanelHandle | null) => {
    ref.current = handle
    setDirty(handle?.dirty === true)
  }, [])
  return { ref, dirty, onHandle }
}

export function App() {
  const [saved, setSaved] = useState<SessionConfig | null>(null)
  const [draft, setDraft] = useState<SessionConfig | null>(null)
  const [section, setSection] = useState<ConfigSection>('explain')
  // 首次打开后保持挂载，切页时保留素材、密钥等未保存的输入。
  const [visited, setVisited] = useState<ReadonlySet<ConfigSection>>(new Set())
  const [status, setStatus] = useState<{ text: string; kind: 'ok' | 'warn' | 'error' } | null>(null)
  const [importing, setImporting] = useState(false)
  const [saving, setSaving] = useState(false)
  const content = useRef<HTMLElement>(null)
  /** 告警上点“去设置”过来的次数：每次都把那一格指给运营看 */
  const [aiFocus, setAiFocus] = useState(0)
  const mediaAvailable = hasMediaApi(window)

  // 素材面板的“保存、放弃、有没有改动”。没打开过素材页就是 null：没有草稿，也不挡住保存
  const media = useMediaHandle()
  const productMedia = useMediaHandle()
  const mediaDirty = media.dirty || productMedia.dirty
  // “AI 模型”页的接口和模型由那一页自己的按钮保存，这里只用来标记和提醒
  const [aiDirty, setAiDirty] = useState(false)
  const aiDirtyRef = useRef(false)
  aiDirtyRef.current = aiDirty

  const draftRef = useRef<SessionConfig | null>(null)
  const savedRef = useRef<SessionConfig | null>(null)
  draftRef.current = draft
  savedRef.current = saved
  const configDirty = !!draft && !sameValue(draft, saved)
  const dirtyRef = useRef(false)
  dirtyRef.current = configDirty
  const dirty = configDirty || mediaDirty
  const changed = draft && saved ? dirtySections(draft, saved, mediaDirty) : []
  const changedRef = useRef('')
  changedRef.current = dirty ? sectionNames(changed) || '开播配置' : ''

  const go = useCallback((s: ConfigSection, notify = true): void => {
    if (notify) window.wzk.configSectionChanged(s)
    setSection(s)
    setVisited((v) => (v.has(s) ? v : new Set([...v, s])))
    content.current?.scrollTo(0, 0)
  }, [])
  useEffect(() => {
    const open = (s: ConfigSection | null): void => {
      if (s && CONFIG_SECTIONS.includes(s)) go(s, false)
      void window.wzk.takeConfigFocus?.().then((f) => f === 'intentModel' && setAiFocus((n) => n + 1), () => undefined)
    }
    void window.wzk.takeConfigSection().then(open, () => undefined)
    return window.wzk.onConfigSection(open)
  }, [go])

  /** 关掉前发现有没保存的改动时弹的提醒 */
  const [closeAsk, setCloseAsk] = useState<string | null>(null)
  const unsaved = (): string | null => unsavedOnClose(changedRef.current || null, aiDirtyRef.current)
  /** 开播配置在主窗口里打开（CLAUDE.md 第 31 条）：点右上角“关闭”收起来；有没保存的先问 */
  const requestClose = (): void => {
    const msg = unsaved()
    if (msg) setCloseAsk(msg)
    else void window.wzk.closeWindow('config')
  }
  // 运营直接关主窗口时，主进程来问有没有没保存的，由它弹框
  useEffect(() => window.wzk.onUnsavedAsk?.(() => unsavedOnClose(changedRef.current || null, aiDirtyRef.current)), [])

  useEffect(() => {
    void window.wzk.getConfig().then((c) => {
      setSaved(c)
      setDraft(c)
    })
    return window.wzk.onConfig((c) => {
      setSaved(c)
      // 自己没改动时跟上别处的修改；有未保存的修改时不覆盖
      if (!dirtyRef.current) setDraft(c)
    })
  }, [])

  // 保存期间又改过素材时，上一份草稿的成功消息不能盖住新的未保存提示。
  const visibleStatus = mediaDirty && status?.kind === 'ok' ? null : status

  const productIssues = draft ? checkProductList(draft.products) : []
  const ruleIssues = draft ? draft.timeline.filter((r) => r.enabled && ruleProblem(r, draft)).length : 0
  const answerIssues = draft ? (draft.comments?.answers ?? []).filter((a) => checkAnswer(a, draft.products, ANSWER_MAX_CHARS).errors.length).length : 0

  const saveConfig = async (snapshot: SessionConfig): Promise<SideResult> => {
    if (checkProductList(snapshot.products).length) return { ok: false, section: 'products', message: '商品表还有错，标红的格子改好才能保存' }
    try {
      await window.wzk.setConfig(snapshot)
      const fresh = await window.wzk.getConfig()
      setSaved(fresh)
      // 保存的这一会儿又改了的，留着不覆盖
      setDraft((d) => (d === snapshot ? fresh : d))
      return { ok: true, ...(adjustedOnSave(snapshot, fresh) ? { note: '有几项超出范围或没填完，已经自动改好' } : {}) }
    } catch (e) {
      return { ok: false, message: ipcErrorText(e) }
    }
  }
  const saveMedia = async (handle: MediaPanelHandle): Promise<SideResult> => {
    const r = await handle.save()
    // ok 也可能带一句提醒：素材存下了，但有文字没合成好
    if (r.ok) return { ok: true, ...(r.message ? { warn: r.message } : {}) }
    return { ok: false, section: 'media', message: (r.message ?? '标红的地方改好才能保存').replace(/^(?:货号)?素材没保存(?:成功)?：/, '') }
  }

  const savingRef = useRef(false)
  const save = async (): Promise<void> => {
    if (savingRef.current) return
    const snapshot = draftRef.current
    const handle = media.ref.current
    const productHandle = productMedia.ref.current
    const config = snapshot && !sameValue(snapshot, savedRef.current) ? () => saveConfig(snapshot) : null
    const mediaSide = handle?.dirty ? () => saveMedia(handle) : null
    const productSide = productHandle?.dirty ? () => saveMedia(productHandle) : null
    if (!config && !mediaSide && !productSide) return
    savingRef.current = true
    setSaving(true)
    setStatus(null)
    try {
      const outcome = await saveSections({ config, media: mediaSide, product: productSide }, () => new Date().toLocaleTimeString('zh-CN', { hour12: false }))
      if (!outcome) return
      setStatus({ kind: outcome.kind, text: outcome.text })
      if (outcome.goto) go(outcome.goto)
    } finally {
      savingRef.current = false
      setSaving(false)
    }
  }
  const saveRef = useRef(save)
  saveRef.current = save

  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      if ((e.metaKey || e.ctrlKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === 's') {
        e.preventDefault()
        // 先离开输入框，让正在打的字交上来，再存
        const el = document.activeElement as HTMLElement | null
        el?.blur()
        setTimeout(() => {
          void saveRef.current()
          el?.focus()
        }, 0)
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [])

  const discard = (): void => {
    if (!saved || !window.confirm(`${changedRef.current}有没保存的修改，放弃后回到上次保存的样子，找不回来。确定放弃？`)) return
    setDraft(saved)
    media.ref.current?.discard()
    productMedia.ref.current?.discard()
    setStatus(null)
  }

  const importProducts = async (): Promise<void> => {
    setImporting(true)
    try {
      const result = await window.wzk.importProducts()
      if (result) {
        setSaved(result)
        setDraft((d) => (d ? { ...d, products: result.products } : result))
        setStatus({ kind: 'ok', text: `已导入并保存 ${result.products.length} 个商品` })
      }
    } catch (e) {
      setStatus({ kind: 'error', text: `没有导入：${ipcErrorText(e)}` })
    } finally {
      setImporting(false)
    }
  }

  if (!draft) return <p style={{ padding: 16 }}>正在读取配置…</p>
  const patch = (p: Partial<SessionConfig>): void => {
    setDraft((d) => (d ? { ...d, ...p } : d))
    setStatus(null)
  }

  const counts: Partial<Record<ConfigSection, number>> = { ...(draft.products.length ? { products: draft.products.length } : {}), comments: draft.comments?.answers.length ?? 0, script: draft.timeline.length }
  const problems: Partial<Record<ConfigSection, number>> = { products: productIssues.length, comments: answerIssues, script: ruleIssues }

  const applyKnowledgeImport = (next: SessionConfig, message: string): void => {
    setDraft(next)
    setStatus({ kind: 'ok', text: message })
  }

  const page = (s: ConfigSection) => {
    switch (s) {
      case 'products':
        return (
          <ProductsPanel
            config={draft}
            importing={importing}
            onImport={() => void importProducts()}
            onChange={(products) => patch({ products })}
            onKnowledgeImport={applyKnowledgeImport}
          />
        )
      case 'explain':
        return <ExplainPanel config={draft} onPatch={patch} onGo={go} />
      case 'comments':
        return (
          <CommentsPanel
            config={draft}
            onAnswers={(answers) => patch({ comments: { ...(draft.comments ?? {}), answers } })}
            onKnowledge={(text) => patch({ comments: { ...(draft.comments ?? {}), answers: draft.comments?.answers ?? [], knowledge: { text } } })}
            onReply={(commentReply) => patch({ commentReply })}
            onLimits={(limits) => patch({ limits })}
            onKnowledgeImport={applyKnowledgeImport}
            onGo={go}
          />
        )
      case 'media':
        return mediaAvailable ? (
          <MediaCuePanel onHandle={media.onHandle} extra={<ProductMediaPanel onHandle={productMedia.onHandle} />} />
        ) : (
          <p className="empty">这个环境里不能播素材，请在软件里打开开播配置。</p>
        )
      case 'prompter':
        return <PrompterPanel config={draft} onPatch={patch} onGo={go} />
      case 'script':
        return <TimelinePanel config={draft} onChange={(timeline) => patch({ timeline })} onPatch={patch} onGo={go} />
      case 'ai':
        return <AiPanel config={draft} active={section === 'ai'} focus={aiFocus} onDirtyChange={setAiDirty} onIntent={(voiceIntentModel) => patch({ voiceIntentModel })} />
      case 'computer':
        return <ComputerPanel />
    }
  }

  return (
    <div className="app">
      {closeAsk && (
        <div className="modal-mask">
          <div className="modal" role="alertdialog" aria-label="有没保存的修改">
            <h2>还有没保存的修改</h2>
            <p>{closeAsk}</p>
            <div className="row-actions">
              <button className="primary" autoFocus onClick={() => setCloseAsk(null)}>
                回去保存
              </button>
              <button
                className="danger"
                onClick={() => void window.wzk.closeWindow('config')}
              >
                不保存，直接关闭
              </button>
            </div>
          </div>
        </div>
      )}
      <header className="topbar">
        <h1>{section === 'products' ? '商品管理' : section === 'media' ? '素材管理' : '开播配置'}</h1>
        <div className="save-state" role="status">
          {saving ? (
            <span className="muted">正在保存…</span>
          ) : visibleStatus ? (
            <span className={visibleStatus.kind}>{visibleStatus.text}</span>
          ) : dirty ? (
            <span className="warn">有没保存的修改</span>
          ) : aiDirty ? (
            <span className="warn">“AI 模型”页的接口和模型还没保存</span>
          ) : (
            <span className="muted">都已保存</span>
          )}
        </div>
        <div className="save">
          <button disabled={!dirty || saving} onClick={discard}>
            放弃修改
          </button>
          {/* 不用 disabled：正在打的字要离开输入框才算改动，点“保存”正好是离开的那一下，按钮灰着就点空了 */}
          <button className={dirty && !saving ? 'primary' : 'primary is-idle'} aria-disabled={!dirty || saving} onClick={() => void saveRef.current()} title="保存（Ctrl + S）">
            保存
          </button>
          <button className="panel-close" onClick={requestClose} title="关闭配置，回到直播控制">
            关闭
          </button>
        </div>
      </header>
      <div className="shell">
        <nav className="side" aria-label="开播配置的几页">
          {CONFIG_SECTIONS.map((s) => (
            <button key={s} data-tab={s} className={section === s ? 'on' : undefined} aria-current={section === s ? 'page' : undefined} onClick={() => go(s)}>
              <span className="side-name">{SECTION_LABEL[s]}</span>
              {(changed.includes(s) || (s === 'ai' && aiDirty)) && (
                <span className="dot" title="这一页有没保存的修改" role="img" aria-label="有没保存的修改">
                  ●
                </span>
              )}
              {counts[s] !== undefined && <span className="count">{counts[s]}</span>}
              {!!problems[s] && (
                <span className="badge" title={`有 ${problems[s]} 处要改`}>
                  {problems[s]}
                </span>
              )}
            </button>
          ))}
        </nav>
        <main className="content" ref={content}>
          {CONFIG_SECTIONS.map((s) => {
            const on = s === section
            if (!on && !visited.has(s)) return null
            return (
              <div key={s} data-page={s} hidden={!on}>
                {page(s)}
              </div>
            )
          })}
        </main>
      </div>
    </div>
  )
}
