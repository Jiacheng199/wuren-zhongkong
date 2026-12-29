/**
 * 状态区的几格：每个开着的功能现在用什么方式工作（提示、确认、倒数自动、直接讲……），点一格打开开播配置对应的页。
 * 没开的功能不占位置；改价、福袋和券是暂缓的功能，只提示、脚本又没用到时不显示。
 * 纯函数，不碰 React、不碰 window。
 */
import type { ConfigSection } from '@shared/ipc'
import type { ActionKind, AutomationLevel, EngineState, SessionConfig } from '@shared/types'
import { DEFAULT_LIMITS } from '@shared/types'
import type { MediaCueSettings } from '../../main/media/types'
import type { Tone } from './format'

/** 状态区用到的那几项本场配置；取不到的项按引擎状态显示 */
export type ModeConfig = Partial<Pick<SessionConfig, 'levels' | 'limits' | 'timeline' | 'voiceDirectExplain' | 'keepExplain' | 'commentReply' | 'voiceIntentModel' | 'prompterProductRank'>>

export interface StatusTile {
  key: 'explain' | 'comments' | 'media' | 'price' | 'grant'
  name: string
  /** 现在的方式 */
  value: string
  tone: Tone
  /** 软件会不会不经人点就自己执行 */
  auto: boolean
  /** 右上角的小字：持续讲解开着、几条素材 */
  note?: string
  /** 鼠标停上去的说明 */
  title: string
  /** 点了打开开播配置的哪一页 */
  section: ConfigSection
}

export interface TileInput {
  levels: EngineState['levels']
  /** 连续没成功，本场被软件停掉或退回先确认的 */
  degraded?: EngineState['degraded']
  keepExplain?: EngineState['keepExplain']
  keepWaiting?: EngineState['keepWaiting']
  config: ModeConfig | null | undefined
  media: Pick<MediaCueSettings, 'cues' | 'voiceTrigger'> | null | undefined
  /** 正在问模型要不要播的那一条（最多 1.5 秒）；只换这一格里的字，格子不增不减 */
  judging?: { name: string }
}

/** 改价、福袋和券各对应脚本里的哪些动作 */
const PAUSED_FEATURE_KINDS: Record<'F1' | 'F3', ReadonlySet<ActionKind>> = {
  F1: new Set<ActionKind>(['flashStart', 'flashEnd']),
  F3: new Set<ActionKind>(['grantLuckyBag', 'grantCoupon'])
}

/**
 * 改价、福袋和券要不要显示：运营选了提示以外的方式，或者启用着的脚本用到了，就显示。
 * 被自检关掉时（off）看配置里原来选的是什么；配置取不到就照样显示，宁可多一格。
 */
export function showPausedFeature(feature: 'F1' | 'F3', level: AutomationLevel | 'off', config: ModeConfig | null | undefined): boolean {
  if (level !== 'hint' && level !== 'off') return true
  if (config?.timeline?.some((r) => r.enabled && PAUSED_FEATURE_KINDS[feature].has(r.action.kind))) return true
  const chosen = config?.levels?.[feature]
  if (chosen !== undefined) return chosen === 'confirm' || chosen === 'auto'
  return level === 'off'
}

const countdownText = (sec: number, verb: string): string => (sec > 0 ? `倒数 ${sec} 秒自动${verb}` : `直接自动${verb || '执行'}`)

function explainTile(input: TileInput): StatusTile {
  const { config } = input
  const level = input.levels.F2
  const sec = config?.limits?.autoCountdownSec ?? DEFAULT_LIMITS.autoCountdownSec
  // 持续讲解只在确认、自动两种方式下才会工作
  const keepOn = (config?.keepExplain?.enabled === true || !!input.keepExplain) && (level === 'confirm' || level === 'auto')
  const base = { key: 'explain' as const, name: '讲解', section: 'explain' as const, note: !keepOn ? undefined : input.keepWaiting ? '等着续弹' : '持续讲解' }
  const keepTitle = !keepOn ? '' : input.keepWaiting ? '。恢复后还没接上持续讲解，正在等页面核对' : '。讲解成功后会隔一会儿自动再弹讲解卡'
  switch (level) {
    case 'off':
      return { ...base, value: '已关闭', tone: 'muted', auto: false, title: '开播自检关掉了讲解：页面上找不到需要的按钮' }
    case 'hint':
      return { ...base, value: '提示', tone: 'info', auto: false, title: '听到口令只提示，由你自己去点讲解' }
    case 'auto':
      return { ...base, value: countdownText(sec, ''), tone: 'warn', auto: true, title: `听到口令后${sec > 0 ? `倒数 ${sec} 秒自己点讲解，倒数时可以取消` : '不倒数，马上自己点讲解'}${keepTitle}` }
    case 'confirm':
      if (config?.voiceDirectExplain?.enabled && input.degraded?.directExplain)
        return { ...base, value: '已改回确认', tone: 'warn', auto: false, title: `直接讲连续没成功，这一场改成先出卡片等你确认${keepTitle}` }
      if (config?.voiceDirectExplain?.enabled) return { ...base, value: '直接讲', tone: 'warn', auto: true, title: `听到“N 号链接”、认得出是哪个商品时，软件直接点讲解，不用你确认${keepTitle}` }
      return { ...base, value: '确认', tone: 'ok', auto: false, title: `听到口令出一张卡片，你点确认才讲解${keepTitle}` }
  }
}

function commentsTile({ config, degraded }: TileInput): StatusTile | null {
  const reply = config?.commentReply
  if (!reply?.enabled) return null
  const base = { key: 'comments' as const, name: '评论回复', section: 'comments' as const }
  if (degraded?.reply) return { ...base, value: '已停用', tone: 'danger', auto: false, title: '回复连续没发出去，已经停用。点“一键接管”处理后再恢复，才会重新打开' }
  if (reply.level === 'auto' && degraded?.replyAuto) return { ...base, value: '已改回确认', tone: 'warn', auto: false, title: '自动发送连续没发出去，这一场改成你点确认才发' }
  if (reply.level !== 'auto') return { ...base, value: '确认后发', tone: 'ok', auto: false, title: '建议的回复出一张卡片，你点确认才发到评论区' }
  const sec = config?.limits?.autoCountdownSec ?? DEFAULT_LIMITS.autoCountdownSec
  return { ...base, value: countdownText(sec, '发'), tone: 'warn', auto: true, title: sec > 0 ? `建议的回复倒数 ${sec} 秒后自己发到评论区，倒数时可以取消` : '建议的回复不倒数，马上自己发到评论区' }
}

function mediaTile(input: TileInput): StatusTile | null {
  const on = input.media?.voiceTrigger ? input.media.cues.filter((c) => c.enabled).length : 0
  if (on === 0) return null
  const judged = input.config?.voiceIntentModel?.media === true
  return {
    key: 'media',
    name: '播素材',
    value: input.judging ? '正在判断' : judged ? '判断后播' : '听到就播',
    tone: 'warn',
    auto: true,
    note: `${on} 条`,
    title: judged ? '主播说到触发词时，先由 AI 模型判断是不是真要播' : '主播说到触发词就直接播，不用你确认',
    section: 'media'
  }
}

function pausedTile(feature: 'F1' | 'F3', input: TileInput): StatusTile | null {
  const level = input.levels[feature]
  if (!showPausedFeature(feature, level, input.config)) return null
  const name = feature === 'F1' ? '改价' : '福袋和券'
  const base = { key: feature === 'F1' ? ('price' as const) : ('grant' as const), name, section: 'script' as const }
  switch (level) {
    case 'off':
      return { ...base, value: '已关闭', tone: 'muted', auto: false, title: `开播自检关掉了${name}：页面上找不到需要的按钮` }
    case 'hint':
      return { ...base, value: '提示', tone: 'info', auto: false, title: '脚本到点只提示，由你自己去操作' }
    case 'confirm':
      return { ...base, value: '确认', tone: 'ok', auto: false, title: '脚本到点出一张卡片，你点确认才执行' }
    case 'auto':
      // 这两样固定倒数 3 秒，不跟着讲解的倒数设置走
      return { ...base, value: countdownText(3, ''), tone: 'warn', auto: true, title: '脚本到点倒数 3 秒自己执行，倒数时可以取消' }
  }
}

export function statusTiles(input: TileInput): StatusTile[] {
  return [explainTile(input), commentsTile(input), mediaTile(input), pausedTile('F1', input), pausedTile('F3', input)].filter((t): t is StatusTile => t !== null)
}

/** 运行中那一行小字：哪些会自己执行，还是每一步都等你点 */
export function runningDetail(tiles: StatusTile[], readOnly: boolean): string {
  // 播素材只在本机播放，只读模式下照常
  const auto = tiles.filter((t) => t.auto && (!readOnly || t.key === 'media')).map((t) => t.name)
  if (!readOnly && tiles.some((t) => t.key === 'explain' && t.note)) {
    const i = auto.indexOf('讲解')
    auto.splice(i + 1, 0, '持续讲解')
  }
  if (auto.length > 0) return `会自己执行：${auto.join('、')}`
  if (readOnly) return '只读模式，软件不会在百应页面上操作'
  return tiles.some((t) => t.tone === 'ok' || t.value === '已改回确认') ? '要执行的动作都会先等你确认' : '只提示，不会自己操作'
}
