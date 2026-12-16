/** 配置界面里共用的小输入框 */
import { useEffect, useState, type ReactNode } from 'react'
import { parseOptionalNumber } from './logic'
import './ui.css'

/** 数字输入：边打字边存在本地，离开输入框或回车才提交，避免排序时行跳来跳去 */
export function NumberInput(props: {
  value: number | undefined
  onCommit: (v: number | undefined) => void
  placeholder?: string
  width?: number
  invalid?: boolean
  title?: string
  step?: number
  min?: number
  disabled?: boolean
  /** 旁边的名字不是 label 时，给读屏软件的名字 */
  ariaLabel?: string
}) {
  const [text, setText] = useState(props.value === undefined ? '' : String(props.value))
  useEffect(() => setText(props.value === undefined ? '' : String(props.value)), [props.value])
  const commit = (): void => {
    const v = parseOptionalNumber(text)
    if (v !== props.value) props.onCommit(v)
    else setText(props.value === undefined ? '' : String(props.value))
  }
  return (
    <input
      className={props.invalid ? 'invalid' : undefined}
      title={props.title}
      disabled={props.disabled}
      aria-label={props.ariaLabel}
      aria-invalid={props.invalid || undefined}
      inputMode="decimal"
      style={{ width: props.width ?? 72 }}
      value={text}
      placeholder={props.placeholder}
      onChange={(e) => setText(e.target.value)}
      onBlur={commit}
      onKeyDown={(e) => {
        if (e.key === 'Enter') commit()
      }}
    />
  )
}

/** 文字输入：离开输入框或回车才提交 */
export function TextInput(props: { value: string; onCommit: (v: string) => void; placeholder?: string; width?: number | string; invalid?: boolean; title?: string; ariaLabel?: string }) {
  const [text, setText] = useState(props.value)
  useEffect(() => setText(props.value), [props.value])
  const commit = (): void => {
    if (text !== props.value) props.onCommit(text)
  }
  return (
    <input
      className={props.invalid ? 'invalid' : undefined}
      title={props.title}
      aria-label={props.ariaLabel}
      aria-invalid={props.invalid || undefined}
      style={{ width: props.width ?? 120 }}
      value={text}
      placeholder={props.placeholder}
      onChange={(e) => setText(e.target.value)}
      onBlur={commit}
      onKeyDown={(e) => {
        if (e.key === 'Enter') commit()
      }}
    />
  )
}

/** 一串词：点 × 删掉，输入框回车添加 */
export function WordList(props: { words: string[]; onChange: (words: string[]) => void; placeholder: string; minCount?: number; ariaLabel?: string }) {
  const [draft, setDraft] = useState('')
  const add = (): void => {
    const parts = draft
      .split(/[、,，\s]+/)
      .map((s) => s.trim())
      .filter((s) => s && !props.words.includes(s))
    if (parts.length) props.onChange([...props.words, ...parts])
    setDraft('')
  }
  const canRemove = props.words.length > (props.minCount ?? 0)
  return (
    <div className="chips">
      {props.words.map((w) => (
        <span className="chip" key={w}>
          {w}
          <button
            className="chip-x"
            disabled={!canRemove}
            title={canRemove ? `删掉“${w}”` : '至少要留一个'}
            aria-label={`删掉“${w}”`}
            onClick={() => props.onChange(props.words.filter((x) => x !== w))}
          >
            ×
          </button>
        </span>
      ))}
      <input
        value={draft}
        aria-label={props.ariaLabel}
        placeholder={props.placeholder}
        onChange={(e) => setDraft(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Enter') add()
        }}
        onBlur={add}
        style={{ width: 160 }}
      />
    </div>
  )
}

export function Section(props: { title: string; hint?: ReactNode; actions?: ReactNode; children: ReactNode }) {
  return (
    <section className="section">
      <header className="section-head">
        <div>
          <h2>{props.title}</h2>
          {props.hint && <p className="hint">{props.hint}</p>}
        </div>
        {props.actions && <div className="actions">{props.actions}</div>}
      </header>
      {props.children}
    </section>
  )
}

// ───── 各页共用的三样：开关、几选一、收起来的一块。样式在 ui.css ─────

/** 开关一行：左边名字和一句话说明，右边开关。长说明放 title 或 Fold 里，别堆在 desc */
export function Toggle(props: { label: ReactNode; desc?: ReactNode; checked: boolean; disabled?: boolean; title?: string; onChange: (next: boolean) => void; children?: ReactNode }) {
  return (
    <div className={props.disabled ? 'ui-row is-disabled' : 'ui-row'} title={props.title}>
      <label className="ui-row-main">
        <span className="ui-row-text">
          <b>{props.label}</b>
          {props.desc && <small>{props.desc}</small>}
        </span>
        <input type="checkbox" role="switch" className="ui-switch" checked={props.checked} disabled={props.disabled} onChange={(e) => props.onChange(e.target.checked)} />
      </label>
      {props.children && <div className="ui-row-extra">{props.children}</div>}
    </div>
  )
}

/** 普通的一行设置：左边名字和一句话说明，右边放输入框、按钮这些 */
export function Row(props: { label: ReactNode; desc?: ReactNode; children: ReactNode }) {
  return (
    <div className="ui-row">
      <div className="ui-row-main">
        <span className="ui-row-text">
          <b>{props.label}</b>
          {props.desc && <small>{props.desc}</small>}
        </span>
        <span className="ui-row-ctl">{props.children}</span>
      </div>
    </div>
  )
}

/** 几选一：一张卡片一个选项，名字加一句话。value 不在选项里（或 undefined）时一个都不选中 */
export function Choice<T extends string>(props: { name: string; label?: string; value: T | undefined; options: { value: T; label: string; desc?: string; disabled?: boolean }[]; onChange: (v: T) => void }) {
  return (
    <div className="ui-choice" role="radiogroup" aria-label={props.label}>
      {props.options.map((o) => (
        <label key={o.value} className={`ui-choice-item${props.value === o.value ? ' on' : ''}${o.disabled ? ' is-disabled' : ''}`}>
          <input type="radio" name={props.name} checked={props.value === o.value} disabled={o.disabled} onChange={() => props.value !== o.value && props.onChange(o.value)} />
          <span>
            <b>{o.label}</b>
            {o.desc && <small>{o.desc}</small>}
          </span>
        </label>
      ))}
    </div>
  )
}

/** 平时收起来的一块：不常改的设置、长说明放这里。summary 写清楚现在的值 */
export function Fold(props: { title: ReactNode; summary?: ReactNode; defaultOpen?: boolean; children: ReactNode }) {
  const [open, setOpen] = useState(props.defaultOpen === true)
  return (
    <div className={open ? 'ui-fold open' : 'ui-fold'}>
      <button type="button" className="ui-fold-head" aria-expanded={open} onClick={() => setOpen(!open)}>
        <span className="ui-fold-arrow" aria-hidden>
          ▸
        </span>
        <b>{props.title}</b>
        {props.summary && <small>{props.summary}</small>}
      </button>
      {open && <div className="ui-fold-body">{props.children}</div>}
    </div>
  )
}
