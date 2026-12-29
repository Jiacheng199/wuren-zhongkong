/**
 * 中控给主播发消息：底部固定一行预设，点一下就发；点“打字”这一行变成输入框，全部预设浮在上面。是人手动发的，暂停中、只读、没开播都能用。
 * 已经发出去的也浮在上面、排在预设上头：这一行和预设都不会因为发了、撤回了一条就换地方，双击不会点到别的
 * “弹商品信息”一直在这一行里（打字时在上面的预设后头）：提词屏整屏显示正在讲解的那一款的资料，没弹成就地说为什么（RD-0103）
 */
import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent } from 'react'
import type { ProductCardApi, ProductCardState } from '@shared/productCard'
import { PROMPTER_MESSAGE_MAX, type PrompterMessageLevel, type PrompterMessagesApi, type PrompterMessagesState, type PrompterPreset } from '@shared/prompterMessage'
import { cardRow } from './productCard'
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
  /** 弹商品信息。旧版主程序没有这个接口时 state 是 null，不显示按钮 */
  card?: { api: Pick<ProductCardApi, 'show' | 'hide'>; state: ProductCardState | null }
  now: number
  onOpenPrompter(): void
  onEditPresets(): void
}

export function PrompterMessageBar({ api, state, presets, card, now, onOpenPrompter, onEditPresets }: PrompterMessageBarProps) {
  const [open, setOpen] = useState(false)
  const [text, setText] = useState('')
  const [problem, setProblem] = useState<{ text: string; until: number } | null>(null)
  const input = useRef<HTMLInputElement>(null)
  const line = useRef<HTMLDivElement>(null)
  const sent = useRef<SentRow[]>([])
  const popped = useRef<SentRow | null>(null)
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
  const pop = (popped.current = cardRow(popped.current, card?.state ?? null, now))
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
  const showCard = (): void => {
    backToInput()
    void card?.api
      .show()
      .then((r) => (r.ok ? setProblem(null) : fail(r.message)))
      .catch(() => fail('没弹出去，再点一次'))
  }
  const hideCard = (): void => {
    backToInput()
    void card?.api.hide().catch(() => fail('没收起来，再点一次'))
  }

  const chips = presets.map((p) => (
    <button key={p.id} className={`pmsg-chip${p.level === 'urgent' ? ' is-urgent' : ''}`} title={`点一下就发到提词屏：${p.text}`} onClick={() => send(p.text, p.level, p.id)}>
      {p.text}
    </button>
  ))
  const expanded = open && state.screenOpen
  const cardButton = card?.state && (
    <button className="btn btn-small pmsg-card" title="提词屏整屏显示正在讲解的这一款的跟高、内里、克重、尺码建议这些，过几秒自己收起。再点一次重新计时" onClick={showCard}>
      弹商品信息
    </button>
  )
  // 软件自己弹、没弹成的原因也写在这里；和刚才点的那次比，哪个新写哪个
  const missed = card?.state?.missed
  const latest = missed && (!problem || missed.at + PROBLEM_MS > problem.until) ? { text: missed.message, until: missed.at + PROBLEM_MS } : problem
  const warning = expanded && draft.tooLong ? `最多 ${PROMPTER_MESSAGE_MAX} 个字，现在 ${draft.length} 个` : latest && now < latest.until ? latest.text : null

  return (
    <section className="pmsg" aria-label="给主播发消息" onKeyDown={(e) => e.key === 'Escape' && !isComposing(e) && setOpen(false)}>
      {(expanded || warning || pop || rows.length > 0) && (
        <div className="pmsg-float">
          <div className="pmsg-pop">
            {warning && (
              <div className="pmsg-warning" role="alert">
                {warning}
              </div>
            )}
            {pop && (
              <div className="pmsg-line">
                <div className={`pmsg-sent pmsg-popped${pop.goneAt === undefined ? '' : ' is-gone'}`} title={`${pop.text}\n${pop.title}`}>
                  <span className="pmsg-sent-text">{pop.text}</span>
                  <span className={`pmsg-sent-note tone-${pop.tone}`}>{pop.note}</span>
                  {/* 打字时“弹商品信息”在下面的预设里，地方小时会被挤没 */}
                  {pop.goneAt === undefined && expanded && (
                    <button className="pmsg-undo" title="再弹一次正在讲解的这一款，重新计时" onClick={showCard}>
                      再弹一次
                    </button>
                  )}
                  {pop.goneAt === undefined && (
                    <button className="pmsg-undo" aria-label="收起商品信息" onClick={hideCard}>
                      收起
                    </button>
                  )}
                </div>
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
                  {/* 地方小时只露出最后一行，所以放最后 */}
                  {cardButton}
                </div>
              </div>
            )}
          </div>
        </div>
      )}
      {!state.screenOpen ? (
        <div className="pmsg-line">
          <span className="pmsg-closed">提词屏没开，主播看不到</span>
          {cardButton}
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
              {cardButton}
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
