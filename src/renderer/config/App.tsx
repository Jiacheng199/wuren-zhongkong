/** 开播配置（F0）：商品表与排品、号码口令、直播脚本、档位与限制。改完点“保存”才生效。 */
import { useCallback, useEffect, useRef, useState } from 'react'
import type { SessionConfig } from '@shared/types'
import { checkProductList } from '../../main/config/products'
import { checkAnswer, hasMediaApi, ruleProblem, unsavedOnClose } from './logic'
import { MediaCuePanel } from '../media-config/MediaCuePanel'
import { BackupPanel } from '../backup-config/BackupPanel'
import { FeedbackSettings } from '../feedback/FeedbackSettings'
import { ANSWER_MAX_CHARS } from '../../main/config/sanitize'
import { AppSettingsPanel } from './AppSettingsPanel'
import { CommentsPanel } from './CommentsPanel'
import { ProductsPanel } from './ProductsPanel'
import { KeepExplainPanel, LevelsPanel, LimitsPanel, VoicePanel } from './SettingsPanels'
import { TimelinePanel } from './TimelinePanel'

type Tab = 'products' | 'voice' | 'timeline' | 'comments' | 'media' | 'levels'

const sameConfig = (a: SessionConfig | null, b: SessionConfig | null): boolean => JSON.stringify(a) === JSON.stringify(b)

export function App() {
  const [saved, setSaved] = useState<SessionConfig | null>(null)
  const [draft, setDraft] = useState<SessionConfig | null>(null)
  const [tab, setTab] = useState<Tab>('products')
  const [status, setStatus] = useState<{ text: string; kind: 'ok' | 'error' } | null>(null)
  const [importing, setImporting] = useState(false)
  // 素材面板第一次打开后就一直挂着（只是隐藏），切到别的标签时没保存的素材改动不会丢
  const [mediaMounted, setMediaMounted] = useState(false)
  const mediaAvailable = hasMediaApi(window)
  useEffect(() => {
    if (tab === 'media') setMediaMounted(true)
  }, [tab])
  const dirtyRef = useRef(false)
  const dirty = !!draft && !sameConfig(draft, saved)
  dirtyRef.current = dirty
  // 素材面板报来的“有没保存的素材改动”。面板卸载时会再报一次 false，所以关窗口前看的是 ref 里最后一次的值
  const [mediaDirty, setMediaDirty] = useState(false)
  const mediaDirtyRef = useRef(false)
  const onMediaDirty = useCallback((d: boolean) => {
    mediaDirtyRef.current = d
    setMediaDirty(d)
  }, [])
  /** 关窗口前发现有没保存的改动时弹的提醒 */
  const [closeAsk, setCloseAsk] = useState<string | null>(null)
  const allowCloseRef = useRef(false)
  useEffect(() => {
    // Electron 里 beforeunload 拦下关闭不会自己弹框，所以拦下后在页面里弹提醒，运营选“不保存，直接关闭”再关
    const onBeforeUnload = (e: BeforeUnloadEvent): void => {
      if (allowCloseRef.current) return
      const msg = unsavedOnClose(dirtyRef.current, mediaDirtyRef.current)
      if (!msg) return
      e.preventDefault()
      e.returnValue = ''
      setTimeout(() => setCloseAsk(msg), 0)
    }
    window.addEventListener('beforeunload', onBeforeUnload)
    return () => window.removeEventListener('beforeunload', onBeforeUnload)
  }, [])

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

  const productIssues = draft ? checkProductList(draft.products) : []
  const ruleIssues = draft ? draft.timeline.filter((r) => r.enabled && ruleProblem(r, draft)).length : 0
  const answerIssues = draft ? (draft.comments?.answers ?? []).filter((a) => checkAnswer(a, draft.products, ANSWER_MAX_CHARS).errors.length).length : 0

  const save = useCallback(async () => {
    if (!draft) return
    if (checkProductList(draft.products).length) {
      setTab('products')
      setStatus({ kind: 'error', text: '商品表还有错，改好才能保存（错的格子标红了，下面有说明）' })
      return
    }
    try {
      await window.wzk.setConfig(draft)
      const fresh = await window.wzk.getConfig()
      setSaved(fresh)
      setDraft(fresh)
      const adjusted = !sameConfig(fresh, draft)
      setStatus({ kind: 'ok', text: `已保存 ${new Date().toLocaleTimeString('zh-CN', { hour12: false })}${adjusted ? '（有几项超出范围，已自动改到范围内）' : ''}` })
    } catch (e) {
      setStatus({ kind: 'error', text: `保存失败：${e instanceof Error ? e.message : String(e)}` })
    }
  }, [draft])

  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      if ((e.metaKey || e.ctrlKey) && e.key === 's') {
        e.preventDefault()
        // 语音播素材页上不响应：免得以为存了素材，其实存的是开播配置
        if (tab === 'media') return
        ;(document.activeElement as HTMLElement | null)?.blur()
        setTimeout(() => void save(), 0)
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [save, tab])

  const importProducts = async (): Promise<void> => {
    setImporting(true)
    try {
      const result = await window.wzk.importProducts()
      if (result) {
        setSaved(result)
        setDraft((d) => (d ? { ...d, products: result.products } : result))
        setStatus({ kind: 'ok', text: `已导入并保存 ${result.products.length} 个商品` })
      }
    } finally {
      setImporting(false)
    }
  }

  if (!draft) return <p style={{ padding: 16 }}>正在读取配置…</p>
  const patch = (p: Partial<SessionConfig>): void => {
    setDraft({ ...draft, ...p })
    setStatus(null)
  }

  const tabs: { key: Tab; label: string; badge?: number }[] = [
    { key: 'products', label: `商品与排品（${draft.products.length}）`, badge: productIssues.length },
    { key: 'voice', label: '号码口令' },
    { key: 'timeline', label: `直播脚本（${draft.timeline.length}）`, badge: ruleIssues },
    { key: 'comments', label: `评论回复（${draft.comments?.answers.length ?? 0}）`, badge: answerIssues },
    { key: 'media', label: mediaDirty ? '语音播素材 ●' : '语音播素材' },
    { key: 'levels', label: '档位与限制' }
  ]

  return (
    <div className="app">
      {closeAsk && (
        <div className="modal-mask">
          <div className="modal" role="alertdialog" aria-label="有没保存的修改">
            <h2>还有没保存的修改</h2>
            <p>{closeAsk}</p>
            <div className="row-actions">
              <button className="primary" onClick={() => setCloseAsk(null)}>
                回去保存
              </button>
              <button
                className="danger"
                onClick={() => {
                  allowCloseRef.current = true
                  window.close()
                }}
              >
                不保存，直接关闭
              </button>
            </div>
          </div>
        </div>
      )}
      <header className="topbar">
        <h1>开播配置</h1>
        <nav className="tabs">
          {tabs.map((t) => (
            <button key={t.key} className={tab === t.key ? 'tab on' : 'tab'} onClick={() => setTab(t.key)}>
              <span title={t.key === 'media' && mediaDirty ? '素材有没保存的修改，到这一页点“保存素材”' : undefined}>{t.label}</span>
              {!!t.badge && <span className="badge">{t.badge}</span>}
            </button>
          ))}
        </nav>
        <div className={tab === 'media' ? 'save muted-save' : 'save'}>
          {tab === 'media' && <span className="muted save-note" title="素材在下面用“保存素材”单独保存，和这里的“保存”互不相干">素材用下面的“保存素材”单独存</span>}
          {status ? <span className={status.kind === 'ok' ? 'ok' : 'error'}>{status.text}</span> : dirty ? <span className="warn">有未保存的修改</span> : <span className="muted">已是最新</span>}
          <button disabled={!dirty} onClick={() => saved && setDraft(saved)}>
            放弃修改
          </button>
          <button className={tab === 'media' ? undefined : 'primary'} disabled={!dirty} onClick={() => void save()} title="保存开播配置（Ctrl + S），不包括语音播素材">
            {tab === 'media' ? '保存开播配置' : '保存'}
          </button>
        </div>
      </header>
      <AppSettingsPanel />
      <BackupPanel />
      <FeedbackSettings />
      <main className="content">
        {tab === 'products' && (
          <ProductsPanel
            config={draft}
            importing={importing}
            onImport={() => void importProducts()}
            onChange={(products) => patch({ products })}
            onKnowledgeImport={(next, message) => {
              setDraft(next)
              setStatus({ kind: 'ok', text: message })
            }}
          />
        )}
        {tab === 'voice' && (
          <VoicePanel
            voice={draft.voice}
            onChange={(voice) => patch({ voice })}
            directExplain={draft.voiceDirectExplain?.enabled === true}
            onDirectExplain={(enabled) => patch({ voiceDirectExplain: { enabled } })}
            intentModel={draft.voiceIntentModel?.enabled === true}
            onIntentModel={(enabled) => patch({ voiceIntentModel: { enabled } })}
            productCount={draft.products.length}
          />
        )}
        {tab === 'timeline' && <TimelinePanel config={draft} onChange={(timeline) => patch({ timeline })} />}
        {tab === 'comments' && (
          <CommentsPanel
            config={draft}
            onAnswers={(answers) => patch({ comments: { ...(draft.comments ?? {}), answers } })}
            onKnowledge={(text) => patch({ comments: { ...(draft.comments ?? {}), answers: draft.comments?.answers ?? [], knowledge: { text } } })}
            onReply={(commentReply) => patch({ commentReply })}
          />
        )}
        {tab === 'media' && !mediaAvailable && <p className="empty">这个环境里没有语音播素材功能（缺少播放模块），请在软件里打开开播配置。</p>}
        {mediaAvailable && mediaMounted && (
          <div style={{ display: tab === 'media' ? undefined : 'none' }}>
            <MediaCuePanel onDirtyChange={onMediaDirty} />
          </div>
        )}
        {tab === 'levels' && (
          <>
            <LevelsPanel levels={draft.levels} onChange={(levels) => patch({ levels })} />
            <KeepExplainPanel value={draft.keepExplain} f2Level={draft.levels.F2} onChange={(keepExplain) => patch({ keepExplain })} />
            <LimitsPanel limits={draft.limits} onChange={(limits) => patch({ limits })} />
          </>
        )}
      </main>
    </div>
  )
}
