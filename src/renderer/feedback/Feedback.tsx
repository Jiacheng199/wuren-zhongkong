/** 反馈窗口（CLAUDE.md 第 27 条）：上报 bug、提需求，看以前提交的送到没有 */
import { useCallback, useEffect, useRef, useState } from 'react'
import type { FeedbackImage, FeedbackKind, FeedbackPreview, FeedbackRecord, FeedbackSectionId, FeedbackSettingsStatus, WzkFeedbackApi } from '@shared/feedback'
import { destinationText, errorText, happenedAtOf, statusText, timeText, toInputTime, type When } from './view'

const MAX_IMAGES = 4

/** onClose：反馈在主窗口里打开（CLAUDE.md 第 31 条），点“关闭”收起来 */
export function FeedbackApp({ api, openConfig, onClose }: { api: WzkFeedbackApi; openConfig: () => void; onClose?: () => void }) {
  const [tab, setTab] = useState<'new' | 'list'>('new')
  const [records, setRecords] = useState<FeedbackRecord[]>([])
  const [justSent, setJustSent] = useState<string | null>(null)

  useEffect(() => {
    void api.list().then(setRecords, () => undefined)
    return api.onChange(setRecords)
  }, [api])

  const sent = records.find((r) => r.id === justSent)
  return (
    <div className="fb">
      <header className="fb-top">
        <h1>反馈</h1>
        <button className={tab === 'new' ? 'fb-tab on' : 'fb-tab'} onClick={() => setTab('new')}>
          提交反馈
        </button>
        <button className={tab === 'list' ? 'fb-tab on' : 'fb-tab'} onClick={() => setTab('list')}>
          以前提交的{records.length > 0 ? `（${records.length}）` : ''}
        </button>
        {onClose && (
          <button className="fb-close" onClick={onClose} title="收起，回到百应页面">
            关闭
          </button>
        )}
      </header>
      {/* 切到“以前提交的”再回来，写了一半的不能丢，所以只是藏起来 */}
      <div hidden={tab !== 'new'}>
        {sent && (
          <div className="fb-done" role="status">
            <p>收到了，编号 {sent.id}</p>
            <Delivery api={api} record={sent} />
          </div>
        )}
        <Form api={api} openConfig={openConfig} onSubmitted={(r) => {
            setRecords((list) => (list.some((x) => x.id === r.id) ? list : [r, ...list]))
            setJustSent(r.id)
            window.scrollTo(0, 0)
          }}
        />
      </div>
      {tab === 'list' && <History api={api} records={records} />}
    </div>
  )
}

function Form({ api, openConfig, onSubmitted }: { api: WzkFeedbackApi; openConfig: () => void; onSubmitted: (r: FeedbackRecord) => void }) {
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
  const [custom, setCustom] = useState(() => toInputTime(Date.now()))
  const [doing, setDoing] = useState('')
  const [images, setImages] = useState<FeedbackImage[]>([])
  const [preview, setPreview] = useState<FeedbackPreview | null>(null)
  const [loadedAt, setLoadedAt] = useState<number | undefined>(undefined)
  const [on, setOn] = useState<Partial<Record<FeedbackSectionId, boolean>>>({})
  const [open, setOpen] = useState<FeedbackSectionId | null>(null)
  const [reading, setReading] = useState(false)
  const [busy, setBusy] = useState(false)
  const [adding, setAdding] = useState(false)
  const [note, setNote] = useState('')
  const seq = useRef(0)

  const read = useCallback(async () => {
    const mine = ++seq.current
    setReading(true)
    const at = happenedAtOf(when, custom, Date.now())
    try {
      const p = await api.preview(at)
      if (mine !== seq.current) return
      setPreview(p)
      setLoadedAt(at)
    } catch {
      if (mine === seq.current) {
        setPreview(null)
        setNote('自动带上的内容没读出来，可以点“重新读取”，或者直接提交')
      }
    }
    if (mine === seq.current) setReading(false)
  }, [api, when, custom])
  useEffect(() => {
    // 手填时间会连着变几次，停下来再读
    const timer = setTimeout(() => void read(), when === 'custom' ? 400 : 0)
    return () => clearTimeout(timer)
  }, [read, when])

  const isOn = (id: FeedbackSectionId, byDefault: boolean): boolean => on[id] ?? byDefault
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
    setBusy(true)
    setNote('')
    try {
      const bug = kind === 'bug'
      const r = await api.submit({
        kind,
        description,
        ...(bug && loadedAt !== undefined ? { happenedAt: loadedAt } : {}),
        ...(bug ? { doing } : {}),
        imageIds: images.map((i) => i.id),
        sendGroupImages: !!settings?.hasWebhook && images.length > 0,
        ...(bug && preview ? { previewId: preview.id } : {}),
        sections: bug && preview ? preview.sections.filter((s) => isOn(s.id, s.defaultOn)).map((s) => s.id) : []
      })
      if (r.ok && r.record) {
        setDescription('')
        setDoing('')
        setImages([])
        setWhen('now')
        setOn({})
        setOpen(null)
        void read()
        onSubmitted(r.record)
      } else setNote(r.message ?? '没提交成，再试一次')
    } catch (e) {
      setNote(`没提交成：${errorText(e)}`)
    }
    setBusy(false)
  }

  const dest = settings && destinationText(settings)
  return (
    <main>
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
            <select value={when} onChange={(e) => setWhen(e.target.value as When)}>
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
        <section className="fb-auto">
          <div className="fb-auto-head">
            <h2>自动带上的内容</h2>
            <span>{reading ? '正在读…' : preview ? `${timeText(preview.at)} 读的` : '没读出来'}</span>
            <button disabled={reading} onClick={() => void read()}>
              重新读取
            </button>
          </div>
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
        <button className="fb-primary" disabled={adding || busy || (kind === 'bug' && reading) || !description.trim() || (images.length > 0 && !settings)} onClick={() => void submit()}>
          {adding ? '正在读取截图…' : busy ? '正在提交…' : '提交'}
        </button>
      </footer>
    </main>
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

function History({ api, records }: { api: WzkFeedbackApi; records: FeedbackRecord[] }) {
  if (records.length === 0) return <p className="fb-empty">还没有提交过反馈</p>
  return (
    <main>
      <p className="fb-hint">存在这台电脑上，保留 90 天。</p>
      <ul className="fb-list">
        {records.map((r) => (
          <li key={r.id}>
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
