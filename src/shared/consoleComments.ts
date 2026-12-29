/**
 * 控制台上的观众评论和手动回复（RD-0026）。带原话和昵称，只推给控制台窗口、只放内存，
 * 不并进 comments:stateChanged 那份广播给所有界面的状态。
 */
export const CONSOLE_COMMENTS_IPC = {
  get: 'consoleComments:get',
  changed: 'consoleComments:changed',
  reply: 'consoleComments:reply'
} as const

/** 控制台上最多列几条 */
export const CONSOLE_COMMENTS_KEEP = 30
/** 百应回复框的上限，“@昵称 ”算在内；超过会整条拒收（CLAUDE.md 第 39 条） */
export const PLATFORM_REPLY_MAX = 50

export interface ConsoleComment {
  id: string
  at: number
  /** 没读到昵称就没有 */
  user?: string
  text: string
  /** 处理结果：已回复、没回的原因 */
  status: string
  replied?: true
  /** @ 的时候用的昵称；读不到、太长 @ 不了的没有 */
  mention?: string
  /** 昵称里有一长串数字，@ 了可能发不出去：默认不带（RD-0104） */
  mentionRisky?: true
  /** 手动回复这会儿没发成的原因。后来看到发出去了就没有了 */
  problem?: string
}

export interface ManualReplyInput {
  id: string
  text: string
  /** 前面带“@昵称 ” */
  mention: boolean
}

export interface ManualReplyResult {
  ok: boolean
  /** 没发成的原因，给运营看 */
  message?: string
  /** 已经到页面上发过了：之后的结果会变，看列表里这条的 problem 和 replied */
  tried?: true
}

/** 要发出去的文字。界面数字数、主进程发送用同一份：换行并成空格，去掉控制字符和首尾空白 */
export function composeReply(text: string, mention?: string): { body: string; full: string; length: number } {
  const body = text.replace(/\s+/g, ' ').replace(/\p{Cc}/gu, '').trim()
  const full = mention === undefined ? body : `@${mention} ${body}`
  return { body, full, length: [...full].length }
}
