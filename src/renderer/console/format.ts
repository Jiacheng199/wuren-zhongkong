/**
 * 控制台用到的纯函数：时间格式化、状态文案、列表筛选。不碰 React、不碰 window，方便单元测试。
 */
import type { ActionKind, ActionRecord, ActionStatus, AlertCode, AutomationLevel, EngineState, FeatureId, TakeoverSource, TriggerReason, UpcomingItem } from '@shared/types'

/** 色调：界面上只用这几种颜色表达状态 */
export type Tone = 'ok' | 'warn' | 'danger' | 'info' | 'muted'

const pad2 = (n: number): string => String(n).padStart(2, '0')

/** 剩余秒数，向上取整，不小于 0。倒数显示“3、2、1”，到 0 才算到期 */
export function remainingSec(deadlineAt: number | undefined, now: number): number {
  if (deadlineAt === undefined) return 0
  return Math.max(0, Math.ceil((deadlineAt - now) / 1000))
}

/** 时长：65 秒 → “1 分 05 秒”；9 秒 → “9 秒”；3700 秒 → “1 小时 01 分” */
export function formatDuration(ms: number): string {
  const total = Math.max(0, Math.round(ms / 1000))
  if (total < 60) return `${total} 秒`
  const h = Math.floor(total / 3600)
  const m = Math.floor((total % 3600) / 60)
  const s = total % 60
  if (h > 0) return `${h} 小时 ${pad2(m)} 分`
  return `${m} 分 ${pad2(s)} 秒`
}

/** “即将执行”里的还有多久：到点或已过点都显示“马上” */
export function formatUntil(dueAt: number, now: number): string {
  const ms = dueAt - now
  if (ms < 1000) return '马上'
  return `${formatDuration(ms)}后`
}

/** 多久以前：刚刚 / 12 秒前 / 3 分钟前 / 2 小时前 */
export function formatAgo(at: number, now: number): string {
  const sec = Math.floor((now - at) / 1000)
  if (sec < 3) return '刚刚'
  if (sec < 60) return `${sec} 秒前`
  const min = Math.floor(sec / 60)
  if (min < 60) return `${min} 分钟前`
  return `${Math.floor(min / 60)} 小时前`
}

/** 钟点：14:03:09（本地时间） */
export function formatClock(at: number): string {
  const d = new Date(at)
  return `${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`
}

export const PAUSED_BY_LABEL: Record<TakeoverSource, string> = {
  hotkey: '快捷键 F12',
  button: '控制台按钮',
  voice: '口令“停一下”',
  offline: '断网',
  crashRecovery: '崩溃后重启',
  startup: '刚启动',
  pageSummoned: '调出百应页面'
}

export function pausedByLabel(source: TakeoverSource | undefined): string {
  return source ? PAUSED_BY_LABEL[source] : '未知原因'
}

export const FEATURE_LABEL: Record<'F1' | 'F2' | 'F3', string> = {
  F1: '改价',
  F2: '讲解',
  F3: '福袋和券'
}

export const FEATURE_NAME: Record<FeatureId, string> = {
  F0: '配置',
  F1: '改价',
  F2: '讲解',
  F3: '福袋和券',
  F4: '评论回复',
  F5: '控制台'
}

export function levelLabel(level: AutomationLevel | 'off'): { text: string; tone: Tone } {
  switch (level) {
    case 'hint':
      return { text: '提示', tone: 'info' }
    case 'confirm':
      return { text: '确认', tone: 'ok' }
    case 'auto':
      return { text: '自动', tone: 'warn' }
    case 'off':
      return { text: '已关闭', tone: 'muted' }
  }
}

export const KIND_LABEL: Record<ActionKind, string> = {
  explain: '讲解',
  explainPop: '再弹讲解卡',
  flashStart: '改秒杀价',
  flashEnd: '恢复原价',
  grantLuckyBag: '发福袋',
  grantCoupon: '发券',
  prompterNotice: '提词提醒',
  replyComment: '回复评论'
}

export function actionStatusLabel(status: ActionStatus): { text: string; tone: Tone } {
  switch (status) {
    case 'hinted':
      return { text: '已提示', tone: 'info' }
    case 'pendingConfirm':
      return { text: '等确认', tone: 'warn' }
    case 'countdown':
      return { text: '倒数中', tone: 'warn' }
    case 'executing':
      return { text: '执行中', tone: 'info' }
    case 'succeeded':
      return { text: '成功', tone: 'ok' }
    case 'failed':
      return { text: '失败', tone: 'danger' }
    case 'cancelled':
      return { text: '已取消', tone: 'muted' }
    case 'expired':
      return { text: '过期', tone: 'muted' }
    case 'blocked':
      return { text: '被拦下', tone: 'danger' }
  }
}

/** 触发原因：哪句话、哪条脚本 */
export function reasonLabel(reason: TriggerReason): string {
  switch (reason.type) {
    case 'voice':
      return `口令“${reason.text}”`
    case 'timeline':
      return `脚本：${reason.ruleName ?? reason.ruleId}`
    case 'manual':
      return '运营手动'
    case 'comment':
      return `评论“${reason.text}”（${reason.byModel ? '模型起草' : '标准答案'}）`
    case 'keepExplain':
      return `持续讲解 ${reason.cartIndex} 号，第 ${reason.round} 次再弹讲解卡`
  }
}

export const ALERT_CODE_LABEL: Record<AlertCode, string> = {
  loginExpired: '登录失效',
  elementMissing: '页面元素找不到',
  pageActionFailed: '页面操作失败',
  verifyMismatch: '页面结果对不上',
  micSilent: '麦克风无信号',
  offline: '断网',
  duplicateConsole: '中控台开了多个',
  crashRecovery: '上次异常退出',
  renderGone: '页面崩溃',
  pageStalled: '后台页面不刷新',
  flashNotRestored: '改价未恢复',
  priceOutOfRange: '价格超出上下限',
  asrError: '语音识别出错',
  mediaPlayFailed: '素材播放失败',
  backupFailed: '云端备份没传上去',
  voiceJudgeDown: 'AI 模型连不上，按规则判断',
  other: '其他'
}

export function micLabel(mic: EngineState['mic']): { text: string; tone: Tone } {
  if (!mic.ok) return { text: '麦克风无信号', tone: 'danger' }
  if (mic.speaking) return { text: '主播在说话', tone: 'ok' }
  return { text: '麦克风正常 · 安静', tone: 'muted' }
}

/** 因为调出百应页面而暂停时的说明（百应页面放在独立窗口的试验模式） */
export const PAGE_SUMMONED_PAUSE_DETAIL = '你调出了百应页面，软件已暂停。看完后点“收到后台”，再点“恢复”。'

/** 为什么暂停着，写成一句话的开头 */
export function pausedReason(source: TakeoverSource | undefined): string {
  return source === 'startup' ? '软件刚启动' : `由${pausedByLabel(source)}暂停`
}

/** 顶部大状态：已暂停优先于告警；有告警时仍写明在运行。running 是运行中那一行小字（tiles.ts 的 runningDetail） */
export function headline(state: Pick<EngineState, 'mode' | 'pausedBy' | 'alerts'>, running = '运行中'): { text: string; detail: string; tone: Tone } {
  const alertCount = state.alerts.length
  const alertTail = alertCount > 0 ? ` · ${alertCount} 条告警` : ''
  if (state.mode === 'paused') {
    if (state.pausedBy === 'pageSummoned') return { text: '已暂停', detail: `${PAGE_SUMMONED_PAUSE_DETAIL}${alertTail}`, tone: 'warn' }
    return { text: '已暂停', detail: `${pausedReason(state.pausedBy)}，不会自己做任何操作${alertTail}`, tone: 'warn' }
  }
  if (alertCount > 0) return { text: '运行中 · 有告警', detail: `先看下面的 ${alertCount} 条告警。${running}`, tone: 'danger' }
  return { text: '运行中', detail: running, tone: 'ok' }
}

/** 未来 windowMs 内的脚本动作，按时间排序；已过点超过 30 秒的不再显示 */
export function upcomingWithin(items: UpcomingItem[], now: number, windowMs = 5 * 60_000): UpcomingItem[] {
  return items.filter((u) => u.dueAt <= now + windowMs && u.dueAt >= now - 30_000).sort((a, b) => a.dueAt - b.dueAt)
}

/** 倒数进度 0–1（剩余比例），给进度条用 */
export function remainingRatio(record: Pick<ActionRecord, 'statusAt' | 'deadlineAt'>, now: number): number {
  if (record.deadlineAt === undefined) return 0
  const total = record.deadlineAt - record.statusAt
  if (total <= 0) return 0
  return Math.min(1, Math.max(0, (record.deadlineAt - now) / total))
}

/**
 * 恢复按钮要点两下：第一下进入“待二次确认”，在 windowMs 内再点一下才真正恢复。
 * armedAt 是第一下的时间；返回 'arm' 表示这次是第一下，'resume' 表示真正恢复。
 */
export function resumeClick(armedAt: number | null, now: number, windowMs = 3000): 'arm' | 'resume' {
  if (armedAt !== null && now - armedAt <= windowMs && now - armedAt >= 300) return 'resume'
  return 'arm'
}
