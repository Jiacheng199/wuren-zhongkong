/** 反馈的文字：自动带上的几块内容，以及存本机、传阿里云、发飞书用的全文。都是纯函数 */
import type { ActionKind, ActionStatus, Alert, AutomationLevel, EngineState, LogEntry, SessionConfig, TakeoverSource } from '@shared/types'
import type { FeedbackKind, FeedbackLogKind, FeedbackSection } from '@shared/feedback'
import { createRedactor, redactSpeech } from './redact'

/** 日志取发生时间前 30 分钟到后 10 分钟，最多 300 条，优先保留关键操作。 */
export const LOG_BEFORE_MS = 30 * 60_000
export const LOG_AFTER_MS = 10 * 60_000
const MAX_LOG = 300
const MAX_DETAIL = 400

const KIND: Record<LogEntry['kind'], string> = {
  explain: '讲解',
  explainPop: '续弹讲解卡',
  flashStart: '改秒杀价',
  flashEnd: '恢复原价',
  grantLuckyBag: '发福袋',
  grantCoupon: '发券',
  prompterNotice: '提词提醒',
  replyComment: '回复评论',
  takeover: '接管',
  resume: '恢复',
  alert: '告警',
  selfCheck: '自检',
  skipUpcoming: '跳过脚本',
  mediaCue: '素材',
  prompterMessage: '给主播发消息',
  productCard: '弹商品信息',
  appStart: '软件打开'
} satisfies Record<ActionKind, string> & Record<string, string>

const STATUS: Record<ActionStatus, string> = {
  hinted: '已提示',
  pendingConfirm: '等确认',
  countdown: '倒数中',
  executing: '执行中',
  succeeded: '成功',
  failed: '失败',
  cancelled: '已取消',
  expired: '过期',
  blocked: '被拦下'
}

const PAUSED_BY: Record<TakeoverSource, string> = {
  hotkey: '快捷键',
  button: '控制台按钮',
  voice: '口令“停一下”',
  offline: '断网',
  crashRecovery: '崩溃后重启',
  startup: '刚启动',
  pageSummoned: '查看百应页面'
}

const LEVEL: Record<AutomationLevel | 'off', string> = { hint: '提示', confirm: '确认', auto: '自动', off: '已关闭' }

const pad = (n: number): string => String(n).padStart(2, '0')
export const clock = (at: number): string => {
  const d = new Date(at)
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`
}
export const dateTime = (at: number): string => {
  const d = new Date(at)
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${clock(at)}`
}
const clip = (text: string, max: number): string => (text.length > max ? `${text.slice(0, max)}…` : text)
const oneLine = (text: string): string => text.trim().replace(/\s*\n\s*/g, ' / ')

export interface AppError {
  at: number
  /** 主进程、哪个窗口 */
  where: string
  message: string
}

export interface ReportInput {
  now: number
  happenedAt?: number
  version: string
  /** 例如 Windows 11 专业版 10.0.26100（x64） */
  system: string
  device: string
  readOnly: boolean
  state: EngineState
  config: SessionConfig
  /** 各模块的状态，一行一条，已经是给人看的话 */
  extra: string[]
  /** 往前多取一天，过滤时用来认出评论和口令原话；带上的只有时间段里的 */
  logs: readonly LogEntry[]
  errors: readonly AppError[]
  secrets: readonly string[]
}

const onOff = (on: boolean | undefined): string => (on ? '开' : '关')

function basicText(i: ReportInput): string {
  const { state: s, config: c } = i
  const reply = c.commentReply
  return [
    `软件版本：${i.version}`,
    `系统：${i.system}`,
    `电脑：${i.device}`,
    `页面操作：${i.readOnly ? '只读（软件不在百应页面上点击）' : '可操作'}`,
    `直播：${s.liveStartedAt === undefined ? '没开播' : `直播中，开播 ${Math.max(0, Math.floor((i.now - s.liveStartedAt) / 60_000))} 分钟`}`,
    `运行：${s.mode === 'running' ? '运行中' : `已暂停${s.pausedBy ? `（${PAUSED_BY[s.pausedBy]}）` : ''}`}`,
    `怎么执行：讲解 ${LEVEL[s.levels.F2]}，改价 ${LEVEL[s.levels.F1]}，福袋和券 ${LEVEL[s.levels.F3]}，回复评论 ${reply?.enabled ? LEVEL[reply.level] : '关'}`,
    `开关：听到口令直接讲解 ${onOff(c.voiceDirectExplain?.enabled)}，讲解口令用模型判断 ${onOff(c.voiceIntentModel?.enabled)}，播素材用模型判断 ${onOff(c.voiceIntentModel?.media)}，持续讲解 ${onOff(c.keepExplain?.enabled)}`,
    `商品：商品表 ${c.products.length} 个，页面上读到 ${s.cart?.length ?? 0} 个`,
    ...i.extra
  ].join('\n')
}

/** 同一条告警反复出现的合成一行；还挂着的那条日志里也有，只留“还在”这一行 */
function alertText(now: readonly Alert[], logs: readonly LogEntry[], clean: (t: string) => string): string {
  const past = new Map<string, { at: number; count: number }>()
  for (const e of logs) {
    if (e.kind !== 'alert') continue
    const message = oneLine(clean(e.summary))
    const found = past.get(message)
    past.set(message, { at: e.at, count: (found?.count ?? 0) + 1 })
  }
  const still = now.map((a) => {
    const message = oneLine(clean(a.message))
    // 挂着的时候文字可能改过（回复后来有了结论）：日志里是同一时刻、同一种的那条
    const logged = logs.find((e) => e.kind === 'alert' && e.at === a.at && e.detail === a.code && (e.feature ?? 'F5') === (a.feature ?? 'F5'))
    const first = logged && oneLine(clean(logged.summary))
    const count = past.get(message)?.count ?? (first !== undefined ? past.get(first)?.count : undefined) ?? 1
    past.delete(message)
    if (first !== undefined) past.delete(first)
    return `${clock(a.at)} 还在：${message}${count > 1 ? `（这段时间共 ${count} 次，这是最后一次）` : ''}`
  })
  return [
    ...still,
    ...[...past].map(([message, { at, count }]) => `${clock(at)} ${message}${count > 1 ? `（这段时间共 ${count} 次，这是最后一次）` : ''}`)
  ].join('\n')
}

function logKind(e: LogEntry): FeedbackLogKind {
  if (e.kind === 'replyComment' || e.reason?.type === 'comment') return 'comment'
  if (e.status === 'failed' || e.status === 'blocked') return 'error'
  if (e.reason?.type === 'manual' || e.kind === 'takeover' || e.kind === 'resume' || e.kind === 'skipUpcoming') return 'manual'
  if (e.reason?.type === 'voice') return 'voice'
  if (e.kind === 'explain') return 'switch'
  if (e.kind === 'explainPop' && e.reason?.type === 'keepExplain' &&
      (e.status === 'executing' || e.status === 'succeeded')) return 'routine'
  return 'other'
}

export function buildSections(i: ReportInput): FeedbackSection[] {
  const redact = createRedactor(i.logs, i.secrets)
  const center = i.happenedAt ?? i.now
  const from = center - LOG_BEFORE_MS
  const to = Math.min(i.now, center + LOG_AFTER_MS)
  const inRange = i.logs.filter((e) => e.at >= from && e.at <= to)
  const span = `${dateTime(from)} 到 ${dateTime(to)}`

  const actions = inRange.filter((e) => e.kind !== 'alert')
  // 两次限长（预览条数、群消息字节数）都优先保留每类离问题时间最近的一条。
  const closest = new Map<FeedbackLogKind, LogEntry>()
  for (const e of actions) {
    const kind = logKind(e)
    if (kind === 'routine' || kind === 'other') continue
    const prev = closest.get(kind)
    if (!prev || Math.abs(e.at - center) <= Math.abs(prev.at - center)) closest.set(kind, e)
  }
  const rank = (e: LogEntry) => {
    const kind = logKind(e)
    return kind === 'routine' ? 0 : kind === 'other' ? 1 : closest.get(kind) === e ? 3 : 2
  }
  // 同级优先保留最贴近问题时间的事件，最后恢复时间顺序。原始日志不改动。
  const selected = actions.length <= MAX_LOG ? actions : actions.slice().reverse()
    .sort((a, b) => rank(b) - rank(a) || Math.abs(a.at - center) - Math.abs(b.at - center))
    .slice(0, MAX_LOG).reverse().sort((a, b) => a.at - b.at)
  const logKinds = selected.map(e => rank(e) === 3 ? 'focus' as const : logKind(e))
  const omitted = actions.length - selected.length
  const covered = selected.length ? `，记录 ${clock(selected[0]!.at)} 至 ${clock(selected.at(-1)!.at)}` : '，无操作记录'
  const logNote = `筛选 ${span}${covered}${omitted ? `，另有 ${omitted} 条未选入，完整日志保存在本机` : ''}`
  const lines = selected.map((e) => {
    const { summary, detail } = redact.entry(e)
    const why = e.reason?.type === 'voice' ? '口令触发' : e.reason?.type === 'manual' ? '手动操作' : e.reason?.type === 'timeline' ? '脚本触发' : e.reason?.type === 'keepExplain' ? '持续讲解' : ''
    return [`${clock(e.at)} ${KIND[e.kind] ?? e.kind}`, oneLine(summary), e.status ? STATUS[e.status] : '', why, clip(oneLine(detail), MAX_DETAIL)].filter(Boolean).join('｜')
  })
  const errors = i.errors.filter((e) => e.at >= from && e.at <= to).map((e) => `${clock(e.at)} ${e.where}：${clip(oneLine(redact.text(e.message)), MAX_DETAIL)}`)

  // 同一句口令会记好几条（等确认、执行中、成功），只留一条
  const speech = new Map<string, string>()
  for (const e of inRange) {
    if (e.reason?.type !== 'voice') continue
    speech.set(e.actionId ?? e.id, `${clock(e.at)} “${redactSpeech(oneLine(e.reason.text), i.secrets)}”${e.cartIndex !== undefined ? `，${e.cartIndex} 号` : ''}`)
  }

  return [
    { id: 'basic', title: '软件和运行状态', note: '版本、系统、只读或可操作、各功能怎么执行、是否在直播', text: redact.text(basicText(i)), defaultOn: true },
    { id: 'alerts', title: '告警', note: `现在还在的，和 ${span} 出现过的`, text: alertText(i.state.alerts, inRange, redact.text), defaultOn: true },
    { id: 'log', title: '操作日志', note: logNote, text: lines.join('\n'), logKinds, defaultOn: true },
    { id: 'errors', title: '软件报错', note: '这次打开软件以后的程序报错，给开发看的', text: errors.join('\n'), defaultOn: true },
    { id: 'speech', title: '口令原话', note: '触发口令的那几句话。主播念到的观众昵称可能在里面，默认不带', text: [...speech.values()].join('\n'), defaultOn: false }
  ]
}

export interface ReportHead {
  id: string
  kind: FeedbackKind
  createdAt: number
  collectedAt?: number
  happenedAt?: number
  doing?: string
  description: string
  imageCount: number
  version: string
}

export const titleOf = (kind: FeedbackKind): string => (kind === 'bug' ? '【反馈】上报 bug' : '【反馈】提需求')

/** 运营自己写的那部分 */
export function headText(h: ReportHead): string {
  return [
    h.description,
    '',
    ...(h.happenedAt !== undefined ? [`发生时间：${dateTime(h.happenedAt)} 左右`] : []),
    ...(h.doing ? [`当时在做：${h.doing}`] : []),
    `提交时间：${dateTime(h.createdAt)}`,
    `软件版本：${h.version}`,
    ...(h.imageCount > 0 ? [`截图：${h.imageCount} 张`] : []),
    `编号：${h.id}`
  ].join('\n')
}

export type Attached = Pick<FeedbackSection, 'id' | 'title' | 'text' | 'logKinds'> & { note?: string }

export const captureText = (h: ReportHead) => h.collectedAt === undefined ? '' : `采集时间：${dateTime(h.collectedAt)}`

/** 全文：存本机、传阿里云、复制、导出都是这一份 */
export function fullText(h: ReportHead, attached: readonly Attached[]): string {
  return [titleOf(h.kind), headText(h), captureText(h), ...attached.map((s) =>
    [`== ${s.title} ==`, s.id === 'log' && s.note, s.text || '（没有）'].filter(Boolean).join('\n')
  )].filter(Boolean).join('\n\n') + '\n'
}
