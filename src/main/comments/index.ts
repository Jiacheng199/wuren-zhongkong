/**
 * 评论助手（F4，L 路）。只读评论、归类高频问题、给建议回复、标红敏感评论。
 *
 * 集成时在 src/main/index.ts 里（installPage 拿到页面桥之后）：
 *
 *   import { createCommentAssistant, wireCommentIpc } from './comments'
 *   const comments = createCommentAssistant({
 *     onComment: (l) => bridge.onComment(l),
 *     getAnswers: () => config.get().comments?.answers,
 *     getRules: () => config.get().comments?.rules
 *   })
 *   wireCommentIpc({ assistant: comments, ipcMain, broadcast })
 *   // 退出时 comments.stop()
 */
export { createCommentAssistant, type CommentAssistant, type CommentAssistantOptions } from './assistant'
export { findStandardAnswer, matchAnswerByKeyword, notConfiguredSuggester } from './answers'
export { classifyComment, compileFlags, DEFAULT_COMMENT_RULES, extractCartIndex, mergeRules, normalizeText } from './rules'
export { COMMENT_IPC, wireCommentIpc, type CommentsApi, type CommentsConfig } from './ipc'
export * from './types'
