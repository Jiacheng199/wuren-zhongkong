/** 配置界面里共用的小输入框 */
import { useEffect, useState, type ReactNode } from 'react'
import { parseOptionalNumber } from './logic'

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
export function TextInput(props: { value: string; onCommit: (v: string) => void; placeholder?: string; width?: number | string; invalid?: boolean; title?: string }) {
  const [text, setText] = useState(props.value)
  useEffect(() => setText(props.value), [props.value])
  const commit = (): void => {
    if (text !== props.value) props.onCommit(text)
  }
  return (
    <input
      className={props.invalid ? 'invalid' : undefined}
      title={props.title}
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
export function WordList(props: { words: string[]; onChange: (words: string[]) => void; placeholder: string; minCount?: number }) {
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
            onClick={() => props.onChange(props.words.filter((x) => x !== w))}
          >
            ×
          </button>
        </span>
      ))}
      <input
        value={draft}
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
