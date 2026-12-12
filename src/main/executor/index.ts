/**
 * 页面适配层的主进程部分（D 路）。
 * - createPageBridge(webContents)：实现 @shared/adapter 的 PageBridge
 * - createExecutor({ bridge })：实现 @shared/engine 的 ActionExecutor（讲解、续弹、回复评论、发福袋、发券、改价）
 * - installPageAdapter(...)：集成时一步接好（见 ./wire 开头的说明）
 * - exportPageInventory(...)：开发时导出页面的按钮和结构清单
 */
export { createPageBridge, ClickAbortedError, type PageBridgeEx, type PageBridgeOptions, type PageWebContents } from './bridge'
export { createExecutor, type ExecStep, type ExecutorBridge, type ExecutorOptions } from './executor'
export { priceText, titlesMatch, type FlashBridge } from './flash'
export { COMMENT_INPUT, HOST_MESSAGE_INPUT, REPLY_MAX_CHARS, newComments, replyTextProblem, type ReplyBridge } from './reply'
export { SEEK_DEFAULTS, seekCartRow, type SeekBridge, type SeekOptions, type SeekResult } from './seek'
export {
  MISSING_GRACE_MS,
  NOT_LIVE_GRACE_MS,
  connectPageToEngine,
  createExplainTracker,
  createLiveClock,
  installPageAdapter,
  type ConnectOptions,
  type CurrentExplainEx,
  type EnginePort,
  type ExplainTracker,
  type InstallOptions,
  type LiveClock,
  type LiveStartSource,
  type PageConnection
} from './wire'
export { exportPageInventory, type ExportOptions, type InventoryFile } from './probe'
export { BAIYING_RULES, BAIYING_RULES_DRAFT, MOCK_RULES } from '../../preload/page/defaultRules'
export type { CartView, FormState, InputState, LocateTargetEx, ManualActionPayload, PageSnapshotEx, SetRulesResult } from '../../preload/page/protocol'
export type { PageInventory } from '../../preload/page/probe'
export type { ElementRule, FieldRule, FlagCondition, FlagRule, FormFieldRule, FormRule, InputRule, ListRule, RegionQuery, Rule, RuleSet, TextMatch, ValueRule } from '../../preload/page/rules'
