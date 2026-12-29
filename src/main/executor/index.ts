/**
 * 页面适配层的主进程部分（D 路）。
 * - createPageBridge(webContents)：实现 @shared/adapter 的 PageBridge
 * - createExecutor({ bridge })：实现 @shared/engine 的 ActionExecutor（讲解、续弹、回复评论、发福袋、发券、改价）
 * - installPageAdapter(...)：集成时一步接好（见 ./wire 开头的说明）
 * - exportPageInventory(...)：开发时导出页面的按钮和结构清单
 * - createRenderWatch(...)：帧心跳，看收在后台的页面还在不在刷新（见 ./renderWatch 开头的说明）
 * - 商品列表：installPageAdapter 会把拼好的商品列表报给引擎（EngineState.cart）；传 sweep 时空闲慢慢滚一遍补全（./cartSweep）
 * - 该调出页面的信号：installPageAdapter 的 onSummonNeeded（登录失效、跳到别处、按钮被弹窗挡住）
 */
export { createPageBridge, ClickAbortedError, type PageBridgeEx, type PageBridgeOptions, type PageWebContents } from './bridge'
export { IDLE_MODAL_DEFAULTS, createIdleModalDismisser, type IdleModalDismisser, type IdleModalDismisserOptions } from './idleModalDismiss'
export { createExecutor, type CoveredInfo, type ExecStep, type ExecutorBridge, type ExecutorOptions } from './executor'
export { RENDER_STALL_MS, createRenderWatch, type RenderRecoverInfo, type RenderStallInfo, type RenderStatus, type RenderWatch, type RenderWatchContents, type RenderWatchOptions } from './renderWatch'
export { STALL_PAUSE_MS, createStallGuard, type StallGuard, type StallGuardOptions } from './stallGuard'
export { createCartCatalog, type CartCatalog, type CatalogRow } from './cartCatalog'
export { SWEEP_DEFAULTS, createCartSweeper, type CartReadCode, type CartReadStatus, type CartSweepBridge, type CartSweeper, type CartSweepOptions, type SweepResult } from './cartSweep'
export { priceText, titlesMatch, type FlashBridge } from './flash'
export { COMMENT_INPUT, HOST_MESSAGE_INPUT, REPLY_MAX_CHARS, newComments, replyTextProblem, type ReplyBridge } from './reply'
export { SEEK_DEFAULTS, seekCartRow, type SeekBridge, type SeekOptions, type SeekResult } from './seek'
export {
  CART_REFRESH_MS,
  MISSING_GRACE_MS,
  NOT_CONSOLE_GRACE_MS,
  NOT_LIVE_GRACE_MS,
  attachCartSweeper,
  connectPageToEngine,
  createExplainTracker,
  createLiveClock,
  installPageAdapter,
  type CartSweepSettings,
  type ConnectOptions,
  type CurrentExplainEx,
  type EnginePort,
  type ExplainTracker,
  type InstallOptions,
  type LiveClock,
  type LiveStartSource,
  type PageAdapter,
  type PageConnection,
  type SummonReason,
  type SummonSignal
} from './wire'
export { exportPageInventory, type ExportOptions, type InventoryFile } from './probe'
export { BAIYING_RULES, BAIYING_RULES_DRAFT, MOCK_RULES } from '../../preload/page/defaultRules'
export type { CartView, FormState, FrameBeat, InputState, LocateResultEx, LocateTargetEx, ManualActionPayload, PageSnapshotEx, SetRulesResult } from '../../preload/page/protocol'
export type { PageInventory } from '../../preload/page/probe'
export type { ElementRule, FieldRule, FlagCondition, FlagRule, FormFieldRule, FormRule, InputRule, ListRule, RegionQuery, Rule, RuleSet, TextMatch, ValueRule } from '../../preload/page/rules'
