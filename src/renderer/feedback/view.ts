/** 反馈窗口的文字和小算法，纯函数 */
import type { FeedbackChannel, FeedbackRecord, FeedbackSettingsStatus } from '@shared/feedback'
import type { PageProbeExportResult } from '@shared/types'

export type Tone = 'ok' | 'warn' | 'error' | 'muted'

export const CHANNEL_NAME: Record<FeedbackChannel, string> = { feishu: '飞书群', oss: '阿里云' }
const CHANNELS: FeedbackChannel[] = ['feishu', 'oss']

/** 提交按钮旁边：会送到哪里 */
export function destinationText(s: FeedbackSettingsStatus): { tone: Tone; text: string } {
  if (s.hasWebhook && s.ossReady) return { tone: 'muted', text: '提交后送到飞书群，截图和全文也会传到阿里云' }
  if (s.hasWebhook) return { tone: 'muted', text: '提交后送到飞书群。没配阿里云，完整副本保存在本机' }
  if (s.ossReady) return { tone: 'muted', text: '提交后传到阿里云。没配飞书群，不会有人收到提醒' }
  return { tone: 'warn', text: '还没配置送到哪里，提交后只存在这台电脑上' }
}

/** 一条反馈现在到了哪一步 */
export function statusText(r: FeedbackRecord): { tone: Tone; title: string; lines: string[]; canRetry: boolean } {
  const of = (status: string): FeedbackChannel[] => CHANNELS.filter((c) => r.delivery[c].status === status)
  const names = (list: FeedbackChannel[]): string => list.map((c) => CHANNEL_NAME[c]).join('、')
  const sent = of('sent')
  const waiting = of('waiting')
  const failed = of('failed')
  const left = [...waiting, ...failed]
  const lines = left.flatMap((c) => {
    const { message, status } = r.delivery[c]
    return message ? [`${CHANNEL_NAME[c]}：${message}${status === 'waiting' ? '。过会儿自动再试' : '。改好以后点“重新发送”'}`] : []
  })
  if (r.sending) return { tone: 'muted', title: '已存在这台电脑上，正在发送…', lines: [], canRetry: false }
  if (r.groupImages && r.delivery.feishu.status === 'sent') {
    const { sent, status, message } = r.groupImages
    if (status !== 'sent') {
      if (message) lines.push(message + (status === 'waiting' ? '。过会儿自动再试' : ''))
      return { tone: 'warn', title: `文字已送到飞书群，截图已送达 ${sent}/${r.imageCount} 张`, lines, canRetry: true }
    }
    lines.push(`截图已送到飞书群，共 ${sent} 张`)
  }
  if (left.length === 0 && sent.length > 0) return { tone: 'ok', title: `已送到${names(sent)}`, lines, canRetry: false }
  if (sent.length > 0) return { tone: 'warn', title: `已送到${names(sent)}，${names(left)}还没送到`, lines, canRetry: true }
  if (left.length > 0) return { tone: failed.length > 0 ? 'error' : 'warn', title: waiting.length > 0 ? '还没送到，存在这台电脑上等着重试' : '没送到，只存在这台电脑上', lines, canRetry: true }
  return { tone: 'warn', title: '只存在这台电脑上（提交时还没配置送到哪里）', lines: [], canRetry: true }
}

const pad = (n: number): string => String(n).padStart(2, '0')

export function timeText(at: number): string {
  const d = new Date(at)
  return `${d.getMonth() + 1} 月 ${d.getDate()} 日 ${pad(d.getHours())}:${pad(d.getMinutes())}`
}

/** datetime-local 输入框用的本地时间 */
export function toInputTime(at: number): string {
  const d = new Date(at)
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`
}

/** 大概什么时候：刚刚、半小时前、一小时前、自己填 */
export type When = 'now' | '30' | '60' | 'custom'
export function happenedAtOf(when: When, custom: string, now: number): number | undefined {
  if (when === 'now') return undefined
  if (when !== 'custom') return now - Number(when) * 60_000
  const at = new Date(custom).getTime()
  return Number.isFinite(at) ? at : undefined
}

export function errorText(e: unknown): string {
  return (e instanceof Error ? e.message : String(e)).replace(/^Error invoking remote method '[^']*':\s*/, '').replace(/^Error:\s*/, '')
}

/** 百应页面结构探针导出的结果文案 */
export function formatProbeExportStatus(result: PageProbeExportResult): { tone: 'ok' | 'warn'; title: string; detail: string } {
  if (!result.ok) {
    return {
      tone: 'warn',
      title: '导出失败',
      detail: result.message || '未能导出百应结构探针'
    }
  }
  const uploadedText =
    result.uploaded === 'sent'
      ? '已同步加密发送到 Mac 管理后台'
      : result.uploaded === 'offline'
        ? '已存本机，Mac 后台未连接'
        : result.uploaded === 'failed'
          ? '已存本机，直传 Mac 后台失败'
          : '已保存到本机'
  const tone: 'ok' | 'warn' = result.uploaded === 'offline' || result.uploaded === 'failed' ? 'warn' : 'ok'
  const detail = result.summary
    ? `页面：${result.summary.page} · ${result.summary.live ? '直播中' : '未开播'} · 商品 ${result.summary.cartCount} 个 · 按钮组 ${result.summary.buttonGroups} 个 · 缺失 ${result.summary.missingCount} 项`
    : result.message || '已导出脱敏结构探针'
  return { tone, title: uploadedText, detail }
}
