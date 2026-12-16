/**
 * 配置界面的纯逻辑：排品、规则默认值、脚本模板。不碰 DOM，方便测试。
 */
import type { ConfigSection } from '@shared/ipc'
import type { ActionKind, AppSettingsInput, AppSettingsStatus, ModelApiInput, ModelApiStatus, ModelPurpose, Product, SessionConfig, TimelineRule } from '@shared/types'
import { buildRequest } from '../../main/timeline/schedule'

export const byCart = (a: Product, b: Product): number => a.cartIndex - b.cartIndex

/** 把商品在排品里上移 / 下移一位：和相邻商品互换序号 */
export function moveProduct(products: Product[], id: string, dir: -1 | 1): Product[] {
  const sorted = [...products].sort(byCart)
  const i = sorted.findIndex((p) => p.id === id)
  const j = i + dir
  if (i < 0 || j < 0 || j >= sorted.length) return products
  const a = sorted[i]!
  const b = sorted[j]!
  return products.map((p) => (p === a ? { ...p, cartIndex: b.cartIndex } : p === b ? { ...p, cartIndex: a.cartIndex } : p))
}

/** 按现在的顺序把序号重排成 1、2、3…… */
export function renumber(products: Product[]): Product[] {
  const order = new Map([...products].sort(byCart).map((p, i) => [p, i + 1]))
  return products.map((p) => ({ ...p, cartIndex: order.get(p)! }))
}

export function nextCartIndex(products: Product[]): number {
  return products.reduce((m, p) => Math.max(m, p.cartIndex), 0) + 1
}

/**
 * 直播脚本里能选的动作。“续弹讲解卡”（explainPop）只由引擎的持续讲解发起，“回复评论”（replyComment）只由评论助手发起，
 * 都不能写进脚本，所以不在这里。
 */
export const RULE_ACTIONS: { kind: Exclude<ActionKind, 'explainPop' | 'replyComment'>; label: string }[] = [
  { kind: 'grantLuckyBag', label: '发放福袋' },
  { kind: 'grantCoupon', label: '发放优惠券' },
  { kind: 'flashStart', label: '开始秒杀' },
  { kind: 'flashEnd', label: '结束秒杀（恢复原价）' },
  { kind: 'prompterNotice', label: '在提词屏提醒主播' },
  { kind: 'explain', label: '讲解某个商品' }
]

let seq = 0
export const newId = (prefix: string): string => `${prefix}-${Date.now().toString(36)}-${(seq++).toString(36)}`

export function newRule(): TimelineRule {
  return { id: newId('rule'), name: '新规则', enabled: true, trigger: { type: 'atMinute', minute: 10 }, action: { kind: 'grantLuckyBag' } }
}

/** 规则配得对不对（不管档位），界面上提示用；没问题返回 undefined */
export function ruleProblem(rule: TimelineRule, config: SessionConfig): string | undefined {
  const r = buildRequest(rule, 'main', config, { F1: 'hint', F2: 'hint', F3: 'hint' })
  if (!r.ok) return r.why
  if (rule.action.kind === 'flashStart' && !rule.action.durationMinutes) return '没填持续分钟数：秒杀不会自动结束，要另加一条“结束秒杀”规则'
  return undefined
}

// ---------- 脚本模板 ----------

export interface ScriptTemplate {
  id: string
  name: string
  savedAt: number
  rules: TimelineRule[]
  /** 存模板时各商品的序号；下一场商品 ID 变了，就按序号找回来 */
  productHints: Record<string, number>
}

export function makeTemplate(name: string, rules: TimelineRule[], products: Product[], now = Date.now()): ScriptTemplate {
  const used = new Set<string>()
  for (const r of rules) {
    if (r.action.productId) used.add(r.action.productId)
    if (r.trigger.type === 'onProduct') used.add(r.trigger.productId)
  }
  const productHints: Record<string, number> = {}
  for (const p of products) if (used.has(p.id)) productHints[p.id] = p.cartIndex
  return { id: newId('tpl'), name: name.trim() || '未命名脚本', savedAt: now, rules: structuredClone(rules), productHints }
}

/** 套用模板：规则换新编号；商品 ID 在本场找不到的，按存模板时的序号对到本场商品 */
export function applyTemplate(tpl: ScriptTemplate, products: Product[]): { rules: TimelineRule[]; unresolved: string[] } {
  const unresolved: string[] = []
  const resolve = (id: string, ruleName: string): string => {
    if (products.some((p) => p.id === id)) return id
    const cart = tpl.productHints[id]
    const hit = cart === undefined ? undefined : products.find((p) => p.cartIndex === cart)
    if (hit) return hit.id
    unresolved.push(`「${ruleName}」用到的商品 ${id} 本场没有`)
    return id
  }
  const rules = tpl.rules.map((r): TimelineRule => {
    const copy: TimelineRule = structuredClone(r)
    copy.id = newId('rule')
    if (copy.action.productId) copy.action.productId = resolve(copy.action.productId, copy.name)
    if (copy.trigger.type === 'onProduct') copy.trigger.productId = resolve(copy.trigger.productId, copy.name)
    return copy
  })
  return { rules, unresolved }
}

export function parseTemplates(raw: string | null): ScriptTemplate[] {
  if (!raw) return []
  try {
    const v: unknown = JSON.parse(raw)
    if (!Array.isArray(v)) return []
    return v.filter(
      (t): t is ScriptTemplate =>
        typeof t === 'object' && t !== null && typeof t.id === 'string' && typeof t.name === 'string' && Array.isArray(t.rules)
    ).map((t) => ({ ...t, productHints: t.productHints ?? {} }))
  } catch {
    return []
  }
}

/** 数字输入框：空就是没填 */
export function parseOptionalNumber(s: string): number | undefined {
  const t = s.trim()
  if (!t) return undefined
  const n = Number(t)
  return Number.isFinite(n) ? n : undefined
}

// ---------- 评论回复：标准答案库 ----------

export type StandardAnswer = NonNullable<SessionConfig['comments']>['answers'][number]
export type AnswerCategory = NonNullable<StandardAnswer['category']>

export const ANSWER_CATEGORIES: { value: AnswerCategory; label: string }[] = [
  { value: 'size', label: '尺码' },
  { value: 'shipping', label: '发货' },
  { value: 'price', label: '价格' },
  { value: 'discount', label: '优惠' },
  { value: 'afterSale', label: '售后' },
  { value: 'other', label: '其他' }
]

/** 灰色示例，只用来提示怎么填，不会存进配置 */
export const ANSWER_EXAMPLES: { keywords: string; answer: string; category: string }[] = [
  { keywords: '多大码、尺码、身高体重', answer: '例如：身高 160、体重 100 斤以内拍 S 码，拿不准看详情页的尺码表', category: '尺码' },
  { keywords: '什么时候发货、几天到', answer: '例如：下单后 48 小时内发货，一般 3–5 天送到', category: '发货' },
  { keywords: '有优惠吗、能便宜点吗', answer: '例如：点购物车领页面上的优惠券再下单更划算', category: '优惠' },
  { keywords: '能退吗、怎么换', answer: '例如：支持 7 天无理由退换，有问题找客服处理', category: '售后' }
]

export function newAnswer(): StandardAnswer {
  return { id: newId('ans'), answer: '', keywords: [], category: 'other' }
}

const CONTACT_PATTERNS: RegExp[] = [
  /1[3-9]\d{9}/, // 手机号
  /(微信|威信|vx|v信|wx|q\s*q|扣扣|加我|私聊|电话|手机号)/i,
  /(https?:\/\/|www\.|\.com\b|\.cn\b|淘宝|拼多多|京东)/i
]

export interface AnswerCheck {
  /** 保存时会被丢掉或改掉的 */
  errors: string[]
  /** 只是提醒 */
  warnings: string[]
}

/** 一条标准答案的检查，界面上即时提示用 */
export function checkAnswer(a: StandardAnswer, products: Product[], maxChars: number): AnswerCheck {
  const errors: string[] = []
  const warnings: string[] = []
  const text = a.answer.trim()
  const len = Array.from(text).length
  if (!len) errors.push('回答是空的，保存时会丢掉这一条')
  else if (len > maxChars) errors.push(`回答 ${len} 字，超过 ${maxChars} 字，保存时会截掉后面的部分`)
  if (!a.keywords?.length) warnings.push('没填“观众会怎么问”，很难匹配到这条回答')
  if (a.cartIndex !== undefined && !products.some((p) => p.cartIndex === a.cartIndex)) warnings.push(`本场商品表里没有 ${a.cartIndex} 号`)
  if (CONTACT_PATTERNS.some((re) => re.test(text))) warnings.push('回答里像是有联系方式或站外链接，平台可能判违规')
  return { errors, warnings }
}

/** 回复评论选“自动发送”前的二次确认（CLAUDE.md 第 14 条） */
export const AUTO_REPLY_CONFIRM = '选了以后，软件按知识库 / 标准答案起草的回复会在倒数后自己发出去（默认 3 秒，可以在选项下面改成 0–3 秒），不再逐条确认。发送间隔和单场上限仍然生效。'

/** 讲解、改价和秒杀、福袋和优惠券选“自动”前的二次确认（CLAUDE.md 第 17 条） */
export function autoLevelConfirm(feature: 'F1' | 'F2' | 'F3'): string {
  const common = '倒数时可以在控制台点“取消”；一键接管后不执行；点完会再看一遍页面，对不上就告警并停掉自动执行。'
  if (feature === 'F2') return `选了以后，听到口令或直播脚本到点时，软件倒数后自己点“讲解”（默认 3 秒，可以在选项下面改成 0–3 秒，0 是不倒数直接点），不再等你点确认。商品表为空时会核对页面商品。无法确定时仍然出卡片。${common}`
  const what = feature === 'F1' ? '改价和秒杀' : '福袋和优惠券'
  return `选了以后，直播脚本到点时，软件倒数 3 秒后自己执行“${what}”，不再等你点确认。\n\n注意：${what}在真实的百应页面上还没有验证过（这一块目前暂缓），选了自动也可能点不成或点错，建议先不要在正式直播里用。${common}`
}

/** 打开“听到口令直接讲解”前的二次确认（CLAUDE.md 第 13 条） */
export const DIRECT_EXPLAIN_CONFIRM = '打开后，主播说到“N 号链接”时软件直接点讲解，不再出确认卡片。语音听错时会切到别的商品，再说一遍正确的序号可以切回来。'

/** 打开“口令用模型复核”前的二次确认（CLAUDE.md 第 25 条） */
export const INTENT_MODEL_CONFIRM =
  '打开后，主播的话里提到“N 号链接”时，软件把这句话和前面几句的文字发给你在“AI 模型”页里填的那个模型，让它判断是不是真要讲这个品（感谢下单、向观众确认这类不算）。\n\n要知道的：\n1. 每次复核会让讲解晚大约半秒到一秒；按调用次数向模型服务商付费，只有提到号码的句子才调用，没开播不调用。\n2. 发出去的只有主播说的话的文字和号码，不带音频、账号、店铺信息；主播口头念出的观众昵称会在这段文字里。\n3. 模型超时、出错或没填接口时，按原来的规则判断。'

/** 空表也能通过页面核对语音讲解。 */
export function directExplainHint(products: Product[]): string | null {
  return products.length ? null : '还没有商品表：能在百应页面上认准是哪个商品时自己讲，认不准就出确认卡片。'
}

/** 打开要先确认，关掉直接关：返回要不要改 */
export function confirmToEnable(next: boolean, ask: () => boolean): boolean {
  return next ? ask() : true
}

// ---------- 整个窗口：几页、有没有改动 ----------

export const SECTION_LABEL: Record<ConfigSection, string> = {
  products: '商品',
  explain: '讲解',
  comments: '评论回复',
  media: '播素材',
  script: '直播脚本',
  ai: 'AI 模型',
  computer: '这台电脑'
}

/** 两份配置内容一不一样。不看键的先后；值是 undefined 的键当作没有 */
export function sameValue(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true
  if (typeof a !== 'object' || typeof b !== 'object' || a === null || b === null) return false
  if (Array.isArray(a) !== Array.isArray(b)) return false
  if (Array.isArray(a) && Array.isArray(b)) return a.length === b.length && a.every((x, i) => sameValue(x, b[i]))
  const x = a as Record<string, unknown>
  const y = b as Record<string, unknown>
  return [...new Set([...Object.keys(x), ...Object.keys(y)])].every((k) => sameValue(x[k], y[k]))
}

/**
 * 存进去再读回来，有没有被改过（超出范围、没填完的会自动改好）。
 * 只是去掉首尾空白、清掉没填的项，不算：运营没填错什么，不用提。
 */
export function adjustedOnSave(sent: SessionConfig, stored: SessionConfig): boolean {
  const tidy = (c: SessionConfig): unknown => ({
    ...c,
    comments: {
      ...c.comments,
      answers: (c.comments?.answers ?? []).map((a) => ({ ...a, answer: a.answer.trim(), keywords: a.keywords?.length ? a.keywords : undefined })),
      knowledge: c.comments?.knowledge?.text.trim() || undefined
    }
  })
  return !sameValue(tidy(sent), tidy(stored))
}

/** 没保存的改动在哪几页（按菜单的顺序）。倒数秒数讲解和评论回复两页都显示，改了两页都算 */
export function dirtySections(draft: SessionConfig, saved: SessionConfig, mediaDirty: boolean): ConfigSection[] {
  const diff = (pick: (c: SessionConfig) => unknown): boolean => !sameValue(pick(draft), pick(saved))
  const out: ConfigSection[] = []
  if (diff((c) => c.products)) out.push('products')
  if (diff((c) => [c.voice, c.levels.F2, c.voiceDirectExplain, c.keepExplain, EXPLAIN_LIMITS.map((k) => c.limits[k])])) out.push('explain')
  if (diff((c) => [c.comments, c.commentReply, c.limits.autoCountdownSec])) out.push('comments')
  if (mediaDirty) out.push('media')
  if (diff((c) => [c.timeline, c.levels.F1, c.levels.F3, PAUSED_LIMITS.map((k) => c.limits[k])])) out.push('script')
  if (diff((c) => c.voiceIntentModel)) out.push('ai')
  return out
}

export const sectionNames = (sections: readonly ConfigSection[]): string => sections.map((s) => `“${SECTION_LABEL[s]}”`).join('、')

// ---------- 各项限制分到哪一页 ----------

type LimitKey = keyof SessionConfig['limits']
/** “讲解”页：第一个紧跟在“倒数后自动讲”下面，其余在“间隔和限制”里 */
export const EXPLAIN_LIMITS: readonly LimitKey[] = ['autoCountdownSec', 'explainDedupeSec', 'confirmExpireSec', 'manualPrioritySec', 'minClickIntervalMs']
/** “直播脚本”页的暂缓折叠块 */
export const PAUSED_LIMITS: readonly LimitKey[] = ['priceChangeConfirmRatio', 'grantMinIntervalMin', 'grantMaxPerSession']

// ---------- 听到“N 号链接”以后 ----------

export type ExplainMode = 'hint' | 'confirm' | 'auto' | 'direct'
type ExplainConfig = Pick<SessionConfig, 'levels' | 'voiceDirectExplain'>

/**
 * 配置里的两项（levels.F2、voiceDirectExplain）合起来，主播说“N 号链接”时实际会怎样。照引擎的真实行为：
 * - 直接讲解只在讲解是“确认”时起作用（引擎只把“本来会出确认卡片的”改成直接执行）；
 * - 讲解是“只提示”时，直接讲解开着也只提示；是“倒数后自动”时，走倒数，不走直接；
 * - 'off'（老配置文件里可能有）：什么都不做，界面上四个都不选中。
 */
export function explainMode(c: ExplainConfig): ExplainMode | 'off' {
  if (c.levels.F2 === 'confirm' && c.voiceDirectExplain?.enabled === true) return 'direct'
  return c.levels.F2
}

/** 选了一项以后要改的字段。直接讲解要生效，讲解必须是“确认” */
export function explainModePatch(c: ExplainConfig, mode: ExplainMode): Required<ExplainConfig> {
  return { levels: { ...c.levels, F2: mode === 'direct' ? 'confirm' : mode }, voiceDirectExplain: { enabled: mode === 'direct' } }
}

/** 选之前要不要二次确认；要的话返回确认框的文字 */
export function explainModeConfirm(mode: ExplainMode): string | null {
  return mode === 'auto' ? autoLevelConfirm('F2') : mode === 'direct' ? DIRECT_EXPLAIN_CONFIRM : null
}

/** 以前打开过“直接讲”、但另一项设置让它没起作用：说一句，免得运营以为它开着 */
export function directExplainUnused(c: ExplainConfig): boolean {
  return c.voiceDirectExplain?.enabled === true && explainMode(c) !== 'direct'
}

// ---------- 暂缓的几项（改价、秒杀、福袋、优惠券） ----------

const PAUSED_ACTIONS: readonly ActionKind[] = ['flashStart', 'flashEnd', 'grantLuckyBag', 'grantCoupon']

/** 脚本里有几条启用的规则用到了暂缓的动作 */
export function pausedRuleCount(rules: TimelineRule[]): number {
  return rules.filter((r) => r.enabled && PAUSED_ACTIONS.includes(r.action.kind)).length
}

export const LEVEL_LABEL: Record<SessionConfig['levels']['F1'], string> = { off: '关着', hint: '只提示', confirm: '我确认后再做', auto: '倒数后自动做' }

// ---------- 语音播素材 ----------

/** 有没有 window.wzkMedia（单元测试、演示环境里没有，这时不渲染素材面板，免得报错） */
export function hasMediaApi(w: unknown = globalThis): boolean {
  const api = (w as { wzkMedia?: { getSettings?: unknown } } | undefined)?.wzkMedia
  return !!api && typeof api.getSettings === 'function'
}

/** 关配置窗口前的提醒文字：说清楚是哪几页没保存；都保存了返回 null */
export function unsavedOnClose(dirtyPages: string | null): string | null {
  return dirtyPages ? `${dirtyPages}有没保存的修改（点右上角的“保存”），现在关掉会全部丢掉。` : null
}

/** 知识库文本框的占位示例（灰色，不会保存） */
export const KNOWLEDGE_PLACEHOLDER = [
  '例如：',
  '【发货】下单后 48 小时内发货，默认快递，偏远地区 3–7 天到。',
  '【退换】支持 7 天无理由退换，吊牌没剪、不影响二次销售。',
  '【尺码】身高 155–165、体重 90–110 斤拍 S 码；拿不准建议看详情页尺码表。',
  '【话术要求】语气亲切，一句话说完，不承诺赠品和额外优惠，价格以页面为准。'
].join('\n')

// ---------- 模型接口 ----------

/** 有没有 window.wzk.getModelApi（演示、单元测试里没有，这时不显示模型接口那一块的读写，只显示说明） */
export function hasModelApi(w: unknown = globalThis): boolean {
  const api = (w as { wzk?: { getModelApi?: unknown; setModelApi?: unknown } } | undefined)?.wzk
  return !!api && typeof api.getModelApi === 'function' && typeof api.setModelApi === 'function'
}

/** 主进程抛出的错误经过 IPC 会带上一串前缀，只留给运营看的那句话 */
export function ipcErrorText(e: unknown): string {
  const raw = e instanceof Error ? e.message : String(e)
  return raw.replace(/^Error invoking remote method '[^']*':\s*/, '').replace(/^Error:\s*/, '')
}

/** 模型接口配好了没有：有地址、密钥，和这件事要用的模型名（判断主播意思没单独填模型时，用回复评论的那个） */
export function modelApiReady(status: ModelApiStatus | null | undefined, purpose: ModelPurpose = 'reply'): boolean {
  const model = purpose === 'intent' ? status?.intentModel || status?.model : status?.model
  return !!status && status.source !== 'none' && !!status.url && !!model && status.hasKey
}

/** 别的页上显示的一行接口状态：缺什么说什么。null：还没读到 */
export function modelApiLine(status: ModelApiStatus | null | 'unavailable', purpose: ModelPurpose = 'reply'): { ready: boolean; text: string } | null {
  if (status === null) return null
  if (status === 'unavailable') return { ready: false, text: '这个环境里读不到模型设置，请在软件里打开开播配置' }
  if (modelApiReady(status, purpose)) return { ready: true, text: `已经填好，用的是 ${(purpose === 'intent' && status.intentModel) || status.model}` }
  if (status.source === 'none' || !status.url) return { ready: false, text: '还没填模型接口' }
  if (!status.hasKey) return { ready: false, text: '模型接口还没填密钥' }
  return { ready: false, text: '还没选用哪个模型' }
}

export type KeyMode = 'keep' | 'set' | 'clear'

/** 界面上的表单 → 保存请求。keep：不传 key（不改）；clear：空字符串（清除）；set：新填的密钥 */
export function buildModelApiInput(url: string, model: string, keyMode: KeyMode, keyText: string): ModelApiInput {
  const input: ModelApiInput = { url: url.trim(), model: model.trim() }
  if (keyMode === 'clear') input.key = ''
  else if (keyMode === 'set' && keyText.trim()) input.key = keyText.trim()
  return input
}

// ---------- 这台电脑的设置 ----------

/** 有没有 window.wzk.getAppSettings（演示、单元测试里没有） */
export function hasAppSettingsApi(w: unknown = globalThis): boolean {
  const api = (w as { wzk?: { getAppSettings?: unknown; setAppSettings?: unknown } } | undefined)?.wzk
  return !!api && typeof api.getAppSettings === 'function' && typeof api.setAppSettings === 'function'
}

/** 这次运行实际是不是会在页面上操作 */
export function pageActionsText(s: AppSettingsStatus): string {
  return s.pageActionsActive ? '现在：会在页面上操作' : '现在：只读，点确认不会有动作'
}

/** 打开“允许软件在百应页面上操作”前的二次确认文字 */
export const ALLOW_PAGE_ACTIONS_CONFIRM =
  '打开后，你点“确认”的讲解、弹讲解卡、回复评论，软件会在中控台页面上真的点击、输入、发送；持续讲解打开时会自动续弹。随时可以按 F12 一键接管。只在你自己的账号上用。'

/** 需不需要运营注意（摘要那一行标黄、默认展开） */
export function appSettingsNeedAttention(s: AppSettingsStatus): boolean {
  return !s.pageActionsActive || s.asrKeySource === 'none' || s.needsRestart
}

/** 摘要那一行 */
export function appSettingsSummary(s: AppSettingsStatus): string {
  const page = s.pageActionsActive ? '会在页面上操作' : '只读（点确认不会有动作）'
  const key = s.asrKeySource === 'saved' ? '已填写' : s.asrKeySource === 'env' ? '用的环境变量（开发用）' : '没填'
  return `页面操作：${page}${s.pageWindowActive ? ' · 独立窗口' : ''} · 语音服务密钥：${key}${s.needsRestart ? ' · 改过的设置重开软件后生效' : ''}`
}

/** 语音密钥表单 → 保存请求：keep 不传（不改），clear 空字符串（清除），set 新填的 */
export function buildAsrKeyInput(mode: KeyMode, keyText: string): AppSettingsInput | null {
  if (mode === 'clear') return { asrKey: '' }
  if (mode === 'set' && keyText.trim()) return { asrKey: keyText.trim() }
  return null
}

// ---------- 话术记录（CLAUDE.md 第 15 条） ----------

export const TRANSCRIPT_NOTE = '直播时说的每句话记成文字，每场一个文件，保留 90 天，不录音。'

/** 有没有 window.wzk.openTranscriptFolder（演示、单元测试里没有） */
export function hasTranscriptApi(w: unknown = globalThis): boolean {
  const api = (w as { wzk?: { openTranscriptFolder?: unknown } } | undefined)?.wzk
  return !!api && typeof api.openTranscriptFolder === 'function'
}

/** 打开文件夹的结果 → 要显示的话；成功不显示 */
export function transcriptFolderError(r: { ok: boolean; message?: string } | undefined): string | null {
  if (r?.ok) return null
  return r?.message || '没能打开话术记录文件夹'
}

// ---------- 百应页面放进独立窗口（试验） ----------

export const PAGE_WINDOW_NOTE =
  '打开后，百应页面不再嵌在左边，而是单独一个窗口，可以收到后台：收到后台后软件照常读页面、照常点，你看到的是控制台。在控制台上点‘查看百应页面’可以随时调出来，调出时软件会自动暂停。重开软件后生效。'

export const PAGE_WINDOW_CONFIRM = '这是试验功能。打开并重开后，软件会变成两个窗口。发现任何不对，回到这里关掉并重开，就恢复成原来的样子。'

/** 这次启动百应页面在哪 */
export function pageWindowText(s: AppSettingsStatus): string {
  return s.pageWindowActive ? '现在：独立窗口' : '现在：嵌在左边'
}
