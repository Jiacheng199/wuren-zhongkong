/** 自检界面的文字和排序（纯函数，单元测试覆盖） */
import type { CheckItem, CheckStatus, SelfCheckReport } from '../../../main/selfcheck/types'

export const STATUS_LABEL: Record<CheckStatus, string> = { pass: '通过', fail: '不通过', warn: '注意', info: '提醒', skip: '没检查' }
export const STATUS_ICON: Record<CheckStatus, string> = { pass: '✓', fail: '✕', warn: '!', info: 'i', skip: '–' }

export type Tone = 'ok' | 'danger' | 'warn'

/** 结果最上面的一句话 */
export function headline(report: SelfCheckReport): { tone: Tone; text: string } {
  const { fail, warn, skip } = report.counts
  if (fail) return { tone: 'danger', text: `有 ${fail} 项不通过，开播前请先处理` }
  if (warn || skip) return { tone: 'warn', text: `可以开播，有 ${warn + skip} 项要注意` }
  return { tone: 'ok', text: '全部通过，可以开播' }
}

const FEATURE_NAMES = { F1: '秒杀改价', F2: '讲解', F3: '福袋和券' } as const

/** “已关闭：讲解（找不到购物车列表）” ；没关就是 undefined */
export function disabledText(report: SelfCheckReport): string | undefined {
  const parts = (Object.keys(report.disabled) as (keyof typeof FEATURE_NAMES)[]).map((f) => `${FEATURE_NAMES[f]}（${report.disabled[f]}）`)
  return parts.length ? `自检已关闭：${parts.join('、')}。其余功能照常` : undefined
}

/** 有问题的项默认展开，通过的收起 */
export function expandedByDefault(item: CheckItem): boolean {
  return item.status !== 'pass'
}

export function formatTime(at: number): string {
  const d = new Date(at)
  const pad = (n: number): string => String(n).padStart(2, '0')
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`
}
