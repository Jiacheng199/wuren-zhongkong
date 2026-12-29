/**
 * 下播复盘的数据约定：下播保存本场汇总，明细按操作日志和话术记录现算。
 * 报表和文字版不带观众昵称、账号、店铺 ID。手选文件的主体仅供预览时核对。
 */

/** 评论有独立的分场文件，即使没有话术记录也能回看。 */
export interface CommentHistory {
  files: string[]
  selected: string | null
  rows: { time: string; minute: number; text: string }[]
}

/** 一场直播（来自一份话术记录：开播就会建这个文件） */
export interface RecapSession {
  /** 首份话术记录的文件名（不含扩展名），读某一场时传回来 */
  id: string
  startedAt: number
  /** 下播时间；还在播、或者没看到下播时是最后一条记录的时间 */
  endedAt: number
  /** live = 正在播；ended = 记到了下播；cut = 没记到下播（软件中途关了），按最后一条记录算 */
  state: 'live' | 'ended' | 'cut'
}

/** 一句口令最后怎么样了 */
export type VoiceOutcome =
  | 'succeeded' // 讲解切过去了，页面回读确认
  | 'hinted' // 只提示，没有要软件点
  | 'expired' // 出了卡片，没人点，作废
  | 'cancelled' // 运营点了取消
  | 'takenBack' // 还在倒数，主播改口、撤回了，软件自己收回来
  | 'takenOver' // 接管时一起取消
  | 'yielded' // 运营自己先点了，让路
  | 'blocked' // 被护栏拦下
  | 'failed' // 点了没成功，或回读对不上
  | 'unfinished' // 日志里没有结果（软件中途关了）

export interface LatencyStat {
  count: number
  /** 毫秒 */
  p50: number
  p90: number
  max: number
}

/** 疑似漏触发、疑似误触发的一条：要运营自己看一眼 */
export interface RecapSuspect {
  at: number
  /** 开播后多少毫秒 */
  elapsedMs: number
  cartIndex?: number
  /** 主播说的那句话 */
  text: string
  why: string
}

export interface CountItem {
  label: string
  count: number
}

/** 仅保留已确认的开讲。没有停止证据时不估算结束时间。 */
export interface TalkHistory {
  starts: { cartIndex: number; from: number; to?: number }[]
  interrupted: boolean
}

interface SessionData {
  sessionId: string
  from: number
  to: number
  status: 'ok' | 'unavailable' | 'missing'
  source: string
  note: string
}

interface ProductActivity {
  cartIndex: number
  clicks?: number | null
  orders?: number | null
  salesYuan?: number | null
}

export interface BusinessData extends SessionData {
  gmvYuan?: number | null
  orders?: number | null
  averageOrderYuan?: number | null
  viewers?: number | null
  peakOnline?: number | null
  averageStaySec?: number | null
  exposures?: number | null
  clickRate?: number | null
  conversionRate?: number | null
  products?: (ProductActivity & { units?: number | null })[]
  /** 同一链接、同一毫秒只提供一条去重后的增量。 */
  events?: (ProductActivity & { at: number })[]
}

export interface SpendData extends SessionData {
  spendYuan?: number | null
  roi?: number | null
}

export type ImportKind = 'business' | 'spend'
export interface ReportPreview {
  token: string
  kind: ImportKind
  replacing: boolean
  identity: string
  range: string
  source: string
  note: string
  figures: string
}

export interface ImportApi {
  chooseReport(id: string, kind: ImportKind): Promise<ReportPreview | { error: string } | null>
  finishImport(id: string, token: string, confirm: boolean): Promise<{ error?: string }>
}

/** 下播自动保存的本机报表，只留汇总，不含评论、话术或操作原文。 */
export interface SessionReport {
  talks?: TalkHistory
  session: RecapSession
  source: 'page' | 'seen' | 'manual'
  commentFile: string | null
  comments: number | null
  replies: number | null
  explains: number | null
  products: number | null
  summary: string
}

export interface RecapReport {
  importError?: string
  business?: BusinessData
  spend?: SpendData
  saved?: SessionReport
  logsMissing?: boolean
  session: RecapSession
  durationMs: number
  /** 软件没在自动工作的时间：已暂停，或者软件还没打开 */
  pausedMs: number
  /** 话术记录里一共多少句 */
  sentences: number
  voice: {
    /** 听成讲解口令、交给引擎的次数 */
    total: number
    outcomes: Partial<Record<VoiceOutcome, number>>
    /** 被拦下的原因 */
    blockedReasons: CountItem[]
    /** 不用人点的那些：从主播说出号码到页面确认（0.1.147 及以前的日志没记说出来的时间，从交给引擎算） */
    latencyDirect?: LatencyStat
    /** 出卡片等人点的那些：包含等人点的时间 */
    latencyConfirmed?: LatencyStat
    /** 提到了“N 号链接”、软件判断不是要讲的次数 */
    ignoredMentions: number
    /** 模型复核：一共问了几次、模型和规则不一致的次数、没答上来按规则走的次数 */
    judge?: { total: number; vetoed: number; rescued: number; failed: number }
  }
  suspects: { missed: RecapSuspect[]; wrong: RecapSuspect[] }
  operator: {
    /** 确认 + 取消 + 接管（需求文档里“人工干预次数”的口径） */
    interventions: number
    confirms: number
    cancels: number
    takeovers: CountItem[]
    /** 断网、崩溃这类软件自己的暂停，不算人工干预 */
    autoPauses: CountItem[]
    manualOnPage: number
    manualOnPanel: number
  }
  keepExplain: { succeeded: number; failed: number }
  /** 各商品讲解成功的次数（只有经软件点的；运营在页面上点的日志里没有序号） */
  products: { cartIndex: number; count: number }[]
  /** 软件提出的回复。运营手动回复的不算，单独在 manualReplies */
  replies: { proposed: number; sent: number; expired: number; cancelled: number; blocked: number; failed: number }
  /** 运营在控制台手动回复的；没有就不写 */
  manualReplies?: { sent: number; failed: number }
  media: { played: number; blocked: number; failed: number }
  /** 点了没成功的动作 */
  failures: { at: number; elapsedMs: number; summary: string; detail?: string }[]
  alerts: { message: string; count: number; firstAt: number; elapsedMs: number }[]
}
