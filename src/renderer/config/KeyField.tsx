/** 一项只写不读的密钥：看得到填没填，能填写、更换、清除，看不到原文。“这台电脑”一页的几处密钥共用 */
import { useState, type ReactNode } from 'react'
import type { Tone } from './computer'
import './computer.css'

export function KeyField(props: {
  label: string
  desc?: ReactNode
  /** 这台电脑上存了没有 */
  has: boolean
  canStore: boolean
  busy: boolean
  /** 不传就是“已填写”“还没填” */
  state?: { tone: Tone; text: string }
  placeholder: string
  /** 输入框旁边的按钮，默认“保存密钥” */
  saveLabel?: string
  clearConfirm: string
  /** 存好了返回 true，输入框收起来；没存成返回 false，留着让人改 */
  onSave: (text: string) => Promise<boolean>
  onClear: () => void
  /** 填好以后多出来的按钮 */
  extra?: ReactNode
}) {
  const [editing, setEditing] = useState(false)
  const [text, setText] = useState('')
  const state = props.state ?? (props.has ? { tone: 'ok' as const, text: '已填写' } : { tone: 'muted' as const, text: '还没填' })
  const close = (): void => {
    setEditing(false)
    setText('')
  }
  const save = (): void => {
    if (props.busy || !text.trim()) return
    void props.onSave(text.trim()).then((ok) => ok && close())
  }
  return (
    <div className="ui-row">
      <div className="ui-row-main cp-wrap">
        <span className="ui-row-text">
          <b>{props.label}</b>
          {props.desc && <small>{props.desc}</small>}
        </span>
        <span className="ui-row-ctl">
          {props.canStore && <span className={`cp-${state.tone}`}>{state.text}</span>}
          {props.canStore && !editing && (
            <>
              {props.has && props.extra}
              <button type="button" aria-label={`${props.has ? '更换' : '填写'}${props.label}`} onClick={() => setEditing(true)}>
                {props.has ? '更换' : '填写'}
              </button>
              {props.has && (
                <button type="button" className="danger" aria-label={`清除${props.label}`} disabled={props.busy} onClick={() => window.confirm(props.clearConfirm) && props.onClear()}>
                  清除
                </button>
              )}
            </>
          )}
        </span>
      </div>
      {!props.canStore && <p className="cp-line cp-warn">这台电脑不能加密保存密钥，所以这里填不了。</p>}
      {props.canStore && editing && (
        <div className="ui-row-extra cp-key-edit">
          <input
            type="password"
            autoComplete="off"
            spellCheck={false}
            autoFocus
            aria-label={props.label}
            placeholder={props.placeholder}
            value={text}
            onChange={(e) => setText(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') save()
              if (e.key === 'Escape') close()
            }}
          />
          <button type="button" className="primary" disabled={props.busy || !text.trim()} onClick={save}>
            {props.saveLabel ?? '保存密钥'}
          </button>
          <button type="button" onClick={close}>
            取消
          </button>
        </div>
      )}
    </div>
  )
}
