/** 反馈窗口（CLAUDE.md 第 27 条）：上报 bug、提需求，看以前提交的送到没有 */
import { useCallback, useEffect, useRef, useState } from 'react'
import { PREVIEW_MAX_AGE_MS } from '@shared/feedback'
import type {
  AcceptanceState,
  AcceptanceSubmitResult,
  FeedbackImage,
  FeedbackKind,
  FeedbackPreview,
  FeedbackRecord,
  FeedbackSectionId,
  FeedbackSettingsStatus,
  WzkFeedbackApi
} from '@shared/feedback'
import type { PageProbeExportResult } from '@shared/types'
import { AcceptanceTab } from './AcceptanceTab'
import { pendingBadgeCount } from './acceptanceView'
import { destinationText, errorText, formatProbeExportStatus, happenedAtOf, statusText, timeText, toInputTime, type When } from './view'

const MAX_IMAGES = 4

/** onClose：反馈在主窗口里打开（CLAUDE.md 第 31 条），点“关闭”收起来 */
export function FeedbackApp({ api, openConfig, onClose }: { api: WzkFeedbackApi; openConfig: () => void; onClose?: () => void }) {
  const [tab, setTab] = useState<'new' | 'list' | 'acceptance'>('new')
  const [records, setRecords] = useState<FeedbackRecord[]>([])
  const [justSent, setJustSent] = useState<string | null>(null)
  const [acceptance, setAcceptance] = useState<AcceptanceState | null>(null)
  const [highlightFeedbackId, setHighlightFeedbackId] = useState<string | null>(null)

  useEffect(() => {
    void api.list().then(setRecords, () => undefined)
    return api.onChange(setRecords)
  }, [api])

  useEffect(() => {
    if (typeof api.getAcceptance === 'function') {
      void api.getAcceptance().then(setAcceptance, () => undefined)
    }
    if (typeof api.onAcceptanceChange === 'function') {
      return api.onAcceptanceChange(setAcceptance)
    }
    return undefined
  }, [api])

  const handleAcceptanceSubmitted = useCallback((result: AcceptanceSubmitResult) => {
    const fb = result.feedbackRecord
    if (fb) {
      setRecords((list) => (list.some((x) => x.id === fb.id) ? list : [fb, ...list]))
    }
    const sub = result.submission
    if (sub) {
      setAcceptance((prev) => {
        if (!prev) return prev
        const rest = prev.submissions.filter((x) => x.submissionId !== sub.submissionId)
        return { ...prev, submissions: [sub, ...rest] }
      })
    }
  }, [])

  const openLinkedFeedback = useCallback((feedbackId: string) => {
    setHighlightFeedbackId(feedbackId)
    setTab('list')
  }, [])

  const sent = records.find((r) => r.id === justSent)
  const acceptanceBadge = pendingBadgeCount(acceptance)
  return (
    <div className="fb">
      <header className="fb-top">
        <h1>反馈</h1>
        <button className={tab === 'new' ? 'fb-tab on' : 'fb-tab'} onClick={() => setTab('new')}>
          提交反馈
        </button>
        <button className={tab === 'list' ? 'fb-tab on' : 'fb-tab'} onClick={() => { setHighlightFeedbackId(null); setTab('list') }}>
          以前提交的{records.length > 0 ? `（${records.length}）` : ''}
        </button>
        <button className={tab === 'acceptance' ? 'fb-tab on' : 'fb-tab'} onClick={() => setTab('acceptance')}>
          测试验收{acceptanceBadge > 0 ? `（${acceptanceBadge}）` : ''}
        </button>
        {onClose && (
          <button className="fb-close" onClick={onClose} title="收起，回到百应页面">
            关闭
          </button>
        )}
      </header>
      {/* 切到“以前提交的”或“测试验收”再回来，写了一半的不能丢，所以只是藏起来 */}
      <div hidden={tab !== 'new'}>
        {sent && (
          <div className="fb-done" role="status">
            <p>收到了，编号 {sent.id}</p>
            <Delivery api={api} record={sent} />
          </div>
        )}
        <Form api={api} active={tab === 'new'} openConfig={openConfig} onSubmitted={(r) => {
            setRecords((list) => (list.some((x) => x.id === r.id) ? list : [r, ...list]))
            setJustSent(r.id)
            window.scrollTo(0, 0)
          }}
        />
        <PageProbeCard />
      </div>
      {tab === 'list' && <History api={api} records={records} highlightId={highlightFeedbackId} />}
      {tab === 'acceptance' && (
        <AcceptanceTab
          api={api}
          state={acceptance}
          openConfig={openConfig}
          onOpenFeedback={openLinkedFeedback}
          onSubmitted={handleAcceptanceSubmitted}
        />
      )}
    </div>
  )
}

function Form({ api, active, openConfig, onSubmitted }: { api: WzkFeedbackApi; active: boolean; openConfig: () => void; onSubmitted: (r: FeedbackRecord) => void }) {
  const [settings, setSettings] = useState<FeedbackSettingsStatus | null>(null)
  useEffect(() => {
    const readSettings = (): void => void api.getSettings().then(setSettings, () => undefined)
    readSettings()
    window.addEventListener('focus', readSettings)
    return () => window.removeEventListener('focus', readSettings)
  }, [api])
  const [kind, setKind] = useState<FeedbackKind>('bug')
  const [description, setDescription] = useState('')
  const [when, setWhen] = useState<When>('now')
  const [custom, setCustom] = useState('')
  const [doing, setDoing] = useState('')
  const [images, setImages] = useState<FeedbackImage[]>([])
  const [preview, setPreview] = useState<FeedbackPreview | null>(null)
  const [review, setReview] = useState(false)
  const [draft, setDraft] = useState(0)
  const [readFailed, setReadFailed] = useState(false)
  const reviewing = useRef<HTMLElement>(null)
  const sending = useRef(false)
  const [on, setOn] = useState<Partial<Record<FeedbackSectionId, boolean>>>({})
  const [open, setOpen] = useState<FeedbackSectionId | null>(null)
  const [reading, setReading] = useState(false)
  const [busy, setBusy] = useState(false)
  const [adding, setAdding] = useState(false)
  const [note, setNote] = useState('')
  const seq = useRef(0)

  const read = useCallback(async (forReview = false) => {
    if (sending.current) return
    const mine = ++seq.current
    setReview(false)
    setReadFailed(false)
    const now = Date.now()
    const at = happenedAtOf(when, custom, now)
    if (when === 'custom' && (at === undefined || at > now)) {
      setPreview(null)
      setReading(false)
      return
    }
    setReading(true)
    try {
      const p = await api.preview(at)
      if (mine !== seq.current) return
      setPreview(p)
      setReview(forReview)
    } catch {
      if (mine !== seq.current) return
      setPreview(null)
      setReadFailed(true)
    } finally {
      if (mine === seq.current) setReading(false)
    }
  }, [api, when, custom])
  useEffect(() => {
    setReview(false)
    setPreview(null)
    setReadFailed(false)
    if (!active || kind !== 'bug') return
    setReading(true)
    const timer = setTimeout(() => void read(), when === 'custom' ? 400 : 0)
    const refresh = () => {
      if (document.hidden) return
      clearTimeout(timer)
      void read()
    }
    window.addEventListener('focus', refresh)
    document.addEventListener('visibilitychange', refresh)
    return () => {
      ++seq.current
      clearTimeout(timer)
      window.removeEventListener('focus', refresh)
      document.removeEventListener('visibilitychange', refresh)
    }
  }, [active, kind, read, when, draft])

  useEffect(() => {
    if (review) reviewing.current?.scrollIntoView?.({ block: 'center' })
  }, [review])

  const isOn = (id: FeedbackSectionId, byDefault: boolean): boolean => on[id] ?? byDefault
  const checked = preview?.sections.filter(s => s.text && isOn(s.id, s.defaultOn)) ?? []
  const add = async (from: () => Promise<{ images: FeedbackImage[]; message?: string }>): Promise<void> => {
    setAdding(true)
    setNote('')
    try {
      const { images: got, message } = await from()
      setSettings(await api.getSettings())
      const all = [...images, ...got]
      for (const extra of all.slice(MAX_IMAGES)) void api.removeImage(extra.id)
      setImages(all.slice(0, MAX_IMAGES))
      setNote(message ?? (all.length > MAX_IMAGES ? `截图最多 ${MAX_IMAGES} 张，多的没收` : ''))
    } catch (e) {
      setNote(errorText(e))
    } finally {
      setAdding(false)
    }
  }

  const submit = async (): Promise<void> => {
    if (sending.current || (kind === 'bug' && reading)) return
    const bug = kind === 'bug'
    if (bug && !readFailed) {
      if (!preview) return
      const age = Date.now() - preview.at
      if (!review || age < 0 || age >= PREVIEW_MAX_AGE_MS) {
        setNote(review ? '上次采集已过期，请核对更新后的内容' : '')
        await read(true)
        return
      }
    }
    sending.current = true
    setBusy(true)
    setNote('')
    try {
      const at = preview?.happenedAt ?? happenedAtOf(when, custom, Date.now())
      const r = await api.submit({
        kind,
        description,
        ...(bug && at !== undefined ? { happenedAt: at } : {}),
        ...(bug ? { doing } : {}),
        imageIds: images.map((i) => i.id),
        sendGroupImages: !!settings?.hasWebhook && images.length > 0,
        ...(bug && preview ? { previewId: preview.id } : {}),
        sections: bug ? checked.map(s => s.id) : []
      })
      if (r.ok && r.record) {
        setDescription('')
        setDoing('')
        setImages([])
        setWhen('now')
        setCustom('')
        setOn({})
        setOpen(null)
        setDraft(n => n + 1)
        onSubmitted(r.record)
      } else setNote(r.message ?? '没提交成，再试一次')
    } catch (e) {
      setNote(`没提交成：${errorText(e)}`)
    } finally {
      sending.current = false
      setReview(false)
      setBusy(false)
    }
  }

  const dest = settings && destinationText(settings)
  return (
    <main inert={busy}>
      <div className="fb-kinds" role="radiogroup" aria-label="反馈类型">
        {(['bug', 'idea'] as const).map((k) => (
          <button key={k} role="radio" aria-checked={kind === k} className={kind === k ? 'on' : ''} onClick={() => setKind(k)}>
            {k === 'bug' ? '上报 bug' : '提需求'}
          </button>
        ))}
      </div>

      <label className="fb-field">
        <span>{kind === 'bug' ? '出了什么问题' : '想要什么'}</span>
        <textarea value={description} maxLength={2000} rows={5} onChange={(e) => setDescription(e.target.value)} placeholder={kind === 'bug' ? '例如：主播说了“3 号链接”，控制台没有出卡片' : '例如：希望讲解卡弹出时有提示音'} />
      </label>

      {kind === 'bug' && (
        <div className="fb-two">
          <label className="fb-field">
            <span>大概什么时候</span>
            <select value={when} onChange={(e) => { setCustom(''); setWhen(e.target.value as When) }}>
              <option value="now">刚刚</option>
              <option value="30">半小时前</option>
              <option value="60">一小时前</option>
              <option value="custom">自己填</option>
            </select>
            {when === 'custom' && <input type="datetime-local" aria-label="发生时间" value={custom} max={toInputTime(Date.now())} onChange={(e) => setCustom(e.target.value)} />}
          </label>
          <label className="fb-field">
            <span>当时在做什么（可以不填）</span>
            <input value={doing} maxLength={300} onChange={(e) => setDoing(e.target.value)} placeholder="例如：刚换到 5 号商品" />
          </label>
        </div>
      )}

      <div className="fb-field">
        <span>截图（可以不加，最多 {MAX_IMAGES} 张）</span>
        <div className="fb-images">
          {images.map((i, n) => (
            <div key={i.id} className="fb-image">
              <img src={i.thumb} alt={`截图 ${n + 1}`} />
              <button
                aria-label={`去掉截图 ${n + 1}`}
                disabled={adding || busy}
                onClick={() => {
                  void api.removeImage(i.id)
                  setImages(images.filter((x) => x.id !== i.id))
                }}
              >
                ×
              </button>
            </div>
          ))}
          <button disabled={adding || busy || images.length >= MAX_IMAGES} onClick={() => void add(() => api.pickImages())}>
            选图片
          </button>
          <button disabled={adding || busy || images.length >= MAX_IMAGES} onClick={() => void add(() => api.pasteImage())}>
            粘贴刚截的图
          </button>
        </div>
        <small>{settings?.hasWebhook && images.length > 0 && `选中的 ${images.length} 张截图会经配对的 Mac 发到无人中控台BUG反馈群。离线时稍后补发。`}截图不会自动打码，请先裁掉敏感信息。</small>
      </div>

      {kind === 'bug' && (
        <section ref={reviewing} className="fb-auto">
          <div className="fb-auto-head">
            <h2>{review ? '核对本次反馈' : '自动带上的内容'}</h2>
            <span>{reading ? '正在读…' : preview ? `采集时间 ${new Date(preview.at).toLocaleString('zh-CN', { hour12: false })}` : ''}</span>
            <button disabled={reading} onClick={() => void read()}>
              重新读取
            </button>
          </div>
          {!reading && !preview && <p role="alert" className="fb-warn">{readFailed ? '未能读取，请重新读取或仅提交填写内容和所选截图。' : '请填写不晚于现在的发生时间，或选择“刚刚”。'}</p>}
          {preview?.happenedAt !== undefined && <p>发生时间为 {new Date(preview.happenedAt).toLocaleString('zh-CN', { hour12: false })}，运行状态以采集时为准。</p>}
          {review && <p className="fb-ok" role="status">已重新采集。{checked.length ? `勾选了${checked.map(s => s.title).join('、')}` : '未勾选自动内容'}，截图 {images.length} 张。请核对后确认提交。</p>}
          <p>打勾的才会带上，点“看内容”能看到原文。里面没有密钥、账号、店铺 ID 和观众评论；观众昵称只可能出现在“口令原话”里。</p>
          {preview?.sections.map((s) => {
            const lines = s.text ? s.text.split('\n').length : 0
            return (
              <div key={s.id} className="fb-section">
                <label>
                  <input type="checkbox" disabled={lines === 0} checked={lines > 0 && isOn(s.id, s.defaultOn)} onChange={(e) => setOn({ ...on, [s.id]: e.target.checked })} />
                  <b>{s.title}</b>
                  <span>{s.note}</span>
                </label>
                {lines > 0 ? (
                  <button className="fb-link" onClick={() => setOpen(open === s.id ? null : s.id)}>
                    {open === s.id ? '收起' : `看内容（${lines} 行）`}
                  </button>
                ) : (
                  <span className="fb-none">没有</span>
                )}
                {open === s.id && <pre>{s.text}</pre>}
              </div>
            )
          })}
        </section>
      )}

      <footer className="fb-submit">
        <div>
          {dest && <span className={`fb-${dest.tone}`}>{dest.text}</span>}
          {dest && (!settings.hasWebhook || !settings.ossReady) && (
            <button className="fb-link" onClick={openConfig}>
              去开播配置里填
            </button>
          )}
          {note && (
            <p className="fb-error" role="alert">
              {note}
            </p>
          )}
        </div>
        <button className="fb-primary" disabled={adding || busy || (kind === 'bug' && (reading || (!preview && !readFailed))) || !description.trim() || (images.length > 0 && !settings)} onClick={e => { if (e.detail < 2) void submit() }}>
          {adding ? '正在读取截图…' : busy ? '正在提交…' : kind === 'idea' ? '提交' : readFailed ? '不带日志提交' : review ? '确认提交' : '核对提交内容'}
        </button>
      </footer>
    </main>
  )
}

function PageProbeCard() {
  const [upload, setUpload] = useState(true)
  const [busy, setBusy] = useState(false)
  const [result, setResult] = useState<PageProbeExportResult | null>(null)
  const exporting = useRef(false)
  const supported = typeof window !== 'undefined' && typeof window.wzk?.exportPageProbe === 'function'

  const runExport = async (): Promise<void> => {
    const exportPageProbe = window.wzk?.exportPageProbe
    if (exporting.current || typeof exportPageProbe !== 'function') return
    exporting.current = true
    setBusy(true)
    setResult(null)
    try {
      const res = await exportPageProbe({ upload, openFolder: true })
      setResult(res)
    } catch (e) {
      setResult({ ok: false, message: errorText(e) || '未能导出百应结构探针' })
    } finally {
      exporting.current = false
      setBusy(false)
    }
  }

  const status = result ? formatProbeExportStatus(result) : null
  return (
    <section className="fb-probe" aria-label="百应页面结构探针（脱敏）">
      <div className="fb-probe-head">
        <h2>百应页面结构探针（脱敏）</h2>
      </div>
      <p className="fb-probe-desc">只读抓取当前百应页按钮与结构骨架，自动剔除账号、网址参数、商品名和评论原文，不点页面、不影响直播。</p>
      <div className="fb-probe-actions">
        <label className="fb-probe-toggle">
          <input
            type="checkbox"
            data-testid="probe-upload-toggle"
            checked={upload}
            disabled={busy || !supported}
            onChange={(e) => setUpload(e.target.checked)}
          />
          <span>同时加密发给已配对的 Mac 管理后台</span>
        </label>
        <button
          type="button"
          data-testid="export-page-probe"
          disabled={busy || !supported}
          onClick={() => void runExport()}
        >
          {busy ? '正在导出…' : '导出页面结构探针'}
        </button>
      </div>
      {!supported && <p className="fb-probe-unsupported">当前版本暂不支持导出百应页面结构探针，请升级后再试。</p>}
      {status && result && (
        <div className={`fb-probe-result fb-probe-result-${status.tone}`} role="status">
          <strong className={`fb-${status.tone}`}>{status.title}</strong>
          <p>{status.detail}</p>
          {result.file && <small className="fb-probe-file">本机保存路径：{result.file}</small>}
        </div>
      )}
    </section>
  )
}

/** 送达状态，加上重新发送、复制、导出 */
function Delivery({ api, record }: { api: WzkFeedbackApi; record: FeedbackRecord }) {
  const [note, setNote] = useState('')
  const s = statusText(record)
  const t = record.tracking
  const run = (work: Promise<string>): void => {
    setNote('')
    work.then(setNote, (e: unknown) => setNote(errorText(e)))
  }
  return (
    <div className="fb-delivery">
      {t ? (
        <section className="fb-tracking" aria-label="处理进度">
          <strong className={['已实现', '已解决'].includes(t.status) ? 'fb-ok' : ['无法实现', '暂缓', '未复现'].includes(t.status) ? 'fb-warn' : ''}>{t.status}</strong>
          {t.releaseVersion && <span>发布版本 {t.releaseVersion}</span>}
          <small>更新于 {timeText(Date.parse(t.updatedAt))}</small>
          {t.progress && <p>{t.progress}</p>}
        </section>
      ) : record.delivery.feishu.status === 'sent' && (
        <small>等待同步处理进度。请连接已配对的 Mac 管理后台。</small>
      )}
      <p className={`fb-${s.tone}`}>{s.title}</p>
      {s.lines.map((l) => (
        <small key={l}>{l}</small>
      ))}
      <div>
        {/* 没送成的原因上面会写，这里只说“还没配置”这类上面看不到的 */}
        {s.canRetry && <button onClick={() => run(api.retry(record.id).then((r) => (r.ok || s.lines.length > 0 ? '' : (r.message ?? ''))))}>重新发送</button>}
        <button onClick={() => run(api.text(record.id).then((t) => navigator.clipboard.writeText(t)).then(() => '已复制'))}>复制文字</button>
        <button onClick={() => run(api.exportTo(record.id).then((r) => r.message ?? ''))}>导出</button>
        {note && <span>{note}</span>}
      </div>
    </div>
  )
}

function History({ api, records, highlightId }: { api: WzkFeedbackApi; records: FeedbackRecord[]; highlightId?: string | null }) {
  const listRef = useRef<HTMLUListElement>(null)
  useEffect(() => {
    if (!highlightId || !listRef.current) return
    const target = [...listRef.current.querySelectorAll<HTMLLIElement>('li')].find((el) => el.dataset.feedbackId === highlightId)
    target?.scrollIntoView?.({ block: 'center' })
  }, [highlightId, records])

  if (records.length === 0) return <p className="fb-empty">还没有提交过反馈</p>
  return (
    <main>
      <p className="fb-hint">存在这台电脑上，保留 90 天。</p>
      <ul ref={listRef} className="fb-list">
        {records.map((r) => (
          <li key={r.id} data-feedback-id={r.id} className={highlightId === r.id ? 'fb-item-highlight' : undefined}>
            <div className="fb-item-head">
              <b>{r.kind === 'bug' ? '上报 bug' : '提需求'}</b>
              <span>{timeText(r.createdAt)}</span>
              <span>编号 {r.id}</span>
            </div>
            <p className="fb-desc">{r.description}</p>
            {(r.doing || r.imageCount > 0 || r.attached.length > 0) && (
              <small>{[r.doing && `当时在做：${r.doing}`, r.imageCount > 0 && `截图 ${r.imageCount} 张`, r.attached.length > 0 && `带了：${r.attached.join('、')}`].filter(Boolean).join('；')}</small>
            )}
            <Delivery api={api} record={r} />
          </li>
        ))}
      </ul>
    </main>
  )
}
