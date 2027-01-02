/**
 * 全项目共用的数据类型。这是各模块之间的约定，改动要经过集成会话（见 CLAUDE.md）。
 * 需求文档：https://claude.ai/artifact/QJChKnun1qvKPH76kHpncs
 */

import type { PrompterProductRankConfig } from './productMetrics'
import type { PrompterScreenConfig } from './prompterScreen'

export type FeatureId = 'F0' | 'F1' | 'F2' | 'F3' | 'F4' | 'F5'

/**
 * 自动化档位。
 * hint    提示档：软件只提示，由人在中控台里点。
 * confirm 确认档：软件准备好操作，由人一键确认后执行。
 * auto    自动档：倒数 3 秒后自动执行，可取消。默认不选；2026-12-14 起运营可以在开播配置里手动选（CLAUDE.md 第 17 条）。
 */
export type AutomationLevel = 'hint' | 'confirm' | 'auto'

/** 本场直播的一个商品。cartIndex 是中控台购物车里的序号（主播说的“3 号链接”）。 */
export interface Product {
  id: string
  cartIndex: number
  title: string
  shortName?: string
  aliases: string[]
  skuId?: string
  /** 单位：元 */
  price?: number
  stock?: number
  /** 价格上下限，F1 改价时目标价必须落在里面，否则拒绝执行 */
  priceMin?: number
  priceMax?: number
  flashPrice?: number
  flashStock?: number
  /** 给回复模型看的商品资料，从飞书知识库模版的「商品知识」表导入（列名见 docs/知识库模版.md） */
  knowledge?: ProductKnowledge
}

/** 商品知识：都是运营写的原话，没有的留空。模型只能依据这些回答 */
export interface ProductKnowledge {
  /** 材质 */
  material?: string
  /** 尺码建议 */
  sizing?: string
  /** 颜色款式 */
  colors?: string
  /** 季节场景 */
  season?: string
  /** 卖点（可以多行） */
  sellingPoints?: string
  /** 常见问答（一行一条，“问：…… 答：……”） */
  faq?: string
  /** 不能说：这个商品不能承诺、不能提的话 */
  avoid?: string
}

/** 软件会做的动作种类 */
export type ActionKind =
  | 'explain' // F2 在中控台点某个商品的“讲解”
  | 'explainPop' // F2 持续讲解：在正在讲解的那一行点“弹出讲解卡”（只由引擎的持续讲解发起，不走口令和脚本）
  | 'flashStart' // F1 改成秒杀价
  | 'flashEnd' // F1 恢复原价
  | 'grantLuckyBag' // F3 发放已建好的福袋
  | 'grantCoupon' // F3 发放已建好的优惠券
  | 'prompterNotice' // 只在提词屏提醒主播，不碰页面
  | 'replyComment' // F4 运营确认后，在中控台的回复框里发一条评论（档位见 SessionConfig.commentReply.level）

/** 触发原因：每次操作都要能追溯到“哪句话、哪条脚本” */
export type TriggerReason =
  | { type: 'voice'; text: string; verb: string; cartIndex?: number; /** 主播说出这个号码的时间（毫秒）：口令的用时从这里算，不从提交算 */ spokenAt?: number }
  | { type: 'timeline'; ruleId: string; ruleName?: string }
  | { type: 'manual'; by: 'operator' }
  /** 持续讲解的第 round 次续弹 */
  | { type: 'keepExplain'; cartIndex: number; round: number }
  /** 评论助手：观众问了什么，匹配到了哪条标准答案 */
  | { type: 'comment'; text: string; nickname?: string; answerId?: string; /** 回复是模型按知识库起草的（不是标准答案原文） */ byModel?: boolean; /** 运营在控制台自己写的 */ byOperator?: true }

export interface ActionRequest {
  kind: ActionKind
  feature: FeatureId
  level: AutomationLevel
  reason: TriggerReason
  /** explain / flashStart / flashEnd 用 */
  productId?: string
  cartIndex?: number
  /** grantLuckyBag / grantCoupon 用：福袋或券在中控台里显示的名称 */
  targetName?: string
  /** flashStart / flashEnd 用，单位：元 */
  toPrice?: number
  fromPrice?: number
  toStock?: number
  /** replyComment 用：要发出去的文字（1–100 字，纯文本，不含链接和联系方式） */
  replyText?: string
  /** replyText 去掉“@昵称 ”以后的正文。有它时，日志和告警里只写它，不写昵称 */
  replyBody?: string
  /** 给人看的一句话，例如“3 号小白鞋 即将改价 199 → 99” */
  summary: string
}

export type ActionStatus =
  | 'hinted' // 提示档：已提示，等人自己去点
  | 'pendingConfirm' // 确认档：等运营确认
  | 'countdown' // 自动档：倒数中，可取消
  | 'executing'
  | 'succeeded' // 执行并回读确认成功
  | 'failed' // 执行失败或回读对不上
  | 'cancelled' // 运营取消、或一键接管时被取消
  | 'expired' // 确认请求 10 秒没人处理
  | 'blocked' // 被护栏拦下：超出价格上下限、重复触发、限频、人工优先等

/** 点击前必须核对的商品。行标识和标题只在同一页面内比对，不能当作平台商品 ID。 */
export type PageRowTarget = { rowId: string; title: string } | { productId: string }

export interface ActionRecord extends ActionRequest {
  pageTarget?: PageRowTarget
  id: string
  createdAt: number
  status: ActionStatus
  statusAt: number
  /** countdown / pendingConfirm 的到期时间 */
  deadlineAt?: number
  /** 前台拦下的语音换品，等后台就绪后由运营确认 */
  confirmInBackground?: true
  /** blocked / failed 的原因，给人看 */
  detail?: string
  /** 回复评论：按过回车、评论列表里还没看到，正在接着看。这时的 failed 不是最后的结果 */
  checking?: true
}

export type AlertCode =
  | 'loginExpired'
  | 'elementMissing'
  | 'backgroundUnavailable'
  | 'pageActionFailed'
  | 'verifyMismatch'
  | 'micSilent'
  | 'offline'
  | 'duplicateConsole'
  | 'crashRecovery' // 上次异常退出
  | 'renderGone' // 页面或界面进程崩溃
  | 'flashNotRestored' // 有改价还没恢复原价
  | 'priceOutOfRange' // 改价目标价超出上下限
  | 'asrError' // 语音识别出错或断线
  | 'pageStalled' // 藏着的百应原页停止刷新了：先只告警、不点；一直不恢复才暂停并调到前面
  | 'pageBlocked' // 百应弹出“检测到您长时间未操作”等全屏保护遮罩，挡住商品列表与按钮，已切回百应原页并暂停
  | 'mediaPlayFailed' // 语音播素材：播放失败、输出设备找不到、本机素材服务没起来
  | 'backupFailed' // 云端备份：连续传不上去，或者备份位置公开可读（不暂停，直播不受影响）
  | 'voiceJudgeDown' // 判断讲解口令、判断播素材的模型连着没答上来或经常太慢：照原来的规则走（不暂停；好了自动清掉）
  | 'screenDown' // 直播大屏崩溃后正在重开，或自动连了几次都没连上（不暂停，讲解和回复不受影响；读到数据后自动清掉）
  | 'takeoverHotkeyDown' // 接管快捷键一个都没注册上（注册上后自动清掉）
  | 'other'

export interface Alert {
  id: string
  code: AlertCode
  message: string
  feature?: FeatureId
  /**
   * 同一种告警（code + feature）里分得更细的“哪一件事”。code、feature、key 都相同才算同一件事，新的文字换掉旧的；
   * 几件事可能同时存在、或者由不同模块提的，要用不同的 key，免得互相顶掉、互相清掉。只有一处会提的可以不写。
   */
  key?: string
  at: number
}

export type EngineMode = 'running' | 'paused'
/** pageSummoned：运营把收在后台的百应页面调出来查看（调出期间软件不操作，收回后手动恢复） */
export type TakeoverSource = 'hotkey' | 'button' | 'voice' | 'offline' | 'crashRecovery' | 'startup' | 'pageSummoned'

/** 未来 5 分钟内的脚本动作 */
export interface UpcomingItem {
  id: string
  ruleId: string
  dueAt: number
  summary: string
  skipped: boolean
}

/** 引擎对外的全部状态。控制台和提词屏都只读这一份。 */
/** 操作台上的一行商品（来自页面） */
export interface CartRow {
  cartIndex: number
  pageRowId?: string
  productId?: string
  title: string
  price?: number
  /** 页面上这一行是不是“讲解中” */
  explaining: boolean
}

/**
 * 操作台上“商品列表读到哪了”（页面适配层的 cartSweep 报上来的）。
 * 真实百应的商品列表一屏只画几行，要软件滚一遍才读得全。
 */
export interface CartReadStatus {
  /** 商品列表里有几个 */
  known: number
  /** 页面上一共几个（滚到底数过的确数，或者页面估的）；不知道就没有 */
  total?: number
  /** total 是滚到底数出来的（不是估的） */
  totalConfirmed: boolean
  /** 还缺几个序号 */
  missing: number
  /** 齐了：是整份列表，或者 1 到 total 都有 */
  complete: boolean
  /** 列表里最旧的那一行是什么时候读到的 */
  updatedAt?: number
  /** 上一次读全（滚到底、一个不缺）是什么时候 */
  lastCompleteAt?: number
  /** reading = 正在滚着读；waiting = 运营要求读了，在等执行器干完；idle = 没在读 */
  state: 'reading' | 'waiting' | 'idle'
  /** 正在读的（或者在等的）是运营手动要求的 */
  manual: boolean
  /** 没在读的时候：为什么（给运营看的一句话 + 代码） */
  reason?: { code: string; message: string }
}

export interface EngineState {
  mode: EngineMode
  pausedBy?: TakeoverSource
  pausedAt?: number
  /** 开播时间；没开播为 undefined */
  liveStartedAt?: number
  /**
   * 开播时间是怎么来的：
   * - page：页面上读到了已开播时长，倒推出来的；
   * - seen：页面上没有时长，从软件第一次看到“直播中”那一刻起算（软件开得晚就会偏晚，控制台要提醒运营校正）；
   * - manual：运营在控制台手动校正过（“已经播了 N 分钟”）。
   * 同一场直播里 seen → manual、manual → manual 只是校正，不是新的一场：时间轴不能重放已经过去的规则。
   */
  liveStartSource?: 'page' | 'seen' | 'manual'
  /** 各功能当前档位；被自检关掉的功能为 'off' */
  levels: Record<'F1' | 'F2' | 'F3', AutomationLevel | 'off'>
  /**
   * 连续没成功，本场被软件自己停掉或退回“先确认”的几项；控制台据此显示真实的方式，而不是配置里选的。
   * directExplain 听到口令直接讲解、replyAuto 自动发送回复：退回先确认；reply 回复评论：停用，接管后恢复才重新打开。
   * 都没有时为 undefined。
   */
  degraded?: { directExplain?: true; replyAuto?: true; reply?: true }
  /** unverifiedSince：讲解中的那一行滚出了屏幕，这是上一次读到的值，从这个时间起没法核对。有值时不要据此拦“正在讲解中，不重复点” */
  currentExplain?: { cartIndex: number; productId?: string; /** 页面的行标识，只用来查产品资料，不用来点击 */ pageRowId?: string; title?: string; unverifiedSince?: number }
  /**
   * 持续讲解（2026-12-12 定）：某个商品讲解成功后（口令确认，或运营手动点了讲解），引擎每隔 intervalSec
   * 自动点一次这一行的“弹出讲解卡”，不再逐次确认。没有在持续讲解为 undefined。
   * 停下来的条件：换品（改为持续新商品）、运营手动取消讲解、一键接管、下播、商品不在列表里、连续 2 次回读对不上、运营点“停止”。
   * 运营点“恢复”后自动接上页面上正在讲解的商品；当时核对不到就先等着，见 keepWaiting。
   */
  keepExplain?: {
    cartIndex: number
    pageTarget?: PageRowTarget
    productId?: string
    title?: string
    /** 从什么时候开始持续讲解 */
    since: number
    /** 已经续弹了几次 */
    count: number
    lastPopAt?: number
    /** 下一次续弹的时间；控制台用来显示倒计时 */
    nextPopAt?: number
  }
  /**
   * 点了“恢复”，但当时核对不到页面上谁在讲解：先等着，核对到了就自动接上持续讲解。没在等为 undefined。
   * unread：还没读到谁在讲解（列表没读到，或者只读到一部分）；rowAway：知道上次在讲几号（cartIndex），但那一行这会儿读不到。
   */
  keepWaiting?: { reason: 'unread' | 'rowAway'; cartIndex?: number }
  onlineCount?: number
  /**
   * 页面上读到的商品列表（后台操作页第 1 步：控制台据此显示“操作台”，运营在上面点讲解）。
   * 只有读到的那些行；页面是虚拟列表时可能不全。没读到过为 undefined。
   */
  cart?: CartRow[]
  /** cart 只读到了一部分（一屏只画几行，还没滚着读全）：没读到的行里可能有正在讲解的。读全了、不知道时没有 */
  cartPartial?: true
  /** cart 是什么时候读到的；控制台用来显示“几秒前更新”，太旧就标出来 */
  cartUpdatedAt?: number
  upcoming: UpcomingItem[]
  /** 等确认、倒数中的动作 */
  pending: ActionRecord[]
  /** 最近 20 条 */
  recent: ActionRecord[]
  alerts: Alert[]
  mic: { ok: boolean; level: number; speaking: boolean }
}

/** 操作日志：时间、触发原因、动作、结果。保存 90 天。 */
export interface LogEntry {
  id: string
  at: number
  feature: FeatureId
  kind: ActionKind | 'takeover' | 'resume' | 'alert' | 'selfCheck' | 'skipUpcoming' | 'mediaCue' | 'prompterMessage' | 'productCard' | 'appStart'
  reason?: TriggerReason
  summary: string
  status?: ActionStatus
  detail?: string
  /** 同一个动作的几条日志是同一个 actionId */
  actionId?: string
  productId?: string
  cartIndex?: number
  toPrice?: number
  fromPrice?: number
  /**
   * 只有 mediaCue 有：这条记的是“模型判断要不要播素材”，不是一次播放（真播了另有一条）。
   * play 要播；skip 不播；rule 模型没答上来、按规则播；cancelled 等模型时被接管、停止，没播
   */
  mediaJudge?: 'play' | 'skip' | 'rule' | 'cancelled'
}

/** 直播脚本（时间轴）的一条规则 = 触发条件 + 动作 */
export type TimelineTrigger =
  | { type: 'atMinute'; minute: number }
  | { type: 'everyMinutes'; minutes: number; startMinute?: number }
  | { type: 'onlineAbove'; count: number }
  | { type: 'onProduct'; productId: string }

export interface TimelineRule {
  id: string
  name: string
  enabled: boolean
  trigger: TimelineTrigger
  action: Pick<ActionRequest, 'kind' | 'productId' | 'targetName' | 'toPrice' | 'toStock'> & {
    /** flashStart 的持续分钟数 */
    durationMinutes?: number
    /** prompterNotice 的文字 */
    notice?: string
  }
}

/** 号码口令模板：动作词 + N 号链接。第一版只认这个，不按商品名识别。 */
export interface VoiceCommandTemplate {
  /** 讲解、弹一下、切一下、上、置顶、一起看、带大家看一下…… */
  explainVerbs: string[]
  /** “停一下”：效果等同一键接管 */
  stopWords: string[]
  /**
   * 不要求动作词（2026-12-12 用户定）：主播说到“N 号链接”就算，比如“我现在给大家介绍一下 3 号链接”。
   * 明确是否定、已经讲完、卖完这类不算。只说“3 号”不带“链接”的，仍然要有动作词。
   * 不写按 true；填 false 回到只认“动作词 + N 号链接”。
   */
  looseExplain?: boolean
}

export interface VoiceCommand {
  type: 'explain' | 'stop'
  text: string
  verb: string
  cartIndex?: number
  /** 0–1 */
  confidence: number
}

/** 一场直播的全部配置（F0） */
export interface SessionConfig {
  products: Product[]
  voice: VoiceCommandTemplate
  timeline: TimelineRule[]
  levels: EngineState['levels']
  /** 持续讲解。不填等于 { enabled: false, intervalSec: 60 }；intervalSec 不得低于 10 */
  keepExplain?: { enabled: boolean; intervalSec: number }
  /**
   * 听到口令直接讲解（2026-12-13 定，CLAUDE.md 第 13 条）。不填等于 { enabled: false }。
   * 打开后：语音口令触发的讲解（reason.type 是 voice），商品表里能确定是哪一个商品时，不出确认卡片、不倒数，直接点“讲解”。
   * 只管语音触发的 explain；时间轴、评论触发的讲解不受影响；和 levels.F2 是否为 auto 无关（F2 的 auto 仍然被锁）。
   * 拿不准（商品表里没有这个序号、识别置信度低、待确认）时照旧出卡片等确认。
   */
  voiceDirectExplain?: { enabled: boolean }
  /**
   * 号码口令用模型复核（2026-12-14 定，CLAUDE.md 第 25 条）。不填等于 { enabled: false }。
   * 打开后：主播的一句话里提到了“N 号链接”时，把这句话和前面几句的文字交给模型，判断是不是真要讲这个品
   * （感谢下单、向观众确认、复述提问这类不算）。模型只能在规则找到的号码里选，只管“讲不讲”，不触发别的动作。
   * 模型用回复评论的那一套接口设置；超时、出错、没填接口时按规则的结果走。没开播不调用。
   */
  voiceIntentModel?: {
    /** 讲解口令：提到“N 号链接”时问模型是不是真要讲 */
    enabled: boolean
    /**
     * 播素材（2026-12-16 定，CLAUDE.md 第 28 条）：主播的话命中触发词时，问模型是不是真要播这条素材。
     * 不写等于 false，和 enabled 各管各的。模型只能决定命中的这一条播还是不播；超时、出错、没填接口按原来的规则播。
     */
    media?: boolean
  }
  /**
   * 回复评论（2026-12-12 定）。不填等于 { enabled: false, level: 'confirm', minIntervalSec: 30, maxPerSession: 60 }。
   * 评论助手匹配到标准答案时提出 replyComment 请求。
   * - level 'confirm'：运营点确认才发（上线版只有这一档）。
   * - level 'auto'：倒数 3 秒后自动发，可取消。2026-12-13 起放开（CLAUDE.md 第 14 条）：运营在开播配置里选了就认，
   *   不再看 allowAuto。默认仍是 'confirm'。
   * 间隔不得低于 10 秒。
   */
  commentReply?: {
    enabled: boolean
    level: 'confirm' | 'auto'
    minIntervalSec: number
    maxPerSession: number
    /** 回复时在标准答案前面加上“@昵称 ”，让观众知道是回给谁的（2026-12-12 用户要求）。没读到昵称的评论不提回复。默认关 */
    mentionAuthor?: boolean
    /**
     * 回复内容从哪来（2026-12-12 用户定的架构）：
     * 'answers'（默认）= 关键词匹配标准答案库，发原文；
     * 'model' = 每条观众评论读到后交给快速模型，模型依据知识库决定回不回、回什么。
     */
    source?: 'answers' | 'model'
  }
  /** 评论助手（F4）：标准答案库和归类规则。结构见 src/main/comments/types.ts 的 StandardAnswer / CommentRules */
  comments?: {
    /** 默认优先使用配对后台发布的知识库。没有缓存时仍用本机内容 */
    knowledgeSource?: 'admin' | 'local'
    answers: Array<{ id: string; answer: string; category?: 'size' | 'shipping' | 'price' | 'discount' | 'afterSale' | 'other'; keywords?: string[]; cartIndex?: number; enabled?: boolean }>
    rules?: Record<string, unknown>
    /** 知识库：给回复模型看的资料（店铺政策、尺码、发货、售后、话术要求等），运营自己写。标准答案库和本场商品表也会一起给模型 */
    knowledge?: { text: string }
  }
  /** 提词屏“近 5 分钟商品榜”显示与高亮设置（RD-0068 / RD-0082）。不填等于默认开启 Top 5 + 信号高亮 + 自动后台大屏 */
  prompterProductRank?: PrompterProductRankConfig
  /** 提词屏当主播副屏：OBS 画面、下单提示、商品资料。不填等于 DEFAULT_PROMPTER_SCREEN */
  prompterScreen?: PrompterScreenConfig
  /**
   * 接管中（运行中）是否允许软件覆盖运营在百应页面上的手动操作，且讲解状态变化不退出接管（RD-0081）。
   * 默认 true：只有运营主动点「一键接管 / 暂停」、按快捷键或喊停止口令才退出接管；
   * 设为 false 时恢复旧版“人工优先 10 秒”退让行为。
   */
  overrideManualWhileRunning?: boolean
  limits: {
    /** 两次页面点击的最小间隔，毫秒，不得低于 1000 */
    minClickIntervalMs: number
    /** 同一商品重复触发讲解的最小间隔，秒 */
    explainDedupeSec: number
    /** 同一福袋或券两次发放的最小间隔，分钟 */
    grantMinIntervalMin: number
    /** 单场发放次数上限 */
    grantMaxPerSession: number
    /** 运营手动点过后，同类动作多少秒内不自动执行 */
    manualPrioritySec: number
    /** 确认请求多少秒没人处理就作废 */
    confirmExpireSec: number
    /** 改价幅度超过这个比例必须人工确认 */
    priceChangeConfirmRatio: number
    /**
     * 自动档执行前倒数几秒（0–3，默认 3；0 = 不倒数，直接执行）。只管讲解和回复评论；
     * 改价、福袋和券固定倒数 3 秒（安全护栏第 3 条）。
     */
    autoCountdownSec: number
  }
}

export const DEFAULT_LIMITS: SessionConfig['limits'] = {
  minClickIntervalMs: 1000,
  explainDedupeSec: 60,
  grantMinIntervalMin: 5,
  grantMaxPerSession: 10,
  manualPrioritySec: 10,
  confirmExpireSec: 10,
  priceChangeConfirmRatio: 0.5,
  autoCountdownSec: 3
}

export const DEFAULT_VOICE: VoiceCommandTemplate = {
  explainVerbs: ['讲解', '弹一下', '切一下', '上', '置顶', '一起看', '带大家看一下', '来看'],
  stopWords: ['停一下']
}

/**
 * 回复模型的接口设置（2026-12-12 用户定：自己填 API 地址和 API Key）。
 * 密钥只写不读：保存后界面只知道“填没填”，拿不回原文；密钥用系统的加密存储保存在本机，不进配置文件、不进日志。
 */
/** 模型用在哪：reply 起草评论回复；intent 判断主播的真实意思（讲几号链接、是不是真要播素材） */
export type ModelPurpose = 'reply' | 'intent'

export interface ModelApiStatus {
  /** OpenAI 兼容接口的地址，可以填到 /v1，也可以填完整的 /chat/completions */
  url: string
  /** 回复评论用的模型名，照服务商的写法填 */
  model: string
  /** 判断主播意思用的模型名；没填 = 和回复评论用同一个 */
  intentModel?: string
  /** DeepSeek 官方接口，未指定时关闭 */
  thinking?: boolean
  /** 密钥用“语音服务密钥”（阿里云百炼）那一份，不另外填。只有接口地址是百炼的才允许 */
  useAsrKey?: boolean
  /** 现在能不能选 useAsrKey：语音服务密钥填了，并且接口地址是百炼的 */
  canUseAsrKey?: boolean
  /** 现在有没有能用的密钥（自己填的，或者借用语音服务的） */
  hasKey: boolean
  /** 这台电脑能不能加密保存密钥；不能的话不保存密钥，并在界面上说明 */
  canStoreKey: boolean
  /** 现在生效的设置从哪来：界面里填的 / 环境变量（开发用）/ 没配 */
  source: 'saved' | 'env' | 'none'
}

export interface ModelApiInput {
  url: string
  model: string
  /** 不传 = 不改；空字符串 = 和回复评论用同一个 */
  intentModel?: string
  /** DeepSeek 官方接口，未指定时关闭 */
  thinking?: boolean
  /** 不传 = 不改 */
  useAsrKey?: boolean
  /** 不传 = 不改已保存的密钥；空字符串 = 清除 */
  key?: string
}

/** 向接口要来的可用模型名（GET {地址}/models） */
export interface ModelListResult {
  ok: boolean
  models: string[]
  /** 没读到的原因，给运营看 */
  message?: string
}

/** 模型用在哪：回复评论、判断讲解口令、判断播素材。后两样用的是同一个模型（ModelPurpose 的 intent） */
export type ModelUse = 'reply' | 'explain' | 'media'

/** 某一样用途的模型最近答得怎么样。只在内存里，重开软件、换了模型或密钥就从头记 */
export interface ModelUseHealth {
  model: string
  /** 接口的域名，不带路径 */
  host: string
  /** 从什么时候开始记的（第一次用它） */
  since: number
  ok: number
  failed: number
  /** 答上来的平均用时（毫秒） */
  avgMs?: number
  lastOk?: { at: number; ms: number }
  /** 最近一次没答上来：什么时候、为什么、该怎么办 */
  lastFail?: { at: number; why: string; fix: string }
  /** 到现在连着几次没答上来 */
  failStreak: number
  /** 最近 10 次里有一半以上没按时答完，连着的一阵只算 2 次（之后要好到 2 次以内才算好） */
  oftenSlow: boolean
}
export type ModelHealth = Partial<Record<ModelUse, ModelUseHealth>>

export interface ModelApiTestResult {
  ok: boolean
  /** 给运营看的一句话：通了，或者哪里不对（地址不通 / 密钥不对 / 模型名不存在 / 超时） */
  message: string
  ms?: number
}

export const DEFAULT_ASR_MODEL = 'paraformer-realtime-v2'
export const ASR_MODELS: readonly string[] = [DEFAULT_ASR_MODEL, 'fun-asr-realtime']

/**
 * 这台电脑上的软件设置。语音识别模型保存后生效，密钥和页面开关重开软件后生效。
 * 密钥只写不读：界面只知道“填没填”。
 */
export interface AppSettingsStatus {
  /** 保存的开关：允许软件在百应页面上操作（点击、输入、发送）。默认 false */
  allowPageActions: boolean
  /** 这次启动实际生效的：true = 软件现在会在页面上操作；false = 只读，点确认也不会有动作 */
  pageActionsActive: boolean
  /** 有没有保存语音服务密钥（阿里云百炼，语音识别和文字合成共用） */
  hasAsrKey: boolean
  /** 现在的密钥从哪来：界面里填的 / 环境变量（开发用）/ 没有 */
  asrKeySource: 'saved' | 'env' | 'none'
  /** 实时语音识别选用的模型，含环境变量或内置默认值 */
  asrModel?: string
  /** 这台电脑能不能加密保存密钥 */
  canStoreKey: boolean
  /** 保存的设置和这次启动生效的不一样：要重开软件 */
  needsRestart: boolean
  /** 保存的开关（试验，默认 false）：百应页面放进独立窗口，可以收到后台。重开后生效 */
  pageWindow?: boolean
  /** 这次启动百应页面是不是在独立窗口里 */
  pageWindowActive?: boolean
  /** 一键接管的快捷键现在哪些管用；旧版主程序没有这一项，界面不能说哪个键能用 */
  takeoverHotkey?: TakeoverHotkeyState
}

/** 键名都是给人看的写法，例如“F12”“Ctrl + F12” */
export interface TakeoverHotkeyState {
  /** 切到别的软件也管用的键；空 = 一个都没注册上 */
  active: string[]
  /** 想注册但没注册上的 */
  failed: string[]
}

export interface AppSettingsInput {
  allowPageActions?: boolean
  asrModel?: string
  /** 不传 = 不改；空字符串 = 清除 */
  asrKey?: string
  pageWindow?: boolean
}

/** 在线升级现在到哪一步了 */
export type UpdatePhase = 'disabled' | 'idle' | 'checking' | 'downloading' | 'ready' | 'prompting' | 'postponed' | 'installing'

/** 版本号和在线升级的状态（给“这台电脑”一页显示）。不含升级地址 */
export interface UpdateInfo {
  /** 现在装的版本号，例如 0.1.63 */
  currentVersion: string
  /** phase 是 disabled 时：为什么不能在线升级（开发版 / 这个安装包没带升级地址） */
  disabledReason?: string
  phase: UpdatePhase
  /** 发现的新版本号（downloading / ready / prompting / postponed / installing 时有） */
  newVersion?: string
  /** 上次查完的时间（毫秒时间戳）；还没查过就没有 */
  lastCheckedAt?: number
  /** 上次检查的结论是“已经是最新版本” */
  upToDate?: boolean
  /** 上次检查或下载失败的原因（中文，一句话）；下一次成功后清掉 */
  lastError?: string
  /** 现在正在直播。不再挡住检查和安装（2026-12-13 定），只用来在界面上加警告 */
  liveNow?: boolean
  /** 已废弃：2026-12-13 起直播中也能检查和安装，恒为 false。界面改用 liveNow */
  blockedByLive: boolean
}

/** 后台工作页与同场浏览副本的脱敏运行状态（严禁包含 URL 参数、账号/店铺/场次原值） */
export type BackgroundWorkPhase = 'ready' | 'visible' | 'checking' | 'paused' | 'loading' | 'focused' | 'idle'

/** 浏览副本握手与核验阶段的固定脱敏枚举（严禁包含任何 URL、query 或身份原值） */
export type BrowseProbeStage =
  | 'waitingReady'
  | 'rulesPending'
  | 'loginPage'
  | 'pageOther'
  | 'notLiveYet'
  | 'browsingFlagMissing'
  | 'urlMismatch'
  | 'mainFrameLoading'
  | 'homeLoading'
  | 'syncMismatch'
  | 'ok'

export interface BackgroundWorkState {
  phase: BackgroundWorkPhase
  /** 当前是否可一键打开“后台运行”浏览副本（与 webTabs 顶部“后台运行”入口一致） */
  canEnterBrowse: boolean
  /** 是否已存在直播浏览副本（切回原页时可一键“返回浏览页”，暂停时可一键关闭返回原页） */
  hasBrowseCopy: boolean
  /** 脱敏原因码（供日志与诊断，绝不含账号/店铺/场次或 URL 参数） */
  reason?: string
  /** 浏览副本握手核验阶段（仅固定枚举，供诊断与 UI 精确提示） */
  probeStage?: BrowseProbeStage
  /** 缺失的身份字段枚举（仅字段名，不含原值） */
  missingFields?: ('account' | 'shop' | 'room')[]
}

/** 百应页面的承载方式和现在的位置（后台操作页，第 0 步） */
export interface PageWindowState {
  /** 百应页面在独立窗口里（false = 和以前一样嵌在主窗口左边，不能收到后台） */
  separate: boolean
  /** 页面现在显示在屏幕上；false = 收在后台（透明、不拦鼠标），软件照常读和点 */
  summoned: boolean
  /** 百应原页藏在面板或别的标签后面，运营现在看不到它 */
  hidden?: boolean
  /** 页面还在不在刷新（帧心跳）：stalled = 停了，软件滚不动列表；unknown = 还没量到 */
  rendering?: 'ok' | 'stalled' | 'unknown'
  /** 主窗内嵌百应页的后台运行与同场核验状态（旧版本或未接入时为 undefined） */
  background?: BackgroundWorkState
}

/** 客户端一键导出百应脱敏结构探针的返回结果（严格只读、不含账号/店铺/场次/商品名/评论） */
export interface PageProbeExportResult {
  ok: boolean
  /** 本机保存的脱敏 JSON 路径（仅成功时） */
  file?: string
  /** 已配对 Mac 后台并要求上传时的加密直传状态 */
  uploaded?: 'sent' | 'skipped' | 'offline' | 'failed'
  /** 简明中文结果提示 */
  message: string
  /** 探针摘要（仅脱敏计数） */
  summary?: {
    page: string
    live: boolean
    cartCount: number
    buttonGroups: number
    repeats: number
    missingCount: number
  }
}
