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
export { createCommentAssistant, type CommentAssistant, type CommentAssistantOptions, type CommentRecorderPort } from './assistant'
export { createCommentRecorder, type CommentRecorder, type CommentRecorderOptions, type LiveStartSource, type RecordEntry, type RecorderFs } from './recorder'
export { RECORD_COLUMNS } from './csv'
export { createReplyProposer, DEFAULT_MAX_COMMENT_AGE_SEC, DEFAULT_REPLY_COOLDOWN_SEC, isSendableAnswer, looksLikeQuestion, isIgnoredNickname, matchReplyAnswer, mentionName, WILDCARD, type ReplyEnginePort, type ReplyProposer, type ReplyThrottle } from './replies'
export { findStandardAnswer, matchAnswerByKeyword, notConfiguredSuggester } from './answers'
export { classifyComment, compileFlags, DEFAULT_COMMENT_RULES, extractCartIndex, mergeRules, normalizeText } from './rules'
export { COMMENT_IPC, wireCommentIpc, wireConsoleComments, type CommentsApi, type CommentsConfig } from './ipc'
export * from './types'
export {
  buildReplyMessages,
  chatCompletionsUrl,
  createLimitedModel,
  createOpenAiCompatibleModel,
  notConfiguredModel,
  parseReplyOutput,
  REPLY_SYSTEM_PROMPT,
  testReplyModel,
  usableApi,
  type LimitedModel,
  type LimitedModelOptions,
  type ModelApi,
  type ReplyModel,
  type ReplyModelInput,
  type ReplyModelOutput
} from './model'
export { createModelSuggester } from './suggest'
export { avoidWords, buildModelInput, productIndexText, productsByName, shopAvoidText, splitAvoid, type KnowledgeContext } from './knowledge'
export { BANNED_REPLY_WORDS, validateModelReply, type ReplyContext, type ReplyModelStatus } from './replies'
