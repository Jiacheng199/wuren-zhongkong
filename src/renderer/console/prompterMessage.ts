/** 控制台底部“给主播发消息”那一行上写什么。纯函数，不碰 React、不碰 window */
import { PROMPTER_MESSAGE_ACK_MS, PROMPTER_MESSAGE_MAX, visibleMessages, type PrompterMessage, type PrompterMessagesState } from '@shared/prompterMessage'

interface Note {
  note: string
  tone: 'ok' | 'warn' | 'muted'
  title: string
}

export interface SentRow extends Note {
  id: string
  text: string
  urgent: boolean
  /** 撤回或到点的时间：已经不在提词屏上，只是原地再留一会儿 */
  goneAt?: number
}

/** 撤回、到点以后原地再留多久。马上收起来的话，底下的“讲解”会露到鼠标底下，双击“撤回”的第二下就把商品切了 */
export const SENT_GONE_MS = 1500

/** 提词屏上现在的每一条，控制台上写什么。顺序和提词屏一样 */
export function sentRows(state: PrompterMessagesState, now: number): SentRow[] {
  return visibleMessages(state.messages, now).map((m) => ({ id: m.id, text: m.text, urgent: m.level === 'urgent', ...noteOf(m, state.screenOpen, now) }))
}

/** 在 sentRows 上接着上次画的：撤回、到点的原地留一会儿；被新消息挤下去的、同一句重发换掉的不留 */
export function holdGoneRows(prev: readonly SentRow[], state: PrompterMessagesState, now: number): SentRow[] {
  const rows = sentRows(state, now)
  const held = prev.flatMap((p): SentRow[] => {
    const row = rows.find((r) => r.id === p.id)
    if (row) return [row]
    if (p.goneAt !== undefined) return now - p.goneAt < SENT_GONE_MS ? [p] : []
    const m = state.messages.find((x) => x.id === p.id)
    if (m ? now < m.until : rows.some((r) => r.text === p.text && r.urgent === p.urgent)) return []
    return [{ ...p, note: m ? '到时间了' : '已撤回', tone: 'muted', title: '提词屏上已经没有了', goneAt: now }]
  })
  if (held.every((r) => r.goneAt === undefined)) return rows
  return [...held, ...rows.filter((r) => !held.some((h) => h.id === r.id))].slice(0, 2)
}

function noteOf(m: PrompterMessage, screenOpen: boolean, now: number): Note {
  if (!screenOpen) return { note: '提词屏关了', tone: 'warn', title: '提词屏已经关掉，主播看不到这条；到时间前重新打开会接着显示' }
  if (m.shownAt !== undefined) {
    // 界面的时钟会晚一点，刚发出去时别写成多一秒
    const left = Math.ceil((m.until - Math.max(now, m.at)) / 1000)
    return { note: `剩 ${left} 秒`, tone: 'ok', title: '已经显示在提词屏上；主播看没看到，软件不知道' }
  }
  if (now - m.at < PROMPTER_MESSAGE_ACK_MS) return { note: '正在显示…', tone: 'muted', title: '已经发给提词屏，等它画出来' }
  return { note: '没显示出来', tone: 'warn', title: '提词屏没有画出这条：可能最小化了，或者被别的窗口挡住' }
}

export interface Draft {
  text: string
  length: number
  canSend: boolean
  tooLong: boolean
}

/** 字数按字算，一个表情算一个，和主进程一致 */
export function draftState(raw: string): Draft {
  const text = raw.trim()
  const length = [...text].length
  return { text, length, canSend: length > 0 && length <= PROMPTER_MESSAGE_MAX, tooLong: length > PROMPTER_MESSAGE_MAX }
}
