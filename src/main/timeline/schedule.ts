/**
 * 直播脚本的纯计算：规则在什么时候到点、到点后交给引擎的请求长什么样。
 * 不碰定时器、不碰引擎，方便测试。
 */
import type { ActionKind, ActionRequest, EngineState, FeatureId, Product, SessionConfig, TimelineRule, TimelineTrigger } from '@shared/types'

export const MINUTE = 60_000

export const FEATURE_OF: Record<ActionKind, FeatureId> = {
  explain: 'F2',
  explainPop: 'F2',
  flashStart: 'F1',
  flashEnd: 'F1',
  grantLuckyBag: 'F3',
  grantCoupon: 'F3',
  prompterNotice: 'F4',
  replyComment: 'F4'
}

/** 按时间触发的规则的一次到点：k 是“第几次”（从 0 数），due 是毫秒时间戳 */
export interface TimedOccurrence {
  k: number
  due: number
}

/** 按时间触发的规则，在 [from, to] 里的所有到点 */
export function timedOccurrences(trigger: TimelineTrigger, liveStartedAt: number, from: number, to: number): TimedOccurrence[] {
  if (to < from) return []
  if (trigger.type === 'atMinute') {
    const due = liveStartedAt + trigger.minute * MINUTE
    return due >= from && due <= to ? [{ k: 0, due }] : []
  }
  if (trigger.type === 'everyMinutes') {
    const step = trigger.minutes * MINUTE
    if (!(step > 0)) return []
    // 不写起始分钟时，第一次在开播后 N 分钟（而不是一开播就发）
    const base = liveStartedAt + (trigger.startMinute ?? trigger.minutes) * MINUTE
    const first = Math.max(0, Math.ceil((from - base) / step))
    const out: TimedOccurrence[] = []
    for (let k = first; ; k++) {
      const due = base + k * step
      if (due > to) break
      out.push({ k, due })
    }
    return out
  }
  return []
}

/** 只要时刻 */
export function timedDueTimes(trigger: TimelineTrigger, liveStartedAt: number, from: number, to: number): number[] {
  return timedOccurrences(trigger, liveStartedAt, from, to).map((o) => o.due)
}

export const isTimed = (t: TimelineTrigger): boolean => t.type === 'atMinute' || t.type === 'everyMinutes'

export function productLabel(p: Product): string {
  return `${p.cartIndex} 号${p.shortName ?? p.title}`
}

export function triggerText(trigger: TimelineTrigger, products: Product[]): string {
  switch (trigger.type) {
    case 'atMinute':
      return `开播第 ${trigger.minute} 分钟`
    case 'everyMinutes':
      return `每 ${trigger.minutes} 分钟${trigger.startMinute !== undefined ? `（从第 ${trigger.startMinute} 分钟起）` : ''}`
    case 'onlineAbove':
      return `在线人数超过 ${trigger.count}`
    case 'onProduct': {
      const p = products.find((x) => x.id === trigger.productId)
      return `讲到 ${p ? productLabel(p) : `商品 ${trigger.productId}`}`
    }
  }
}

const yuan = (n: number | undefined): string => (n === undefined ? '?' : String(n))

/** 'main' 是规则本身的动作；'end' 是带持续时间的秒杀到时间后自动恢复原价 */
export type Phase = 'main' | 'end'

export type BuildResult = { ok: true; request: ActionRequest } | { ok: false; skip: true; why: string } | { ok: false; skip: false; why: string }

/**
 * 把一条规则变成交给引擎的请求。
 * - ok:false skip:true  功能被关掉（档位 off），安静跳过
 * - ok:false skip:false 规则配得不对（商品不存在、没填福袋名……），要告警
 */
export function buildRequest(rule: TimelineRule, phase: Phase, config: SessionConfig, levels: EngineState['levels']): BuildResult {
  const kind: ActionKind = phase === 'end' ? 'flashEnd' : rule.action.kind
  const feature = FEATURE_OF[kind]
  let level: ActionRequest['level'] = 'hint'
  if (feature === 'F1' || feature === 'F2' || feature === 'F3') {
    const l = levels[feature]
    if (l === 'off') return { ok: false, skip: true, why: `${feature} 已关闭` }
    level = l
  }
  const when = phase === 'end' ? `「${rule.name}」到时间` : triggerText(rule.trigger, config.products)
  const base = { kind, feature, level, reason: { type: 'timeline' as const, ruleId: rule.id, ruleName: rule.name } }
  const fail = (why: string): BuildResult => ({ ok: false, skip: false, why })

  const needsProduct = kind === 'explain' || kind === 'flashStart' || kind === 'flashEnd'
  const product = rule.action.productId ? config.products.find((p) => p.id === rule.action.productId) : undefined
  if (needsProduct && !product) return fail(rule.action.productId ? `商品表里没有商品 ${rule.action.productId}` : '没有选商品')

  switch (kind) {
    case 'explain': {
      const p = product!
      return { ok: true, request: { ...base, productId: p.id, cartIndex: p.cartIndex, summary: `讲解 ${productLabel(p)}（${when}）` } }
    }
    case 'flashStart': {
      const p = product!
      const toPrice = rule.action.toPrice ?? p.flashPrice
      if (toPrice === undefined) return fail(`${productLabel(p)} 没有秒杀价`)
      const toStock = rule.action.toStock ?? p.flashStock
      const req: ActionRequest = { ...base, productId: p.id, cartIndex: p.cartIndex, toPrice, summary: '' }
      if (p.price !== undefined) req.fromPrice = p.price
      if (toStock !== undefined) req.toStock = toStock
      const parts = [`${productLabel(p)} 开始秒杀：${yuan(p.price)} → ${toPrice} 元`]
      if (toStock !== undefined) parts.push(`库存 ${toStock}`)
      if (rule.action.durationMinutes) parts.push(`持续 ${rule.action.durationMinutes} 分钟`)
      req.summary = `${parts.join('，')}（${when}）`
      return { ok: true, request: req }
    }
    case 'flashEnd': {
      const p = product!
      if (p.price === undefined) return fail(`${productLabel(p)} 在商品表里没有价格，不知道恢复成多少`)
      const flash = (phase === 'end' ? rule.action.toPrice : undefined) ?? p.flashPrice
      const req: ActionRequest = { ...base, productId: p.id, cartIndex: p.cartIndex, toPrice: p.price, summary: '' }
      if (flash !== undefined) req.fromPrice = flash
      // 秒杀时改过库存，恢复原价时把库存也改回去（商品表里有库存时）
      if (p.stock !== undefined) req.toStock = p.stock
      req.summary = `${productLabel(p)} 结束秒杀：恢复原价 ${yuan(flash)} → ${p.price} 元${p.stock !== undefined ? `，库存恢复 ${p.stock}` : ''}（${when}）`
      return { ok: true, request: req }
    }
    case 'grantLuckyBag':
    case 'grantCoupon': {
      const name = rule.action.targetName?.trim()
      const what = kind === 'grantLuckyBag' ? '福袋' : '优惠券'
      if (!name) return fail(`没填要发的${what}名称`)
      return { ok: true, request: { ...base, targetName: name, summary: `发放${what}「${name}」（${when}）` } }
    }
    case 'replyComment':
      return fail('回复评论只由评论助手提出，不能写进直播脚本')
    case 'explainPop':
      return fail('续弹讲解卡只由持续讲解发起，不能写进直播脚本')
    case 'prompterNotice': {
      const notice = rule.action.notice?.trim()
      if (!notice) return fail('没填提醒文字')
      return { ok: true, request: { ...base, summary: `提醒主播：${notice}（${when}）` } }
    }
  }
}

/** 把页面上正在讲解的商品对到商品表里的商品 ID */
export function currentExplainProductId(state: EngineState, products: Product[]): string | undefined {
  const cur = state.currentExplain
  if (!cur) return undefined
  if (cur.productId) return cur.productId
  return products.find((p) => p.cartIndex === cur.cartIndex)?.id
}
