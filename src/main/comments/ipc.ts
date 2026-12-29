/**
 * 评论助手 ↔ 提词屏 的接线。约定还没进 src/shared，先在这里定义，集成会话挪过去：
 * - IPC 通道 → src/shared/ipc.ts 的 IPC
 * - CommentsConfig → src/shared/types.ts 的 SessionConfig.comments（可选字段）
 * - window.wzk.getComments / onComments → src/shared/ipc.ts 的 WzkApi，src/preload/console.ts 实现
 */
import { CONSOLE_COMMENTS_IPC, type ConsoleComment, type ManualReplyResult } from '@shared/consoleComments'
import type { CommentAssistant } from './assistant'
import type { CommentAssistantState, CommentRules, StandardAnswer } from './types'

export const COMMENT_IPC = {
  getState: 'comments:getState',
  stateChanged: 'comments:stateChanged'
} as const

/** 建议放进 SessionConfig 的字段：comments?: CommentsConfig */
export interface CommentsConfig {
  /** 标准答案库：问题类型或关键词 → 标准答案 */
  answers: StandardAnswer[]
  /** 归类关键词、敏感词表。不写就用默认值 */
  rules?: Partial<CommentRules>
}

/** 提词屏要的 window.wzk 方法 */
export interface CommentsApi {
  getComments(): Promise<CommentAssistantState>
  onComments(listener: (state: CommentAssistantState) => void): () => void
}

export interface IpcMainLike {
  handle(channel: string, handler: (...args: unknown[]) => unknown): void
  removeHandler(channel: string): void
}

/** 注册“取状态”，状态一变就广播给所有界面。返回解除接线的函数 */
export function wireCommentIpc(deps: {
  assistant: Pick<CommentAssistant, 'getState' | 'subscribe'>
  ipcMain: IpcMainLike
  broadcast: (channel: string, payload: unknown) => void
}): () => void {
  deps.ipcMain.handle(COMMENT_IPC.getState, () => deps.assistant.getState())
  const unsubscribe = deps.assistant.subscribe((state) => {
    try {
      deps.broadcast(COMMENT_IPC.stateChanged, state)
    } catch {
      // 界面窗口关了之类，不影响助手
    }
  })
  return () => {
    unsubscribe()
    deps.ipcMain.removeHandler(COMMENT_IPC.getState)
  }
}

/** 控制台的评论原话和手动回复：只认控制台窗口，只推给它。返回解除接线的函数 */
export function wireConsoleComments(deps: {
  assistant: Pick<CommentAssistant, 'getFeed' | 'subscribeFeed' | 'replyManually'>
  ipcMain: IpcMainLike
  isConsole: (sender: unknown) => boolean
  send: (channel: string, payload: ConsoleComment[]) => void
}): () => void {
  const fromConsole = (event: unknown): boolean => deps.isConsole((event as { sender?: unknown } | undefined)?.sender)
  deps.ipcMain.handle(CONSOLE_COMMENTS_IPC.get, (event) => (fromConsole(event) ? deps.assistant.getFeed() : []))
  deps.ipcMain.handle(CONSOLE_COMMENTS_IPC.reply, (event, input): Promise<ManualReplyResult> | ManualReplyResult =>
    fromConsole(event) ? deps.assistant.replyManually(input) : { ok: false, message: '只能在控制台上回复' }
  )
  const unsubscribe = deps.assistant.subscribeFeed((rows) => {
    try {
      deps.send(CONSOLE_COMMENTS_IPC.changed, rows)
    } catch {
      // 控制台正好关了之类，不影响助手
    }
  })
  return () => {
    unsubscribe()
    deps.ipcMain.removeHandler(CONSOLE_COMMENTS_IPC.get)
    deps.ipcMain.removeHandler(CONSOLE_COMMENTS_IPC.reply)
  }
}
