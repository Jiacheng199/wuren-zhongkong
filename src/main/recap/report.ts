/**
 * 下播复盘的汇总（纯函数）：操作日志 + 话术记录 → 一份 RecapReport。
 *
 * 能确定的只有日志里写了的。“漏触发”“误触发”日志里没有，只能按前后动作猜，所以叫“疑似”，列出来给运营看：
 * - 疑似漏：运营手动点了讲解，而且前 30 秒内主播提过号码、软件却没讲成（判断不是要讲、没来得及提交、倒数时收回、卡片作废、被拦下、没点成）。
 *   暂停期间手动点的不算（本来就该人点）；前面没提过号码的不算（运营自己想切）。
 * - 疑似误：卡片被运营取消；或者讲成以后 15 秒内（从讲过去算，不管号码是多久以前说的），运营又点了别的商品的讲解、或者一键接管。
 */
import type { LogEntry } from '@shared/types'
import type { CountItem, LatencyStat, RecapReport, RecapSession, RecapSuspect, VoiceOutcome } from '@shared/recap'
import type { TranscriptData } from './transcriptFile'

export const MISS_WINDOW_MS = 30_000
export const WRONG_WINDOW_MS = 15_000
/** 一次切换在页面上可能连点几下，这么近的手动点击算一次 */
const MANUAL_MERGE_MS = 5000

/** 同一个动作的几条日志合成一个 */
interface Action {
  kind: LogEntry['kind']
  reason?: LogEntry['reason']
  cartIndex?: number
  summary: string
  entries: LogEntry[]
  first: LogEntry
  last: LogEntry
}

/** 主播提到号码的一次：触发了口令，或者软件判断不是要讲 */
interface Mention {
  at: number
  text: string
  cartIndex?: number
  action?: Action
  outcome?: VoiceOutcome
  ignoredWhy?: string
  unsentWhy?: string
}

const OPERATOR_TAKEOVERS = new Set(['快捷键', '控制台按钮', '主播口令', '查看百应页面'])
const REPOP_DETAIL = /改为再弹一次讲解卡/

export function groupActions(logs: readonly LogEntry[]): Action[] {
  const byId = new Map<string, Action>()
  for (const entry of logs) {
    if (!entry.actionId) continue
    const found = byId.get(entry.actionId)
    if (found) {
      found.entries.push(entry)
      found.last = entry
    } else {
      byId.set(entry.actionId, {
        kind: entry.kind,
        ...(entry.reason ? { reason: entry.reason } : {}),
        ...(entry.cartIndex !== undefined ? { cartIndex: entry.cartIndex } : {}),
        summary: entry.summary,
        entries: [entry],
        first: entry,
        last: entry
      })
    }
  }
  return [...byId.values()]
}

/**
 * 主播说出这个号码的时间，口令的用时从这里算。以前从交给引擎那一刻算：主播一口气说一分钟不停顿时，
 * 等他说完的那几十秒就看不见了。0.1.147 及以前的日志里没有记，退回交给引擎的时间。
 */
function spokenAtOf(action: Action): number {
  const spokenAt = action.reason?.type === 'voice' ? action.reason.spokenAt : undefined
  return spokenAt !== undefined && spokenAt <= action.first.at ? spokenAt : action.first.at
}

function outcomeOf(action: Action): VoiceOutcome {
  const { status, detail = '' } = action.last
  switch (status) {
    case 'succeeded':
    case 'hinted':
    case 'expired':
    case 'failed':
      return status
    case 'cancelled':
      if (detail === '运营取消') return 'cancelled'
      if (/^(倒数时收回|主播改口)/.test(detail)) return 'takenBack'
      return /运营已在操作台/.test(detail) ? 'yielded' : 'takenOver'
    case 'blocked':
      return /^运营已(手动操作|在操作台)/.test(detail) ? 'yielded' : 'blocked'
    default:
      return 'unfinished'
  }
}

export function latencyOf(values: readonly number[]): LatencyStat | undefined {
  if (values.length === 0) return undefined
  const sorted = [...values].sort((a, b) => a - b)
  const at = (p: number): number => sorted[Math.max(0, Math.ceil(p * sorted.length) - 1)]!
  return { count: sorted.length, p50: at(0.5), p90: at(0.9), max: sorted[sorted.length - 1]! }
}

function countBy(labels: readonly string[]): CountItem[] {
  const map = new Map<string, number>()
  for (const label of labels) map.set(label, (map.get(label) ?? 0) + 1)
  return [...map].map(([label, count]) => ({ label, count })).sort((a, b) => b.count - a.count)
}

/** “一键接管（快捷键）：……” → 快捷键 */
function takeoverSource(entry: LogEntry): string | undefined {
  return /^(?:一键接管|保持暂停)（(.+?)）/.exec(entry.summary)?.[1]
}

/**
 * [from, to] 里软件处于暂停的时间段。软件一打开就是暂停，所以开播前没有任何“恢复”时按暂停算。
 * restarts：话术记录里“软件重新打开”的时间（0.1.100 之前的日志里没有启动记录，靠它补）。
 */
export function pausedRanges(logs: readonly LogEntry[], restarts: readonly number[], from: number, to: number): [number, number][] {
  const events = [
    ...logs.flatMap((e): { at: number; paused: boolean }[] => {
      if (e.kind === 'resume') return [{ at: e.at, paused: false }]
      if (e.kind === 'takeover' || e.kind === 'appStart') return [{ at: e.at, paused: true }]
      return []
    }),
    ...restarts.map((at) => ({ at, paused: true }))
  ].sort((a, b) => a.at - b.at)
  const ranges: [number, number][] = []
  let since: number | undefined = from
  let before = true
  for (const e of events) {
    if (e.at > to) break
    if (e.paused) since ??= Math.max(from, e.at)
    else {
      // 开播前最后一次是“恢复”，开播后第一条又是“恢复”：中间重开过软件（旧版本不记），重开就是暂停
      if (since === undefined && before && e.at > from) since = from
      if (since !== undefined && e.at > since) ranges.push([since, e.at])
      since = undefined
    }
    if (e.at >= from) before = false
  }
  if (since !== undefined && to > since) ranges.push([since, to])
  return ranges
}

/**
 * allLogs 要比这一场早几天开始取：开播那一刻是不是暂停着，得往前看。
 */
export function buildRecap(session: RecapSession, allLogs: readonly LogEntry[], transcript: TranscriptData): RecapReport {
  const { startedAt, endedAt } = session
  const sorted = [...allLogs].sort((a, b) => a.at - b.at)
  const logs = sorted.filter((e) => e.at >= startedAt && e.at <= endedAt + 999)
  const elapsed = (at: number): number => Math.max(0, at - startedAt)
  const paused = pausedRanges(sorted, transcript.restarts, startedAt, endedAt)
  const isPaused = (at: number): boolean => paused.some(([a, b]) => at >= a && at <= b)

  const actions = groupActions(logs)

  // ───────── 口令 ─────────
  // 确认时商品已经在讲解：引擎把“讲解”换成一次“再弹讲解卡”（另一个动作，触发原因还是那句话），只算后面这个
  const voiceActions = actions.filter((a) => a.reason?.type === 'voice' && (a.kind === 'explain' || a.kind === 'explainPop') && !REPOP_DETAIL.test(a.last.detail ?? ''))
  const outcomes: Partial<Record<VoiceOutcome, number>> = {}
  const direct: number[] = []
  const confirmed: number[] = []
  const mentions: Mention[] = []
  for (const action of voiceActions) {
    const outcome = outcomeOf(action)
    outcomes[outcome] = (outcomes[outcome] ?? 0) + 1
    if (outcome === 'succeeded' && action.kind === 'explain') {
      const waited = action.entries.some((e) => e.status === 'pendingConfirm')
      ;(waited ? confirmed : direct).push(action.last.at - spokenAtOf(action))
    }
    const reason = action.reason as { text: string }
    mentions.push({ at: spokenAtOf(action), text: reason.text, ...(action.cartIndex !== undefined ? { cartIndex: action.cartIndex } : {}), action, outcome })
  }
  for (const m of transcript.ignored) mentions.push({ at: m.at, text: m.text, ...(m.cartIndex !== undefined ? { cartIndex: m.cartIndex } : {}), ignoredWhy: m.why })
  for (const m of transcript.unsent) mentions.push({ at: m.at, text: m.text, cartIndex: m.cartIndex, unsentWhy: m.why })
  for (const m of transcript.bare) mentions.push({ at: m.at, text: m.text, ignoredWhy: '只说了“几号”，没带“链接”，也没有动作词' })
  mentions.sort((a, b) => a.at - b.at)

  // ───────── 运营 ─────────
  const manual: { at: number; cartIndex?: number }[] = []
  let manualOnPage = 0
  let manualOnPanel = 0
  for (const e of logs) if (e.kind === 'explain' && e.reason?.type === 'manual' && !e.actionId) {
    manualOnPage++
    manual.push({ at: e.at })
  }
  for (const a of actions) if (a.reason?.type === 'manual' && (a.kind === 'explain' || a.kind === 'explainPop')) {
    manualOnPanel++
    if (a.kind === 'explain') manual.push({ at: a.first.at, ...(a.cartIndex !== undefined ? { cartIndex: a.cartIndex } : {}) })
  }
  manual.sort((a, b) => a.at - b.at)

  const takeovers = logs.filter((e) => e.kind === 'takeover').flatMap((e) => {
    const source = takeoverSource(e)
    return source ? [{ at: e.at, source }] : []
  })
  const byOperator = takeovers.filter((t) => OPERATOR_TAKEOVERS.has(t.source))
  // 出过卡片、后来去执行了，就是运营点了确认
  const confirms = actions.filter((a) => {
    const i = a.entries.findIndex((e) => e.status === 'pendingConfirm')
    return i >= 0 && a.entries.slice(i + 1).some((e) => e.status === 'executing')
  }).length
  const cancels = actions.filter((a) => a.last.status === 'cancelled' && a.last.detail?.endsWith('运营取消')).length

  // ───────── 疑似漏、疑似误 ─────────
  const missed: RecapSuspect[] = []
  const wrong: RecapSuspect[] = []
  const used = new Set<Mention>()
  const suspect = (m: Mention, why: string): RecapSuspect => ({ at: m.at, elapsedMs: elapsed(m.at), ...(m.cartIndex !== undefined ? { cartIndex: m.cartIndex } : {}), text: m.text, why })
  const seconds = (ms: number): number => Math.max(1, Math.round(ms / 1000))
  const addWrong = (m: Mention, why: string): void => {
    if (used.has(m)) return
    used.add(m)
    wrong.push(suspect(m, why))
  }

  for (const m of mentions) if (m.outcome === 'cancelled') addWrong(m, '出了卡片，运营点了取消')
  for (const t of byOperator) {
    if (t.source === '查看百应页面') continue
    const m = mentions.filter((x) => x.outcome === 'succeeded' && x.action!.last.at <= t.at && t.at - x.action!.last.at <= WRONG_WINDOW_MS).at(-1)
    if (m) addWrong(m, `讲过去以后 ${seconds(t.at - m.action!.last.at)} 秒，运营一键接管（${t.source}）`)
  }
  /** 讲成了的看是什么时候讲过去的：主播一口气说很久，号码可能是一分钟前说的 */
  const settledAt = (m: Mention): number => (m.outcome === 'succeeded' ? m.action!.last.at : m.at)
  let lastManualAt = Number.NEGATIVE_INFINITY
  for (const click of manual) {
    const merged = click.at - lastManualAt < MANUAL_MERGE_MS
    lastManualAt = click.at
    if (merged || isPaused(click.at)) continue
    const m = mentions
      .filter((x) => x.at <= click.at && (click.at - x.at <= MISS_WINDOW_MS || (x.outcome === 'succeeded' && settledAt(x) <= click.at && click.at - settledAt(x) <= WRONG_WINDOW_MS)))
      .sort((a, b) => settledAt(a) - settledAt(b))
      .at(-1)
    if (!m || used.has(m)) continue
    const sameItem = click.cartIndex === undefined || m.cartIndex === undefined || click.cartIndex === m.cartIndex
    if (m.outcome === 'succeeded') {
      const after = click.at - m.action!.last.at
      if (after >= 0 && after <= WRONG_WINDOW_MS && (click.cartIndex === undefined || !sameItem)) {
        addWrong(m, click.cartIndex === undefined ? `讲过去以后 ${seconds(after)} 秒，运营又在页面上点了讲解` : `讲过去以后 ${seconds(after)} 秒，运营改讲 ${click.cartIndex} 号`)
      }
      continue
    }
    // 暂停的时候说的，本来就不会执行
    if (!sameItem || isPaused(m.at)) continue
    const why =
      m.ignoredWhy !== undefined
        ? `软件没当成要讲（${m.ignoredWhy}）`
        : m.unsentWhy !== undefined
          ? `听到了，没提交（${m.unsentWhy}）`
          : m.outcome === 'takenBack'
            ? `软件收回来了：${m.action!.last.detail ?? '原因没记'}`
            : m.outcome === 'expired'
              ? '出了卡片，没人点，作废了'
              : m.outcome === 'blocked'
                ? `被拦下：${m.action!.last.detail ?? '原因没记'}`
                : m.outcome === 'failed'
                  ? `点了没成功：${m.action!.last.detail ?? '原因没记'}`
                  : undefined
    if (!why) continue
    used.add(m)
    missed.push(suspect(m, `${why}；${seconds(click.at - m.at)} 秒后运营自己点了讲解`))
  }
  wrong.sort((a, b) => a.at - b.at)

  // ───────── 其余 ─────────
  const pops = actions.filter((a) => a.kind === 'explainPop' && a.reason?.type === 'keepExplain')
  const isManualReply = (a: Action): boolean => a.reason?.type === 'comment' && a.reason.byOperator === true
  const replies = actions.filter((a) => a.kind === 'replyComment' && !isManualReply(a))
  const manualReplies = actions.filter(isManualReply)
  const manualSent = manualReplies.filter((a) => a.last.status === 'succeeded').length
  const replyCount = (status: LogEntry['status']): number => replies.filter((a) => a.last.status === status).length
  // “模型判断要不要播”的记录不是播放：判成不播、等模型时被停掉的算没播，其余不计（真播了另有一条）
  const media = logs
    .filter((e) => e.kind === 'mediaCue' && e.mediaJudge !== 'play' && e.mediaJudge !== 'rule')
    .map((e) => (e.mediaJudge ? { ...e, status: 'blocked' as const } : e))

  const explained = new Map<number, number>()
  for (const a of actions) {
    if (a.kind !== 'explain' || a.last.status !== 'succeeded' || a.cartIndex === undefined) continue
    explained.set(a.cartIndex, (explained.get(a.cartIndex) ?? 0) + 1)
  }

  const alerts = new Map<string, { count: number; firstAt: number }>()
  for (const e of logs) {
    if (e.kind !== 'alert' || e.summary.startsWith('运营在控制台关掉了告警')) continue
    const found = alerts.get(e.summary)
    if (found) found.count++
    else alerts.set(e.summary, { count: 1, firstAt: e.at })
  }

  const latencyDirect = latencyOf(direct)
  const latencyConfirmed = latencyOf(confirmed)
  return {
    session,
    logsMissing: !logs.length,
    durationMs: Math.max(0, endedAt - startedAt),
    pausedMs: paused.reduce((sum, [a, b]) => sum + (b - a), 0),
    sentences: transcript.sentences,
    voice: {
      total: voiceActions.length,
      outcomes,
      blockedReasons: countBy(voiceActions.filter((a) => outcomeOf(a) === 'blocked').map((a) => (a.last.detail ?? '原因没记').replace(/\d+ 号/g, 'N 号'))),
      ...(latencyDirect ? { latencyDirect } : {}),
      ...(latencyConfirmed ? { latencyConfirmed } : {}),
      ignoredMentions: transcript.ignored.length,
      ...(transcript.judge.total > 0 ? { judge: transcript.judge } : {})
    },
    suspects: { missed, wrong },
    operator: {
      interventions: confirms + cancels + byOperator.length,
      confirms,
      cancels,
      takeovers: countBy(byOperator.map((t) => t.source)),
      autoPauses: countBy(takeovers.filter((t) => !OPERATOR_TAKEOVERS.has(t.source)).map((t) => t.source)),
      manualOnPage,
      manualOnPanel
    },
    keepExplain: {
      succeeded: pops.filter((a) => a.last.status === 'succeeded').length,
      failed: pops.filter((a) => a.last.status === 'failed').length
    },
    products: [...explained].map(([cartIndex, count]) => ({ cartIndex, count })).sort((a, b) => b.count - a.count || a.cartIndex - b.cartIndex),
    replies: {
      proposed: replies.length,
      sent: replyCount('succeeded'),
      expired: replyCount('expired'),
      cancelled: replyCount('cancelled'),
      blocked: replyCount('blocked'),
      failed: replyCount('failed')
    },
    ...(manualReplies.length > 0 ? { manualReplies: { sent: manualSent, failed: manualReplies.length - manualSent } } : {}),
    media: {
      played: media.filter((e) => e.status === 'succeeded' || e.status === 'cancelled').length,
      blocked: media.filter((e) => e.status === 'blocked').length,
      failed: media.filter((e) => e.status === 'failed').length
    },
    failures: actions
      .filter((a) => a.last.status === 'failed')
      .map((a) => ({ at: a.last.at, elapsedMs: elapsed(a.last.at), summary: a.summary, ...(a.last.detail ? { detail: a.last.detail } : {}) })),
    alerts: [...alerts].map(([message, v]) => ({ message, count: v.count, firstAt: v.firstAt, elapsedMs: elapsed(v.firstAt) })).sort((a, b) => a.firstAt - b.firstAt)
  }
}
