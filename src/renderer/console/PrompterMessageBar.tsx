/**
 * 中控给主播发消息：底部固定一行预设，点一下就发；点“打字”这一行变成输入框，全部预设浮在上面。是人手动发的，暂停中、只读、没开播都能用。
 * 已经发出去的也浮在上面、排在预设上头：这一行和预设都不会因为发了、撤回了一条就换地方，双击不会点到别的
 */
import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent } from 'react'
import { PROMPTER_MESSAGE_MAX, type PrompterMessageLevel, type PrompterMessagesApi, type PrompterMessagesState, type PrompterPreset } from '@shared/prompterMessage'
import { draftState, holdGoneRows, type SentRow } from './prompterMessage'
import './prompterMessage.css'

/** “没发出去”这类说明留多久 */
const PROBLEM_MS = 8000

/** 拼音还没选字时的按键是给输入法的：回车是上屏，Esc 是取消选字 */
export const isComposing = (e: KeyboardEvent): boolean => e.nativeEvent.isComposing || e.keyCode === 229

export interface PrompterMessageBarProps {
  api: Pick<PrompterMessagesApi, 'send' | 'withdraw'>
  /** 旧版主程序没有这个接口时是 null，整行不显示 */
  state: PrompterMessagesState | null
  presets: readonly PrompterPreset[]
  now: number
  onOpenPrompter(): void
  onEditPresets(): void
}

export function PrompterMessageBar({ api, state, presets, now, onOpenPrompter, onEditPresets }: PrompterMessageBarProps) {
  const [open, setOpen] = useState(false)
  const [text, setText] = useState('')
  const [problem, setProblem] = useState<{ text: string; until: number } | null>(null)
  const input = useRef<HTMLInputElement>(null)
  const line = useRef<HTMLDivElement>(null)
  const sent = useRef<SentRow[]>([])
  useEffect(() => {
    if (open) input.current?.focus()
  }, [open])
  // 换到第二行的预设看不见，也别让 Tab 走到，不然回车会发出一句看不见的话。窗口宽窄会变，每次都重新看
  useLayoutEffect(() => {
    const chips = [...(line.current?.children ?? [])] as HTMLElement[]
    for (const c of chips) c.tabIndex = c.offsetTop > chips[0]!.offsetTop ? -1 : 0
  })
  if (!state) return null

  const rows = (sent.current = holdGoneRows(sent.current, state, now))
  const draft = draftState(text)
  const fail = (why: string): void => setProblem({ text: why, until: now + PROBLEM_MS })
  // 点完的按钮会变灰或者消失，焦点跟着丢：先放回输入框，接着打字、按 Esc 才有用
  const backToInput = (): void => input.current?.focus()
  const send = (value: string, level: PrompterMessageLevel, presetId?: string): void => {
    backToInput()
    void api
      .send({ text: value, level, ...(presetId ? { presetId } : {}) })
      .then((r) => {
        if (!r.ok) return fail(r.message)
        setProblem(null)
        // 等结果的这一会儿又接着打了字，就不清
        if (!presetId) setText((t) => (t.trim() === value ? '' : t))
      })
      .catch(() => fail('没发出去，再试一次'))
  }
  const sendDraft = (level: PrompterMessageLevel): void => {
    if (draft.canSend) send(draft.text, level)
  }
  const withdraw = (id: string): void => {
    backToInput()
    void api.withdraw(id).catch(() => fail('没撤回，再点一次'))
  }

  const chips = presets.map((p) => (
    <button key={p.id} className={`pmsg-chip${p.level === 'urgent' ? ' is-urgent' : ''}`} title={`点一下就发到提词屏：${p.text}`} onClick={() => send(p.text, p.level, p.id)}>
      {p.text}
    </button>
  ))
  const expanded = open && state.screenOpen
  const warning = expanded && draft.tooLong ? `最多 ${PROMPTER_MESSAGE_MAX} 个字，现在 ${draft.length} 个` : problem && now < problem.until ? problem.text : null

  return (
    <section className="pmsg" aria-label="给主播发消息" onKeyDown={(e) => e.key === 'Escape' && !isComposing(e) && setOpen(false)}>
      {(expanded || warning || rows.length > 0) && (
        <div className="pmsg-float">
          <div className="pmsg-pop">
            {warning && (
              <div className="pmsg-warning" role="alert">
                {warning}
              </div>
            )}
            {rows.length > 0 && (
              <div className="pmsg-line">
                {rows.map((r) => (
                  <div key={r.id} className={`pmsg-sent${r.goneAt === undefined ? '' : ' is-gone'}`} title={`${r.text}\n${r.title}`}>
                    <span className={`pmsg-sent-text${r.urgent ? ' is-urgent' : ''}`}>{r.text}</span>
                    <span className={`pmsg-sent-note tone-${r.tone}`}>{r.note}</span>
                    {r.goneAt === undefined && (
                      <button className="pmsg-undo" aria-label={`撤回：${r.text}`} onClick={() => withdraw(r.id)}>
                        撤回
                      </button>
                    )}
                  </div>
                ))}
              </div>
            )}
            {expanded && (
              <div className="pmsg-all">
                <div className="pmsg-chips">
                  {chips}
                  <button className="pmsg-edit" onClick={onEditPresets}>
                    {chips.length > 0 ? '改这些预设' : '加几句预设'}
                  </button>
                </div>
              </div>
            )}
          </div>
        </div>
      )}
      {!state.screenOpen ? (
        <div className="pmsg-line">
          <span className="pmsg-closed">提词屏没开，发了主播也看不到</span>
          <button className="btn btn-small" onClick={onOpenPrompter}>
            打开提词屏
          </button>
        </div>
      ) : (
        <div className="pmsg-line">
          {open ? (
            <>
              <input
                ref={input}
                className="op-input"
                value={text}
                placeholder="打一句话，回车就发"
                aria-label="给主播发一句话"
                onChange={(e) => setText(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && !isComposing(e)) sendDraft(e.ctrlKey ? 'urgent' : 'normal')
                }}
              />
              <button className="btn btn-small" disabled={!draft.canSend} onClick={() => sendDraft('normal')}>
                发送
              </button>
              <button className="btn btn-small pmsg-urgent" disabled={!draft.canSend} title="红底大字，显示 1 分钟（Ctrl + 回车）" onClick={() => sendDraft('urgent')}>
                紧急
              </button>
            </>
          ) : (
            <>
              <b className="pmsg-label">给主播</b>
              {chips.length > 0 ? <div ref={line} className="pmsg-chips">{chips}</div> : <span className="pmsg-none">没有预设，点“打字”直接写</span>}
            </>
          )}
          <button className="btn btn-small" aria-expanded={open} onClick={() => setOpen(!open)}>
            {open ? '收起' : '打字'}
          </button>
        </div>
      )}
    </section>
  )
}
