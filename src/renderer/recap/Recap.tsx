/** 下播复盘只读取直播记录，确认导入的报表在本机按场另存。 */
import { useCallback, useEffect, useRef, useState } from 'react'
import type { ReviewedComments } from '../../main/comments/types'
import type { ImportApi, RecapReport, RecapSession, RecapSuspect } from '@shared/recap'
import { analysis } from './analysis'
import { ImportReports } from './ImportReports'
import { clockSec, elapsedText, headline, plainText, reportTime, sections, sessionLabel, subtitle } from './view'

export interface RecapSource extends ImportApi {
  listRecaps(): Promise<RecapSession[]>
  getRecap(id: string): Promise<RecapReport | null>
  getCommentHistory(file?: string | null): Promise<ReviewedComments>
}

/** onClose：复盘在主窗口里打开（CLAUDE.md 第 31 条），点“关闭”收起来 */
export function RecapApp({ source, onClose }: { source: RecapSource; onClose?: () => void }) {
  const [showComments, setShowComments] = useState(false)
  const [sessions, setSessions] = useState<RecapSession[] | null>(null)
  const [picked, setPicked] = useState<string | null>(null)
  const [report, setReport] = useState<RecapReport | null>(null)
  // 首帧就等待场次，避免先打开评论后，迟到的场次结果把页码重置。
  const [busy, setBusy] = useState(true)
  const [error, setError] = useState('')
  const seq = useRef(0)

  const load = useCallback(
    async (want: string | null) => {
      const mine = ++seq.current
      setBusy(true)
      setError('')
      try {
        const list = await source.listRecaps()
        const id = list.find((s) => s.id === want)?.id ?? list[0]?.id ?? null
        const next = id ? await source.getRecap(id) : null
        // 读的过程中又点了别的场次：这次的结果不要了
        if (mine !== seq.current) return
        setSessions(list)
        setPicked(id)
        setReport(next)
      } catch {
        if (mine === seq.current) setError('读取记录出错了，点“刷新”再试一次')
      }
      if (mine === seq.current) setBusy(false)
    },
    [source]
  )
  useEffect(() => void load(null), [load])

  if (showComments) return <CommentReview source={source} report={report} back={() => setShowComments(false)} onClose={onClose} />
  return (
    <div className="recap">
      <header className="rc-top">
        <h1>下播复盘</h1>
        <button disabled={busy} onClick={() => setShowComments(true)}>评论回看</button>
        {sessions && sessions.length > 0 && (
          <select aria-label="选择场次" value={picked ?? ''} onChange={(e) => void load(e.target.value)}>
            {sessions.map((s) => (
              <option key={s.id} value={s.id}>
                {sessionLabel(s)}
              </option>
            ))}
          </select>
        )}
        <button disabled={busy} onClick={() => void load(picked)}>
          {busy ? '正在读…' : '刷新'}
        </button>
        {report && <CopyButton text={() => plainText(report)} />}
        {onClose && (
          <button className="rc-close" onClick={onClose} title="关闭复盘，回到直播控制">
            关闭
          </button>
        )}
      </header>
      {error && <p className="rc-error">{error}</p>}
      {report ? <Report report={report} source={source} refresh={() => load(picked)} /> : sessions && !busy && !error && <p className="rc-empty">还没有播过的场次。开播以后软件会自动记录，保留 90 天。</p>}
    </div>
  )
}

const PAGE_SIZE = 100
const classificationLabels = {
  running: '正在用评论回复模型归类，稍后刷新查看。',
  complete: '观众留言已由评论回复模型归类。',
  unconfigured: '下播时未配置评论回复模型，本场未归类。',
  partial: '部分评论未能归类，已保留原文。',
  failed: '本场归类未完成，已保留原文。'
}

function commentSessionLabel(file: string): string {
  const [, date, hour, minute, n] = /^评论-(\d{4}-\d{2}-\d{2})-(\d{2})(\d{2})(?:-(\d+))?\.csv$/.exec(file)!
  return `${date} ${hour}:${minute}${n ? ` · 第 ${n} 场` : ''}`
}

function CommentReview({ source, report, back, onClose }: { source: RecapSource; report: RecapReport | null; back: () => void; onClose?: () => void }) {
  const [history, setHistory] = useState<ReviewedComments | null>(null)
  const [busy, setBusy] = useState(true)
  const [error, setError] = useState(false)
  const [page, setPage] = useState(0)
  const match = /^话术-(\d{4})(\d{2})(\d{2})-(\d{4})(-\d+)?$/.exec(report?.session.id ?? '')
  const initial = report?.saved ? report.saved.commentFile : match ? `评论-${match[1]}-${match[2]}-${match[3]}-${match[4]}${match[5] ?? ''}.csv` : undefined
  const load = useCallback(async (file?: string | null) => {
    setBusy(true)
    setError(false)
    try {
      const data = await source.getCommentHistory(file)
      setHistory(data)
      setPage(0)
    } catch {
      setError(true)
    } finally {
      setBusy(false)
    }
  }, [source])
  useEffect(() => void load(initial), [load, initial])
  useEffect(() => { window.scrollTo(0, 0) }, [page, history?.selected])

  const rows = history?.rows ?? []
  const pages = Math.ceil(rows.length / PAGE_SIZE)
  return (
    <div className="recap">
      <header className="rc-top">
        <button onClick={back}>返回复盘</button>
        <h1>评论回看</h1>
        {history && history.files.length > 0 && (
          <select aria-label="选择评论场次" disabled={busy} value={history.selected ?? ''} onChange={(e) => void load(e.target.value)}>
            {!history.selected && <option disabled value="">本场暂无记录，可选择其他场次</option>}
            {history.files.map((file) => (
              <option key={file} value={file}>{commentSessionLabel(file)}</option>
            ))}
          </select>
        )}
        <button disabled={busy} onClick={() => void load(history?.selected ?? initial)}>{busy ? '正在读…' : '刷新'}</button>
        {onClose && (
          <button className="rc-close" onClick={onClose} title="关闭复盘，回到直播控制">
            关闭
          </button>
        )}
      </header>
      {error ? <p className="rc-error" role="alert">读取评论失败，请刷新重试。</p> : !busy && !rows.length ? (
        <p className="rc-empty">本场暂无评论记录。仅记录中控台可见的评论，本机保留 90 天。</p>
      ) : history && (
        <main>
          <p className="rc-sub">共 {rows.length} 条，按采集时间排列。仅记录中控台显示的评论，本机保留 90 天。</p>
          {history.classification && <p className="rc-sub" role="status">{classificationLabels[history.classification]}</p>}
          {pages > 1 && (
            <nav className="rc-top rc-pages" aria-label="评论翻页">
              <button disabled={page === 0} onClick={() => setPage(page - 1)}>上一页</button>
              <select aria-label="按时间跳转" value={page} onChange={(e) => setPage(Number(e.target.value))}>
                {Array.from({ length: pages }, (_, i) => (
                  <option key={i} value={i}>第 {i + 1} 页 · {rows[i * PAGE_SIZE]!.time} 起</option>
                ))}
              </select>
              <button disabled={page === pages - 1} onClick={() => setPage(page + 1)}>下一页</button>
            </nav>
          )}
          <ul aria-label="整场评论">
            {rows.slice(page * PAGE_SIZE, (page + 1) * PAGE_SIZE).map((row, i) => (
              <li key={i}>
                <span className="rc-when">{row.time}<small>开播第 {row.minute} 分钟</small></span>
                <div className="rc-comment">
                  <div className="rc-author">
                    <strong>{row.user || '昵称未记录'}</strong>
                    <span>{row.type || '类型未记录'}</span>
                    {row.category && <span className="rc-category">{row.category}</span>}
                  </div>
                  {row.text}
                  <small>{row.status || '未记录处理结果'}</small>
                </div>
              </li>
            ))}
          </ul>
        </main>
      )}
    </div>
  )
}

function CopyButton({ text }: { text: () => string }) {
  const [label, setLabel] = useState('复制文字版')
  const copy = (): void => {
    const show = (value: string): void => {
      setLabel(value)
      setTimeout(() => setLabel('复制文字版'), 2000)
    }
    navigator.clipboard.writeText(text()).then(
      () => show('已复制'),
      () => show('没复制成功')
    )
  }
  return <button onClick={copy}>{label}</button>
}

function Report({ report, source, refresh }: { report: RecapReport; source: ImportApi; refresh: () => Promise<void> }) {
  return (
    <main>
      {report.session.state === 'ended' && (
        <>
          <h2>下播报表</h2>
          <p className="rc-hint">{reportTime(report)}</p>
          <ImportReports key={report.session.id} report={report} source={source} refresh={refresh} />
          {analysis(report).map((part) => (
            <section key={part.title}>
              <h2 className="rc-part">{part.title}</h2>
              {part.notes.map((note) => <p className="rc-hint" key={note}>{note}</p>)}
              <dl className="rc-metrics">
                {part.metrics.map(([key, val]) => <div key={key}><dt>{key}</dt><dd>{val}</dd></div>)}
              </dl>
              {part.rows.length > 0 && <div className="rc-table">
                <table aria-label={part.title}>
                  <thead><tr>{part.columns.map((column) => <th key={column}>{column}</th>)}</tr></thead>
                  <tbody>{part.rows.map((row) => <tr key={row[0]}>{row.map((cell, i) => <td key={i}>{cell}</td>)}</tr>)}</tbody>
                </table>
              </div>}
              {part.detail.map((line, i) => <div className="rc-hint" key={i}>{line}</div>)}
            </section>
          ))}
          <h2 className="rc-part">中控台运行复盘</h2>
          {report.saved && <p>{report.saved.summary}</p>}
        </>
      )}
      <p className="rc-sub">{subtitle(report)}</p>
      <div className="rc-stats">
        {headline(report).map((s) => (
          <div key={s.label} className={`rc-stat${s.tone ? ` is-${s.tone}` : ''}`}>
            <div className="rc-stat-label">{s.label}</div>
            <div className="rc-stat-value">{s.value}</div>
            <div className="rc-stat-note">{s.note}</div>
          </div>
        ))}
      </div>
      <Suspects title="疑似漏触发" hint="主播提过号码、软件没讲过去，30 秒内运营自己点了讲解。因为说“3 号”没带“链接”漏掉的，可以在开播配置的“动作词”里补上这种说法。" items={report.suspects.missed} />
      <Suspects title="疑似误触发" hint="运营取消了卡片，或者讲过去 15 秒内又换了商品、一键接管。也可能只是运营改了主意。" items={report.suspects.wrong} />
      {sections(report).map((s) => (
        <section key={s.title}>
          <h2>{s.title}</h2>
          <dl>
            {s.rows.map(([k, v]) => (
              <div key={k}>
                <dt>{k}</dt>
                <dd>{v}</dd>
              </div>
            ))}
          </dl>
        </section>
      ))}
      {report.failures.length > 0 && (
        <section>
          <h2>点了没成功（{report.failures.length}）</h2>
          <ul>
            {report.failures.map((f, i) => (
              <li key={i}>
                <When at={f.at} elapsedMs={f.elapsedMs} />
                <div>
                  {f.summary}
                  {f.detail && <small>{f.detail}</small>}
                </div>
              </li>
            ))}
          </ul>
        </section>
      )}
      {report.alerts.length > 0 && (
        <section>
          <h2>告警（{report.alerts.length}）</h2>
          <ul>
            {report.alerts.map((a) => (
              <li key={a.message}>
                <When at={a.firstAt} elapsedMs={a.elapsedMs} />
                <div>
                  {a.message}
                  {a.count > 1 && <small>共 {a.count} 次，这是第一次的时间</small>}
                </div>
              </li>
            ))}
          </ul>
        </section>
      )}
    </main>
  )
}

function Suspects({ title, hint, items }: { title: string; hint: string; items: RecapSuspect[] }) {
  if (items.length === 0) return null
  return (
    <section className="rc-suspects">
      <h2>
        {title}（{items.length}）
      </h2>
      <p className="rc-hint">{hint}</p>
      <ul>
        {items.map((s, i) => (
          <li key={i}>
            <When at={s.at} elapsedMs={s.elapsedMs} />
            <div>
              {s.cartIndex !== undefined && <b>{s.cartIndex} 号 </b>}“{s.text}”<small>{s.why}</small>
            </div>
          </li>
        ))}
      </ul>
    </section>
  )
}

function When({ at, elapsedMs }: { at: number; elapsedMs: number }) {
  return (
    <span className="rc-when">
      {clockSec(at)}
      <small>开播 {elapsedText(elapsedMs)}</small>
    </span>
  )
}
