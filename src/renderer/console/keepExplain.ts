/**
 * 持续讲解（CLAUDE.md 第 8 条）在控制台上的显示：状态条文案、下一次续弹的倒计时、最近操作里续弹记录的折叠。
 * 纯函数，不碰 React、不碰 window。
 */
import type { ActionRecord, EngineState } from '@shared/types'
import { formatClock, remainingSec } from './format'

export type KeepExplain = NonNullable<EngineState['keepExplain']>

const pad2 = (n: number): string => String(n).padStart(2, '0')

/** 倒计时：秒数向上取整，显示 mm:ss；超过 1 小时显示 h:mm:ss */
export function formatCountdown(sec: number): string {
  const s = Math.max(0, Math.floor(sec))
  const h = Math.floor(s / 3600)
  const m = Math.floor((s % 3600) / 60)
  return h > 0 ? `${h}:${pad2(m)}:${pad2(s % 60)}` : `${pad2(m)}:${pad2(s % 60)}`
}

export interface KeepExplainView {
  /** “正在持续讲解 3 号 小白鞋” */
  title: string
  /** “已再弹 4 次” */
  count: string
  /** “下一次 00:42 后” / “马上再弹” / 没有下一次的时间时为 undefined */
  next?: string
  /** 整行文字，给无障碍和测试用 */
  line: string
}

export function keepExplainView(ke: KeepExplain | undefined, now: number): KeepExplainView | null {
  if (!ke) return null
  const title = `正在持续讲解 ${ke.cartIndex} 号${ke.title ? ` ${ke.title}` : ''}`
  const count = `已再弹 ${ke.count} 次`
  let next: string | undefined
  if (ke.nextPopAt !== undefined) {
    const sec = remainingSec(ke.nextPopAt, now)
    next = sec > 0 ? `下一次 ${formatCountdown(sec)} 后` : '马上再弹'
  }
  return { title, count, next, line: [title, count, next].filter(Boolean).join(' · ') }
}

/** 最近操作里的一行：普通记录，或者同一商品连续的续弹记录折叠成的一组 */
export type RecentRow =
  | { type: 'single'; record: ActionRecord }
  | {
      type: 'popGroup'
      cartIndex: number
      /** 组里的记录，新的在前；records[0] 是最近一次 */
      records: ActionRecord[]
      /** “再弹讲解卡 3 号 ×5，最近一次 14:03:09” */
      text: string
    }

/** 能折叠的续弹记录：只折叠成功的；失败、被拦下、取消的单独一行，要让运营看得见 */
function isFoldablePop(r: ActionRecord): boolean {
  return r.kind === 'explainPop' && r.status === 'succeeded' && r.cartIndex !== undefined
}

/**
 * 把同一商品相邻的成功续弹记录折叠成一行。recent 是新的在前；只合并相邻的，
 * 中间隔了别的记录（包括一次失败的续弹）就分成两组，保持时间顺序不乱。只有 1 条的不折叠。
 */
export function foldRecent(records: ActionRecord[]): RecentRow[] {
  const rows: RecentRow[] = []
  let group: ActionRecord[] = []
  const flush = (): void => {
    if (group.length === 1) rows.push({ type: 'single', record: group[0]! })
    else if (group.length > 1) {
      const latest = group[0]!
      rows.push({ type: 'popGroup', cartIndex: latest.cartIndex!, records: group, text: `再弹讲解卡 ${latest.cartIndex} 号 ×${group.length}，最近一次 ${formatClock(latest.statusAt)}` })
    }
    group = []
  }
  for (const r of records) {
    if (isFoldablePop(r) && (group.length === 0 || group[0]!.cartIndex === r.cartIndex)) {
      group.push(r)
      continue
    }
    flush()
    if (isFoldablePop(r)) group.push(r)
    else rows.push({ type: 'single', record: r })
  }
  flush()
  return rows
}

export interface KeepResumeEntry {
  cartIndex: number
  /** “现在讲解 3 号 小白鞋，没在持续讲解” */
  text: string
  label: string
  /** 不能点时写原因 */
  disabledReason?: string
}

/**
 * “接上持续讲解”入口：页面上有商品在讲解、但没在续弹时显示（比如暂停又恢复以后，持续讲解不会自己接上）。
 * 开播配置里明确关了持续讲解时不显示；配置取不到时照样显示（点了由引擎决定）。
 */
export function keepResumeEntry(opts: {
  keepExplain: EngineState['keepExplain']
  explainingIndex: number | undefined
  explainingTitle?: string
  keepEnabled: boolean | undefined
  paused: boolean
  readOnly: boolean
}): KeepResumeEntry | null {
  if (opts.keepExplain || opts.explainingIndex === undefined || opts.keepEnabled === false) return null
  const text = `现在讲解 ${opts.explainingIndex} 号${opts.explainingTitle ? ` ${opts.explainingTitle}` : ''}，没在持续讲解`
  const disabledReason = opts.paused ? '已暂停，先点“恢复”' : opts.readOnly ? '只读模式，不能在页面上操作' : undefined
  return { cartIndex: opts.explainingIndex, text, label: '接上持续讲解', disabledReason }
}
