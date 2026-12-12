/** 开播配置（F0）：商品表与排品、号码口令、直播脚本、档位与限制。改完点“保存”才生效。 */
import { useCallback, useEffect, useRef, useState } from 'react'
import type { SessionConfig } from '@shared/types'
import { checkProductList } from '../../main/config/products'
import { checkAnswer, ruleProblem } from './logic'
import { ANSWER_MAX_CHARS } from '../../main/config/sanitize'
import { CommentsPanel } from './CommentsPanel'
import { ProductsPanel } from './ProductsPanel'
import { KeepExplainPanel, LevelsPanel, LimitsPanel, VoicePanel } from './SettingsPanels'
import { TimelinePanel } from './TimelinePanel'

type Tab = 'products' | 'voice' | 'timeline' | 'comments' | 'levels'

const sameConfig = (a: SessionConfig | null, b: SessionConfig | null): boolean => JSON.stringify(a) === JSON.stringify(b)

export function App() {
  const [saved, setSaved] = useState<SessionConfig | null>(null)
  const [draft, setDraft] = useState<SessionConfig | null>(null)
  const [tab, setTab] = useState<Tab>('products')
  const [status, setStatus] = useState<{ text: string; kind: 'ok' | 'error' } | null>(null)
  const [importing, setImporting] = useState(false)
  const dirtyRef = useRef(false)
  const dirty = !!draft && !sameConfig(draft, saved)
  dirtyRef.current = dirty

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
        ;(document.activeElement as HTMLElement | null)?.blur()
        setTimeout(() => void save(), 0)
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [save])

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
    { key: 'levels', label: '档位与限制' }
  ]

  return (
    <div className="app">
      <header className="topbar">
        <h1>开播配置</h1>
        <nav className="tabs">
          {tabs.map((t) => (
            <button key={t.key} className={tab === t.key ? 'tab on' : 'tab'} onClick={() => setTab(t.key)}>
              {t.label}
              {!!t.badge && <span className="badge">{t.badge}</span>}
            </button>
          ))}
        </nav>
        <div className="save">
          {status ? <span className={status.kind === 'ok' ? 'ok' : 'error'}>{status.text}</span> : dirty ? <span className="warn">有未保存的修改</span> : <span className="muted">已是最新</span>}
          <button disabled={!dirty} onClick={() => saved && setDraft(saved)}>
            放弃修改
          </button>
          <button className="primary" disabled={!dirty} onClick={() => void save()} title="Ctrl / ⌘ + S">
            保存
          </button>
        </div>
      </header>
      <main className="content">
        {tab === 'products' && <ProductsPanel config={draft} importing={importing} onImport={() => void importProducts()} onChange={(products) => patch({ products })} />}
        {tab === 'voice' && <VoicePanel voice={draft.voice} onChange={(voice) => patch({ voice })} />}
        {tab === 'timeline' && <TimelinePanel config={draft} onChange={(timeline) => patch({ timeline })} />}
        {tab === 'comments' && (
          <CommentsPanel
            config={draft}
            onAnswers={(answers) => patch({ comments: { ...(draft.comments ?? {}), answers } })}
            onReply={(commentReply) => patch({ commentReply })}
          />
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
