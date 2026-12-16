/** 反馈的文字：自动带上的几块内容，以及存本机、传阿里云、发飞书用的全文。都是纯函数 */
import type { ActionKind, ActionStatus, Alert, AutomationLevel, EngineState, LogEntry, SessionConfig, TakeoverSource } from '@shared/types'
import type { FeedbackKind, FeedbackSection } from '@shared/feedback'
import { createRedactor, redactSpeech } from './redact'

/** 日志取发生时间前 30 分钟到后 10 分钟，最多 300 条（留最后的） */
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

/** 同一条告警反复出现的合成一行 */
function alertText(now: readonly Alert[], logs: readonly LogEntry[], clean: (t: string) => string): string {
  const past = new Map<string, { at: number; count: number }>()
  for (const e of logs) {
    if (e.kind !== 'alert') continue
    const message = oneLine(clean(e.summary))
    const found = past.get(message)
    past.set(message, { at: e.at, count: (found?.count ?? 0) + 1 })
  }
  return [
    ...now.map((a) => `${clock(a.at)} 还在：${oneLine(clean(a.message))}`),
    ...[...past].map(([message, { at, count }]) => `${clock(at)} ${message}${count > 1 ? `（这段时间共 ${count} 次，这是最后一次）` : ''}`)
  ].join('\n')
}

export function buildSections(i: ReportInput): FeedbackSection[] {
  const redact = createRedactor(i.logs, i.secrets)
  const center = i.happenedAt ?? i.now
  const from = center - LOG_BEFORE_MS
  const to = center + LOG_AFTER_MS
  const inRange = i.logs.filter((e) => e.at >= from && e.at <= to)
  const span = `${clock(from)} 到 ${clock(Math.min(to, i.now))}`

  const actions = inRange.filter((e) => e.kind !== 'alert')
  const lines = actions.slice(-MAX_LOG).map((e) => {
    const { summary, detail } = redact.entry(e)
    const why = e.reason?.type === 'voice' ? '口令触发' : e.reason?.type === 'timeline' ? '脚本触发' : e.reason?.type === 'keepExplain' ? '持续讲解' : ''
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
    { id: 'log', title: '操作日志', note: `${span}${actions.length > MAX_LOG ? `，太多了，只带最后 ${MAX_LOG} 条` : ''}`, text: lines.join('\n'), defaultOn: true },
    { id: 'errors', title: '软件报错', note: '这次打开软件以后的程序报错，给开发看的', text: errors.join('\n'), defaultOn: true },
    { id: 'speech', title: '口令原话', note: '触发口令的那几句话。主播念到的观众昵称可能在里面，默认不带', text: [...speech.values()].join('\n'), defaultOn: false }
  ]
}

export interface ReportHead {
  id: string
  kind: FeedbackKind
  createdAt: number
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

export type Attached = Pick<FeedbackSection, 'id' | 'title' | 'text'>

/** 全文：存本机、传阿里云、复制、导出都是这一份 */
export function fullText(h: ReportHead, attached: readonly Attached[]): string {
  return [titleOf(h.kind), headText(h), ...attached.map((s) => `== ${s.title} ==\n${s.text || '（没有）'}`)].join('\n\n') + '\n'
}
