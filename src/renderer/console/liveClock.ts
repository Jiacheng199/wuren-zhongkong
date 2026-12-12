/**
 * 已开播时长和手动校正的纯函数。
 * 真实中控台页面上没有已开播时长，开播时间多数是从软件第一次看到“直播中”起算（来源 seen），
 * 软件开得晚就会偏晚，所以控制台要提醒运营，并给一个“现在已经播了多少分钟”的校正入口。
 */
import type { EngineState } from '@shared/types'

export const MAX_ELAPSED_MINUTES = 1440

const pad2 = (n: number): string => String(n).padStart(2, '0')

/** 已开播时长：不到 1 小时显示 mm:ss，超过 1 小时显示 h:mm:ss */
export function formatLiveElapsed(liveStartedAt: number, now: number): string {
  const total = Math.max(0, Math.floor((now - liveStartedAt) / 1000))
  const h = Math.floor(total / 3600)
  const m = Math.floor((total % 3600) / 60)
  const s = total % 60
  return h > 0 ? `${h}:${pad2(m)}:${pad2(s)}` : `${pad2(m)}:${pad2(s)}`
}

/** 已经播了多少整分钟（向下取整），校正输入框的默认值 */
export function elapsedMinutes(liveStartedAt: number, now: number): number {
  return Math.min(MAX_ELAPSED_MINUTES, Math.max(0, Math.floor((now - liveStartedAt) / 60_000)))
}

export interface LiveClockView {
  /** “已开播 12:34” / “未开播” */
  text: string
  live: boolean
  /** 时长旁边的说明；没有就不显示 */
  note?: string
  /** note 的样子：seen 要提醒（偏晚），manual 只是说明 */
  noteKind?: 'warn' | 'done'
  /** 是否显示“校正”按钮 */
  canCorrect: boolean
}

export function liveClockView(state: Pick<EngineState, 'liveStartedAt' | 'liveStartSource'>, now: number): LiveClockView {
  if (state.liveStartedAt === undefined) return { text: '未开播', live: false, canCorrect: false }
  const text = `已开播 ${formatLiveElapsed(state.liveStartedAt, now)}`
  switch (state.liveStartSource) {
    case 'seen':
      return { text, live: true, note: '从打开软件时起算，可能偏晚', noteKind: 'warn', canCorrect: true }
    case 'manual':
      return { text, live: true, note: '已校正', noteKind: 'done', canCorrect: true }
    default:
      // page：页面上读到了时长，准的，不打扰运营
      return { text, live: true, canCorrect: false }
  }
}

export type ParseResult = { ok: true; minutes: number } | { ok: false; error: string }

/** 校正输入：只接受 0–1440 的整数（可带前后空格） */
export function parseElapsedMinutes(raw: string): ParseResult {
  const text = raw.trim()
  if (text === '') return { ok: false, error: '请填已经播了多少分钟' }
  if (!/^\d+$/.test(text)) return { ok: false, error: '只能填整数分钟，比如 35' }
  const minutes = Number(text)
  if (minutes > MAX_ELAPSED_MINUTES) return { ok: false, error: `不能超过 ${MAX_ELAPSED_MINUTES} 分钟（24 小时）` }
  return { ok: true, minutes }
}

/** 点“确定”或回车：校验通过就调用 setMinutes 并返回 null，否则返回错误文案、不调用 */
export function submitCorrection(raw: string, setMinutes: (minutes: number) => void): string | null {
  const parsed = parseElapsedMinutes(raw)
  if (!parsed.ok) return parsed.error
  setMinutes(parsed.minutes)
  return null
}
