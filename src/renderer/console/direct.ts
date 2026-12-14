/**
 * “不经确认、软件自己执行”的两件事在控制台上的显示（CLAUDE.md 第 13、14 条）：
 * - 听到口令直接讲解（voiceDirectExplain）：不出确认卡片，直接点“讲解”；
 * - 回复评论自动发送（commentReply.level 'auto'）：倒数 3 秒后自动发，可取消。
 * 运营要一直看得出这两样开着，也要看得到刚才软件自己做了什么。纯函数，不碰 React、不碰 window。
 */
import type { ActionRecord, SessionConfig } from '@shared/types'

export type ModeConfig = Pick<SessionConfig, 'voiceDirectExplain' | 'commentReply' | 'keepExplain'>

export interface ModeBadge {
  key: 'directExplain' | 'autoReply'
  text: string
  /** 鼠标停上去的说明 */
  title: string
}

/** 状态区常驻的标记：直接讲解开着、评论自动发送开着 */
export function modeBadges(config: ModeConfig | null | undefined): ModeBadge[] {
  if (!config) return []
  const badges: ModeBadge[] = []
  if (config.voiceDirectExplain?.enabled) {
    badges.push({ key: 'directExplain', text: '直接讲解：开', title: '主播说到“N 号链接”、能确定是哪个商品时，软件直接点讲解，不出确认卡片。在开播配置里关' })
  }
  if (config.commentReply?.enabled && config.commentReply.level === 'auto') {
    badges.push({ key: 'autoReply', text: '评论：自动发送', title: '建议回复倒数 3 秒后自动发到评论区，倒数期间可以取消。在开播配置里改回“确认后发送”' })
  }
  return badges
}

/** 语音触发、档位为 auto 的讲解：没经过确认，软件直接执行的 */
export function isDirectExplain(record: Pick<ActionRecord, 'kind' | 'level' | 'reason'>): boolean {
  return record.kind === 'explain' && record.level === 'auto' && record.reason.type === 'voice'
}

/**
 * 待处理卡片显示成哪种：
 * - confirm：等确认，有“确认 / 取消”；
 * - countdown：倒数中，只有醒目的“取消”；
 * - executing：正在执行（直接讲解点下去还没回读完），只显示状态，不给确认按钮。
 */
export type CardMode = 'confirm' | 'countdown' | 'executing'

export function cardMode(record: Pick<ActionRecord, 'status'>): CardMode {
  if (record.status === 'countdown') return 'countdown'
  if (record.status === 'executing') return 'executing'
  return 'confirm'
}

/** 最近操作里直接讲解的一行：标“直接执行”，写明哪句口令；成功或没对上由结果标签和 detail 显示 */
export function directExplainLines(record: ActionRecord): { text: string; sub: string } {
  const said = record.reason.type === 'voice' ? `口令“${record.reason.text}”` : ''
  return { text: record.summary, sub: `直接执行 · ${said}` }
}

/** 直接讲解的结果写成一句话：成功 / 没对上（带原因） */
export function directExplainResult(record: Pick<ActionRecord, 'status' | 'detail'>): string | undefined {
  switch (record.status) {
    case 'succeeded':
      return '已讲解，回读对上了'
    case 'failed':
      return `没对上${record.detail ? `：${record.detail}` : ''}`
    case 'blocked':
      return `没执行${record.detail ? `：${record.detail}` : ''}`
    case 'executing':
      return '正在点讲解…'
    default:
      return undefined
  }
}
