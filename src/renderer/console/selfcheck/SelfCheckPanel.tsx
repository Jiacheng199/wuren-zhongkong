/**
 * 开播自检（F0）面板：结果列表、重新检查按钮、每项的处理建议。
 * 放在控制台里（入口位置见 J 路的交接说明）：
 *   <SelfCheckPanel source={demo ? useDemoSelfCheck() : useLiveSelfCheck()} />
 */
import { useState } from 'react'
import type { CheckItem, CheckRow, SelfCheckReport } from '../../../main/selfcheck/types'
import { STATUS_ICON, STATUS_LABEL, disabledText, expandedByDefault, formatTime, headline } from './format'
import type { SelfCheckSource } from './source'
import './selfcheck.css'

export function SelfCheckPanel({ source, onClose }: { source: SelfCheckSource; onClose?: () => void }) {
  const { report, running, error, run } = source
  return (
    <section className="sc" aria-label="开播自检">
      <header className="sc-head">
        <h2 className="sc-title">开播自检</h2>
        {report && <span className="sc-time">{formatTime(report.at)} 检查</span>}
        <button type="button" className="btn btn-small sc-run" onClick={run} disabled={running}>
          {running ? '检查中…' : report ? '重新检查' : '开始检查'}
        </button>
        {onClose && (
          <button type="button" className="btn btn-small btn-ghost" onClick={onClose} aria-label="关闭自检">
            关闭
          </button>
        )}
      </header>
      {error && <div className="sc-banner sc-danger">{error}</div>}
      {report ? <Report report={report} /> : !error && <p className="sc-empty">开播前点一下“开始检查”：登录、页面元素、排品、福袋和券、麦克风、快捷键逐项检查。</p>}
    </section>
  )
}

function Report({ report }: { report: SelfCheckReport }) {
  const head = headline(report)
  const off = disabledText(report)
  return (
    <>
      <div className={`sc-banner sc-${head.tone}`} role="status">
        {head.text}
      </div>
      {off && <div className="sc-banner sc-warn">{off}</div>}
      <ol className="sc-list">
        {report.items.map((item) => (
          <Item key={`${report.at}-${item.id}`} item={item} />
        ))}
      </ol>
    </>
  )
}

function Item({ item }: { item: CheckItem }) {
  const [open, setOpen] = useState(() => expandedByDefault(item))
  const hasMore = item.details.length > 0 || !!item.rows?.length || !!item.advice
  return (
    <li className={`sc-item sc-${item.status}`}>
      <button type="button" className="sc-item-head" onClick={() => hasMore && setOpen(!open)} aria-expanded={hasMore ? open : undefined}>
        <span className="sc-icon" aria-hidden>
          {STATUS_ICON[item.status]}
        </span>
        <span className="sc-item-title">{item.title}</span>
        <span className="sc-badge">{STATUS_LABEL[item.status]}</span>
        <span className="sc-summary">{item.summary}</span>
      </button>
      {open && hasMore && (
        <div className="sc-body">
          {item.rows?.length ? <Rows rows={item.rows} /> : item.details.length > 0 && (
            <ul className="sc-details">
              {item.details.map((d, i) => (
                <li key={i}>{d}</li>
              ))}
            </ul>
          )}
          {item.advice && (
            <p className="sc-advice">
              <b>怎么办：</b>
              {item.advice}
            </p>
          )}
        </div>
      )}
    </li>
  )
}

function Rows({ rows }: { rows: CheckRow[] }) {
  return (
    <table className="sc-rows">
      <thead>
        <tr>
          <th>项目</th>
          <th>配置里</th>
          <th>页面上</th>
        </tr>
      </thead>
      <tbody>
        {rows.map((r, i) => (
          <tr key={i} className={`sc-row-${r.severity}`}>
            <td>{r.label}</td>
            <td>{r.expected ?? '—'}</td>
            <td>
              {r.actual ?? '—'}
              <div className="sc-row-problem">{r.problem}</div>
            </td>
          </tr>
        ))}
      </tbody>
    </table>
  )
}
