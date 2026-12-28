/** 主窗口「反馈 → 测试验收」页签（RD-0061） */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { ACCEPTANCE_NOTE_MAX, ACCEPTANCE_OUTCOME_LABELS } from '@shared/acceptance'
import type {
  AcceptanceOutcome,
  AcceptanceState,
  AcceptanceSubmitInput,
  AcceptanceSubmitResult,
  AcceptanceTestResult
} from '@shared/acceptance'
import { PREVIEW_MAX_AGE_MS } from '@shared/feedback'
import type {
  FeedbackImage,
  FeedbackPreview,
  FeedbackSectionId,
  FeedbackSettingsStatus,
  WzkFeedbackApi
} from '@shared/feedback'
import {
  connectionSummary,
  groupAcceptanceRows,
  isLongCriteria,
  isSameVersion,
  mergeAcceptanceRows,
  outcomeTone,
  pendingCounts,
  rdTypeKind,
  syncStatusInfo,
  type AcceptanceFilter,
  type AcceptanceRow,
  type AcceptanceScope,
  type AcceptanceTypeFilter
} from './acceptanceView'
import { errorText, timeText } from './view'

const MAX_IMAGES = 4

export interface AcceptanceTabProps {
  api: WzkFeedbackApi
  state: AcceptanceState | null
  openConfig: () => void
  onOpenFeedback: (feedbackId: string) => void
  onSubmitted: (result: AcceptanceSubmitResult, rdId: string) => void
}

function formatFeishuTime(raw: string): string {
  const parsed = Date.parse(raw)
  return Number.isFinite(parsed) ? timeText(parsed) : raw
}

export function AcceptanceTab({ api, state, openConfig, onOpenFeedback, onSubmitted }: AcceptanceTabProps) {
  const [filter, setFilter] = useState<AcceptanceFilter>({ scope: 'pending', type: 'all', query: '' })
  const [activeAction, setActiveAction] = useState<{ rdId: string; outcome: AcceptanceOutcome; isStale: boolean } | null>(null)
  const [recentRdIds, setRecentRdIds] = useState<Set<string>>(() => new Set())
  const [banner, setBanner] = useState<{ tone: 'ok' | 'warn'; text: string } | null>(null)
  const [expandedCriteria, setExpandedCriteria] = useState<Record<string, boolean>>({})
  const [staleOpen, setStaleOpen] = useState(false)

  // 正在填的那条留在打开时的那一组：换组会重建卡片，写到一半的就丢了
  const rows = useMemo(
    () =>
      (state ? mergeAcceptanceRows(state) : []).map((row) =>
        row.item.rdId === activeAction?.rdId ? { ...row, isStale: activeAction.isStale } : row
      ),
    [state, activeAction]
  )
  const counts = useMemo(() => pendingCounts(state), [state])
  const groups = useMemo(
    () => (state ? groupAcceptanceRows(rows, filter, state.appVersion, recentRdIds) : []),
    [state, rows, filter, recentRdIds]
  )

  const handleSubmitted = useCallback(
    (result: AcceptanceSubmitResult, rdId: string, outcome: AcceptanceOutcome) => {
      setActiveAction(null)
      setRecentRdIds((prev) => {
        const next = new Set(prev)
        next.add(rdId)
        return next
      })
      const sub = result.submission
      const syncHint = sub ? syncStatusInfo(sub.syncStatus).label : ''
      setBanner({
        tone: sub?.syncStatus === 'synced' ? 'ok' : 'warn',
        text: `已记录 ${rdId}：${ACCEPTANCE_OUTCOME_LABELS[outcome]}${syncHint ? `（${syncHint}）` : ''}`
      })
      onSubmitted(result, rdId)
    },
    [onSubmitted]
  )

  if (!state) {
    return (
      <main className="ac-root">
        <p className="fb-empty">正在读取测试验收清单…</p>
      </main>
    )
  }

  const conn = connectionSummary(state)
  const hasFilter = filter.type !== 'all' || filter.query.trim().length > 0
  const mainGroups = groups.filter((g) => g.id !== 'stale-pending')
  const staleGroup = groups.find((g) => g.id === 'stale-pending')
  // 搜索命中收起的条目时直接展开，不然会以为没搜到
  const searching = filter.query.trim().length > 0
  const staleCards =
    staleOpen || searching ? staleGroup?.rows : staleGroup?.rows.filter((row) => row.item.rdId === activeAction?.rdId)

  const renderCards = (cards: AcceptanceRow[]) => (
    <ul className="ac-card-list">
      {cards.map((row) => {
        const isActive = activeAction?.rdId === row.item.rdId
        return (
          <AcceptanceCard
            key={row.item.rdId}
            api={api}
            row={row}
            appVersion={state.appVersion}
            criteriaExpanded={!!expandedCriteria[row.item.rdId]}
            onToggleCriteria={() =>
              setExpandedCriteria((prev) => ({ ...prev, [row.item.rdId]: !prev[row.item.rdId] }))
            }
            activeOutcome={isActive ? activeAction.outcome : null}
            onSelectOutcome={(outcome) =>
              setActiveAction((cur) =>
                cur && cur.rdId === row.item.rdId && cur.outcome === outcome
                  ? null
                  : { rdId: row.item.rdId, outcome, isStale: row.isStale }
              )
            }
            onCancelAction={() => setActiveAction(null)}
            onOpenFeedback={onOpenFeedback}
            onSubmitted={(result, outcome) => handleSubmitted(result, row.item.rdId, outcome)}
          />
        )
      })}
    </ul>
  )

  return (
    <main className="ac-root">
      <section className="ac-status-bar" aria-label="验收状态">
        <div className="ac-status-head">
          <span className="ac-version-pill">当前版本 {state.appVersion || '未知'}</span>
          <span className="ac-pending-summary">
            当前版本待验收 {counts.current}
            {counts.earlier > 0 ? ` · 更早版本 ${counts.earlier}` : ''}
            {counts.stale > 0 ? ` · 已收起 ${counts.stale}` : ''}
          </span>
        </div>
        <div className="ac-conn-row">
          <span className={`fb-${conn.tone}`}>{conn.text}</span>
          {conn.showPairAction && (
            <button type="button" className="fb-link" onClick={openConfig}>
              去配对
            </button>
          )}
        </div>
      </section>

      {banner && (
        <div className={`ac-banner ac-banner-${banner.tone}`} role="status">
          <span>{banner.text}</span>
          <button type="button" className="fb-link" onClick={() => setBanner(null)}>
            知道了
          </button>
        </div>
      )}

      <section className="ac-filters" aria-label="筛选与搜索">
        <div className="ac-filter-row">
          <div className="ac-seg" role="group" aria-label="范围筛选">
            {([
              ['pending', '待验收'],
              ['all', '全部'],
              ['tested', '本机已测']
            ] as [AcceptanceScope, string][]).map(([scope, label]) => (
              <button
                key={scope}
                type="button"
                className={filter.scope === scope ? 'ac-seg-btn on' : 'ac-seg-btn'}
                aria-pressed={filter.scope === scope}
                onClick={() => setFilter((f) => ({ ...f, scope }))}
              >
                {label}
              </button>
            ))}
          </div>
          <div className="ac-seg" role="group" aria-label="类型筛选">
            {([
              ['all', '全部类型'],
              ['Bug', 'Bug'],
              ['需求', '需求']
            ] as [AcceptanceTypeFilter, string][]).map(([type, label]) => (
              <button
                key={type}
                type="button"
                className={filter.type === type ? 'ac-seg-btn on' : 'ac-seg-btn'}
                aria-pressed={filter.type === type}
                onClick={() => setFilter((f) => ({ ...f, type }))}
              >
                {label}
              </button>
            ))}
          </div>
        </div>
        <div className="ac-search-wrap">
          <input
            type="search"
            className="ac-search"
            aria-label="搜索验收项"
            value={filter.query}
            onChange={(e) => setFilter((f) => ({ ...f, query: e.target.value }))}
            placeholder="搜 RD 编号、标题或版本号"
          />
          {filter.query && (
            <button type="button" className="ac-search-clear" onClick={() => setFilter((f) => ({ ...f, query: '' }))}>
              清空
            </button>
          )}
        </div>
      </section>

      {mainGroups.length === 0 && !(staleGroup && hasFilter) ? (
        <div className="ac-empty">
          {state.items.length === 0 && state.submissions.length === 0 ? (
            <p>
              {!state.paired
                ? '尚未配对 Mac 管理后台，暂未拉取到飞书 RD 验收清单。'
                : !state.adminOnline
                  ? 'Mac 管理后台当前离线，且本机暂无缓存的验收清单。'
                  : '当前还没有待验收的研发条目。'}
            </p>
          ) : hasFilter ? (
            <>
              <p>没有符合当前筛选条件的 RD 条目</p>
              <button type="button" onClick={() => setFilter((f) => ({ ...f, type: 'all', query: '' }))}>
                重置筛选
              </button>
            </>
          ) : filter.scope === 'pending' ? (
            <>
              <p>当前没有待验收的 RD 条目</p>
              <button type="button" onClick={() => setFilter((f) => ({ ...f, scope: 'all' }))}>
                查看全部
              </button>
            </>
          ) : (
            <p>这台电脑还没有提交过测试验收结果</p>
          )}
        </div>
      ) : (
        <div className="ac-groups">
          {mainGroups.map((group) => (
            <section key={group.id} className="ac-group" data-group={group.id}>
              <div className="ac-group-head">
                <h2>{group.title}</h2>
                <span className="ac-group-count">{group.rows.length}</span>
              </div>
              {renderCards(group.rows)}
            </section>
          ))}
        </div>
      )}

      {staleGroup && (
        <section className="ac-group ac-group-stale" data-group={staleGroup.id}>
          <div className="ac-group-head">
            <h2>{staleGroup.title}</h2>
            <span className="ac-group-count">{staleGroup.rows.length}</span>
            {!searching && (
              <button type="button" className="fb-link" aria-expanded={staleOpen} onClick={() => setStaleOpen(!staleOpen)}>
                {staleOpen ? '收起' : '展开'}
              </button>
            )}
          </div>
          <p className="ac-stale-hint">
            发布满 7 天、之后又出了好几个新版的，只要没人报过没修好，就自动收到这里，不用再逐条测。飞书里仍是“待验证”。想再测哪一条，点它的“待复测”写一句原因，它就回到上面。
          </p>
          {!!staleCards?.length && renderCards(staleCards)}
        </section>
      )}
    </main>
  )
}

interface AcceptanceCardProps {
  api: WzkFeedbackApi
  row: AcceptanceRow
  appVersion: string
  criteriaExpanded: boolean
  onToggleCriteria: () => void
  activeOutcome: AcceptanceOutcome | null
  onSelectOutcome: (outcome: AcceptanceOutcome) => void
  onCancelAction: () => void
  onOpenFeedback: (feedbackId: string) => void
  onSubmitted: (result: AcceptanceSubmitResult, outcome: AcceptanceOutcome) => void
}

function AcceptanceCard({
  api,
  row,
  appVersion,
  criteriaExpanded,
  onToggleCriteria,
  activeOutcome,
  onSelectOutcome,
  onCancelAction,
  onOpenFeedback,
  onSubmitted
}: AcceptanceCardProps) {
  const { item, latestSubmission } = row
  const typeKind = rdTypeKind(item.type)
  const criteria = item.acceptanceCriteria.trim()
  const longCriteria = isLongCriteria(criteria)
  const [actionNote, setActionNote] = useState('')
  const [retrying, setRetrying] = useState(false)

  const handleRetry = async (sub: AcceptanceTestResult): Promise<void> => {
    if (retrying || typeof api.retryAcceptance !== 'function') return
    setRetrying(true)
    setActionNote('')
    try {
      const r = await api.retryAcceptance(sub.submissionId)
      setActionNote(r.ok ? '已发起同步' : (r.message ?? '重试同步失败'))
    } catch (e) {
      setActionNote(errorText(e))
    } finally {
      setRetrying(false)
    }
  }

  const handleCopy = async (sub: AcceptanceTestResult): Promise<void> => {
    if (typeof api.acceptanceText !== 'function') return
    setActionNote('')
    try {
      const text = await api.acceptanceText(sub.submissionId)
      if (!navigator.clipboard?.writeText) throw new Error('当前环境不支持自动复制')
      await navigator.clipboard.writeText(text)
      setActionNote('已复制')
    } catch (e) {
      setActionNote(errorText(e))
    }
  }

  return (
    <li className={`ac-card${row.isCurrentVersion ? ' ac-card-current' : ''}`} data-rd-id={item.rdId}>
      <div className="ac-card-head">
        <span className="ac-rd-id">{item.rdId}</span>
        {item.type && (
          <span className={`ac-tag ac-tag-${typeKind}`}>{item.type}</span>
        )}
        {item.priority && <span className="ac-tag ac-tag-priority">{item.priority}</span>}
        {item.releaseVersions.length > 0 ? (
          item.releaseVersions.map((ver) => {
            const cur = isSameVersion(ver, appVersion)
            return (
              <span key={ver} className={cur ? 'ac-tag ac-tag-ver-cur' : 'ac-tag ac-tag-ver'}>
                {ver}
                {cur ? ' · 当前版本' : ''}
              </span>
            )
          })
        ) : (
          <span className="ac-tag ac-tag-muted">未标版本</span>
        )}
        <span className={`ac-status ac-status-${row.effectiveTone}`}>{item.status || '待验证'}</span>
      </div>

      <h3 className="ac-title">{item.title}</h3>

      <div className="ac-criteria">
        <div className="ac-criteria-head">
          <span className="ac-label">验收标准</span>
          {longCriteria && (
            <button type="button" className="fb-link" onClick={onToggleCriteria}>
              {criteriaExpanded ? '收起' : '展开全部'}
            </button>
          )}
        </div>
        {criteria ? (
          <p className={longCriteria && !criteriaExpanded ? 'ac-criteria-text clamped' : 'ac-criteria-text'}>{criteria}</p>
        ) : (
          <p className="ac-criteria-empty">暂无补充验收标准</p>
        )}
      </div>

      {(latestSubmission || item.latestResult?.summary) && (
        <div className="ac-results">
          {latestSubmission && (
            <div className="ac-local-result">
              <div className="ac-result-head">
                <span className={`ac-outcome ac-outcome-${outcomeTone(latestSubmission.outcome)}`}>
                  {ACCEPTANCE_OUTCOME_LABELS[latestSubmission.outcome]}
                </span>
                <span className="ac-result-meta">
                  测试版本 {latestSubmission.appVersion} · {timeText(latestSubmission.testedAt)}
                </span>
                <span className={`ac-sync fb-${syncStatusInfo(latestSubmission.syncStatus).tone}`}>
                  {syncStatusInfo(latestSubmission.syncStatus).label}
                </span>
              </div>
              {latestSubmission.note && <p className="ac-result-note">{latestSubmission.note}</p>}
              {latestSubmission.syncError && <p className="fb-error ac-sync-error">{latestSubmission.syncError}</p>}
              <div className="ac-result-actions">
                {syncStatusInfo(latestSubmission.syncStatus).canRetry && typeof api.retryAcceptance === 'function' && (
                  <button type="button" disabled={retrying} onClick={() => void handleRetry(latestSubmission)}>
                    {retrying ? '同步中…' : '重试同步'}
                  </button>
                )}
                {typeof api.acceptanceText === 'function' && (
                  <button type="button" onClick={() => void handleCopy(latestSubmission)}>
                    复制文字
                  </button>
                )}
                {latestSubmission.feedbackId && (
                  <button
                    type="button"
                    className="fb-link"
                    onClick={() => onOpenFeedback(latestSubmission.feedbackId!)}
                  >
                    关联反馈 {latestSubmission.feedbackId}
                  </button>
                )}
                {row.submissions.length > 1 && <span className="ac-sub-count">本机共提交 {row.submissions.length} 次</span>}
                {actionNote && <span className="ac-action-note">{actionNote}</span>}
              </div>
            </div>
          )}

          {item.latestResult?.summary && (
            <div className="ac-feishu-result">
              <div className="ac-feishu-head">
                <span className="ac-label">飞书最新验收记录</span>
                {item.latestResult.updatedAt && <small>{formatFeishuTime(item.latestResult.updatedAt)}</small>}
              </div>
              <p className="ac-feishu-summary">{item.latestResult.summary}</p>
            </div>
          )}
        </div>
      )}

      <div className="ac-actions">
        <button
          type="button"
          className={`ac-btn-pass${activeOutcome === 'passed' ? ' active' : ''}`}
          onClick={() => onSelectOutcome('passed')}
        >
          测试通过
        </button>
        <button
          type="button"
          className={`ac-btn-fail${activeOutcome === 'failed' ? ' active' : ''}`}
          onClick={() => onSelectOutcome('failed')}
        >
          测试失败
        </button>
        <button
          type="button"
          className={`ac-btn-retest${activeOutcome === 'retest' ? ' active' : ''}`}
          onClick={() => onSelectOutcome('retest')}
        >
          待复测
        </button>
      </div>

      {activeOutcome && (
        <AcceptanceInlineForm
          key={`${item.rdId}:${activeOutcome}`}
          api={api}
          rdId={item.rdId}
          outcome={activeOutcome}
          onCancel={onCancelAction}
          onSubmitted={(res) => onSubmitted(res, activeOutcome)}
        />
      )}
    </li>
  )
}

interface AcceptanceInlineFormProps {
  api: WzkFeedbackApi
  rdId: string
  outcome: AcceptanceOutcome
  onCancel: () => void
  onSubmitted: (result: AcceptanceSubmitResult) => void
}

function AcceptanceInlineForm({ api, rdId, outcome, onCancel, onSubmitted }: AcceptanceInlineFormProps) {
  const [note, setNote] = useState('')
  const [attachFeedback, setAttachFeedback] = useState(outcome === 'failed')
  const [doing, setDoing] = useState('')
  const [images, setImages] = useState<FeedbackImage[]>([])
  const [settings, setSettings] = useState<FeedbackSettingsStatus | null>(null)
  const [preview, setPreview] = useState<FeedbackPreview | null>(null)
  const [reading, setReading] = useState(false)
  const [readFailed, setReadFailed] = useState(false)
  const [onSections, setOnSections] = useState<Partial<Record<FeedbackSectionId, boolean>>>({})
  const [openSection, setOpenSection] = useState<FeedbackSectionId | null>(null)
  const [adding, setAdding] = useState(false)
  const [busy, setBusy] = useState(false)
  const [errorMsg, setErrorMsg] = useState('')
  const [infoMsg, setInfoMsg] = useState('')
  const sending = useRef(false)
  const submittedRef = useRef(false)
  const seq = useRef(0)
  const imagesRef = useRef<FeedbackImage[]>([])
  imagesRef.current = images

  const isFailedWithAttach = outcome === 'failed' && attachFeedback

  const readPreview = useCallback(async () => {
    if (typeof api.preview !== 'function') return
    const mine = ++seq.current
    setReading(true)
    setReadFailed(false)
    try {
      const p = await api.preview()
      if (mine !== seq.current) return
      setPreview(p)
    } catch {
      if (mine !== seq.current) return
      setPreview(null)
      setReadFailed(true)
    } finally {
      if (mine === seq.current) setReading(false)
    }
  }, [api])

  useEffect(() => {
    if (!isFailedWithAttach) return
    if (typeof api.getSettings === 'function') {
      void api.getSettings().then(setSettings, () => undefined)
    }
    void readPreview()
    return () => {
      ++seq.current
    }
  }, [api, isFailedWithAttach, readPreview])

  const cleanupImages = useCallback(() => {
    if (typeof api.removeImage !== 'function') return
    for (const img of imagesRef.current) {
      void api.removeImage(img.id)
    }
  }, [api])

  useEffect(() => {
    return () => {
      if (!submittedRef.current) cleanupImages()
    }
  }, [cleanupImages])

  const handleCancel = () => {
    onCancel()
  }

  const isOn = (id: FeedbackSectionId, byDefault: boolean): boolean => onSections[id] ?? byDefault
  const checkedSections = preview?.sections.filter((s) => s.text && isOn(s.id, s.defaultOn)) ?? []

  const addImages = async (from: () => Promise<{ images: FeedbackImage[]; message?: string }>): Promise<void> => {
    setAdding(true)
    setErrorMsg('')
    try {
      const { images: got, message } = await from()
      if (typeof api.getSettings === 'function') {
        setSettings(await api.getSettings())
      }
      const all = [...images, ...got]
      for (const extra of all.slice(MAX_IMAGES)) {
        if (typeof api.removeImage === 'function') void api.removeImage(extra.id)
      }
      setImages(all.slice(0, MAX_IMAGES))
      if (message) setInfoMsg(message)
      else if (all.length > MAX_IMAGES) setInfoMsg(`截图最多 ${MAX_IMAGES} 张，多的没收`)
    } catch (e) {
      setErrorMsg(errorText(e))
    } finally {
      setAdding(false)
    }
  }

  const submit = async (): Promise<void> => {
    if (sending.current || busy || adding) return
    if (isFailedWithAttach && reading) return
    setErrorMsg('')
    setInfoMsg('')

    const trimmedNote = note.trim()
    if (outcome === 'failed' && !trimmedNote) {
      setErrorMsg('请填写实际测试中看到的异常现象')
      return
    }
    if (outcome === 'retest' && !trimmedNote) {
      setErrorMsg('请填写待复测说明')
      return
    }

    if (isFailedWithAttach && !readFailed) {
      if (!preview) {
        setInfoMsg('正在读取运行日志，请核对后再次确认提交')
        await readPreview()
        return
      }
      const age = Date.now() - preview.at
      if (age < 0 || age >= PREVIEW_MAX_AGE_MS) {
        setInfoMsg('上次采集已过期，已重新采集，请核对后再次确认提交')
        await readPreview()
        return
      }
    }

    if (typeof api.submitAcceptance !== 'function') {
      setErrorMsg('当前版本未接入测试验收提交接口')
      return
    }

    sending.current = true
    setBusy(true)
    try {
      const payload: AcceptanceSubmitInput = {
        rdId,
        outcome,
        note: trimmedNote,
        ...(isFailedWithAttach
          ? {
              attachFeedback: {
                ...(doing.trim() ? { doing: doing.trim() } : {}),
                ...(preview?.happenedAt !== undefined ? { happenedAt: preview.happenedAt } : {}),
                imageIds: images.map((i) => i.id),
                sendGroupImages: !!settings?.hasWebhook && images.length > 0,
                ...(preview ? { previewId: preview.id } : {}),
                sections: checkedSections.map((s) => s.id)
              }
            }
          : {})
      }
      const res = await api.submitAcceptance(payload)
      if (res.ok) {
        submittedRef.current = true
        onSubmitted(res)
      } else {
        setErrorMsg(res.message ?? '提交失败，请重试')
      }
    } catch (e) {
      setErrorMsg(`提交失败：${errorText(e)}`)
    } finally {
      sending.current = false
      setBusy(false)
    }
  }

  const confirmLabel =
    busy
      ? '正在提交…'
      : outcome === 'passed'
        ? '确认测试通过'
        : outcome === 'failed'
          ? '确认提交测试失败'
          : '确认提交待复测'

  return (
    <div className={`ac-form ac-form-${outcomeTone(outcome)}`} role="region" aria-label={`${rdId} ${ACCEPTANCE_OUTCOME_LABELS[outcome]}确认`}>
      <label className="fb-field">
        <span>
          {outcome === 'passed'
            ? '验收备注（选填）'
            : outcome === 'failed'
              ? '问题说明（必填）'
              : '待复测说明（必填）'}
        </span>
        <textarea
          rows={outcome === 'passed' ? 2 : 3}
          maxLength={ACCEPTANCE_NOTE_MAX}
          value={note}
          disabled={busy}
          onChange={(e) => {
            setNote(e.target.value)
            if (errorMsg) setErrorMsg('')
          }}
          placeholder={
            outcome === 'passed'
              ? '选填：例如 125% 缩放下 1 号续弹和 6 号讲解均正常'
              : outcome === 'failed'
                ? '请描述实际测试中看到的异常现象'
                : '例如：当前未遇到该场景 / 缺真实样本待下场再测'
          }
        />
      </label>

      {outcome === 'passed' && (
        <p className="ac-pass-hint">确认后将写入飞书验收结果，并自动将任务置为已完成</p>
      )}

      {outcome === 'failed' && (
        <div className="ac-attach-box">
          <label className="ac-attach-toggle">
            <input
              type="checkbox"
              checked={attachFeedback}
              disabled={busy}
              onChange={(e) => setAttachFeedback(e.target.checked)}
            />
            <span>同时附带脱敏运行日志与截图（自动关联 {rdId}）</span>
          </label>

          {attachFeedback && (
            <div className="ac-attach-body">
              <label className="fb-field">
                <span>当时在做什么（选填）</span>
                <input
                  value={doing}
                  maxLength={300}
                  disabled={busy}
                  onChange={(e) => setDoing(e.target.value)}
                  placeholder="例如：刚切到 5 号商品讲解"
                />
              </label>

              <div className="fb-field">
                <span>截图（可以不加，最多 {MAX_IMAGES} 张）</span>
                <div className="fb-images">
                  {images.map((img, idx) => (
                    <div key={img.id} className="fb-image">
                      <img src={img.thumb} alt={`验收截图 ${idx + 1}`} />
                      <button
                        type="button"
                        aria-label={`去掉截图 ${idx + 1}`}
                        disabled={adding || busy}
                        onClick={() => {
                          if (typeof api.removeImage === 'function') void api.removeImage(img.id)
                          setImages((list) => list.filter((x) => x.id !== img.id))
                        }}
                      >
                        ×
                      </button>
                    </div>
                  ))}
                  {typeof api.pickImages === 'function' && (
                    <button
                      type="button"
                      disabled={adding || busy || images.length >= MAX_IMAGES}
                      onClick={() => void addImages(() => api.pickImages())}
                    >
                      选图片
                    </button>
                  )}
                  {typeof api.pasteImage === 'function' && (
                    <button
                      type="button"
                      disabled={adding || busy || images.length >= MAX_IMAGES}
                      onClick={() => void addImages(() => api.pasteImage())}
                    >
                      粘贴刚截的图
                    </button>
                  )}
                </div>
                <small>
                  {settings?.hasWebhook && images.length > 0 && `选中的 ${images.length} 张截图会随关联反馈发送到飞书反馈群。`}
                  截图不会自动打码，请先裁掉敏感信息。
                </small>
              </div>

              <section className="fb-auto ac-preview">
                <div className="fb-auto-head">
                  <h2>附带的脱敏运行日志</h2>
                  <span>
                    {reading
                      ? '正在读…'
                      : preview
                        ? `采集时间 ${new Date(preview.at).toLocaleString('zh-CN', { hour12: false })}`
                        : ''}
                  </span>
                  <button type="button" disabled={reading || busy} onClick={() => void readPreview()}>
                    重新读取
                  </button>
                </div>
                {!reading && readFailed && (
                  <p role="alert" className="fb-warn">
                    未能读取运行日志，请重新读取或仅附带填写内容和所选截图。
                  </p>
                )}
                <p>打勾的才会带上，点“看内容”能看到原文。默认不带口令原话。</p>
                {preview?.sections.map((s) => {
                  const lines = s.text ? s.text.split('\n').length : 0
                  return (
                    <div key={s.id} className="fb-section">
                      <label>
                        <input
                          type="checkbox"
                          disabled={lines === 0 || busy}
                          checked={lines > 0 && isOn(s.id, s.defaultOn)}
                          onChange={(e) => setOnSections((prev) => ({ ...prev, [s.id]: e.target.checked }))}
                        />
                        <b>{s.title}</b>
                        <span>{s.note}</span>
                      </label>
                      {lines > 0 ? (
                        <button
                          type="button"
                          className="fb-link"
                          onClick={() => setOpenSection((cur) => (cur === s.id ? null : s.id))}
                        >
                          {openSection === s.id ? '收起' : `看内容（${lines} 行）`}
                        </button>
                      ) : (
                        <span className="fb-none">没有</span>
                      )}
                      {openSection === s.id && <pre>{s.text}</pre>}
                    </div>
                  )
                })}
              </section>
            </div>
          )}
        </div>
      )}

      {infoMsg && (
        <p className="fb-warn" role="status">
          {infoMsg}
        </p>
      )}
      {errorMsg && (
        <p className="fb-error" role="alert">
          {errorMsg}
        </p>
      )}

      <div className="ac-form-footer">
        <button
          type="button"
          className={`ac-confirm ac-confirm-${outcomeTone(outcome)}`}
          disabled={busy || adding || (isFailedWithAttach && reading)}
          onClick={(e) => {
            if (e.detail < 2) void submit()
          }}
        >
          {adding ? '正在读取截图…' : confirmLabel}
        </button>
        <button type="button" disabled={busy} onClick={handleCancel}>
          取消
        </button>
      </div>
    </div>
  )
}
