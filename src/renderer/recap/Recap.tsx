/** 下播复盘（CLAUDE.md 第 26 条）：选一场，看这一场的数字和要留意的地方。只读 */
import { useCallback, useEffect, useRef, useState } from 'react'
import type { RecapReport, RecapSession, RecapSuspect } from '@shared/recap'
import { clockSec, elapsedText, headline, plainText, sections, sessionLabel, subtitle } from './view'

export interface RecapSource {
  listRecaps(): Promise<RecapSession[]>
  getRecap(id: string): Promise<RecapReport | null>
}

export function RecapApp({ source }: { source: RecapSource }) {
  const [sessions, setSessions] = useState<RecapSession[] | null>(null)
  const [picked, setPicked] = useState<string | null>(null)
  const [report, setReport] = useState<RecapReport | null>(null)
  const [busy, setBusy] = useState(false)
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

  return (
    <div className="recap">
      <header className="rc-top">
        <h1>下播复盘</h1>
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
      </header>
      {error && <p className="rc-error">{error}</p>}
      {report ? <Report report={report} /> : sessions && !busy && !error && <p className="rc-empty">还没有播过的场次。开播以后软件会自动记录，保留 90 天。</p>}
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

function Report({ report }: { report: RecapReport }) {
  return (
    <main>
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
