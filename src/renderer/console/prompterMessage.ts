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
}

/** 提词屏上现在的每一条，控制台上写什么。顺序和提词屏一样 */
export function sentRows(state: PrompterMessagesState, now: number): SentRow[] {
  return visibleMessages(state.messages, now).map((m) => ({ id: m.id, text: m.text, urgent: m.level === 'urgent', ...noteOf(m, state.screenOpen, now) }))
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
