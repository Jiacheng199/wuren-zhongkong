/**
 * 语音播素材（CLAUDE.md 第 10 条）在控制台上的显示：快捷播放条要不要收起、操作日志里的播放记录。
 * 纯函数（除了 hasMediaApi 看接口在不在），不碰 React。
 *
 * 播放记录只写进操作日志（LogStore，kind 'mediaCue'），不进引擎的 recent，
 * 所以控制台另外取 recentLogs 里的 mediaCue，按时间和动作记录合在一起显示。
 */
import type { ActionRecord, LogEntry } from '@shared/types'
import type { MediaCueSettings, MediaStatus } from '../../main/media/types'
import { actionStatusLabel, type Tone } from './format'

export function hasMediaApi(): boolean {
  return typeof window !== 'undefined' && 'wzkMedia' in window && !!window.wzkMedia
}

export type MediaBarMode = 'hidden' | 'compact' | 'full'

/**
 * 快捷播放条怎么显示：
 * - 还没拿到素材设置（或没有 window.wzkMedia）：不显示；
 * - 正在播放：完整显示，“停止播放”必须够得着；
 * - 有启用了语音触发的素材，或运营点了“展开”：完整显示；
 * - 一条素材都没有：不显示，不占地方；
 * - 有素材但都没启用：收成一行。
 */
export function mediaBarMode(settings: Pick<MediaCueSettings, 'cues'> | null, status: Pick<MediaStatus, 'playing'> | null, expanded: boolean): MediaBarMode {
  if (!settings) return 'hidden'
  if (status?.playing) return 'full'
  if (settings.cues.length === 0) return 'hidden'
  if (settings.cues.some((c) => c.enabled)) return 'full'
  if (expanded) return 'full'
  return 'compact'
}

/** 收起时那一行的文字 */
export function mediaCompactText(settings: Pick<MediaCueSettings, 'cues'>): string {
  return `${settings.cues.length} 条素材，都没启用语音触发`
}

export function isMediaLog(entry: Pick<LogEntry, 'kind'>): boolean {
  return entry.kind === 'mediaCue'
}

/** 续弹的逐次日志会挤满最近 100 条。轮询时保留已读到的播放记录，仍按最新在前去重。 */
export function recentMediaLogs(logs: LogEntry[], previous: LogEntry[] = []): LogEntry[] {
  const seen = new Set<string>()
  return [...logs, ...previous].filter(e => {
    if (!isMediaLog(e) || e.mediaJudge === 'play' || seen.has(e.id)) return false
    seen.add(e.id)
    return true
  })
}

/** 最近操作里一条播放记录的两行文字。summary 已经写了素材名、怎么触发的、结果 */
export function mediaLogLines(entry: LogEntry): { text: string; sub: string } {
  const how = entry.reason?.type === 'voice' ? `语音“${entry.reason.text}”` : '运营手动'
  return { text: entry.summary, sub: `${entry.mediaJudge ? '要不要播素材' : '语音播素材'} · ${how}` }
}

/** 右边的结果标签。模型判断的那几条不是播放，不写“成功”“被拦下” */
export function mediaLogLabel(entry: Pick<LogEntry, 'status' | 'mediaJudge'>): { text: string; tone: Tone } {
  if (entry.mediaJudge === 'rule') return { text: '按规则播', tone: 'info' }
  if (entry.mediaJudge) return { text: '没播', tone: 'muted' }
  return entry.status ? actionStatusLabel(entry.status) : { text: '已记录', tone: 'muted' }
}

/** 自动续弹已在引擎里分流，人工再弹和其他操作逐条保留。 */
export type MergedRow = { type: 'single'; record: ActionRecord } | { type: 'media'; entry: LogEntry }

function rowTime(row: MergedRow): number {
  if (row.type === 'media') return row.entry.at
  return row.record.statusAt
}

/**
 * 把动作记录行和播放记录按时间合在一起，新的在前，最多 limit 行。
 * 模型判断“要播”的不显示：紧接着就有一条播放记录，会重复。
 * 同一时间的，动作记录排前面（顺序稳定）。播放记录只取 mediaCue，同一 id 只出现一次。
 */
export function mergeMediaRows(records: ActionRecord[], logs: LogEntry[], limit = 25): MergedRow[] {
  const all: MergedRow[] = records.map(record => ({ type: 'single', record }))
  for (const entry of recentMediaLogs(logs)) all.push({ type: 'media', entry })
  return all
    .map((row, i) => ({ row, i, t: rowTime(row) }))
    .sort((a, b) => b.t - a.t || a.i - b.i)
    .slice(0, limit)
    .map((x) => x.row)
}
