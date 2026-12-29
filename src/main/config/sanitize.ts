/**
 * 配置的默认值和校验。读盘、界面保存都要过这一道：坏数据不能让软件起不来，也不能绕过护栏。
 * 纯函数，不依赖 electron；配置界面也用这里的 LIMIT_RULES 显示范围。
 */
import {
  DEFAULT_PRODUCT_COLLECT_FIELDS,
  DEFAULT_PROMPTER_PRODUCT_RANK,
  PROMPTER_PRODUCT_RANK_TOP_N,
  type ProductCollectFields,
  type ProductRankSortBy,
  type PrompterProductRankConfig
} from '@shared/productMetrics'
import { PROMPTER_MESSAGE_MAX, PROMPTER_PRESETS_MAX, type PrompterPreset } from '@shared/prompterMessage'
import { DEFAULT_PRODUCT_CARD, PRODUCT_CARD_SECONDS } from '@shared/productCard'
import { DEFAULT_PROMPTER_SCREEN, OBS_PICTURE_FPS, OBS_SOURCE_NAME_MAX, type PrompterScreenConfig } from '@shared/prompterScreen'
import { DEFAULT_LIMITS, DEFAULT_VOICE, type AutomationLevel, type Product, type ProductKnowledge, type SessionConfig, type TimelineRule } from '@shared/types'
import { clean } from '../prompter/liveComments'

function cloneDefaultPrompterProductRank(): PrompterProductRankConfig {
  return {
    ...DEFAULT_PROMPTER_PRODUCT_RANK,
    collectFields: { ...DEFAULT_PRODUCT_COLLECT_FIELDS }
  }
}

const cloneDefaultPrompterScreen = (): PrompterScreenConfig => structuredClone(DEFAULT_PROMPTER_SCREEN)

export function defaultConfig(): SessionConfig {
  return {
    products: [],
    voice: { explainVerbs: [...DEFAULT_VOICE.explainVerbs], stopWords: [...DEFAULT_VOICE.stopWords] },
    timeline: [],
    levels: { F1: 'hint', F2: 'hint', F3: 'hint' },
    keepExplain: { ...DEFAULT_KEEP_EXPLAIN },
    voiceDirectExplain: { enabled: false },
    voiceIntentModel: { enabled: false },
    commentReply: { ...DEFAULT_COMMENT_REPLY },
    prompterProductRank: cloneDefaultPrompterProductRank(),
    prompterScreen: cloneDefaultPrompterScreen(),
    overrideManualWhileRunning: true,
    limits: { ...DEFAULT_LIMITS }
  }
}

/** 持续讲解：默认关闭，间隔 60 秒 */
export const DEFAULT_KEEP_EXPLAIN: NonNullable<SessionConfig['keepExplain']> = { enabled: false, intervalSec: 60 }
/** 回复评论：默认关闭、确认档、间隔 30 秒、单场 60 条（CLAUDE.md 第 9 条） */
export const DEFAULT_COMMENT_REPLY: NonNullable<SessionConfig['commentReply']> = { enabled: false, level: 'confirm', minIntervalSec: 30, maxPerSession: 60, mentionAuthor: false, source: 'answers' }
export const COMMENT_REPLY_RANGES = { minIntervalSec: { min: 10, max: 600 }, maxPerSession: { min: 1, max: 500 } } as const
/** 知识库最多多少字（按字符数） */
export const KNOWLEDGE_MAX_CHARS = 20000

/** 标准答案最多多少字（按字符数，表情算一个字） */
export const ANSWER_MAX_CHARS = 100
export const answerLength = (s: string): number => Array.from(s).length

function sanitizeCommentReply(raw: unknown, problems: string[]): NonNullable<SessionConfig['commentReply']> {
  const out = { ...DEFAULT_COMMENT_REPLY }
  if (raw === undefined) return out // 旧配置文件没有这个字段
  if (!isObj(raw)) {
    problems.push('「回复评论」格式不对，已恢复成默认（关闭）')
    return out
  }
  if (typeof raw.enabled === 'boolean') out.enabled = raw.enabled
  else if (raw.enabled !== undefined) problems.push('「回复评论」开关格式不对，已改成关闭')
  // 自动发送 2026-12-13 起放开（CLAUDE.md 第 14 条）：运营在开播配置里选了就认，不看 allowAuto
  if (raw.level === 'auto') out.level = 'auto'
  else if (raw.level !== undefined && raw.level !== 'confirm') problems.push('「回复评论」怎么发出去填得不对，已改成先确认')
  // 回复内容从哪来：标准答案库原文，或模型按知识库起草；只认这两个值
  if (raw.source === 'model' || raw.source === 'answers') out.source = raw.source
  else if (raw.source !== undefined) problems.push('「回复内容从哪来」格式不对，已改成标准答案库')
  // 回复时在前面加 @昵称：只认 true，其他一律按 false（默认关）
  if (raw.mentionAuthor !== undefined && typeof raw.mentionAuthor !== 'boolean') problems.push('「回复时 @ 对方」格式不对，已改成不 @')
  out.mentionAuthor = raw.mentionAuthor === true
  for (const key of ['minIntervalSec', 'maxPerSession'] as const) {
    const v = raw[key]
    if (v === undefined) continue
    const { min, max } = COMMENT_REPLY_RANGES[key]
    const n = typeof v === 'number' && Number.isFinite(v) ? Math.round(v) : NaN
    const fixed = Number.isNaN(n) ? DEFAULT_COMMENT_REPLY[key] : Math.min(max, Math.max(min, n))
    const label = key === 'minIntervalSec' ? '回复评论间隔' : '回复评论单场上限'
    if (fixed !== v) problems.push(`「${label}」${String(v)} 超出允许范围（${min}–${max} 的整数），已改成 ${fixed}`)
    out[key] = fixed
  }
  return out
}

/** 持续讲解的间隔范围（秒）：不得低于 10 秒（CLAUDE.md 第 8 条） */
export const KEEP_EXPLAIN_INTERVAL = { min: 10, max: 600 } as const

/** 听到口令直接讲解（CLAUDE.md 第 13 条）：默认关；只认 true */
function sanitizeVoiceDirectExplain(raw: unknown, problems: string[]): NonNullable<SessionConfig['voiceDirectExplain']> {
  if (raw === undefined) return { enabled: false } // 旧配置文件没有这个字段
  if (!isObj(raw)) {
    problems.push('「听到口令直接讲解」格式不对，已改成关闭')
    return { enabled: false }
  }
  if (raw.enabled !== undefined && typeof raw.enabled !== 'boolean') problems.push('「听到口令直接讲解」开关格式不对，已改成关闭')
  return { enabled: raw.enabled === true }
}

/** 号码口令用模型复核（CLAUDE.md 第 25 条）：默认关；只认 true */
function sanitizeVoiceIntentModel(raw: unknown, problems: string[]): NonNullable<SessionConfig['voiceIntentModel']> {
  if (raw === undefined) return { enabled: false } // 旧配置文件没有这个字段
  if (!isObj(raw)) {
    problems.push('「口令用模型复核」格式不对，已改成关闭')
    return { enabled: false }
  }
  if (raw.enabled !== undefined && typeof raw.enabled !== 'boolean') problems.push('「口令用模型复核」开关格式不对，已改成关闭')
  if (raw.media !== undefined && typeof raw.media !== 'boolean') problems.push('「播素材用模型复核」开关格式不对，已改成关闭')
  return { enabled: raw.enabled === true, ...(raw.media === true ? { media: true } : {}) }
}

const PRODUCT_RANK_SORT_BY = new Set<ProductRankSortBy>(['clicks5m', 'clickRate', 'conversionRate', 'gmv'])
const PRODUCT_COLLECT_FIELD_KEYS: readonly (keyof ProductCollectFields)[] = [
  'clicks5m',
  'clickRate',
  'conversionRate',
  'gmv',
  'stock',
  'overview'
]

/** 接管中是否允许覆盖百应页面上的手动操作（RD-0081）：默认 true，仅显式 false 时关闭 */
function sanitizeOverrideManualWhileRunning(raw: unknown, problems: string[]): boolean {
  if (raw === undefined) return true // 旧配置文件没有这个字段：默认开启，不算问题
  if (typeof raw === 'boolean') return raw
  problems.push('「接管中允许覆盖手动操作」开关格式不对，已改成开启')
  return true
}

function sanitizePrompterProductRank(raw: unknown, problems: string[]): PrompterProductRankConfig {
  const out = cloneDefaultPrompterProductRank()
  if (raw === undefined) return out // 旧配置文件没有这个字段：默认开启，不算问题
  if (!isObj(raw)) {
    problems.push('「提词屏近5分钟商品榜」格式不对，已恢复成默认（开启，Top 5）')
    return out
  }
  if (typeof raw.enabled === 'boolean') out.enabled = raw.enabled
  else if (raw.enabled !== undefined) problems.push('「提词屏近5分钟商品榜」开关格式不对，已改成开启')
  if (typeof raw.highlightSignals === 'boolean') out.highlightSignals = raw.highlightSignals
  else if (raw.highlightSignals !== undefined) problems.push('「提词屏商品高亮提醒」开关格式不对，已改成开启')
  if (raw.topN !== undefined) {
    const n = typeof raw.topN === 'number' && Number.isFinite(raw.topN) ? Math.round(raw.topN) : NaN
    const fixed = Number.isNaN(n)
      ? DEFAULT_PROMPTER_PRODUCT_RANK.topN
      : Math.min(PROMPTER_PRODUCT_RANK_TOP_N.max, Math.max(PROMPTER_PRODUCT_RANK_TOP_N.min, n))
    if (fixed !== raw.topN) {
      problems.push(`「提词屏商品榜条数」${String(raw.topN)} 超出允许范围（${PROMPTER_PRODUCT_RANK_TOP_N.min}–${PROMPTER_PRODUCT_RANK_TOP_N.max} 的整数），已改成 ${fixed}`)
    }
    out.topN = fixed
  }
  if (typeof raw.autoConnect === 'boolean') out.autoConnect = raw.autoConnect
  else if (raw.autoConnect !== undefined) problems.push('「进入中控台后自动后台连接直播大屏」开关格式不对，已改成开启')
  if (raw.sourceVariant === 'talent' || raw.sourceVariant === 'shop') out.sourceVariant = raw.sourceVariant
  else if (raw.sourceVariant !== undefined) problems.push('「默认大屏来源」填得不对，已改成达人版')
  if (typeof raw.sortBy === 'string' && PRODUCT_RANK_SORT_BY.has(raw.sortBy as ProductRankSortBy)) out.sortBy = raw.sortBy as ProductRankSortBy
  else if (raw.sortBy !== undefined) problems.push('「商品榜排序口径」填得不对，已改成近 5 分钟点击')
  if (raw.collectFields !== undefined) {
    if (!isObj(raw.collectFields)) {
      problems.push('「大屏采集与展示内容」格式不对，已恢复成默认')
    } else {
      const fields: ProductCollectFields = { ...DEFAULT_PRODUCT_COLLECT_FIELDS }
      let badField = false
      for (const key of PRODUCT_COLLECT_FIELD_KEYS) {
        const val = raw.collectFields[key]
        if (typeof val === 'boolean') fields[key] = val
        else if (val !== undefined) badField = true
      }
      if (badField) problems.push('「大屏采集与展示内容」部分选项格式不对，已恢复成默认')
      if (!PRODUCT_COLLECT_FIELD_KEYS.some((key) => fields[key])) {
        out.collectFields = { ...DEFAULT_PRODUCT_COLLECT_FIELDS }
        problems.push('「大屏采集与展示内容」不能全部关闭，已恢复成默认勾选')
      } else {
        out.collectFields = fields
      }
    }
  }
  return out
}

/** 提词屏上的实时评论、下单提示、OBS 画面（RD-0088～0090） */
function sanitizePrompterScreen(raw: unknown, problems: string[]): PrompterScreenConfig {
  const out = cloneDefaultPrompterScreen()
  if (raw === undefined) return out // 旧配置文件没有这个字段：用默认，不算问题
  if (!isObj(raw)) {
    problems.push('「提词屏」的设置格式不对，已恢复成默认')
    return out
  }
  const group = (key: keyof PrompterScreenConfig, label: string): Record<string, unknown> => {
    const v = raw[key]
    if (isObj(v)) return v
    if (v !== undefined) problems.push(`「${label}」格式不对，已恢复成默认`)
    return {}
  }
  const flag = (v: unknown, label: string, fallback: boolean): boolean => {
    if (typeof v === 'boolean') return v
    if (v !== undefined) problems.push(`「${label}」开关格式不对，已改成${fallback ? '开启' : '关闭'}`)
    return fallback
  }
  const comments = group('liveComments', '提词屏实时评论')
  out.liveComments.enabled = flag(comments.enabled, '提词屏实时评论', out.liveComments.enabled)
  out.liveComments.showUser = flag(comments.showUser, '提词屏评论显示昵称', out.liveComments.showUser)
  out.orderAlert.enabled = flag(group('orderAlert', '提词屏下单提示').enabled, '提词屏下单提示', out.orderAlert.enabled)

  const obs = group('obs', '提词屏 OBS 画面')
  out.obs.enabled = flag(obs.enabled, '提词屏 OBS 画面', out.obs.enabled)
  if (obs.mode === 'camera' || obs.mode === 'source') out.obs.mode = obs.mode
  else if (obs.mode !== undefined) problems.push('「OBS 画面从哪来」填得不对，已改成整个直播画面')
  if (typeof obs.source === 'string') {
    out.obs.source = obs.source.trim()
    if (Array.from(out.obs.source).length > OBS_SOURCE_NAME_MAX) {
      out.obs.source = Array.from(out.obs.source).slice(0, OBS_SOURCE_NAME_MAX).join('').trim()
      problems.push(`「OBS 画面看哪个来源」超过 ${OBS_SOURCE_NAME_MAX} 字，已截掉后面的部分`)
    }
  } else if (obs.source !== undefined) problems.push('「OBS 画面看哪个来源」格式不对，已改成跟着 OBS 现在的场景')
  if (obs.fps !== undefined) {
    const { min, max } = OBS_PICTURE_FPS
    const n = typeof obs.fps === 'number' && Number.isFinite(obs.fps) ? Math.round(obs.fps) : NaN
    out.obs.fps = Number.isNaN(n) ? OBS_PICTURE_FPS.default : Math.min(max, Math.max(min, n))
    if (out.obs.fps !== obs.fps) problems.push(`「OBS 画面每秒几帧」${String(obs.fps)} 超出允许范围（${min}–${max} 的整数），已改成 ${out.obs.fps}`)
  }
  const presets = sanitizePresets(raw.messages, problems)
  if (presets) out.messages = { presets }
  // 没写过就不写，用默认的
  if (raw.productCard !== undefined) {
    const card = group('productCard', '弹商品信息')
    out.productCard = { ...DEFAULT_PRODUCT_CARD, autoOnSwitch: flag(card.autoOnSwitch, '换商品时自动弹一次', DEFAULT_PRODUCT_CARD.autoOnSwitch) }
    if (card.seconds !== undefined) {
      const { min, max } = PRODUCT_CARD_SECONDS
      const n = typeof card.seconds === 'number' && Number.isFinite(card.seconds) ? Math.round(card.seconds) : NaN
      out.productCard.seconds = Number.isNaN(n) ? PRODUCT_CARD_SECONDS.default : Math.min(max, Math.max(min, n))
      if (out.productCard.seconds !== card.seconds) problems.push(`「商品信息显示几秒」${String(card.seconds)} 超出允许范围（${min}–${max} 的整数），已改成 ${out.productCard.seconds}`)
    }
  }
  return out
}

/** 中控发给主播的话。没写过、格式不对都返回 undefined（用自带的几条）；空数组是运营自己删光的，照留 */
function sanitizePresets(raw: unknown, problems: string[]): PrompterPreset[] | undefined {
  if (raw === undefined) return undefined
  if (!isObj(raw) || !Array.isArray(raw.presets)) {
    problems.push('「中控发给主播的话」格式不对，已恢复成自带的几条')
    return undefined
  }
  const out: PrompterPreset[] = []
  const ids = new Set<string>()
  let cut = 0
  for (const p of raw.presets) {
    // 和真发出去时（prompter/messages.ts）用同一套清理，免得存下的话发不出去
    const full = clean(isObj(p) ? p.text : undefined, Infinity)
    if (!full) continue
    if ([...full].length > PROMPTER_MESSAGE_MAX) cut++
    let id = typeof p.id === 'string' ? p.id : ''
    for (let n = 1; !id || ids.has(id); n++) id = `preset-${n}`
    ids.add(id)
    out.push({ id, text: clean(full, PROMPTER_MESSAGE_MAX), level: p.level === 'urgent' ? 'urgent' : 'normal' })
  }
  if (cut) problems.push(`「中控发给主播的话」有 ${cut} 条超过 ${PROMPTER_MESSAGE_MAX} 字，已截掉后面的部分`)
  if (out.length > PROMPTER_PRESETS_MAX) problems.push(`「中控发给主播的话」最多 ${PROMPTER_PRESETS_MAX} 条，多出来的没留`)
  return out.slice(0, PROMPTER_PRESETS_MAX)
}

function sanitizeKeepExplain(raw: unknown, problems: string[]): NonNullable<SessionConfig['keepExplain']> {
  const out = { ...DEFAULT_KEEP_EXPLAIN }
  if (raw === undefined) return out // 旧配置文件没有这个字段：用默认，不算问题
  if (!isObj(raw)) {
    problems.push('「持续讲解」格式不对，已恢复成默认（关闭，间隔 60 秒）')
    return out
  }
  if (typeof raw.enabled === 'boolean') out.enabled = raw.enabled
  else if (raw.enabled !== undefined) problems.push('「持续讲解」开关格式不对，已改成关闭')
  if (raw.intervalSec !== undefined) {
    const n = typeof raw.intervalSec === 'number' && Number.isFinite(raw.intervalSec) ? Math.round(raw.intervalSec) : NaN
    const fixed = Number.isNaN(n) ? DEFAULT_KEEP_EXPLAIN.intervalSec : Math.min(KEEP_EXPLAIN_INTERVAL.max, Math.max(KEEP_EXPLAIN_INTERVAL.min, n))
    if (fixed !== raw.intervalSec)
      problems.push(`「持续讲解间隔」${String(raw.intervalSec)} 超出允许范围（${KEEP_EXPLAIN_INTERVAL.min}–${KEEP_EXPLAIN_INTERVAL.max} 秒的整数），已改成 ${fixed}`)
    out.intervalSec = fixed
  }
  return out
}

type LimitKey = keyof SessionConfig['limits']

export interface LimitRule {
  label: string
  unit: string
  min: number
  max: number
  integer: boolean
  /** 为什么有这个下限 / 上限，界面上显示 */
  note?: string
}

export const LIMIT_RULES: Record<LimitKey, LimitRule> = {
  minClickIntervalMs: { label: '两次页面点击最小间隔', unit: '毫秒', min: 1000, max: 10000, integer: true, note: '护栏：不得低于 1000 毫秒' },
  explainDedupeSec: { label: '同一商品重复讲解间隔', unit: '秒', min: 0, max: 600, integer: true },
  grantMinIntervalMin: { label: '同一福袋或券发放间隔', unit: '分钟', min: 1, max: 120, integer: true },
  grantMaxPerSession: { label: '福袋和券单场发放上限', unit: '次', min: 1, max: 100, integer: true },
  manualPrioritySec: { label: '人工点过后不自动执行', unit: '秒', min: 10, max: 300, integer: true, note: '护栏：不得低于 10 秒' },
  confirmExpireSec: { label: '确认请求过期时间', unit: '秒', min: 5, max: 60, integer: true },
  autoCountdownSec: { label: '自动执行前倒数', unit: '秒', min: 0, max: 3, integer: true, note: '0 = 不倒数，直接执行。只管讲解和回复评论；改价、福袋和券固定倒数 3 秒' },
  priceChangeConfirmRatio: { label: '改价幅度超过多少必须人工确认', unit: '比例', min: 0.05, max: 0.5, integer: false, note: '护栏：不得高于 0.5（50%）' }
}

export function clampLimit(key: LimitKey, value: unknown): number {
  const rule = LIMIT_RULES[key]
  let n = typeof value === 'number' && Number.isFinite(value) ? value : DEFAULT_LIMITS[key]
  if (rule.integer) n = Math.round(n)
  return Math.min(rule.max, Math.max(rule.min, n))
}

export interface SanitizeOptions {
  /** 自动档：为 false 时把 auto 降成 confirm（软件里传 true，见 CLAUDE.md 第 17 条）。 */
  allowAuto?: boolean
}

export interface SanitizeResult {
  config: SessionConfig
  /** 读进来时修正或丢掉了什么，给人看 */
  problems: string[]
}

/** 告警、日志里写给运营看的功能名 */
const FEATURE_LABEL = { F1: '改价', F2: '讲解', F3: '福袋和券' } as const
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)
const optNum = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) ? v : undefined)
const optStr = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() ? v.trim() : undefined)

function words(v: unknown): string[] {
  if (!Array.isArray(v)) return []
  const out: string[] = []
  for (const w of v) if (typeof w === 'string' && w.trim() && !out.includes(w.trim())) out.push(w.trim())
  return out
}

/** 商品知识每个字段最多多少字 */
export const PRODUCT_KNOWLEDGE_MAX_CHARS = 1000
/** 商品知识的字段和飞书表格里的列名 */
export const KNOWLEDGE_FIELDS: { field: keyof ProductKnowledge; label: string }[] = [
  { field: 'material', label: '材质' },
  { field: 'sizing', label: '尺码建议' },
  { field: 'colors', label: '颜色款式' },
  { field: 'season', label: '季节场景' },
  { field: 'sellingPoints', label: '卖点' },
  { field: 'faq', label: '常见问答' },
  { field: 'avoid', label: '不能说' }
]

function sanitizeKnowledge(v: unknown, where: string, problems: string[]): ProductKnowledge | undefined {
  if (v === undefined) return undefined
  if (!isObj(v)) {
    problems.push(`${where}的商品知识格式不对，已丢掉`)
    return undefined
  }
  const out: ProductKnowledge = {}
  for (const { field, label } of KNOWLEDGE_FIELDS) {
    const raw = v[field]
    if (typeof raw !== 'string') continue
    let t = raw.trim()
    if (!t) continue
    if (Array.from(t).length > PRODUCT_KNOWLEDGE_MAX_CHARS) {
      t = Array.from(t).slice(0, PRODUCT_KNOWLEDGE_MAX_CHARS).join('').trim()
      problems.push(`${where}的「${label}」超过 ${PRODUCT_KNOWLEDGE_MAX_CHARS} 字，已截掉后面的部分`)
    }
    out[field] = t
  }
  return Object.keys(out).length ? out : undefined
}

function sanitizeProduct(v: unknown, problems: string[] = []): Product | null {
  if (!isObj(v)) return null
  const id = typeof v.id === 'string' ? v.id.trim() : typeof v.id === 'number' ? String(v.id) : ''
  const cartIndex = optNum(v.cartIndex)
  const title = optStr(v.title)
  if (!id || cartIndex === undefined || !title) return null
  const p: Product = { id, cartIndex, title, aliases: words(v.aliases) }
  const shortName = optStr(v.shortName)
  if (shortName) p.shortName = shortName
  for (const k of ['skuId'] as const) {
    const s = optStr(v[k])
    if (s) p[k] = s
  }
  for (const k of ['price', 'stock', 'priceMin', 'priceMax', 'flashPrice', 'flashStock'] as const) {
    const n = optNum(v[k])
    if (n !== undefined) p[k] = n
  }
  const knowledge = sanitizeKnowledge(v.knowledge, `${cartIndex} 号`, problems)
  if (knowledge) p.knowledge = knowledge
  return p
}

const COMMENT_CATEGORIES = new Set(['size', 'shipping', 'price', 'discount', 'afterSale', 'other'])
const ACTION_KINDS = new Set(['explain', 'flashStart', 'flashEnd', 'grantLuckyBag', 'grantCoupon', 'prompterNotice'])

function sanitizeRule(v: unknown): TimelineRule | null {
  if (!isObj(v) || !isObj(v.trigger) || !isObj(v.action)) return null
  const id = optStr(v.id)
  if (!id) return null
  const t = v.trigger
  let trigger: TimelineRule['trigger']
  const pos = (x: unknown): number | undefined => {
    const n = optNum(x)
    return n !== undefined && n >= 0 ? n : undefined
  }
  if (t.type === 'atMinute' && pos(t.minute) !== undefined) trigger = { type: 'atMinute', minute: pos(t.minute)! }
  else if (t.type === 'everyMinutes' && (pos(t.minutes) ?? 0) >= 1) {
    trigger = { type: 'everyMinutes', minutes: pos(t.minutes)! }
    if (pos(t.startMinute) !== undefined) trigger.startMinute = pos(t.startMinute)!
  } else if (t.type === 'onlineAbove' && (pos(t.count) ?? 0) >= 1) trigger = { type: 'onlineAbove', count: Math.round(pos(t.count)!) }
  else if (t.type === 'onProduct' && optStr(t.productId)) trigger = { type: 'onProduct', productId: optStr(t.productId)! }
  else return null

  const a = v.action
  if (typeof a.kind !== 'string' || !ACTION_KINDS.has(a.kind)) return null
  const action: TimelineRule['action'] = { kind: a.kind as TimelineRule['action']['kind'] }
  const productId = optStr(a.productId)
  const targetName = optStr(a.targetName)
  const notice = optStr(a.notice)
  if (productId) action.productId = productId
  if (targetName) action.targetName = targetName
  if (notice) action.notice = notice
  for (const k of ['toPrice', 'toStock', 'durationMinutes'] as const) {
    const n = pos(a[k])
    if (n !== undefined) action[k] = n
  }
  return { id, name: optStr(v.name) ?? '未命名规则', enabled: v.enabled !== false, trigger, action }
}

function sanitizeLevel(v: unknown, allowAuto: boolean): AutomationLevel | 'off' {
  if (v === 'hint' || v === 'confirm' || v === 'off') return v
  if (v === 'auto') return allowAuto ? 'auto' : 'confirm'
  return 'hint'
}

export function sanitizeConfig(raw: unknown, options: SanitizeOptions = {}): SanitizeResult {
  const problems: string[] = []
  const config = defaultConfig()
  if (!isObj(raw)) {
    problems.push('配置不是有效的对象，已用默认配置')
    return { config, problems }
  }

  if (Array.isArray(raw.products)) {
    raw.products.forEach((p, i) => {
      const ok = sanitizeProduct(p, problems)
      if (ok) config.products.push(ok)
      else problems.push(`第 ${i + 1} 个商品缺少商品 ID、序号或标题，已丢掉`)
    })
  }

  if (isObj(raw.voice)) {
    const verbs = words(raw.voice.explainVerbs)
    const stops = words(raw.voice.stopWords)
    if (verbs.length) config.voice.explainVerbs = verbs
    else problems.push('号码口令里没有动作词，已恢复默认动作词')
    // 停止口令等同一键接管，不允许清空
    if (stops.length) config.voice.stopWords = stops
    else problems.push('停止口令不能为空，已恢复默认的“停一下”')
  }

  if (Array.isArray(raw.timeline)) {
    const seen = new Set<string>()
    raw.timeline.forEach((r, i) => {
      const ok = sanitizeRule(r)
      if (!ok) problems.push(`直播脚本第 ${i + 1} 条规则格式不对，已丢掉`)
      else if (seen.has(ok.id)) problems.push(`直播脚本第 ${i + 1} 条规则编号重复，已丢掉`)
      else {
        seen.add(ok.id)
        config.timeline.push(ok)
      }
    })
  }

  if (isObj(raw.levels)) {
    for (const f of ['F1', 'F2', 'F3'] as const) {
      config.levels[f] = sanitizeLevel(raw.levels[f], options.allowAuto ?? false)
      if (raw.levels[f] === 'auto' && config.levels[f] !== 'auto') problems.push(`${FEATURE_LABEL[f]}的自动执行没有放开，已改成先确认`)
    }
  }

  // 评论助手的标准答案库（L 路）：只留格式对的；归类规则原样带上（评论助手自己会和默认规则合并）
  if (isObj(raw.comments)) {
    const answers: NonNullable<SessionConfig['comments']>['answers'] = []
    const list = Array.isArray(raw.comments.answers) ? raw.comments.answers : []
    list.forEach((a, i) => {
      const id = isObj(a) ? optStr(a.id) : undefined
      let answer = isObj(a) ? optStr(a.answer) : undefined
      if (!isObj(a) || !id || !answer) {
        problems.push(`第 ${i + 1} 条标准答案没有回答文字，已丢掉`)
        return
      }
      if (answerLength(answer) > ANSWER_MAX_CHARS) {
        answer = Array.from(answer).slice(0, ANSWER_MAX_CHARS).join('').trim()
        problems.push(`第 ${i + 1} 条标准答案超过 ${ANSWER_MAX_CHARS} 字，已截掉后面的部分`)
      }
      const item: (typeof answers)[number] = { id, answer }
      if (typeof a.category === 'string' && COMMENT_CATEGORIES.has(a.category)) item.category = a.category as NonNullable<(typeof item)['category']>
      const keywords = words(a.keywords)
      if (keywords.length) item.keywords = keywords
      const cartIndex = optNum(a.cartIndex)
      if (cartIndex !== undefined) item.cartIndex = cartIndex
      if (a.enabled === false) item.enabled = false
      answers.push(item)
    })
    config.comments = { answers, ...(isObj(raw.comments.rules) ? { rules: raw.comments.rules } : {}) }
    const knowledge = raw.comments.knowledge
    if (knowledge !== undefined) {
      if (!isObj(knowledge) || typeof knowledge.text !== 'string') problems.push('知识库格式不对，已丢掉')
      else {
        let text = knowledge.text.trim()
        if (answerLength(text) > KNOWLEDGE_MAX_CHARS) {
          text = Array.from(text).slice(0, KNOWLEDGE_MAX_CHARS).join('').trim()
          problems.push(`知识库超过 ${KNOWLEDGE_MAX_CHARS} 字，已截掉后面的部分`)
        }
        if (text) config.comments.knowledge = { text }
      }
    }
  }

  config.keepExplain = sanitizeKeepExplain(raw.keepExplain, problems)
  config.voiceDirectExplain = sanitizeVoiceDirectExplain(raw.voiceDirectExplain, problems)
  config.voiceIntentModel = sanitizeVoiceIntentModel(raw.voiceIntentModel, problems)
  config.commentReply = sanitizeCommentReply(raw.commentReply, problems)
  config.prompterProductRank = sanitizePrompterProductRank(raw.prompterProductRank, problems)
  config.prompterScreen = sanitizePrompterScreen(raw.prompterScreen, problems)
  config.overrideManualWhileRunning = sanitizeOverrideManualWhileRunning(raw.overrideManualWhileRunning, problems)

  if (isObj(raw.limits)) {
    for (const key of Object.keys(LIMIT_RULES) as LimitKey[]) {
      if (raw.limits[key] === undefined) continue
      const fixed = clampLimit(key, raw.limits[key])
      if (fixed !== raw.limits[key]) problems.push(`「${LIMIT_RULES[key].label}」${String(raw.limits[key])} 超出允许范围，已改成 ${fixed}`)
      config.limits[key] = fixed
    }
  }

  return { config, problems }
}
