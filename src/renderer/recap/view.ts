/** 复盘窗口的文字（纯函数）：窗口里显示的和“复制文字版”用的是同一份 */
import type { CountItem, LatencyStat, RecapReport, RecapSession, RecapSuspect, VoiceOutcome } from '@shared/recap'
import { analysis } from './analysis'

/** 需求文档里定的目标 */
export const TARGET_LATENCY_MS = 3000
export const TARGET_INTERVENTIONS = 5

const pad = (n: number): string => String(n).padStart(2, '0')

export function clock(at: number): string {
  const d = new Date(at)
  return `${pad(d.getHours())}:${pad(d.getMinutes())}`
}

export function clockSec(at: number): string {
  return `${clock(at)}:${pad(new Date(at).getSeconds())}`
}

/** 3 小时 05 分 / 12 分 / 不到 1 分 */
export function spanText(ms: number): string {
  const min = Math.floor(ms / 60_000)
  if (min < 1) return '不到 1 分'
  return min < 60 ? `${min} 分` : `${Math.floor(min / 60)} 小时 ${pad(min % 60)} 分`
}

/** 开播时长 1:02:03 */
export function elapsedText(ms: number): string {
  const s = Math.floor(ms / 1000)
  return `${Math.floor(s / 3600)}:${pad(Math.floor((s % 3600) / 60))}:${pad(s % 60)}`
}

export const secText = (ms: number): string => `${(ms / 1000).toFixed(1)} 秒`

export function sessionLabel(s: RecapSession): string {
  const d = new Date(s.startedAt)
  const end = s.state === 'live' ? '现在（正在播）' : `${clock(s.endedAt)}${s.state === 'cut' ? '（没记到下播）' : ''}`
  const n = /^话术-\d{8}-\d{4}-(\d+)$/.exec(s.id)?.[1]
  return `${d.getMonth() + 1} 月 ${d.getDate()} 日 ${clock(s.startedAt)} – ${end}${n ? ' · 记录 ' + n : ''}`
}

export function reportTime({ session, saved }: RecapReport): string {
  const time = (at: number) => {
    const d = new Date(at)
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${clockSec(at)}`
  }
  const start = saved ? { page: '页面开播时间', manual: '运营校正时间', seen: '首次检测到开播，时长可能偏短' }[saved.source] : '历史话术记录，精确到秒'
  return `${time(session.startedAt)} – ${time(session.endedAt)} · 本机时间 · ${start}`
}

const OUTCOMES: [VoiceOutcome, string][] = [
  ['succeeded', '讲过去了'],
  ['hinted', '只提示'],
  ['expired', '没人点，作废'],
  ['cancelled', '运营取消'],
  ['takenBack', '倒数时改口，收回'],
  ['yielded', '运营先点了，让路'],
  ['takenOver', '接管时取消'],
  ['blocked', '被拦下'],
  ['failed', '点了没成功'],
  ['unfinished', '没有结果']
]

export interface Stat {
  label: string
  value: string
  note?: string
  tone?: 'ok' | 'warn'
}

const counts = (items: readonly CountItem[]): string => items.map((i) => `${i.label} ${i.count} 次`).join('；')

/** 最上面几个大数字 */
export function headline(r: RecapReport): Stat[] {
  const { voice, operator, suspects } = r
  const saved = r.saved
  const count = (n: number | null, unit: string) => n === null ? '暂无数据' : `${n} ${unit}`
  const stats: Stat[] = saved ? [
    { label: '可见观众评论', value: count(saved.comments, '条'), note: '不含软件自己的回复' },
    { label: '软件已回复', value: count(saved.replies, '条') },
    { label: '成功讲解', value: count(saved.explains, '次'), note: '仅计软件切换成功，不含续弹' },
    { label: '讲解商品', value: count(saved.products, '个'), note: '按购物车序号去重' }
  ] : []
  if (r.logsMissing) return stats
  const latency: Stat = voice.latencyDirect
    ? {
        label: '听到口令到讲过去',
        value: secText(voice.latencyDirect.p50),
        note: `从说出号码算起，${voice.latencyDirect.count} 次的中位数；目标 3 秒内`,
        tone: voice.latencyDirect.p50 <= TARGET_LATENCY_MS ? 'ok' : 'warn'
      }
    : voice.latencyConfirmed
      ? { label: '听到口令到讲过去', value: secText(voice.latencyConfirmed.p50), note: `从说出号码算起，${voice.latencyConfirmed.count} 次的中位数；包含等人点确认的时间` }
      : { label: '听到口令到讲过去', value: '—', note: '这一场没有口令讲成' }
  return [
    ...stats,
    latency,
    {
      label: '人工干预',
      value: `${operator.interventions} 次`,
      note: `目标少于 ${TARGET_INTERVENTIONS} 次`,
      tone: operator.interventions < TARGET_INTERVENTIONS ? 'ok' : 'warn'
    },
    { label: '疑似漏触发', value: `${suspects.missed.length} 次`, ...(suspects.missed.length ? { tone: 'warn' as const } : {}) },
    { label: '疑似误触发', value: `${suspects.wrong.length} 次`, ...(suspects.wrong.length ? { tone: 'warn' as const } : {}) }
  ]
}

const latencyLine = (l: LatencyStat): string => `${l.count} 次，一半在 ${secText(l.p50)} 内，九成在 ${secText(l.p90)} 内，最慢 ${secText(l.max)}`

/** 下面的明细：一组一组的“名称：内容”，没有内容的行不出现 */
export function sections(r: RecapReport): { title: string; rows: [string, string][] }[] {
  if (r.logsMissing) return []
  const { voice, operator, keepExplain, replies, media } = r
  const rows = (...list: [string, string | false | undefined][]): [string, string][] => list.filter((x): x is [string, string] => !!x[1])
  const outcomes = OUTCOMES.flatMap(([key, label]) => (voice.outcomes[key] ? [`${label} ${voice.outcomes[key]}`] : [])).join('，')
  return [
    {
      title: '口令',
      rows: rows(
        ['听成讲解口令', voice.total > 0 ? `${voice.total} 次：${outcomes}` : '0 次'],
        ['自己执行的用时', voice.latencyDirect && latencyLine(voice.latencyDirect)],
        ['等人确认的用时', voice.latencyConfirmed && latencyLine(voice.latencyConfirmed)],
        ['被拦下的原因', counts(voice.blockedReasons)],
        ['提到号码但判断不是要讲', voice.ignoredMentions > 0 && `${voice.ignoredMentions} 次`],
        ['模型复核', voice.judge && `${voice.judge.total} 次：否决规则 ${voice.judge.vetoed}，放行规则挡掉的 ${voice.judge.rescued}，没答上来按规则走 ${voice.judge.failed}`]
      )
    },
    {
      title: '运营',
      rows: rows(
        ['人工干预', `${operator.interventions} 次：确认 ${operator.confirms}，取消 ${operator.cancels}，接管 ${operator.takeovers.reduce((n, t) => n + t.count, 0)}${operator.takeovers.length ? `（${counts(operator.takeovers)}）` : ''}`],
        ['自己点讲解', `页面上 ${operator.manualOnPage} 次（取消讲解可能也算在内），操作台 ${operator.manualOnPanel} 次`],
        ['自己回复评论', r.manualReplies && `发出 ${r.manualReplies.sent} 条${r.manualReplies.failed ? `，没发成 ${r.manualReplies.failed} 条` : ''}`],
        ['软件自己暂停', counts(operator.autoPauses)]
      )
    },
    {
      title: '软件做的其他事',
      rows: rows(
        ['持续讲解', `自动续弹 ${keepExplain.succeeded} 次${keepExplain.failed ? `，没弹成 ${keepExplain.failed} 次` : ''}`],
        ['回复评论', replies.proposed > 0 && `提出 ${replies.proposed} 条，发出 ${replies.sent}，没人点作废 ${replies.expired}，取消 ${replies.cancelled}，被拦下 ${replies.blocked}，没发成 ${replies.failed}`],
        ['播放素材', media.played + media.blocked + media.failed > 0 && `播了 ${media.played} 次，没播 ${media.blocked} 次，失败 ${media.failed} 次`],
        ['讲过的商品', r.products.map((p) => `${p.cartIndex} 号 ${p.count} 次`).join('，')]
      )
    }
  ]
}

export function subtitle(r: RecapReport): string {
  const duration = r.saved ? '' : `播了 ${spanText(r.durationMs)}`
  const pause = r.logsMissing
    ? r.saved?.explains != null ? '本场操作明细缺失，以下为下播时保存的汇总' : '本场暂无操作日志，无法查看操作明细'
    : `${spanText(r.pausedMs)}软件没在自动工作（已暂停，或还没打开）`
  return [duration, pause, r.sentences > 0 ? `话术 ${r.sentences} 句` : '暂无话术记录'].filter(Boolean).join('；')
}

export function suspectLine(s: RecapSuspect): string {
  return `${clockSec(s.at)}（开播 ${elapsedText(s.elapsedMs)}）${s.cartIndex !== undefined ? `${s.cartIndex} 号 ` : ''}“${s.text}”——${s.why}`
}

/** 复制到微信、飞书里用的文字版 */
export function plainText(r: RecapReport): string {
  const out = r.session.state === 'ended' ? [`下播报表 ${reportTime(r)}`] : [`直播复盘 ${sessionLabel(r.session)}`]
  for (const part of analysis(r)) {
    out.push('', `【${part.title}】`, ...part.notes, ...part.metrics.map(([k, v]) => k + '：' + v))
    if (part.rows.length) out.push(part.columns.join('\t'), ...part.rows.map((row) => row.join('\t')))
    out.push(...part.detail)
  }
  if (r.session.state === 'ended') out.push('', '【中控台运行复盘】')
  if (r.saved) out.push(r.saved.summary)
  out.push(subtitle(r), '')
  for (const s of headline(r)) out.push(`${s.label}：${s.value}${s.note ? `（${s.note}）` : ''}`)
  const list = (title: string, lines: string[]): void => {
    if (lines.length > 0) out.push('', `【${title}】`, ...lines)
  }
  list('疑似漏触发', r.suspects.missed.map(suspectLine))
  list('疑似误触发', r.suspects.wrong.map(suspectLine))
  for (const s of sections(r)) list(s.title, s.rows.map(([k, v]) => `${k}：${v}`))
  list('点了没成功', r.failures.map((f) => `${clockSec(f.at)} ${f.summary}${f.detail ? `：${f.detail}` : ''}`))
  list('告警', r.alerts.map((a) => `${clockSec(a.firstAt)} ${a.message}${a.count > 1 ? `（共 ${a.count} 次）` : ''}`))
  return out.join('\n')
}
