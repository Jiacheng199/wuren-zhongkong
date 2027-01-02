/**
 * 引擎（调度与规则）对主进程内其他模块的接口。
 * 实现在 src/main/engine（A 路）。语音、时间轴只调 submit；页面执行由 ActionExecutor 提供（D 路）。
 */
import type { ActionKind, ActionRecord, ActionRequest, Alert, EngineState, LogEntry, SessionConfig, TakeoverSource, UpcomingItem } from './types'

export interface ExecResult {
  ok: boolean
  /** 执行后有没有回读页面并确认结果 */
  verified: boolean
  detail?: string
  /** 这次没有动页面，是为了让着运营（运营正在滚动或点页面）而跳过的；不算失败，不计入“连续失败” */
  skipped?: boolean
  /** 后台护栏在发出输入前拦下的原因，仅与 skipped 一起使用 */
  guardBlockKey?: string
  /**
   * 页面这会儿点不了（列表刚滚完、整层还锁着，或者被弹窗、浮层挡住），等过了还是不行，一下都没点。
   * 算失败、要告警，但页面没有被动过，不计入“连续几次没成功”，也不停掉这个商品的自动执行
   */
  pageBusy?: boolean
  /** 回复资料失效，未按回车，不计入连续失败或本场回复条数 */
  replyBlocked?: true
  /** 已经按过回车，但说不准发没发出去：同一句话不能马上再发 */
  pressed?: boolean
  /** 按过回车、正在回读时给运营点的讲解让路了：没确认，但不算没发出去，不计入连续失败 */
  yielded?: boolean
  /**
   * 按过回车、还没在评论列表里看到（RD-0104）：引擎收下这次结果以后调它，接着只读地看一会儿，给出最后的结果。
   * 不点不输入，不占执行的位置，后面的讲解、续弹照常
   */
  later?: () => Promise<ExecResult>
}

/** 运营在控制台手动回复一条评论（RD-0026） */
export interface OperatorReply {
  /** 观众的原话，记日志用 */
  comment: string
  /** 要发出去的全文，可能带“@昵称 ” */
  replyText: string
  /** 去掉“@昵称 ”的正文，日志里写它 */
  replyBody: string
  /** 给人看的一句话，不带昵称 */
  summary: string
  /** 同一条评论原来那张卡片的编号：这次发的时候一起作废 */
  replaces?: string
}

/** 输入和回车前重新核对回复资料，不能发时返回原因。只在主进程传递。 */
export type ReplyGuard = () => string | undefined

/** 真正去页面上操作的一方。引擎保证：暂停时不调用、调用间隔 ≥ minClickIntervalMs。 */
export interface ActionExecutor {
  /** signal 被中止时（一键接管）必须立刻停手，不再发任何点击 */
  execute(record: ActionRecord, signal: AbortSignal, replyGuard?: ReplyGuard): Promise<ExecResult>
}

export interface Engine {
  getState(): EngineState
  /** 语音收到同号口令时，核对百应后台是否已经就绪 */
  backgroundReady?(): boolean
  /** 状态一变就回调；返回取消订阅的函数 */
  subscribe(listener: (state: EngineState) => void): () => void

  /** 评论回复可以传 stillValid，排队结束、输入和回车前核对资料。函数只留在主进程。 */
  submit(request: ActionRequest, stillValid?: () => boolean): ActionRecord
  confirm(id: string): void
  /** why：不是运营点的取消要写明原因（主播改口时，语音把还在倒数的收回来）。不写就是运营取消 */
  cancel(id: string, why?: string): void
  /** 时间轴（C 路）告诉引擎未来 5 分钟内要做什么，控制台据此显示“即将执行” */
  setUpcoming(items: UpcomingItem[]): void
  /** 运营在控制台跳过某一条；时间轴从 getState().upcoming 里读 skipped */
  skipUpcoming(id: string): void
  /**
   * 运营在控制台的操作台上点了某一行的“讲解”（后台操作页第 1 步）。这是运营本人的操作，由软件代点：
   * 不出确认卡片、不倒数，但照样走执行器、回读、记日志（reason 是 { type: 'manual', by: 'operator' }）。
   * 暂停中拒绝（先恢复）；两次页面点击间隔 ≥ 1 秒照旧。还没实现时为 undefined。
   */
  explainByOperator?(cartIndex: number): { ok: boolean; message?: string }
  /**
   * 运营在控制台手动回复一条评论，由软件代发：不出卡片、不倒数，不看自动回复开没开、发送间隔和单场上限，但计入已发条数。
   * 暂停、只读、没开播、同一句话正在发或 60 秒内刚发过时拒绝。收下了返回动作编号，结果看 state.recent。
   */
  replyByOperator?(reply: OperatorReply): { ok: true; id: string } | { ok: false; message: string }
  /**
   * 运营在控制台点了某条告警的“×”：把这一条从 state.alerts 里拿掉，记一条日志。只是不再显示，
   * 不改变任何状态（不恢复、不解除停用）；同样的问题再出现会重新告警。找不到这个 id 时什么都不做。还没实现时为 undefined。
   */
  dismissAlert?(id: string): void
  /** 运营在控制台点“停止持续讲解”；恢复后还在等着接的，也不再等 */
  stopKeepExplain(): void
  /**
   * 主播提到了正在讲解的这个号（不用再切）：持续讲解开着却没在续弹，就接上。
   * 核对不到、运营点过停止、连续没成功停掉的都不接。接上了返回 true。
   */
  keepMentioned?(cartIndex: number): boolean

  /** 一键接管：1 秒内停下全部自动操作，正在倒数、等确认、执行中的全部取消 */
  takeover(source: TakeoverSource): void
  /** 只能由运营在控制台点“恢复”，不能自动恢复 */
  resume(): void

  /** 页面适配层发现运营手动点了同类按钮：同类动作在 manualPrioritySec 内不自动执行 */
  noteManualAction(kind: ActionKind): void
  /** 页面适配层上报的页面状态变化 */
  reportPage(patch: Partial<Pick<EngineState, 'currentExplain' | 'onlineCount' | 'liveStartedAt' | 'liveStartSource' | 'cart' | 'cartPartial' | 'cartUpdatedAt'>>): void
  /**
   * 直播大屏上读到的在线人数；断开、过期传 undefined。只在直播中、百应页面自己读不到时用来填 state.onlineCount，
   * 页面读得到就以页面的为准（RD-0027）。
   */
  reportScreenOnline(count: number | undefined): void
  reportMic(mic: EngineState['mic']): void
  raiseAlert(alert: Omit<Alert, 'id' | 'at'>): void
  /** 不带 key 只清没有 key 的那些；有 key 的要带上同一个 key 才清，免得清掉别人提的、还没解决的 */
  clearAlert(code: Alert['code'], key?: string): void

  setConfig(config: SessionConfig): void
  setExecutor(executor: ActionExecutor): void
}

export interface LogStore {
  append(entry: Omit<LogEntry, 'id' | 'at'> & { at?: number }): LogEntry
  recent(limit: number): LogEntry[]
  /** 删除早于 90 天的记录 */
  prune(now?: number): void
}
