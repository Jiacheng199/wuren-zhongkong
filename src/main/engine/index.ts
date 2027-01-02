/**
 * 引擎：档位（提示 / 确认 / 自动）、倒数、确认过期、一键接管、护栏、限速排队、回查、操作日志。
 * 接口见 @shared/engine。这里不 import electron；时间、定时器、日志存储都从参数注入，方便用假时钟测试。
 *
 * 一个动作的一生：
 *   submit → 护栏检查 →（拦下 blocked）
 *                     →（提示档 hinted：只记一条，不碰页面）
 *                     →（确认档 pendingConfirm：等运营确认，过期作废 expired）
 *                     →（自动档 countdown：倒数 3 秒，可取消）
 *   确认 / 倒数到点 → executing（排队，两次调用执行器之间至少隔 minClickIntervalMs）
 *                   → succeeded / failed（失败或回读对不上：告警，并停掉该商品或该动作的自动执行）
 *   一键接管：以上全部取消，正在执行的用 AbortSignal 叫停；之后不再调用执行器，直到运营点“恢复”。
 *
 * 持续讲解（CLAUDE.md 已定的第 8 条，“只有提示和确认两档”的唯一例外）：
 *   某个商品讲解成功后，按配置的间隔直接向执行器发 explainPop（点这一行的“弹出讲解卡”），不进待确认、不倒数。
 *   照样守限速和人工优先（顺延，不丢）；连续 2 次没成功就停并告警；
 *   换品、页面上不再讲解、一键接管、下播、运营点停止、配置关掉、F2 降到提示或关闭，都会停。
 *   接管后恢复不会自己接着续弹；启动时一律为空（不落盘）。
 *
 * 回复评论 replyComment（CLAUDE.md 已定的第 9 条）：档位不看 levels，看 config.commentReply。
 *   没打开就拦下；确认档等运营确认才发；自动档（默认不开）倒数 3 秒可取消。
 *   文字 1–100 字、发送间隔、单场上限、同一段文字 60 秒内不重复；连续 2 次没发出去就停用，接管后再恢复才重新打开。
 *   自动档（第 14 条，2026-12-13 起放开）：配置里选了 auto 就认，不看 allowAuto；连续 2 次没发出去，本场退回确认档。
 *   按了回车、评论列表里还没看到（RD-0104）：先记失败、告警、计数，执行器接着只读地看；后来看到了就改成成功、收掉告警、不算失败，
 *   因为它停用的重新打开；一直没有就写没发出去。都不重发。
 *
 *   运营在控制台手动回复 replyByOperator（RD-0026）：不出卡片、不倒数，不看开没开、间隔和单场上限，但计入条数；
 *   没发成只告警，不算进上面的连续失败，发成了也不解除停用。
 *
 * 听到口令直接讲解（第 13 条）：config.voiceDirectExplain.enabled 打开时，语音触发、商品表里能确定是哪个商品、
 *   本来会出确认卡片的讲解，不进待确认、不倒数，直接排队执行（记录的 level 记成 auto，在“最近操作”里能看到）。
 *   暂停、限速、人工优先、去重照旧；连续 2 次没成功就告警，本场退回确认档。
 *
 * 操作台点讲解 explainByOperator（后台操作页第 1 步）：运营本人的操作，不出卡片、不倒数，直接排队交给执行器；
 *   算“运营手动点过讲解”（10 秒内自动讲解让路）；照样限速、回读、记日志，成功后衔接持续讲解。
 *
 * 已经在讲解的商品，运营再点“讲解”（操作台，或确认了一张指向它的卡片）：页面上再点“讲解”会变成取消讲解，
 *   所以改成再弹一次讲解卡（explainPop），弹成后接上持续讲解（配置里开了的话）。
 *   那一行滚出屏幕、恢复后等着续弹（“现在接上”），这会儿核对不了的也一样：到页面上看，它不在讲解就不点，绝不点“讲解”换掉正在讲的商品。
 * 暂停恢复后自动接上持续讲解（2026-12-14 用户定，所有接管来源都一样，包括启动、崩溃重启）：恢复时持续讲解开着、
 *   还在直播、页面上回读到有商品正在讲解并且核对过，就接上它（等一个完整间隔再弹）；暂停期间运营点过“停止”的不接。
 *   恢复本身仍然只能由运营手动点。
 *
 * 没有导入商品表时，只能按页面序号认商品：页面列表里有这个序号、并有商品编号或可核对的行标识和标题，就算能确定
 *   是哪个商品（不管多久以前读到的：真实页面是虚拟列表，屏幕外的行都是很早读到的），自动档和听到口令直接讲解照常执行；
 *   商品编号钉在记录上，执行器点之前滚到这一行重新读并核对，这一行换了商品就不点——这才是真正的保险。
 *   这一行缺少可核对的标识、列表里没有这个序号、还没读到列表：照旧出卡片。说明里都写明按页面第 N 号。
 */
import type { ActionExecutor, Engine, ExecResult, LogStore, OperatorReply, ReplyGuard } from '@shared/engine'
import {
  DEFAULT_LIMITS,
  type ActionKind,
  type ActionRecord,
  type ActionRequest,
  type ActionStatus,
  type Alert,
  type AutomationLevel,
  type EngineState,
  type FeatureId,
  type PageRowTarget,
  type Product,
  type SessionConfig,
  type TakeoverSource
} from '@shared/types'

/** 自动档执行前的倒数（安全护栏第 3 条），固定 3 秒 */
export const COUNTDOWN_MS = 3000
/** “最近操作”保留条数 */
export const RECENT_MAX = 20
const MIN_CLICK_INTERVAL_FLOOR_MS = 1000
/** 持续讲解的续弹间隔下限：10 秒 */
export const KEEP_EXPLAIN_MIN_INTERVAL_MS = 10_000
const KEEP_EXPLAIN_DEFAULT_INTERVAL_SEC = 60
/** 回复评论：发送间隔下限 10 秒 */
export const REPLY_MIN_INTERVAL_MS = 10_000
const REPLY_DEFAULT_INTERVAL_SEC = 30
const REPLY_DEFAULT_MAX_PER_SESSION = 60
/** 回复评论：文字最多多少个字 */
export const REPLY_MAX_CHARS = 100
/** 回复评论：同一段文字多久内不重复发 */
export const REPLY_SAME_TEXT_MS = 60_000
/** 回复评论：连续几次没发出去就停用 */
export const REPLY_MAX_FAILS = 2
const REPLY_HALT_KEY = 'replyComment'
/** 页面这阵子点不了、回复没发的告警 */
const REPLY_BUSY_ALERT_KEY = 'replyBusy'
/** 运营手动回复没发成的告警，后面接动作编号：还说不准的那条，不能被下一条顶掉、收掉 */
const OPERATOR_REPLY_ALERT_KEY = 'operatorReply:'
/** 告警、日志里写给运营看的功能名 */
const FEATURE_LABEL = { F1: '改价', F2: '讲解', F3: '福袋和券' } as const
/** 本场退回确认档的两项（getHalted() 里能查到；恢复不解除，新的一场或运营重新打开才解除） */
const DIRECT_FALLBACK_KEY = 'voiceDirectExplain'
/** 停掉、退回这类一直有效的告警各用自己的 key（按商品停的用 haltKey），别被后面“这次没点成”的顶掉 */
const DIRECT_ALERT_KEY = 'directExplain'
const KEEP_ALERT_KEY = 'keepExplain'
const LOG_ALERT_KEY = 'logWrite'
const REPLY_AUTO_FALLBACK_KEY = 'commentReplyAuto'
/** 直接讲解连续几次没成功就退回确认档 */
export const DIRECT_EXPLAIN_MAX_FAILS = 2
const DIRECT_NOTE = '听到口令直接执行（没有出确认卡片）'
/** 页面商品列表多久没更新算旧：旧了就不拿它判断“页面上有没有这一行” */
export const CART_STALE_MS = 30_000
/** 商品列表内容没变时，cartUpdatedAt 至少隔这么久才往外通知一次（页面每零点几秒读一次，不必每次都广播） */
export const CART_TOUCH_MS = 5_000
/** 续弹连续几次没成功就停 */
export const KEEP_EXPLAIN_MAX_FAILS = 2
/** 恢复时核对不到谁在讲解，最多等这么久 */
export const KEEP_WAIT_MAX_MS = 10 * 60_000

export interface EngineTimers {
  setTimeout(fn: () => void, ms: number): unknown
  clearTimeout(handle: unknown): void
}

export interface EngineOptions {
  /** 当前时间（毫秒）。默认 Date.now */
  now?: () => number
  /** 定时器。默认用全局的 setTimeout / clearTimeout */
  timers?: EngineTimers
  /** 操作日志存储（src/main/store 的 createLogStore）。不传就不落盘 */
  logStore?: LogStore
  executor?: ActionExecutor
  /** 控制台轮询的状态可能已过时，确认前按当前后台状态判断 */
  backgroundReady?: () => boolean
  /**
   * 是否放开自动档（倒数后自动执行）。默认 false：配置或请求里写了 auto 也一律降成“确认”。
   * 软件里传 true（CLAUDE.md 第 17 条，2026-12-14）：运营在开播配置里手动选了“自动”才会走自动档。
   */
  allowAuto?: boolean
  /** 执行器多久不返回算超时（叫停、告警、停掉后续自动执行）。默认 15 秒 */
  execTimeoutMs?: number
  /** 启动时“已暂停”的原因。默认 startup；上次异常退出后重启传 crashRecovery */
  initialPausedBy?: TakeoverSource
}

/** 接口约定之外多给的两个方法（集成时想不想进 @shared/engine 由集成会话定） */
export interface EngineExtras {
  /**
   * 因为执行失败 / 回读对不上而被停掉自动执行的项：key → 原因。
   * 也包含“本场退回确认档”的两项：voiceDirectExplain（听到口令直接讲解）、commentReplyAuto（回复评论自动发送）；
   * 这两项恢复时不解除，新的一场、或运营在配置里重新打开 / 重新选自动发送才解除。
   */
  getHalted(): Record<string, string>
  /** 解除全部停用（resume() 也会解除） */
  clearHalted(): void
  /** 有动作正在页面上执行，或者排着队马上要执行（含自动续弹）。它们不在 state.pending 里，自动续弹连 state.recent 里也没有，要问这里 */
  isExecuting(): boolean
  /** 运营在控制台点“停止持续讲解”：不取消页面上的讲解，只是不再续弹 */
  stopKeepExplain(): void
  /**
   * 运营明确要求“对正在讲解的这个商品开始持续讲解”（接管后恢复、或点过停止之后想接着续，又不想重新讲解一次）。
   * 条件和自动启动一样：已恢复运行、配置里开了、F2 是确认档、页面上有正在讲解的商品。启动了返回 true。
   */
  startKeepExplain(): boolean
  keepMentioned(cartIndex: number): boolean
  /** 运营在操作台上点了某一行的“讲解”。@shared 的接口里现在是可选的，这里是必需 */
  explainByOperator(cartIndex: number): { ok: boolean; message?: string }
  replyByOperator(reply: OperatorReply): { ok: true; id: string } | { ok: false; message: string }
  /** 运营在控制台关掉一条告警。@shared 的接口里现在是可选的，这里是必需 */
  dismissAlert(id: string): void
}

type KeepState = NonNullable<EngineState['keepExplain']>

/** direct：听到口令直接讲解，不进待确认、不倒数，直接排队执行 */
type Verdict = { block: string; alert?: Omit<Alert, 'id' | 'at'> } | { level: AutomationLevel | 'direct'; note?: string }

interface Run {
  id: string
  controller: AbortController
  timeout?: unknown
}

type StoreInput = Parameters<LogStore['append']>[0]
/** skipUpcoming 还不在 @shared 的 LogEntry.kind 里，先在这里顶上 */
type LogInput = Omit<StoreInput, 'kind'> & {
  kind: StoreInput['kind'] | 'skipUpcoming'
  /** 回复评论发出去的文字。@shared 的 LogEntry 里还没有这个字段，先在这里顶上 */
  replyText?: string
  /** 这个动作实际走的档位（直接讲解记 auto）。@shared 的 LogEntry 里还没有这个字段 */
  level?: AutomationLevel
}

const TAKEOVER_LABEL: Record<TakeoverSource, string> = {
  hotkey: '快捷键',
  button: '控制台按钮',
  voice: '主播口令',
  offline: '断网',
  crashRecovery: '崩溃后重启',
  startup: '启动',
  pageSummoned: '查看百应页面'
}

const LEVEL_RANK: Record<AutomationLevel, number> = { hint: 0, confirm: 1, auto: 2 }
const isFlash = (kind: ActionKind): boolean => kind === 'flashStart' || kind === 'flashEnd'
const isGrant = (kind: ActionKind): boolean => kind === 'grantLuckyBag' || kind === 'grantCoupon'
const isWaiting = (status: ActionStatus): boolean => status === 'pendingConfirm' || status === 'countdown'
const isLive = (status: ActionStatus): boolean => isWaiting(status) || status === 'executing'
const isLeveled = (feature: FeatureId): feature is 'F1' | 'F2' | 'F3' => feature === 'F1' || feature === 'F2' || feature === 'F3'

const FEATURE_OF: Record<ActionKind, FeatureId> = {
  explain: 'F2',
  explainPop: 'F2',
  flashStart: 'F1',
  flashEnd: 'F1',
  grantLuckyBag: 'F3',
  grantCoupon: 'F3',
  prompterNotice: 'F4',
  replyComment: 'F4'
}

/** 去重、限频用的 key：同一个商品的讲解 / 同一个商品的同一种改价 / 同一个福袋或券 */
function actionKey(r: ActionRequest): string {
  if (r.kind === 'explain') return `explain:${r.cartIndex ?? r.productId ?? '?'}`
  if (r.kind === 'explainPop') return `explainPop:${r.cartIndex ?? '?'}`
  if (r.kind === 'replyComment') return `replyComment:${r.replyText ?? ''}`
  if (isFlash(r.kind)) return `${r.kind}:${r.productId ?? r.cartIndex ?? '?'}`
  if (isGrant(r.kind)) return `${r.kind}:${r.targetName ?? '?'}`
  return `${r.kind}:${r.summary}`
}

/** 回查失败后“停掉自动执行”的范围：讲解和改价按商品停，福袋和券按这一个福袋 / 券停 */
function haltKey(r: ActionRequest): string {
  if (isFlash(r.kind)) return `price:${r.productId ?? r.cartIndex ?? '?'}`
  return actionKey(r)
}

/** 执行器的说明里会带要发的文字（最多前 20 个字）：把“@昵称 ”去掉，昵称不进日志和告警 */
function withoutMention(r: ActionRequest, text: string | undefined): string | undefined {
  if (!text || !r.replyText || r.replyBody === undefined || !r.replyText.endsWith(r.replyBody)) return text
  const mention = r.replyText.slice(0, r.replyText.length - r.replyBody.length)
  if (!mention) return text
  // 昵称很长时，前 20 个字里连它都没写完
  const cut = [...mention].slice(0, 20).join('')
  return text.split(mention).join('').split(cut).join('')
}

const defaultTimers: EngineTimers = {
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>)
}

export function createEngine(options: EngineOptions = {}): Engine & EngineExtras {
  const now = options.now ?? (() => Date.now())
  const timers = options.timers ?? defaultTimers
  const logStore = options.logStore
  const allowAuto = options.allowAuto ?? false
  const execTimeoutMs = options.execTimeoutMs ?? 15_000

  let executor = options.executor
  let config: SessionConfig | undefined
  let limits: SessionConfig['limits'] = { ...DEFAULT_LIMITS }
  let seq = 0
  const nextId = (prefix: string): string => `${prefix}-${now().toString(36)}-${(seq++).toString(36)}`

  // 启动时一律是“已暂停”，必须由运营点“恢复”
  let state: EngineState = {
    mode: 'paused',
    pausedBy: options.initialPausedBy ?? 'startup',
    pausedAt: now(),
    levels: { F1: 'hint', F2: 'hint', F3: 'hint' },
    upcoming: [],
    pending: [],
    recent: [],
    alerts: [],
    mic: { ok: false, level: 0, speaking: false }
  }

  // ───────── 状态广播（一次对外调用里的多处改动合并成一次通知） ─────────
  const listeners = new Set<(s: EngineState) => void>()
  let depth = 0
  let dirty = false
  const emit = (): void => {
    for (const listener of [...listeners]) {
      try {
        listener(state)
      } catch {
        // 界面那边出错不能拖垮引擎
      }
    }
  }
  const touch = (patch: Partial<EngineState>): void => {
    state = { ...state, ...patch }
    dirty = true
    if (depth === 0) {
      dirty = false
      emit()
    }
  }
  const batch = (fn: () => void): void => {
    depth++
    try {
      fn()
    } finally {
      depth--
      if (depth === 0 && dirty) {
        dirty = false
        emit()
      }
    }
  }

  // ───────── 引擎内部的账本 ─────────
  /** 还没结束的动作：等确认、倒数中、执行中（含排队） */
  const live = new Map<string, ActionRecord>()
  const deadlineTimers = new Map<string, unknown>()
  /** 没有经过人确认的：自动档倒数进来的、听到口令直接讲解的。执行前要再让一次人工优先 */
  const fromCountdown = new Set<string>()
  /** 听到口令直接讲解的 */
  const directIds = new Set<string>()
  /** 只为最后一条语音换品保留确认机会，旧口令的拦截结果可能晚到 */
  let latestVoiceSwitch: { id: string; pageTarget: PageRowTarget } | undefined
  let voiceDirectEnabled = false
  /** 直接讲解连续没成功的次数；成功一次清零 */
  let directFails = 0
  /** 本场退回确认档的项：key → 原因 */
  const fallbacks = new Map<string, string>()
  /** 已经调用过几次执行器 */
  const attempts = new Map<string, number>()
  let queue: string[] = []
  let running: Run | undefined
  let wake: unknown
  let lastExecEndAt = Number.NEGATIVE_INFINITY
  /** 上一次提示或执行的时间（讲解去重、福袋和券的最小间隔） */
  const lastDone = new Map<string, number>()
  /** 本场已经发放的次数 */
  const grantCount = new Map<string, number>()
  /** 页面上核对过的、正在讲解的商品，是什么时候换上的，是不是软件自己点的 */
  let onPage: { cartIndex: number; at: number; own: boolean } | undefined
  /** 没有动作词、60 秒内又说回来换过一次的号：什么时候换的 */
  const cameBack = new Map<number, number>()
  /** 主播说回正在讲的号、但页面正要换到别的号：排在后面换回来 */
  const returning = new Set<string>()
  const lastManual = new Map<ActionKind, number>()
  const halted = new Map<string, string>()
  // 回复评论
  let replyCfg: { enabled: boolean; level: 'confirm' | 'auto'; minIntervalMs: number; maxPerSession: number } = {
    enabled: false,
    level: 'confirm',
    minIntervalMs: REPLY_DEFAULT_INTERVAL_SEC * 1000,
    maxPerSession: REPLY_DEFAULT_MAX_PER_SESSION
  }
  /** 上一次真正发送（调用执行器）的时间。运营手动发的不算：别的评论已经出了卡片、在倒数，不能因此发不出去 */
  let lastReplyAt = Number.NEGATIVE_INFINITY
  /** 本场已经发了几条 */
  let replyCount = 0
  /** 连续没发出去的几条（动作编号）；成功一次清空 */
  let replyFails: string[] = []
  /** 因为连续没发出去停用了：告警里写的那半句、是不是同时退回了确认档 */
  let replyStop: { tail: string; droppedAuto: boolean } | undefined
  /** 害得自动发送退回确认档的那几条。恢复不清：恢复以后才查实发出去了的，也要还回自动档 */
  let replyDropped: string[] = []
  /** 回复框被弹窗挡住，这一阵子已经告警过了 */
  let replyBusyAlerted = false
  /** 文字 → 上一次发它的时间。只留 60 秒内的，不会越积越多 */
  const replyTextAt = new Map<string, number>()
  /** 运营在控制台手动发的回复 */
  const operatorReplies = new Set<string>()
  const replyGuards = new Map<string, ReplyGuard>()
  // 持续讲解
  let keepCfg = { enabled: false, intervalMs: KEEP_EXPLAIN_DEFAULT_INTERVAL_SEC * 1000 }
  let keepTimer: unknown
  /** 连续没成功的次数；成功一次清零 */
  let keepFails = 0
  /** 这一轮持续讲解已经发了几次续弹（含没成功的） */
  let keepRound = 0
  /** 持续讲解因同场护栏/前台保护等持续性原因被拦时的去重态：同商品同原因不再每 10 秒刷屏 */
  let keepGuardBlock: { cartIndex: number; key: string; detail: string; since: number; suppressed: number } | undefined
  /** 处于同因静默探测中的自动续弹：结果仍为同一护栏拦截时不写 executing/blocked 刷屏日志 */
  const silentPops = new Set<string>()
  /** 运营要求的“再弹一次讲解卡”（不是持续讲解自己发的续弹）：结果单独处理 */
  const manualPops = new Set<string>()
  /** 这次暂停期间运营点过“停止持续讲解”：恢复时不自动接上 */
  let keepStoppedWhilePaused = false
  let keepWaitTimer: unknown
  /**
   * 运营点停的、连续没成功停掉的：主播再提到这个号也不自动接。重新开始持续讲解、又接管一次就清掉。
   * 'unread'：点停止时不知道这会儿谁在讲解（没读到，或者没在续弹、只剩没核对过的旧记录），以后第一次核对到的那个就是
   * （中间只读到几行、没看到讲解中的，不算）；运营又点了讲解才算新的一次。
   */
  let keepHold: { cartIndex: number } | 'unread' | undefined

  /** 停用、退回变了以后告诉控制台；没变就不通知 */
  function syncDegraded(): void {
    const next: NonNullable<EngineState['degraded']> = {
      ...(fallbacks.has(DIRECT_FALLBACK_KEY) && { directExplain: true as const }),
      ...(fallbacks.has(REPLY_AUTO_FALLBACK_KEY) && { replyAuto: true as const }),
      ...(halted.has(REPLY_HALT_KEY) && { reply: true as const })
    }
    const old = state.degraded
    if (old?.directExplain === next.directExplain && old?.replyAuto === next.replyAuto && old?.reply === next.reply) return
    touch({ degraded: Object.keys(next).length > 0 ? next : undefined })
    // 直接讲解重新打开了、换了一场：“本场已停掉”不再成立
    if (old?.directExplain && !next.directExplain) dropAlerts((a) => a.key === DIRECT_ALERT_KEY)
  }

  // ───────── 日志 ─────────
  let logBroken = false
  const writeLog = (entry: LogInput): void => {
    if (!logStore) return
    try {
      logStore.append(entry as StoreInput)
      if (!logBroken) return
      logBroken = false
      dropAlerts((a) => a.key === LOG_ALERT_KEY)
    } catch (error) {
      if (logBroken) return
      logBroken = true
      // 日志写不进去要让运营知道，但不能因此影响接管等操作
      addAlert({ code: 'other', feature: 'F5', key: LOG_ALERT_KEY, message: `操作日志写入失败：${String(error)}` }, false)
    }
  }
  const logRecord = (record: ActionRecord): void => {
    const replyText = record.kind === 'replyComment' ? (record.replyBody ?? record.replyText) : undefined
    writeLog({
      at: record.statusAt,
      feature: record.feature,
      kind: record.kind,
      reason: record.reason,
      summary: record.summary,
      status: record.status,
      level: record.level,
      // 回复评论：日志里要能看到发出去的是哪段文字（触发它的评论在 reason 里）
      detail: replyText ? [`回复内容：${replyText}`, record.detail].filter(Boolean).join('；') : record.detail,
      ...(replyText !== undefined && { replyText }),
      actionId: record.id,
      // 有就写：稳定性那一路靠这几项配对“改价了还没恢复”
      ...(record.productId !== undefined && { productId: record.productId }),
      ...(record.cartIndex !== undefined && { cartIndex: record.cartIndex }),
      ...(record.toPrice !== undefined && { toPrice: record.toPrice }),
      ...(record.fromPrice !== undefined && { fromPrice: record.fromPrice })
    })
  }

  // ───────── 告警 ─────────
  /** 返回这条告警的编号 */
  function addAlert(alert: Omit<Alert, 'id' | 'at'>, log = true): string {
    const same = (a: Alert): boolean => a.code === alert.code && a.feature === alert.feature && a.key === alert.key
    // 一模一样的告警已经挂着，就不重复刷
    const shown = state.alerts.find((a) => same(a) && a.message === alert.message)
    if (shown) return shown.id
    const full: Alert = { ...alert, id: nextId('alert'), at: now() }
    touch({ alerts: [full, ...state.alerts.filter((a) => !same(a))] })
    if (log) writeLog({ at: full.at, feature: alert.feature ?? 'F5', kind: 'alert', summary: alert.message, detail: alert.code })
    return full.id
  }

  /** 改一条还挂着的告警的文字；关掉了的不再弹出来 */
  function rewordAlert(id: string, message: string): void {
    if (state.alerts.some((a) => a.id === id && a.message !== message)) touch({ alerts: state.alerts.map((a) => (a.id === id ? { ...a, message } : a)) })
  }

  /** 收掉符合条件的告警；一条都没有就不通知 */
  function dropAlerts(match: (a: Alert) => boolean): void {
    if (state.alerts.some(match)) touch({ alerts: state.alerts.filter((a) => !match(a)) })
  }

  // ───────── 动作记录的存放 ─────────
  /** 更新待处理和最近操作。持续讲解条已显示自动续弹进度，执行跟踪和逐次日志仍照常。 */
  function put(record: ActionRecord, log = true): void {
    const pending = state.pending.filter((p) => p.id !== record.id)
    let recent = state.recent
    const autoPop = record.kind === 'explainPop' && record.reason.type === 'keepExplain'
    if (isWaiting(record.status)) {
      pending.push(record)
      if (record.confirmInBackground) recent = recent.filter((r) => r.id !== record.id)
    } else if (recent.some((r) => r.id === record.id)) recent = recent.map((r) => (r.id === record.id ? record : r))
    else if (!autoPop || (record.status !== 'executing' && record.status !== 'succeeded')) {
      // 只替换相邻、同商品且同原因的自动续弹拦截，保留人工再弹和其他异常。
      const last = recent[0]
      const repeatedBlock = autoPop && record.status === 'blocked' && last?.kind === 'explainPop' &&
        last.reason.type === 'keepExplain' && last.status === 'blocked' && last.cartIndex === record.cartIndex && last.detail === record.detail
      recent = [record, ...(repeatedBlock ? recent.slice(1) : recent)].slice(0, RECENT_MAX)
    }

    if (isLive(record.status)) live.set(record.id, record)
    else forget(record.id)
    touch({ pending, recent })
    if (log) logRecord(record)
  }

  function clearDeadline(id: string): void {
    const handle = deadlineTimers.get(id)
    if (handle !== undefined) timers.clearTimeout(handle)
    deadlineTimers.delete(id)
  }

  function forget(id: string): void {
    live.delete(id)
    clearDeadline(id)
    fromCountdown.delete(id)
    directIds.delete(id)
    manualPops.delete(id)
    silentPops.delete(id)
    operatorReplies.delete(id)
    replyGuards.delete(id)
    returning.delete(id)
    attempts.delete(id)
    queue = queue.filter((q) => q !== id)
  }

  function transition(record: ActionRecord, status: ActionStatus, detail?: string): ActionRecord {
    const next: ActionRecord = { ...record, status, statusAt: now(), detail }
    if (!isWaiting(status)) {
      if (status !== 'executing' || !record.confirmInBackground) delete next.deadlineAt
      clearDeadline(record.id)
    }
    put(next)
    return next
  }

  // ───────── 护栏 ─────────
  function findProduct(r: ActionRequest): Product | undefined {
    const products = config?.products ?? []
    if (r.productId !== undefined) return products.find((p) => p.id === r.productId)
    if (r.cartIndex !== undefined) return products.find((p) => p.cartIndex === r.cartIndex)
    return undefined
  }

  /** 请求本身缺东西 */
  function validate(r: ActionRequest, product: Product | undefined): string | undefined {
    if (r.kind === 'explain') {
      if (r.cartIndex === undefined) return '缺少商品序号，无法讲解'
      if (!product && (config?.products.length ?? 0) > 0) return `本场排品里没有 ${r.cartIndex} 号`
    }
    if (isGrant(r.kind) && !r.targetName) return '缺少福袋或券的名称'
    if (isFlash(r.kind) && !(typeof r.toPrice === 'number' && Number.isFinite(r.toPrice) && r.toPrice > 0)) return '缺少目标价'
    return undefined
  }

  /** 提交时查一次、真正执行前再查一次的硬护栏：价格上下限、正在讲解的不重复点 */
  function hardCheck(r: ActionRecord): Extract<Verdict, { block: string }> | undefined {
    if (isFlash(r.kind)) {
      const product = findProduct(r)
      if (!product) return { block: '商品不在本场排品里，不能改价' }
      if (product.priceMin === undefined || product.priceMax === undefined) return { block: `${product.cartIndex} 号没有设置价格上下限，不能改价` }
      const to = r.toPrice as number
      if (to < product.priceMin || to > product.priceMax) {
        const message = `${product.cartIndex} 号目标价 ${to} 元超出上下限（${product.priceMin}–${product.priceMax} 元），已拦下`
        return { block: message, alert: { code: 'priceOutOfRange', feature: 'F1', message: `改价被拦下：${message}` } }
      }
    }
    // unverifiedSince 有值：那一行滚出屏幕了，这是沿用的旧值，不能据此拦；执行器会滚过去看，真在讲解就不点
    const explaining = state.currentExplain
    if (r.kind === 'explain' && explaining !== undefined && explaining.unverifiedSince === undefined && explaining.cartIndex === r.cartIndex) {
      return { block: `${r.cartIndex} 号正在讲解中，不重复点` }
    }
    if (r.kind === 'replyComment') {
      const block = replyCheck(r)
      if (block) return { block }
    }
    return undefined
  }

  /** 回复评论的护栏：提交时查一次，真正发送前再查一次（等确认的这几秒里可能已经发过别的） */
  function replyCheck(r: ActionRecord): string | undefined {
    if (!replyCfg.enabled) return '回复评论没有打开'
    if (halted.has(REPLY_HALT_KEY)) return `回复评论连续 ${REPLY_MAX_FAILS} 次没发出去，已停用；接管处理后再恢复才会重新打开`
    const text = r.replyText ?? ''
    const chars = [...text].length
    if (chars < 1) return '回复内容是空的'
    if (chars > REPLY_MAX_CHARS) return `回复内容有 ${chars} 个字，超过 ${REPLY_MAX_CHARS} 个字的上限`
    const at = now()
    if (replyCount >= replyCfg.maxPerSession) return `本场已经回复 ${replyCount} 条，到单场上限（${replyCfg.maxPerSession} 条）了`
    if (at - lastReplyAt < replyCfg.minIntervalMs) return `两次回复至少间隔 ${Math.round(replyCfg.minIntervalMs / 1000)} 秒`
    for (const [key, sentAt] of replyTextAt) if (at - sentAt >= REPLY_SAME_TEXT_MS) replyTextAt.delete(key)
    if (replyTextAt.has(text)) return `同一段文字 ${Math.round(REPLY_SAME_TEXT_MS / 1000)} 秒内不重复发`
    return replyGuards.get(r.id)?.()
  }

  /** 接管中（运行中）是否允许软件覆盖运营在百应页面上的手动操作（RD-0081，默认 true） */
  function overrideManual(): boolean {
    return config?.overrideManualWhileRunning !== false
  }

  function manualBlock(kind: ActionKind, at: number): string | undefined {
    if (overrideManual() && state.mode === 'running') return undefined
    const last = lastManual.get(kind)
    if (last !== undefined && at - last < limits.manualPrioritySec * 1000) {
      return `运营刚手动操作过，${limits.manualPrioritySec} 秒内同类动作不自动执行`
    }
    return undefined
  }

  /** 有别的号的讲解正在点、或排着队等点：页面马上要换走 */
  function leavingFor(cartIndex: number | undefined): boolean {
    return [...live.values()].some((o) => o.kind === 'explain' && o.status === 'executing' && o.cartIndex !== cartIndex)
  }

  /** 从 since 起页面已经换到别的商品上了，而且核对得到 */
  function movedAway(cartIndex: number | undefined, since: number): boolean {
    const cur = state.currentExplain
    return cur !== undefined && cur.unverifiedSince === undefined && cur.cartIndex !== cartIndex && onPage?.cartIndex === cur.cartIndex && onPage.at > since
  }

  /** 页面换到这个商品，是软件刚点的（不算运营在操作台上点的） */
  function clickedBySoftware(cartIndex: number): boolean {
    return state.recent.some(
      (r) => r.kind === 'explain' && r.cartIndex === cartIndex && r.reason.type !== 'manual' && (r.status === 'executing' || (r.status === 'succeeded' && now() - r.statusAt <= 15_000))
    )
  }

  /**
   * 同一个号 60 秒内又说到，是不是真的要换回来（不算重复）：中间换过别的商品，或者页面正要换走（back）。
   * 只是提到、没有动作词的（“七号链接是高帮的，三号链接是低帮的”）一个号 60 秒内只放开一次，不然拿两双对比着讲会来回切；
   * 而且得是软件自己换走的：运营刚手动换走，顺口带到原来那个号不算
   */
  function comesBack(r: ActionRecord, last: number, back: boolean): boolean {
    const n = r.cartIndex
    if (r.kind !== 'explain' || r.reason.type !== 'voice' || n === undefined || !(back || movedAway(n, last))) return false
    // 语音那边没有动作词时填的就是这两个（voice/parse.ts、voice/midSentence.ts）
    if (r.reason.verb !== '提到链接' && r.reason.verb !== '模型判断') return true
    if ((!back && !onPage?.own) || r.createdAt - (cameBack.get(n) ?? Number.NEGATIVE_INFINITY) < limits.explainDedupeSec * 1000) return false
    cameBack.set(n, r.createdAt)
    return true
  }

  /** 改价幅度是否超过必须人工确认的比例；原价不知道时按“超过”处理 */
  function priceChangeTooBig(r: ActionRequest): boolean {
    const from = r.fromPrice ?? findProduct(r)?.price
    if (from === undefined || !(from > 0) || r.toPrice === undefined) return true
    return Math.abs(r.toPrice - from) / from > limits.priceChangeConfirmRatio
  }

  /** pageKnown：没有商品表，但页面上读到的商品列表是新的、里面有这个序号（算能确定是哪个商品） */
  function evaluate(r: ActionRecord, product: Product | undefined, pageKnown = false): Verdict {
    const known = product !== undefined || pageKnown
    const at = r.createdAt
    if (state.mode === 'paused') return { block: '已暂停，未执行' }
    const featureLevel = isLeveled(r.feature) ? state.levels[r.feature] : undefined
    if (featureLevel === 'off') return { block: `${FEATURE_LABEL[r.feature as 'F1' | 'F2' | 'F3']}已关闭` }
    if (r.kind === 'explainPop') return { block: '“弹出讲解卡”只由持续讲解发起，不接受口令和脚本' }
    if (r.kind === 'replyComment') {
      // 档位以配置为准，请求里自带的 level 不算。自动档 2026-12-13 起放开：配置里选了就认，不看 allowAuto
      const hard = hardCheck(r)
      if (hard) return hard
      const key = actionKey(r)
      for (const other of live.values()) if (actionKey(other) === key) return { block: '同一段文字已经在等确认或正在发送，不重复提' }
      const manual = manualBlock(r.kind, at)
      if (manual) return { block: manual }
      if (replyCfg.level !== 'auto') return { level: 'confirm' }
      if (fallbacks.has(REPLY_AUTO_FALLBACK_KEY)) return { level: 'confirm', note: '自动发送连续没发出去，本场已退回确认后发送' }
      return { level: 'auto' }
    }
    // 提词屏提醒不碰页面，只记一条
    if (r.kind === 'prompterNotice') return { level: 'hint' }

    const invalid = validate(r, product)
    if (invalid) return { block: invalid }
    // 主播说回正在讲的号，可页面正要换到别的号：不能按“正在讲解中”拦，不然页面就停在别的号上了
    const hard = hardCheck(r)
    const back = hard !== undefined && r.kind === 'explain' && r.reason.type === 'voice' && leavingFor(r.cartIndex)
    if (hard && !back) return hard

    const key = actionKey(r)
    for (const other of live.values()) {
      if (actionKey(other) !== key) continue
      // 后台已就绪、主播明确又说了一次，按新口令走。仍在前台时不延长旧卡期限。
      if (other.confirmInBackground && other.status === 'pendingConfirm' && r.reason.type === 'voice' &&
          !('uncertain' in r.reason) && r.reason.verb !== '提到链接' && r.reason.verb !== '模型判断' && options.backgroundReady?.()) continue
      return { block: '相同的动作正在处理中，不重复触发' }
    }
    if (back) returning.add(r.id)

    const baseLevel: AutomationLevel = featureLevel && LEVEL_RANK[featureLevel] < LEVEL_RANK[r.level] ? featureLevel : r.level
    // 听到口令直接讲解：只管语音触发、商品表或页面列表能确定是哪个商品、本来会出确认卡片的讲解
    const directWanted =
      r.kind === 'explain' && r.reason.type === 'voice' && baseLevel === 'confirm' && voiceDirectEnabled && !fallbacks.has(DIRECT_FALLBACK_KEY) && known
    let manualFallback = false

    // 运营自己在控制台发起的不算“重复触发”，也不受“人工优先”限制
    if (r.reason.type !== 'manual') {
      const last = lastDone.get(key)
      if (last !== undefined) {
        if (r.kind === 'explain' && at - last < limits.explainDedupeSec * 1000 && !comesBack(r, last, back)) {
          return { block: `同一商品 ${limits.explainDedupeSec} 秒内不重复触发讲解` }
        }
        if (isGrant(r.kind) && at - last < limits.grantMinIntervalMin * 60_000) {
          return { block: `同一个福袋或券两次发放至少间隔 ${limits.grantMinIntervalMin} 分钟` }
        }
      }
      const manual = manualBlock(r.kind, at)
      if (manual) {
        // 打开了直接讲解时：运营刚手动点过，这次不直接执行，退回出确认卡片
        if (!directWanted) return { block: manual }
        manualFallback = true
      }
    }

    let level: AutomationLevel = baseLevel
    let note: string | undefined
    if (level !== 'hint') {
      const haltReason = halted.get(haltKey(r))
      if (haltReason !== undefined) {
        level = 'hint'
        note = '之前操作失败，已停止自动执行，请人工处理'
      } else if (isGrant(r.kind) && (grantCount.get(key) ?? 0) >= limits.grantMaxPerSession) {
        level = 'hint'
        note = `已到单场发放上限（${limits.grantMaxPerSession} 次），只提醒，请人工决定`
      }
    }
    if (level === 'auto') {
      if (!allowAuto) {
        level = 'confirm'
        note = '自动执行没打开，改为人工确认'
      } else if (isFlash(r.kind) && priceChangeTooBig(r)) {
        level = 'confirm'
        note = `改价幅度超过 ${Math.round(limits.priceChangeConfirmRatio * 100)}%，必须人工确认`
      } else if (r.kind === 'explain' && !known) {
        // 和直接讲解一样：商品表和页面列表都确定不了是哪个商品，就不自己点，出卡片等确认
        level = 'confirm'
        note = '商品表和页面商品列表都确定不了是哪个商品，这次不自己执行，等确认'
      }
    }
    if (level === 'confirm' && directWanted) {
      if (!manualFallback) return { level: 'direct', note: DIRECT_NOTE }
      note = `运营刚手动点过讲解，${limits.manualPrioritySec} 秒内不直接执行，这次等确认`
    }
    return { level, note }
  }

  function replaceVoiceSwitch(why: string, next?: typeof latestVoiceSwitch): void {
    const prev = latestVoiceSwitch && live.get(latestVoiceSwitch.id)
    latestVoiceSwitch = next
    if (prev?.confirmInBackground && prev.id !== running?.id) transition(prev, 'cancelled', why)
  }

  function waitForConfirmation(record: ActionRecord): void {
    record.status = 'pendingConfirm'
    record.deadlineAt ??= record.statusAt + limits.confirmExpireSec * 1000
    deadlineTimers.set(record.id, timers.setTimeout(() => expire(record.id), record.deadlineAt - record.statusAt))
  }

  // ───────── 提交 ─────────
  function doSubmit(request: ActionRequest, stillValid?: () => boolean): ActionRecord {
    const at = now()
    const product = findProduct(request)
    const record: ActionRecord = { ...request, id: nextId('act'), createdAt: at, status: 'blocked', statusAt: at }
    // 回复评论：发出去的、记下来的都是去掉首尾空白之后的文字
    if (record.kind === 'replyComment' && typeof record.replyText === 'string') record.replyText = record.replyText.trim()
    if (product) {
      record.productId ??= product.id
      record.cartIndex ??= product.cartIndex
      if (isFlash(record.kind)) record.fromPrice ??= product.price
    }
    // 没有商品表的讲解：只能按页面序号认。页面上读到过这一行的商品编号就钉住，执行器点之前核对（换了商品就不点）
    const pageRow = record.kind === 'explain' && record.cartIndex !== undefined ? cartRow(record.cartIndex) : undefined
    if (pageRow?.productId !== undefined) record.productId ??= pageRow.productId
    // 百应页面常常只画“ID”两个字。用同一行的稳定标识和标题核对语音讲解，不冒充导入表的商品 ID。
    const noProducts = (config?.products.length ?? 0) === 0
    let voiceTarget: PageRowTarget | undefined
    if (record.reason.type === 'voice' && !pageRow?.productId && pageRow?.pageRowId && pageRow.title.trim()) {
      const id = pageRow.pageRowId
      const matching = state.cart?.filter((c) => c.pageRowId === id || c.cartIndex === pageRow.cartIndex)
      if (matching?.length === 1) voiceTarget = { rowId: id, title: pageRow.title }
    }
    if (noProducts && !record.productId && voiceTarget) record.pageTarget = voiceTarget
    const pageKnown = noProducts && (!!pageRow?.productId || !!record.pageTarget)

    const verdict = evaluate(record, product, pageKnown)
    if ('block' in verdict) {
      // 主播说的就是正在讲解的这个号，不用再点；持续讲解断着就接上。像在回应观众、拿不准的不算
      const joined = record.kind === 'explain' && record.reason.type === 'voice' && !('uncertain' in record.reason) && record.cartIndex !== undefined && keepMentioned(record.cartIndex)
      record.detail = joined ? `${verdict.block}；已接上持续讲解` : verdict.block
      put(record)
      if (verdict.alert) addAlert(verdict.alert)
      return record
    }

    record.detail = verdict.note
    if (record.kind === 'explain' && !product && verdict.level !== 'hint' && record.reason.type !== 'manual') {
      // 自己执行的（直接讲解、自动档）只写按页面第几号；等确认的再提醒看清商品
      const selfRun = verdict.level === 'direct' || verdict.level === 'auto'
      const note = selfRun && pageRow ? `没有导入商品表，按页面第 ${record.cartIndex} 号（「${pageRow.title}」）` : noTableNote(record.cartIndex as number, pageRow)
      record.detail = [note, record.detail].filter(Boolean).join('；')
    }
    // 记录里的 level 是实际走的档位（请求的档位可能被功能档位、护栏压低；直接讲解记 auto）
    record.level = verdict.level === 'direct' ? 'auto' : verdict.level
    const id = record.id
    if (record.kind === 'replyComment' && stillValid) {
      replyGuards.set(id, () => {
        try {
          return stillValid() ? undefined : '回复资料已变，已取消发送'
        } catch {
          return '回复资料核对失败，已取消发送'
        }
      })
    }
    if (record.kind === 'explain' && record.reason.type === 'voice' && record.level !== 'hint' && !('uncertain' in record.reason)) {
      // 只给前台拦下的确认卡保留口令发出时的身份。没有可信的行标识和标题时，确认必须读到相同商品编号。
      const productId = pageRow?.productId || record.productId
      if (!voiceTarget && productId) voiceTarget = { productId }
      const next = record.level === 'auto' && voiceTarget ? { id, pageTarget: voiceTarget } : undefined
      replaceVoiceSwitch(`主播改口，卡片收回（改口为 ${record.cartIndex} 号）`, next)
    }
    if (verdict.level === 'direct') {
      record.status = 'executing'
      directIds.add(id)
      fromCountdown.add(id)
      put(record)
      queue.push(id)
      pump()
      return record
    }
    if (verdict.level === 'hint') {
      record.status = 'hinted'
      // 提词提醒不参与去重，不记：每条文字都不一样，记了整场只增不减
      if (record.kind !== 'prompterNotice') lastDone.set(actionKey(record), at)
    } else if (verdict.level === 'confirm') {
      waitForConfirmation(record)
    } else {
      // 倒数几秒：讲解和回复评论按配置（0–3 秒）；改价、福袋和券固定 3 秒（安全护栏第 3 条）
      const countdownMs = record.kind === 'explain' || record.kind === 'replyComment' ? autoCountdownMs() : COUNTDOWN_MS
      fromCountdown.add(id)
      if (countdownMs <= 0) {
        // 配成 0 秒：不倒数，直接排队执行（执行前仍然会再让一次人工优先）
        record.status = 'executing'
        put(record)
        queue.push(id)
        pump()
        return record
      }
      record.status = 'countdown'
      record.deadlineAt = at + countdownMs
      deadlineTimers.set(
        id,
        timers.setTimeout(() => countdownEnd(id), countdownMs)
      )
    }
    put(record)
    return record
  }

  function autoCountdownMs(): number {
    const sec = limits.autoCountdownSec
    if (typeof sec !== 'number' || !Number.isFinite(sec)) return COUNTDOWN_MS
    return Math.min(COUNTDOWN_MS, Math.max(0, Math.round(sec * 1000)))
  }

  function expire(id: string): void {
    const record = live.get(id)
    if (!record || record.status !== 'pendingConfirm') return
    transition(record, 'expired', `${limits.confirmExpireSec} 秒没人确认，已作废`)
  }

  function countdownEnd(id: string): void {
    const record = live.get(id)
    if (!record || record.status !== 'countdown' || state.mode !== 'running') return
    batch(() => enqueue(record))
  }

  // ───────── 执行：排队 + 限速 ─────────
  function enqueue(record: ActionRecord): void {
    transition(record, 'executing', record.confirmInBackground ? '运营已确认讲解' : record.detail)
    queue.push(record.id)
    pump()
  }

  function pump(): void {
    if (running || state.mode !== 'running') return
    while (queue.length > 0 && !running) {
      const wait = lastExecEndAt + limits.minClickIntervalMs - now()
      if (wait > 0) {
        if (wake === undefined) {
          wake = timers.setTimeout(() => {
            wake = undefined
            batch(pump)
          }, wait)
        }
        return
      }
      start(queue.shift() as string)
    }
    // 队列空了、执行器闲着：看看有没有到点的续弹（确认过的动作优先于续弹）
    if (!running) keepTry()
  }

  function start(id: string): void {
    const record = live.get(id)
    if (!record || record.status !== 'executing') return
    // 运营确认过的讲解，确认时页面上这个商品已经在讲解：再点“讲解”会变成取消讲解，改成再弹一次讲解卡
    if (record.kind === 'explain' && !fromCountdown.has(id) && record.cartIndex !== undefined && explainingVerified(record.cartIndex)) {
      const n = record.cartIndex
      transition(record, 'blocked', `${n} 号已经在讲解中（再点“讲解”会变成取消讲解），改为再弹一次讲解卡`)
      const pop = repopRecord(n, record.reason, record.productId)
      if (record.pageTarget) pop.pageTarget = record.pageTarget
      put(pop)
      start(pop.id)
      return
    }
    // 等确认、排队这段时间里情况可能变了，执行前再查一次
    const offAir = state.liveStartedAt === undefined ? { block: '已经下播，没有发' } : undefined
    // 换回来的不看“正在讲解中”：前一个刚点完，页面状态可能还没报上来；执行器点之前会自己看，真在讲就不点
    const hard: ReturnType<typeof hardCheck> = operatorReplies.has(id) ? offAir : returning.has(id) ? undefined : hardCheck(record)
    if (hard) {
      transition(record, 'blocked', hard.block)
      if (hard.alert) addAlert(hard.alert)
      return
    }
    if (fromCountdown.has(id)) {
      const manual = manualBlock(record.kind, now())
      if (manual) {
        transition(record, 'blocked', manual)
        return
      }
    }
    if (!executor) {
      if (record.kind === 'explainPop') onResult(record, { ok: false, verified: false, detail: '页面执行器还没接入，未执行' }, false)
      else transition(record, 'failed', '页面执行器还没接入，未执行')
      return
    }

    const attempt = (attempts.get(id) ?? 0) + 1
    attempts.set(id, attempt)
    const key = actionKey(record)
    if (record.kind === 'replyComment') {
      if (!operatorReplies.has(id)) lastReplyAt = now()
      replyTextAt.set(record.replyText ?? '', now())
      if (attempt === 1) replyCount++
    } else if (record.kind !== 'explainPop') {
      // 续弹不参与去重和间隔，不记
      lastDone.set(key, now())
    }
    if (attempt === 1 && isGrant(record.kind)) grantCount.set(key, (grantCount.get(key) ?? 0) + 1)

    const run: Run = { id, controller: new AbortController() }
    running = run
    run.timeout = timers.setTimeout(() => onTimeout(run), execTimeoutMs)
    let result: Promise<ExecResult>
    try {
      result = Promise.resolve(executor.execute(record, run.controller.signal, replyGuards.get(id)))
    } catch (error) {
      result = Promise.reject(error)
    }
    result.then(
      (res) => settle(run, res),
      (error) => settle(run, { ok: false, verified: false, detail: `执行出错：${error instanceof Error ? error.message : String(error)}` })
    )
  }

  /** 确定没发出：退回 start() 记下的去重时间和单场次数，保留操作间隔 */
  function undoStartMarks(record: ActionRecord): void {
    const key = actionKey(record)
    if (record.kind === 'replyComment') {
      replyTextAt.delete(record.replyText ?? '')
      replyCount = Math.max(0, replyCount - 1)
    } else if (record.kind === 'explain') {
      lastDone.delete(key)
    } else if (isGrant(record.kind)) {
      lastDone.delete(key)
      grantCount.set(key, Math.max(0, (grantCount.get(key) ?? 0) - 1))
    }
  }

  /** 叫停正在执行的那一个（接管、取消、超时） */
  function stopRunning(): void {
    if (!running) return
    const run = running
    running = undefined
    lastExecEndAt = now()
    timers.clearTimeout(run.timeout)
    run.controller.abort()
  }

  function settle(run: Run, res: ExecResult): void {
    // 已经被接管 / 取消 / 判超时的，晚到的结果一律不理
    if (running !== run) return
    running = undefined
    lastExecEndAt = now()
    timers.clearTimeout(run.timeout)
    batch(() => {
      const record = live.get(run.id)
      if (record) onResult(record, res, true)
      pump()
    })
  }

  function onTimeout(run: Run): void {
    if (running !== run) return
    stopRunning()
    batch(() => {
      const record = live.get(run.id)
      // 超时后页面处于什么状态不知道，不重试
      if (record) onResult(record, { ok: false, verified: false, detail: `执行超过 ${Math.round(execTimeoutMs / 1000)} 秒没有结果，已叫停` }, false)
      pump()
    })
  }

  /** 口令触发的讲解：从主播说出号码到讲过去一共用了多久。等识别、等模型、等确认都算在内 */
  function spokenTook(record: ActionRecord): string | undefined {
    if (record.kind !== 'explain' || record.reason.type !== 'voice' || record.reason.spokenAt === undefined) return undefined
    return `从说出号码算起 ${((now() - record.reason.spokenAt) / 1000).toFixed(1)} 秒`
  }

  /** mayRetry 为假：超时叫停的，页面处于什么状态不知道 */
  function onResult(record: ActionRecord, raw: ExecResult, mayRetry: boolean): void {
    const res = { ...raw, ...(raw.detail !== undefined && { detail: withoutMention(record, raw.detail) }) }
    if (record.kind === 'explainPop') {
      onPopResult(record, res)
      return
    }
    if (res.skipped) {
      // 执行器为了让着运营（运营正在滚动或点页面）没有动页面：记为失败，但不重试、不告警、不停掉这个动作
      undoStartMarks(record)
      if (record.id === latestVoiceSwitch?.id && res.guardBlockKey?.startsWith('work:visible:')) {
        // 把自动执行的标记一并清掉，保留商品身份。确认时又切回前台也不延长原期限。
        forget(record.id)
        const card: ActionRecord = {
          ...record, pageTarget: latestVoiceSwitch.pageTarget, statusAt: now(), level: 'confirm', confirmInBackground: true,
          detail: '百应原页在前台，未点击。开启后台运行或切到其他标签后再确认讲解'
        }
        waitForConfirmation(card)
        put(card)
        return
      }
      transition(record, 'failed', res.detail ?? '运营正在操作页面，这次没有执行')
      return
    }
    if (operatorReplies.has(record.id)) {
      onOperatorReplyResult(record, res, mayRetry)
      return
    }
    if (record.kind === 'replyComment') {
      onReplyResult(record, res)
      return
    }
    const direct = directIds.has(record.id)
    if (res.pageBusy && !res.ok) {
      // 页面这会儿点不了（整层锁着、被弹窗挡住），一下都没点：告警让人知道没切成，但不是“点了对不上”，不计入连续失败、不停掉这个商品；
      // 去重时间也退回去，主播马上再说一遍还会执行
      undoStartMarks(record)
      const detail = `${res.detail ?? '页面暂时不收点击，没有点'}。再说一遍口令，或者在操作台点“讲解”`
      transition(record, 'failed', detail)
      addAlert({ code: 'pageActionFailed', feature: record.feature, message: `${record.summary}：${detail}` })
      return
    }
    if (res.ok && res.verified) {
      if (direct) directFails = 0
      transition(record, 'succeeded', [res.detail ?? (direct ? DIRECT_NOTE : undefined), spokenTook(record)].filter(Boolean).join('；') || undefined)
      // 讲解成功：从这个商品开始持续讲解（没开、或 F2 不是确认档时 startKeep 自己会不理）
      if (record.kind === 'explain' && record.cartIndex !== undefined) {
        startKeep({ cartIndex: record.cartIndex, productId: record.productId, pageTarget: record.pageTarget }, true, '来源：讲解动作执行成功')
      }
      return
    }
    const code = res.ok ? 'verifyMismatch' : 'pageActionFailed'
    const why = res.detail ?? (res.ok ? '执行后回读页面，结果对不上' : '页面操作失败')
    if (direct) {
      // 直接讲解没成功：告警；连续 2 次就在本场停掉直接讲解、退回确认档。不按商品停用（退回确认后有人把关）
      directFails++
      const stop = directFails >= DIRECT_EXPLAIN_MAX_FAILS
      const detail = stop
        ? `${why}；直接讲解连续 ${directFails} 次没成功，本场已停掉“听到口令直接讲解”，之后的口令会先出卡片等你确认`
        : `${why}（${DIRECT_NOTE}）`
      if (stop) fallbacks.set(DIRECT_FALLBACK_KEY, detail)
      syncDegraded()
      transition(record, 'failed', detail)
      addAlert({ code, feature: 'F2', ...(stop && { key: DIRECT_ALERT_KEY }), message: `${record.summary}：${detail}` })
      return
    }
    const tried = attempts.get(record.id) ?? 1
    // 改价类自动重试 1 次；福袋、券、讲解不重试
    if (mayRetry && isFlash(record.kind) && tried < 2) {
      put({ ...record, statusAt: now(), detail: `第 1 次没成功（${why}），自动重试 1 次` })
      queue.unshift(record.id)
      return
    }
    const scope = isGrant(record.kind) ? '这个福袋 / 券' : '这个商品'
    const detail = `${why}${tried > 1 ? '（已重试 1 次）' : ''}；已停止${scope}后续的自动执行`
    halted.set(haltKey(record), detail)
    transition(record, 'failed', detail)
    addAlert({ code, feature: record.feature, key: haltKey(record), message: `${record.summary}：${detail}` })
  }

  // ───────── 页面商品列表 ─────────
  /** 页面上读到过的这一行（不管多久以前读到的）；没读到过列表、没有这一行返回 undefined */
  function cartRow(cartIndex: number): NonNullable<EngineState['cart']>[number] | undefined {
    return state.cart?.find((c) => c.cartIndex === cartIndex)
  }
  /** 列表整体是不是新的：只用在说明文字里，不拿它挡执行 */
  function cartFresh(): boolean {
    return state.cart !== undefined && state.cartUpdatedAt !== undefined && now() - state.cartUpdatedAt <= CART_STALE_MS
  }
  /** 没有商品表时卡片上的说明 */
  function noTableNote(cartIndex: number, row: NonNullable<EngineState['cart']>[number] | undefined): string {
    const seen = row
      ? `页面上 ${cartIndex} 号是「${row.title}」${!row.productId && !row.pageRowId ? '，但没读到商品编号，点之前没法核对' : ''}`
      : cartFresh()
        ? `页面上暂时没读到 ${cartIndex} 号`
        : state.cart === undefined
          ? '页面商品列表还没读到'
          : '页面商品列表已经有一阵没更新了'
    return `没有导入商品表，按页面上的 ${cartIndex} 号操作（${seen}），确认前请看清商品`
  }

  /** 两个商品列表一样不一样（只比控制台用得到的字段） */
  function sameCart(a: EngineState['cart'], b: EngineState['cart']): boolean {
    if (a === b) return true
    if (!a || !b || a.length !== b.length) return false
    return a.every((x, i) => {
      const y = b[i]!
      return x.cartIndex === y.cartIndex && x.productId === y.productId && x.pageRowId === y.pageRowId && x.title === y.title && x.price === y.price && x.explaining === y.explaining
    })
  }
  function sameExplain(a: EngineState['currentExplain'], b: EngineState['currentExplain']): boolean {
    if (a === b) return true
    if (!a || !b) return false
    return a.cartIndex === b.cartIndex && a.productId === b.productId && a.pageRowId === b.pageRowId && a.title === b.title && a.unverifiedSince === b.unverifiedSince
  }

  /** 在线人数：页面读得到用页面的；读不到、又在直播，用直播大屏的。没开播时大屏上可能还是上一场，不用 */
  let pageOnline: number | undefined
  let screenOnline: number | undefined
  const onlineNow = (liveStartedAt: number | undefined): number | undefined => pageOnline ?? (liveStartedAt !== undefined ? screenOnline : undefined)

  /** reportPage 报上来的几项里真正变了的；cart 内容没变时 cartUpdatedAt 隔 CART_TOUCH_MS 才更新一次 */
  function pagePatch(patch: Parameters<Engine['reportPage']>[0]): Partial<EngineState> {
    const out: Partial<EngineState> = {}
    const keys = ['liveStartedAt', 'liveStartSource'] as const
    for (const key of keys) if (key in patch && patch[key] !== state[key]) (out as Record<string, unknown>)[key] = patch[key]
    if ('onlineCount' in patch) pageOnline = patch.onlineCount
    const online = onlineNow('liveStartedAt' in patch ? patch.liveStartedAt : state.liveStartedAt)
    if (online !== state.onlineCount) out.onlineCount = online
    if ('currentExplain' in patch && !sameExplain(patch.currentExplain, state.currentExplain)) out.currentExplain = patch.currentExplain
    const cartChanged = 'cart' in patch && !sameCart(patch.cart, state.cart)
    if (cartChanged) out.cart = patch.cart
    if ('cartPartial' in patch && patch.cartPartial !== state.cartPartial) out.cartPartial = patch.cartPartial
    if ('cartUpdatedAt' in patch && patch.cartUpdatedAt !== state.cartUpdatedAt) {
      const prev = state.cartUpdatedAt
      const next = patch.cartUpdatedAt
      if (cartChanged || next === undefined || prev === undefined || next < prev || next - prev >= CART_TOUCH_MS) out.cartUpdatedAt = next
    }
    return out
  }

  // ───────── 再弹一次讲解卡（运营要求的） ─────────
  /** 页面上这个商品正在讲解，并且是核对过的（不是滚出屏幕后沿用的旧值） */
  function explainingVerified(cartIndex: number): boolean {
    const cur = state.currentExplain
    return cur !== undefined && cur.unverifiedSince === undefined && cur.cartIndex === cartIndex
  }

  /** 运营要求的“再弹一次讲解卡”记录（执行器点这一行的“弹出讲解卡”，不点“讲解”） */
  function repopRecord(cartIndex: number, reason: ActionRecord['reason'], productId?: string): ActionRecord {
    const at = now()
    const product = (config?.products ?? []).find((p) => p.cartIndex === cartIndex)
    const title = product?.shortName ?? product?.title ?? state.currentExplain?.title ?? cartRow(cartIndex)?.title
    const record: ActionRecord = {
      kind: 'explainPop',
      feature: 'F2',
      level: 'confirm',
      reason,
      cartIndex,
      summary: `再弹一次讲解卡：${cartIndex} 号${title ? `（${title}）` : ''}`,
      detail: `${cartIndex} 号已经在讲解中，运营要求再弹一次讲解卡`,
      id: nextId('act'),
      createdAt: at,
      status: 'executing',
      statusAt: at
    }
    const pid = productId ?? product?.id ?? state.currentExplain?.productId
    if (pid !== undefined) record.productId = pid
    // 页面上读不到商品编号（真实百应就是）：钉住行标识和标题，执行器点之前核对
    const row = cartRow(cartIndex)
    if (row && !row.productId && row.pageRowId && row.title.trim()) record.pageTarget = { rowId: row.pageRowId, title: row.title }
    manualPops.add(record.id)
    return record
  }

  /** 运营要求的再弹一次讲解卡的结果：成功就接上持续讲解；没成功告警，但不计入持续讲解的连续失败 */
  function onRepopResult(record: ActionRecord, res: ExecResult): void {
    const n = record.cartIndex as number
    if (res.skipped) {
      transition(record, 'failed', `这次没有再弹讲解卡：${res.detail ?? '运营正在操作页面'}`)
      return
    }
    if (res.ok && res.verified) {
      const keepWas = state.keepExplain?.cartIndex === n
      const kept = startKeep({ cartIndex: n, productId: record.productId, pageTarget: record.pageTarget }, true, '来源：运营再弹讲解卡成功')
      if (kept && keepWas) keepFails = 0
      const tail = kept ? (keepWas ? '，持续讲解照常，下一次从现在重新计时' : '，持续讲解已接上') : ''
      transition(record, 'succeeded', `${res.detail ?? `已再弹一次 ${n} 号的讲解卡`}${tail}`)
      return
    }
    const code = res.ok ? 'verifyMismatch' : 'pageActionFailed'
    const why = res.detail ?? (res.ok ? '点完回读页面，对不上' : '页面操作失败')
    transition(record, 'failed', why)
    addAlert({ code, feature: 'F2', message: `${record.summary}：${why}` })
  }

  // ───────── 操作台点讲解 ─────────
  function explainByOperator(cartIndex: number): { ok: boolean; message?: string } {
    if (!Number.isInteger(cartIndex) || cartIndex < 1) return { ok: false, message: '商品序号不对' }
    if (state.mode !== 'running') return { ok: false, message: '已暂停，先点恢复' }
    if (!executor) return { ok: false, message: '现在是只读模式（没有打开“允许软件在百应页面上操作”），软件不会点页面' }
    if (state.liveStartedAt === undefined) return { ok: false, message: '还没开播（页面上没看到直播中），不能点讲解' }
    const sameItem = [...live.values()].filter((r) => (r.kind === 'explain' || r.kind === 'explainPop') && r.cartIndex === cartIndex)
    if (sameItem.some((r) => r.status === 'executing')) return { ok: false, message: `${cartIndex} 号有动作正在执行，稍等一下` }
    if (explainingVerified(cartIndex)) return repopByOperator(cartIndex)
    const row = cartRow(cartIndex)
    const waiting = state.keepWaiting?.cartIndex === cartIndex
    // 只在列表是新的、却没有这一行时拦（操作台上点的那一行本来就来自 state.cart，正常不会走到这里）
    if (cartFresh() && !row && (state.cart?.length ?? 0) > 0) {
      // 列表重新读过、还没读到正在讲的那一行：不是页面上没有
      if (state.currentExplain?.cartIndex === cartIndex) return { ok: false, message: `商品列表还没读到 ${cartIndex} 号这一行。点操作台的“读全部商品”，读到${waiting ? '就自动接上' : '再点一次'}` }
      return { ok: false, message: `页面上没读到 ${cartIndex} 号，先在页面上确认一下有没有这个商品` }
    }
    // 以为在讲的是这一号、但还没核对过：按钮上写的是“现在接上”“再弹一次”，只能去弹讲解卡。点“讲解”会把直播间正在讲的换掉
    if (waiting || state.currentExplain?.cartIndex === cartIndex) return repopByOperator(cartIndex)

    let message: string | undefined
    batch(() => {
      const at = now()
      // 运营本人点的讲解：和在页面上手动点一样，10 秒内的自动讲解让路；等着的口令卡片作废
      lastManual.set('explain', at)
      replaceVoiceSwitch('运营已在操作台上点了讲解，这张卡片作废')
      for (const record of [...live.values()]) {
        if (record.kind !== 'explain' || running?.id === record.id) continue
        if (record.status === 'pendingConfirm' && record.cartIndex === cartIndex) transition(record, 'cancelled', '运营已在操作台上点了讲解，这张卡片作废')
        else if (record.status === 'countdown' || (record.status === 'executing' && fromCountdown.has(record.id))) transition(record, 'blocked', '运营已在操作台上点了讲解，自动执行取消')
      }
      const product = (config?.products ?? []).find((p) => p.cartIndex === cartIndex)
      const title = product?.shortName ?? product?.title ?? row?.title
      const record: ActionRecord = {
        kind: 'explain',
        feature: 'F2',
        level: 'confirm',
        reason: { type: 'manual', by: 'operator' },
        cartIndex,
        summary: title ? `操作台：讲解 ${cartIndex} 号（${title}）` : `操作台：讲解 ${cartIndex} 号`,
        detail: '运营在操作台上点的，软件代点',
        id: nextId('act'),
        createdAt: at,
        status: 'executing',
        statusAt: at
      }
      // 商品编号：先用商品表的；没有商品表就钉住页面上这一行的，执行器点之前核对
      const productId = product?.id ?? row?.productId
      if (productId !== undefined) record.productId = productId
      if (row?.pageRowId && row.title.trim()) record.pageTarget = { rowId: row.pageRowId, title: row.title }
      const ahead = queue.length + (running ? 1 : 0)
      put(record)
      queue.push(record.id)
      pump()
      if (live.get(record.id)?.status === 'executing' && running?.id !== record.id) {
        message = ahead > 0 ? `已排队，前面还有 ${ahead} 个动作` : '稍等一下，两次点击至少隔 1 秒'
      }
    })
    return message ? { ok: true, message } : { ok: true }
  }

  /** 操作台上点了正在讲解的那一行、等着续弹时点了“现在接上”：再弹一次讲解卡，弹成后接上持续讲解。不在讲解的，执行器不点 */
  function repopByOperator(cartIndex: number): { ok: boolean; message?: string } {
    const sure = explainingVerified(cartIndex)
    let message = ''
    batch(() => {
      lastManual.set('explain', now())
      // 没核对过的只看不点，这一号可能没在讲：卡片留着
      for (const record of sure ? [...live.values()] : []) {
        if (record.kind === 'explain' && record.status === 'pendingConfirm' && record.cartIndex === cartIndex) {
          transition(record, 'cancelled', '运营已在操作台上点了讲解，这张卡片作废')
        }
      }
      const pop = repopRecord(cartIndex, { type: 'manual', by: 'operator' })
      pop.summary = `操作台：${pop.summary}`
      if (!sure) pop.detail = `还没核对到 ${cartIndex} 号在不在讲解，到页面上看过再弹`
      const ahead = queue.length + (running ? 1 : 0)
      put(pop)
      queue.push(pop.id)
      pump()
      const keepPart = !keepAllowed() ? '' : state.keepExplain?.cartIndex === cartIndex ? '，持续讲解照常' : '，弹出来后接上持续讲解'
      const waiting = live.get(pop.id)?.status === 'executing' && running?.id !== pop.id
      const queuePart = !waiting ? '' : ahead > 0 ? `（已排队，前面还有 ${ahead} 个动作）` : '（稍等一下，两次点击至少隔 1 秒）'
      message = sure
        ? `${cartIndex} 号已在讲解，正在再弹一次讲解卡${keepPart}${queuePart}`
        : `去页面上找 ${cartIndex} 号了：还在讲解就再弹一次讲解卡${keepPart}；不在讲解就不点${queuePart}`
    })
    return { ok: true, message }
  }

  // ───────── 回复评论 ─────────
  /** 发送结果：不重试；没发出去就告警，连续 2 次就停用回复评论（接管后再恢复才重新打开） */
  function onReplyResult(record: ActionRecord, res: ExecResult): void {
    if (res.replyBlocked) {
      undoStartMarks(record)
      transition(record, 'blocked', res.detail)
      return
    }
    if (res.pageBusy && !res.ok) {
      // 被弹窗挡住，什么都没填：不计入连续失败。自动发送时一条接一条，同一阵子只告警一次
      undoStartMarks(record)
      const detail = res.detail ?? '页面暂时点不了，没有发'
      transition(record, 'failed', detail)
      if (!replyBusyAlerted) addAlert({ code: 'pageActionFailed', feature: 'F4', key: REPLY_BUSY_ALERT_KEY, message: `${record.summary}：${detail}` })
      replyBusyAlerted = true
      return
    }
    replyBusyAlerted = false
    dropAlerts((a) => a.key === REPLY_BUSY_ALERT_KEY)
    if (res.ok && res.verified) {
      replyFails = []
      transition(record, 'succeeded', res.detail)
      return
    }
    // 回车已经按了，为了先讲解没等到回读：不是没发出去，不算失败次数，也不告警
    if (res.yielded) {
      followReply(replyFailed(record, res, res.detail), res)
      return
    }
    const code = res.ok ? 'verifyMismatch' : 'pageActionFailed'
    const why = res.detail ?? (res.ok ? '发送后回读评论列表，没看到这条回复' : '页面操作失败')
    replyFails.push(record.id)
    const stop = replyFails.length >= REPLY_MAX_FAILS
    // 自动发送连续没发出去：除了停用，本场还退回“确认后发送”（恢复后也是确认档）
    const dropAuto = stop && replyCfg.level === 'auto' && !fallbacks.has(REPLY_AUTO_FALLBACK_KEY)
    const tail = stop
      ? `；连续 ${replyFails.length} 次没发出去，回复评论已停用，接管处理后再恢复才会重新打开${dropAuto || fallbacks.has(REPLY_AUTO_FALLBACK_KEY) ? '；自动发送本场退回“确认后发送”' : ''}`
      : ''
    const detail = why + tail
    if (stop) {
      halted.set(REPLY_HALT_KEY, detail)
      replyStop = { tail, droppedAuto: dropAuto }
      replyDropped = dropAuto ? [...replyFails] : []
    }
    if (dropAuto) fallbacks.set(REPLY_AUTO_FALLBACK_KEY, detail)
    syncDegraded()
    const failed = replyFailed(record, res, detail)
    const alertId = addAlert({ code, feature: 'F4', ...(stop && { key: REPLY_HALT_KEY }), message: `${record.summary}：${detail}` })
    followReply(failed, res, alertId)
  }

  /** 记下没成功；还要接着看的标上 checking，这时的结果还会变 */
  function replyFailed(record: ActionRecord, res: ExecResult, detail: string | undefined): ActionRecord {
    return transition(res.later ? { ...record, checking: true } : record, 'failed', detail)
  }

  /**
   * 按过回车、评论列表里还没看到的，执行器接着只读地看（RD-0104），有了结果再改这条记录和它的告警。
   * 不占执行位置，后面的讲解、续弹照常。
   */
  function followReply(failed: ActionRecord, res: ExecResult, alertId?: string): void {
    if (!res.later) return
    const { checking: _still, ...record } = failed
    const finish = (last: ExecResult): void => {
      const why = withoutMention(record, last.detail)
      if (last.ok && last.verified) {
        if (alertId !== undefined) dropAlerts((a) => a.id === alertId)
        transition(record, 'succeeded', `${why ?? '已发送'}${forgiveReply(record.id) ? '；因为它停用的回复评论已重新打开' : ''}`)
        return
      }
      // 结论没变（平台当时就说了不让发）：不再记一遍日志
      if (why === res.detail) return put(record, false)
      const final = `${why ?? '不确定有没有发出去，请到百应评论区看一眼'}${replyFails.at(-1) === record.id && replyStop ? replyStop.tail : ''}`
      transition(record, 'failed', final)
      const message = `${record.summary}：${final}`
      if (alertId !== undefined) rewordAlert(alertId, message)
      // 给讲解让路的那条当时没告警，现在知道没发出去了
      else if (!last.ok) addAlert({ code: 'pageActionFailed', feature: 'F4', message })
    }
    void res.later().then(
      (last) => batch(() => finish(last)),
      () => batch(() => finish({ ok: true, verified: false }))
    )
  }

  /** 当时没看到的一条其实发出去了：它和它前面的都不再算连着没发出去。因此停用的重新打开，打开了返回 true */
  function forgiveReply(id: string): boolean {
    const at = replyFails.indexOf(id)
    if (at < 0) {
      if (replyDropped.includes(id) && fallbacks.delete(REPLY_AUTO_FALLBACK_KEY)) syncDegraded()
      return false
    }
    replyFails = replyFails.slice(at + 1)
    const stop = replyStop
    if (!stop || replyFails.length >= REPLY_MAX_FAILS) return false
    replyStop = undefined
    halted.delete(REPLY_HALT_KEY)
    if (stop.droppedAuto) fallbacks.delete(REPLY_AUTO_FALLBACK_KEY)
    syncDegraded()
    for (const a of state.alerts) if (a.key === REPLY_HALT_KEY) rewordAlert(a.id, a.message.replace(stop.tail, ''))
    return true
  }

  /** 运营在控制台手动回复一条评论 */
  function replyByOperator(reply: OperatorReply): { ok: true; id: string } | { ok: false; message: string } {
    const no = (message: string): { ok: false; message: string } => ({ ok: false, message })
    if (state.mode !== 'running') return no('已暂停，先点恢复再发')
    if (!executor) return no('现在是只读模式（没有打开“允许软件在百应页面上操作”），软件不会发')
    if (state.liveStartedAt === undefined) return no('还没开播（页面上没看到直播中），不能发')
    const replyText = reply.replyText.trim()
    const chars = [...replyText].length
    if (chars < 1 || chars > REPLY_MAX_CHARS) return no(`回复要在 1 到 ${REPLY_MAX_CHARS} 个字之间`)
    const card = reply.replaces === undefined ? undefined : live.get(reply.replaces)
    if (card?.status === 'executing') return no('软件正在发这条的回复，等结果出来再说')
    if ([...live.values()].some((r) => r.kind === 'replyComment' && r.status === 'executing' && r.replyText === replyText)) return no('同一句话正在发，等结果出来')
    const at = now()
    const sentAt = replyTextAt.get(replyText)
    if (state.recent.some((r) => r.checking && r.replyText === replyText)) return no('这句刚发过，还在看有没有发出去，等结果出来再说')
    if (sentAt !== undefined && at - sentAt < REPLY_SAME_TEXT_MS) return no(`同一句话 ${Math.round(REPLY_SAME_TEXT_MS / 1000)} 秒内刚发过，没有再发。真要再发，改几个字`)

    const id = nextId('act')
    batch(() => {
      // 和在页面上手动回复一样，10 秒内自动回复让路
      lastManual.set('replyComment', at)
      if (card) transition(card, 'cancelled', '运营自己回了这条评论，这张卡片作废')
      operatorReplies.add(id)
      put({
        kind: 'replyComment',
        feature: 'F4',
        level: 'confirm',
        reason: { type: 'comment', text: reply.comment, byOperator: true },
        replyText,
        replyBody: reply.replyBody,
        summary: reply.summary,
        id,
        createdAt: at,
        status: 'executing',
        statusAt: at
      })
      queue.push(id)
      pump()
    })
    return { ok: true, id }
  }

  /** 收掉手动回复的告警。还在接着看、说不准有没有发出去的留着，等它自己的结论；平台已经说了不让发的，照旧收 */
  function dropOperatorReplyAlerts(): void {
    const unsure = (a: Alert): boolean => state.recent.some((r) => r.checking && !r.detail?.startsWith('没发出去：') && a.key === OPERATOR_REPLY_ALERT_KEY + r.id)
    dropAlerts((a) => a.key?.startsWith(OPERATOR_REPLY_ALERT_KEY) === true && !unsure(a))
  }

  /** 手动回复的结果：没发成就告警。不算进自动回复的连续失败，也不解除它的停用 */
  function onOperatorReplyResult(record: ActionRecord, res: ExecResult, known: boolean): void {
    if (res.ok && res.verified) {
      transition(record, 'succeeded', res.detail)
      dropOperatorReplyAlerts()
      return
    }
    // 明确没发出去的，马上能再发同一句；说不准有没有发出去的不退，免得同一句话发两遍
    if (!res.ok && known && !res.pressed) undoStartMarks(record)
    const detail = res.detail ?? (res.ok ? '发送后回读评论列表，没看到这条回复' : '页面操作失败')
    const failed = replyFailed(record, res, detail)
    // 单独一条：不能把“自动回复已停用”那条顶掉
    dropOperatorReplyAlerts()
    const alertId = addAlert({ code: res.ok ? 'verifyMismatch' : 'pageActionFailed', feature: 'F4', key: OPERATOR_REPLY_ALERT_KEY + record.id, message: `${record.summary}：${detail}` })
    followReply(failed, res, alertId)
  }

  // ───────── 持续讲解 ─────────
  /** 现在允不允许持续讲解：在运行、配置里开了、F2 是确认档（或自动档） */
  function keepAllowed(): boolean {
    return state.mode === 'running' && keepCfg.enabled && (state.levels.F2 === 'confirm' || state.levels.F2 === 'auto')
  }

  /** 导入了商品表、但表里没有这个序号 */
  function notInProducts(cartIndex: number): boolean {
    const list = config?.products ?? []
    return list.length > 0 && !list.some((p) => p.cartIndex === cartIndex)
  }

  function setKeep(patch: Partial<KeepState>): void {
    if (state.keepExplain) touch({ keepExplain: { ...state.keepExplain, ...patch } })
  }

  function clearKeepTimer(): void {
    if (keepTimer !== undefined) timers.clearTimeout(keepTimer)
    keepTimer = undefined
  }

  function armKeep(at: number): void {
    clearKeepTimer()
    keepTimer = timers.setTimeout(
      () => {
        keepTimer = undefined
        batch(keepTry)
      },
      Math.max(0, at - now())
    )
  }

  function scheduleKeep(at: number): void {
    setKeep({ nextPopAt: at })
    armKeep(at)
  }

  const keepLabel = (k: Pick<KeepState, 'cartIndex' | 'title'>): string => `${k.cartIndex} 号${k.title ? ` ${k.title}` : ''}`

  /**
   * 开始持续讲解某个商品。已经在持续这个商品时不重新开始；restartClock 为真（刚讲解成功、讲解卡刚弹过）时把下一次续弹从现在重新算。
   */
  function startKeep(target: Pick<KeepState, 'cartIndex' | 'productId' | 'title' | 'pageTarget'>, restartClock = false, source?: string): boolean {
    if (!keepAllowed() || notInProducts(target.cartIndex)) return false
    endKeepWait()
    keepHold = undefined
    const at = now()
    const current = state.keepExplain
    if (current && current.cartIndex === target.cartIndex) {
      if (target.pageTarget) setKeep({ pageTarget: target.pageTarget })
      if (restartClock) scheduleKeep(at + keepCfg.intervalMs)
      return true
    }
    if (current) stopKeep(`换到 ${target.cartIndex} 号`)
    const product = (config?.products ?? []).find((p) => p.cartIndex === target.cartIndex)
    const next: KeepState = { cartIndex: target.cartIndex, since: at, count: 0, nextPopAt: at + keepCfg.intervalMs }
    const productId = target.productId ?? product?.id
    const title = target.title ?? product?.title
    if (target.pageTarget) next.pageTarget = target.pageTarget
    if (productId !== undefined) next.productId = productId
    if (title !== undefined) next.title = title
    keepFails = 0
    keepRound = 0
    keepGuardBlock = undefined
    touch({ keepExplain: next })
    // 又续上了：“持续讲解已停”不再成立
    dropAlerts((a) => a.key === KEEP_ALERT_KEY)
    armKeep(at + keepCfg.intervalMs)
    writeLog({
      at,
      feature: 'F2',
      kind: 'explainPop',
      summary: `开始持续讲解 ${keepLabel(next)}：每 ${Math.round(keepCfg.intervalMs / 1000)} 秒自动弹一次讲解卡`,
      ...(source ? { detail: source } : {}),
      cartIndex: next.cartIndex,
      ...(productId !== undefined && { productId })
    })
    return true
  }

  /** 停止持续讲解：清掉状态和定时器，进行中的续弹叫停。没有在持续讲解时什么都不做 */
  function stopKeep(reason: string): void {
    const k = state.keepExplain
    if (!k) return
    clearKeepTimer()
    const suppressed = keepGuardBlock?.cartIndex === k.cartIndex ? keepGuardBlock.suppressed : 0
    keepGuardBlock = undefined
    touch({ keepExplain: undefined })
    let aborted = false
    for (const record of [...live.values()]) {
      if (record.kind !== 'explainPop') continue
      if (running?.id === record.id) {
        stopRunning()
        aborted = true
      }
      if (silentPops.has(record.id)) forget(record.id)
      else transition(record, 'cancelled', `持续讲解已停（${reason}），这次续弹取消`)
    }
    writeLog({
      feature: 'F2',
      kind: 'explainPop',
      summary: `停止持续讲解 ${keepLabel(k)}：${reason}`,
      detail: suppressed > 0 ? `共续弹 ${k.count} 次（同类拦截合并 ${suppressed} 次）` : `共续弹 ${k.count} 次`,
      cartIndex: k.cartIndex,
      ...(k.productId !== undefined && { productId: k.productId })
    })
    if (aborted) pump()
  }

  /** 到点了就续弹一次；还不能点（没到点、执行器正忙、刚点过别的、运营刚手动点过）就顺延，不丢 */
  function keepTry(): void {
    const k = state.keepExplain
    if (!k || state.mode !== 'running') return
    const at = now()
    if (k.nextPopAt !== undefined && at < k.nextPopAt) {
      if (keepTimer === undefined) armKeep(k.nextPopAt)
      return
    }
    // 执行器正忙、或还有确认过的动作在排队：等它们做完，pump 收尾时会再来
    if (running || queue.length > 0) return
    const manualAt = overrideManual()
      ? Number.NEGATIVE_INFINITY
      : Math.max(lastManual.get('explain') ?? Number.NEGATIVE_INFINITY, lastManual.get('explainPop') ?? Number.NEGATIVE_INFINITY)
    const earliest = Math.max(lastExecEndAt + limits.minClickIntervalMs, manualAt + limits.manualPrioritySec * 1000)
    if (at < earliest) {
      scheduleKeep(earliest)
      return
    }
    if (notInProducts(k.cartIndex)) {
      stopKeep('商品不在本场排品里')
      return
    }
    const silent = keepGuardBlock !== undefined && keepGuardBlock.cartIndex === k.cartIndex
    const round = silent ? keepRound + 1 : ++keepRound
    const record: ActionRecord = {
      kind: 'explainPop',
      feature: 'F2',
      level: 'auto',
      reason: { type: 'keepExplain', cartIndex: k.cartIndex, round },
      cartIndex: k.cartIndex,
      summary: `持续讲解：${keepLabel(k)} 弹出讲解卡（第 ${round} 次）`,
      id: nextId('act'),
      createdAt: at,
      status: 'executing',
      statusAt: at
    }
    if (k.productId !== undefined) record.productId = k.productId
    if (k.pageTarget) record.pageTarget = k.pageTarget
    if (silent) {
      silentPops.add(record.id)
      live.set(record.id, record)
    } else {
      put(record)
    }
    start(record.id)
  }

  function onPopResult(record: ActionRecord, res: ExecResult): void {
    if (manualPops.has(record.id)) {
      onRepopResult(record, res)
      return
    }
    const silent = silentPops.delete(record.id)
    const k = state.keepExplain
    const mine = k !== undefined && k.cartIndex === record.cartIndex
    const at = now()
    const guardKey = res.skipped ? res.guardBlockKey : undefined
    if (guardKey) {
      if (mine && keepGuardBlock && keepGuardBlock.cartIndex === record.cartIndex && keepGuardBlock.key === guardKey) {
        keepGuardBlock.suppressed++
        forget(record.id)
        scheduleKeep(at + keepCfg.intervalMs)
        return
      }
      if (silent && mine) {
        const round = ++keepRound
        record.reason = { type: 'keepExplain', cartIndex: k.cartIndex, round }
        record.summary = `持续讲解：${keepLabel(k)} 弹出讲解卡（第 ${round} 次）`
      }
      if (mine) keepGuardBlock = { cartIndex: record.cartIndex!, key: guardKey, detail: res.detail ?? '后台操作未就绪', since: at, suppressed: 0 }
      transition(record, 'blocked', `这次没有续弹：${res.detail ?? '后台操作未就绪'}`)
      if (mine) scheduleKeep(at + keepCfg.intervalMs)
      return
    }
    if (keepGuardBlock?.cartIndex === record.cartIndex) keepGuardBlock = undefined
    if (silent && mine) {
      const round = ++keepRound
      record.reason = { type: 'keepExplain', cartIndex: k.cartIndex, round }
      record.summary = `持续讲解：${keepLabel(k)} 弹出讲解卡（第 ${round} 次）`
    }
    if (res.skipped) {
      // 让着运营、或者按钮暂时是灰的，没有点：不算成功，也不计入连续失败，下一个间隔再试
      transition(record, 'blocked', `这次没有续弹：${res.detail ?? '运营正在操作页面'}`)
      if (mine) scheduleKeep(at + keepCfg.intervalMs)
      return
    }
    if (res.ok && res.verified) {
      transition(record, 'succeeded', res.detail)
      if (mine) {
        keepFails = 0
        setKeep({ count: k.count + 1, lastPopAt: at })
        scheduleKeep(at + keepCfg.intervalMs)
      }
      return
    }
    const code = res.ok ? 'verifyMismatch' : 'pageActionFailed'
    const why = res.detail ?? (res.ok ? '点完回读页面，对不上' : '页面操作失败')
    if (!mine) {
      transition(record, 'failed', why)
      return
    }
    keepFails++
    if (keepFails >= KEEP_EXPLAIN_MAX_FAILS) {
      transition(record, 'failed', `${why}；连续 ${keepFails} 次没成功，持续讲解已停`)
      stopKeep(`连续 ${keepFails} 次没成功（${why}）`)
      keepHold = { cartIndex: k.cartIndex }
      addAlert({
        code,
        feature: 'F2',
        key: KEEP_ALERT_KEY,
        message: `持续讲解已停：${keepLabel(k)} 连续 ${KEEP_EXPLAIN_MAX_FAILS} 次弹出讲解卡没成功（${why}）。要继续请重新讲解一次`
      })
      return
    }
    transition(record, 'failed', `${why}；下次到点再试`)
    scheduleKeep(at + keepCfg.intervalMs)
  }

  /** 页面上的商品列表读到了没有 */
  const cartRead = (): boolean => (state.cart?.length ?? 0) > 0

  /** 接的是页面上核对过的这一个：有商品编号按编号认，没有就钉住行标识和标题，执行器点之前再核对 */
  function keepFromPage(cur: NonNullable<EngineState['currentExplain']>, source: string): boolean {
    const pageTarget = !cur.productId && cur.pageRowId && cur.title ? { rowId: cur.pageRowId, title: cur.title } : undefined
    return startKeep({ ...cur, ...(pageTarget && { pageTarget }) }, false, source)
  }

  function logNotResumed(why: string, detail?: string): void {
    const n = state.currentExplain?.cartIndex
    writeLog({ feature: 'F2', kind: 'explainPop', summary: `恢复后没有接上持续讲解（${why}）`, ...(detail && { detail }), ...(n !== undefined && { cartIndex: n }) })
  }

  const KEEP_JOIN_HINT = '要接上，点控制台上的“接上持续讲解”'
  /** 页面上换成别的商品、或者第一次读到有商品在讲解，本来就会自动开始（见 reportPage） */
  const KEEP_LATER_HINT = '读到有商品在讲解时会自动接上'

  /**
   * 恢复后自动接上持续讲解（所有接管来源都一样）：持续讲解开着、还在直播、页面上回读到有商品正在讲解并且核对过，
   * 就接上它，等一个完整间隔再弹。暂停期间运营点过“停止”的不接。持续讲解没开时什么都不做、不记日志。
   * 只是这会儿核对不到（还没读到谁在讲解、讲解中的那一行读不到），先等着，见 settleKeepWait。
   */
  function resumeKeep(): void {
    const stopped = keepStoppedWhilePaused
    keepStoppedWhilePaused = false
    if (!keepCfg.enabled) return
    const cur = state.currentExplain
    if (stopped) logNotResumed('暂停期间运营点了“停止持续讲解”', KEEP_JOIN_HINT)
    else if (!keepAllowed()) logNotResumed(state.levels.F2 === 'off' ? '讲解已关闭' : '讲解选的是只提示')
    else if (!cur && !cartRead()) waitKeep('unread')
    else if (state.liveStartedAt === undefined) logNotResumed('没在直播')
    else if (!cur && state.cartPartial) waitKeep('unread')
    else if (!cur) logNotResumed('页面上没看到正在讲解的商品', KEEP_LATER_HINT)
    else if (cur.unverifiedSince !== undefined) waitKeep('rowAway', cur.cartIndex)
    else if (!keepFromPage(cur, '来源：暂停恢复后按页面回读接上')) logNotResumed(`${cur.cartIndex} 号不在本场排品里`)
  }

  function waitKeep(reason: 'unread' | 'rowAway', cartIndex?: number): void {
    touch({ keepWaiting: { reason, ...(cartIndex !== undefined && { cartIndex }) } })
    keepWaitTimer = timers.setTimeout(() => {
      keepWaitTimer = undefined
      const minutes = Math.round(KEEP_WAIT_MAX_MS / 60_000)
      const n = state.keepWaiting?.cartIndex
      batch(() =>
        n === undefined
          ? endKeepWait(`等了 ${minutes} 分钟，一直没读到谁在讲解`, KEEP_LATER_HINT)
          : endKeepWait(`等了 ${minutes} 分钟，一直核对不到 ${n} 号`, KEEP_JOIN_HINT)
      )
    }, KEEP_WAIT_MAX_MS)
    writeLog({
      feature: 'F2',
      kind: 'explainPop',
      summary: `恢复后先等着接持续讲解（${reason === 'unread' ? '还没读到谁在讲解' : `页面上暂时核对不到 ${cartIndex} 号`}）`,
      detail: '核对到正在讲解的商品就自动接上',
      ...(cartIndex !== undefined && { cartIndex })
    })
  }

  /** 不再等着接。没给原因的是已经接上了，不另记日志 */
  function endKeepWait(why?: string, detail?: string): void {
    if (!state.keepWaiting) return
    if (keepWaitTimer !== undefined) timers.clearTimeout(keepWaitTimer)
    keepWaitTimer = undefined
    touch({ keepWaiting: undefined })
    if (why) logNotResumed(why, detail)
  }

  /** 等着接的时候页面有了新情况：核对到正在讲解的商品就接上；整份列表都读到了、没看到有商品在讲解，就不等了 */
  function settleKeepWait(): void {
    if (!state.keepWaiting) return
    const cur = state.currentExplain
    if (!cur) {
      if (!cartRead()) return
      if (state.liveStartedAt === undefined) endKeepWait('没在直播')
      else if (!state.cartPartial) endKeepWait('页面上没看到正在讲解的商品', KEEP_LATER_HINT)
      // 上次讲的那个已经不在讲解了，别的行还没读全
      else if (state.keepWaiting.reason !== 'unread') touch({ keepWaiting: { reason: 'unread' } })
      return
    }
    if (cur.unverifiedSince !== undefined || state.liveStartedAt === undefined) return
    if (!keepFromPage(cur, '来源：恢复后等到页面核对上，自动接上')) endKeepWait(`${cur.cartIndex} 号不在本场排品里`)
  }

  /** 主播提到了正在讲解的这个号，却没在续弹：接上（不点“讲解”，那会变成取消讲解） */
  function keepMentioned(cartIndex: number): boolean {
    if (state.keepExplain || state.liveStartedAt === undefined || !explainingVerified(cartIndex)) return false
    if (keepHold !== undefined && keepHold !== 'unread' && keepHold.cartIndex === cartIndex) return false
    let started = false
    batch(() => {
      started = keepFromPage(state.currentExplain!, '来源：主播提到了正在讲解的这个商品')
    })
    return started
  }

  // ───────── 对外接口 ─────────
  return {
    getState: () => state,
    backgroundReady: options.backgroundReady,
    subscribe(listener) {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },

    submit(request, stillValid) {
      let record: ActionRecord | undefined
      batch(() => {
        record = doSubmit(request, stillValid)
      })
      return record as ActionRecord
    },

    confirm(id) {
      const record = live.get(id)
      if (!record || record.status !== 'pendingConfirm' || state.mode !== 'running') return
      batch(() => {
        // 定时器还没来得及触发、但其实已经过期的，按过期算
        if (record.deadlineAt !== undefined && now() >= record.deadlineAt) expire(id)
        else if (!record.confirmInBackground || options.backgroundReady?.() !== false) enqueue(record)
      })
    },

    cancel(id, why = '运营取消') {
      const record = live.get(id)
      if (!record) return
      batch(() => {
        if (running?.id === id) stopRunning()
        transition(record, 'cancelled', why)
        // 取消的是一次续弹：只跳过这一次，下一次重新按间隔算
        if (record.kind === 'explainPop') scheduleKeep(now() + keepCfg.intervalMs)
        pump()
      })
    },

    setUpcoming(items) {
      // 运营已经跳过的，时间轴重新推送时保持“已跳过”
      const skipped = new Set(state.upcoming.filter((u) => u.skipped).map((u) => u.id))
      touch({ upcoming: items.map((u) => (skipped.has(u.id) ? { ...u, skipped: true } : u)) })
    },
    skipUpcoming(id) {
      const item = state.upcoming.find((u) => u.id === id && !u.skipped)
      if (!item) return
      touch({ upcoming: state.upcoming.map((u) => (u.id === id ? { ...u, skipped: true } : u)) })
      writeLog({
        feature: 'F5',
        kind: 'skipUpcoming',
        reason: { type: 'timeline', ruleId: item.ruleId },
        summary: `跳过：${item.summary}`,
        status: 'cancelled',
        detail: '运营在控制台跳过了这条即将执行的动作'
      })
    },

    takeover(source) {
      batch(() => {
        const wasRunning = state.mode === 'running'
        // 第一件事：切到暂停。之后 pump / 倒数到点 / 确认都会直接返回，不会再调用执行器
        if (wasRunning) touch({ mode: 'paused', pausedBy: source, pausedAt: now() })
        // 新的一次暂停：“点过停止”重新算
        if (wasRunning) {
          keepStoppedWhilePaused = false
          keepHold = undefined
        }
        // 持续讲解立刻停；恢复时页面上有核对过的讲解中商品就接上（见 resume）
        const keepWhy = source === 'pageSummoned' ? '查看百应页面，已暂停' : '一键接管'
        stopKeep(keepWhy)
        endKeepWait(keepWhy)
        stopRunning()
        if (wake !== undefined) {
          timers.clearTimeout(wake)
          wake = undefined
        }
        queue = []
        const unfinished = [...live.values()]
        for (const record of unfinished) {
          if (silentPops.has(record.id)) forget(record.id)
          else transition(record, 'cancelled', '一键接管，已取消')
        }
        // 启动后才发现上次是异常退出：只把暂停原因改对，别的来源不覆盖已有的原因
        if (!wasRunning && source === 'crashRecovery' && state.pausedBy === 'startup') {
          touch({ pausedBy: 'crashRecovery' })
          writeLog({ feature: 'F5', kind: 'takeover', summary: `保持暂停（${TAKEOVER_LABEL.crashRecovery}）：上次异常退出，等运营点“恢复”` })
        }
        if (wasRunning) {
          writeLog({
            feature: 'F5',
            kind: 'takeover',
            summary: `一键接管（${TAKEOVER_LABEL[source]}）：全部自动操作已暂停`,
            detail: unfinished.length > 0 ? `取消了 ${unfinished.length} 个未完成的动作` : undefined
          })
        }
      })
    },

    resume() {
      if (state.mode === 'running') return
      batch(() => {
        const lifted = halted.size
        const directStopped = fallbacks.has(DIRECT_FALLBACK_KEY)
        halted.clear()
        syncDegraded()
        replyFails = []
        replyStop = undefined
        // 下面会收掉这条告警：恢复后还被挡住要再提
        replyBusyAlerted = false
        directFails = 0
        keepGuardBlock = undefined
        touch({
          mode: 'running',
          pausedBy: undefined,
          pausedAt: undefined,
          // 停用解除了，对应的两类告警也一起收掉；直接讲解恢复了也还停着，它那条留着
          alerts: state.alerts.filter((a) => (directStopped && a.key === DIRECT_ALERT_KEY) || (a.code !== 'pageActionFailed' && a.code !== 'verifyMismatch'))
        })
        writeLog({
          feature: 'F5',
          kind: 'resume',
          summary: '运营恢复自动操作',
          detail: lifted > 0 ? `同时解除了 ${lifted} 项“失败后停止自动执行”` : undefined
        })
        resumeKeep()
      })
    },

    noteManualAction(kind) {
      batch(() => {
        const at = now()
        lastManual.set(kind, at)
        if (kind === 'explain') replaceVoiceSwitch('运营已在页面上手动讲解，这张卡片作废')
        if (kind === 'explain' && keepHold === 'unread') keepHold = undefined
        writeLog({ at, feature: FEATURE_OF[kind], kind, reason: { type: 'manual', by: 'operator' }, summary: '运营在页面上手动操作' })
        // RD-0081：接管中允许覆盖手动操作时，保留操作日志，但不再取消正在倒数或排队的自动动作
        if (overrideManual() && state.mode === 'running') return
        // 正在倒数、或倒数完在排队的同类动作让路；运营亲手确认过的不动
        for (const record of [...live.values()]) {
          if (record.kind !== kind || running?.id === record.id) continue
          if (record.status === 'countdown' || (record.status === 'executing' && fromCountdown.has(record.id))) {
            transition(record, 'blocked', '运营已手动操作，自动执行取消')
          }
        }
      })
    },

    reportPage(patch) {
      // 换了一场直播：单场发放次数重新计
      // 新的一场（开播时间从没有变成有）：单场次数重新计。手动校正开播时间不算新的一场
      if (state.liveStartedAt === undefined && patch.liveStartedAt !== undefined) {
        grantCount.clear()
        replyCount = 0
        // “本场退回确认档”的也只管到这一场
        fallbacks.clear()
        directFails = 0
        syncDegraded()
      }
      const before = state
      const changed = pagePatch(patch)
      // 什么都没变就不通知订阅者（页面每零点几秒报一次）
      if (Object.keys(changed).length === 0) return
      batch(() => {
        touch(changed)
        // 页面适配层每次都把几项一起报上来，所以只看“变没变”，不看有没有这个字段
        if (before.liveStartedAt !== undefined && state.liveStartedAt === undefined) {
          replaceVoiceSwitch('已下播，这张卡片作废')
          stopKeep('已下播')
          endKeepWait('已下播')
        }
        settleKeepWait()
        const prev = before.currentExplain
        const cur = state.currentExplain
        // 还不知道谁在讲解的时候运营就点了停止：第一次核对到的这个，不接
        const held = keepHold === 'unread' && cur !== undefined && cur.unverifiedSince === undefined
        if (held) keepHold = { cartIndex: cur.cartIndex }
        if (cur && cur.unverifiedSince === undefined && cur.cartIndex !== onPage?.cartIndex) {
          const card = latestVoiceSwitch && live.get(latestVoiceSwitch.id)
          if (card && card.confirmInBackground && (onPage || card.cartIndex === cur.cartIndex)) {
            replaceVoiceSwitch(`页面已切到 ${cur.cartIndex} 号，这张卡片作废`)
          }
          onPage = { cartIndex: cur.cartIndex, at: now(), own: clickedBySoftware(cur.cartIndex) }
        }
        if (cur === undefined) {
          if (prev !== undefined) stopKeep('页面上已经不在讲解')
        } else if (held) {
          // 不接
        } else if (cur.cartIndex !== prev?.cartIndex && cur.unverifiedSince === undefined) {
          // 页面上讲解的商品变了（运营手动点了讲解，或换品）：改为持续这个商品；不允许持续时停掉原来的。
          // 只比序号：unverifiedSince 出现或消失（那一行滚出、滚回屏幕）不算换品，也不算取消；没核对过的值不拿来启动
          if (!startKeep(cur, false, '来源：页面回读到该商品正在讲解（非本次软件点击）')) stopKeep(`页面上换到了 ${cur.cartIndex} 号`)
        }
      })
    },
    reportScreenOnline(count) {
      screenOnline = count
      const online = onlineNow(state.liveStartedAt)
      if (online !== state.onlineCount) touch({ onlineCount: online })
    },
    reportMic(mic) {
      touch({ mic })
    },
    raiseAlert(alert) {
      addAlert(alert)
    },
    clearAlert(code, key) {
      dropAlerts((a) => a.code === code && a.key === key)
    },
    dismissAlert(id) {
      // 只是不再显示：不恢复、不解除任何停用；同样的问题再出现会重新告警
      const alert = state.alerts.find((a) => a.id === id)
      if (!alert) return
      batch(() => {
        touch({ alerts: state.alerts.filter((a) => a.id !== id) })
        writeLog({ feature: alert.feature ?? 'F5', kind: 'alert', summary: `运营在控制台关掉了告警：${alert.message}`, detail: `关掉的是 ${alert.code}（${new Date(alert.at).toLocaleString('zh-CN')} 提的）` })
      })
    },

    setConfig(next) {
      config = next
      limits = {
        ...DEFAULT_LIMITS,
        ...next.limits,
        minClickIntervalMs: Math.max(MIN_CLICK_INTERVAL_FLOOR_MS, next.limits?.minClickIntervalMs ?? DEFAULT_LIMITS.minClickIntervalMs)
      }
      const clamp = (level: AutomationLevel | 'off'): AutomationLevel | 'off' => (level === 'auto' && !allowAuto ? 'confirm' : level)
      const interval = next.keepExplain?.intervalSec
      const intervalSec = typeof interval === 'number' && Number.isFinite(interval) ? interval : KEEP_EXPLAIN_DEFAULT_INTERVAL_SEC
      const oldIntervalMs = keepCfg.intervalMs
      keepCfg = { enabled: next.keepExplain?.enabled === true, intervalMs: Math.max(KEEP_EXPLAIN_MIN_INTERVAL_MS, Math.round(intervalSec * 1000)) }
      const num = (value: unknown, fallback: number): number => (typeof value === 'number' && Number.isFinite(value) ? value : fallback)
      const reply = next.commentReply
      // 运营重新选了“自动发送”、重新打开了直接讲解：解除本场的退回
      if (reply?.level === 'auto' && replyCfg.level !== 'auto') fallbacks.delete(REPLY_AUTO_FALLBACK_KEY)
      const direct = next.voiceDirectExplain?.enabled === true
      if (direct && !voiceDirectEnabled) {
        fallbacks.delete(DIRECT_FALLBACK_KEY)
        directFails = 0
      }
      voiceDirectEnabled = direct
      syncDegraded()
      replyCfg = {
        enabled: reply?.enabled === true,
        // 自动发送 2026-12-13 起放开：配置里选了就认，不看 allowAuto
        level: reply?.level === 'auto' ? 'auto' : 'confirm',
        minIntervalMs: Math.max(REPLY_MIN_INTERVAL_MS, Math.round(num(reply?.minIntervalSec, REPLY_DEFAULT_INTERVAL_SEC) * 1000)),
        maxPerSession: Math.max(0, Math.floor(num(reply?.maxPerSession, REPLY_DEFAULT_MAX_PER_SESSION)))
      }
      batch(() => {
        touch({ levels: { F1: clamp(next.levels.F1), F2: clamp(next.levels.F2), F3: clamp(next.levels.F3) } })
        const off = !keepCfg.enabled ? '配置里关掉了持续讲解' : keepAllowed() ? undefined : state.levels.F2 === 'off' ? '讲解已关闭' : '讲解改成了只提示'
        if (off) endKeepWait(off)
        const k = state.keepExplain
        if (!k) return
        if (off) stopKeep(off)
        else if (notInProducts(k.cartIndex)) stopKeep('商品不在本场排品里')
        else if (keepCfg.intervalMs !== oldIntervalMs) scheduleKeep(Math.max(now(), (k.lastPopAt ?? k.since) + keepCfg.intervalMs))
      })
    },
    setExecutor(next) {
      executor = next
    },

    isExecuting: () => running !== undefined || queue.length > 0,
    getHalted: () => ({ ...Object.fromEntries(halted), ...Object.fromEntries(fallbacks) }),
    clearHalted() {
      halted.clear()
      fallbacks.clear()
      replyFails = []
      replyStop = undefined
      directFails = 0
      syncDegraded()
    },

    stopKeepExplain() {
      if (state.mode === 'paused') keepStoppedWhilePaused = true
      const cur = state.currentExplain
      const n = (state.keepExplain ?? (cur?.unverifiedSince === undefined ? cur : undefined))?.cartIndex
      keepHold = n !== undefined ? { cartIndex: n } : 'unread'
      batch(() => {
        stopKeep('运营点了停止')
        // “现在接上”还在页面上找、还在排队的也叫停，不然弹成了又会接上
        for (const id of [...manualPops]) {
          if (running?.id === id) stopRunning()
          transition(live.get(id)!, 'cancelled', '运营点了停止')
        }
        endKeepWait('运营点了停止')
        pump()
      })
    },
    keepMentioned,
    explainByOperator,
    replyByOperator,
    startKeepExplain() {
      let started = false
      batch(() => {
        if (state.currentExplain) started = startKeep(state.currentExplain, true, '来源：运营手动接上')
      })
      return started
    }
  }
}
