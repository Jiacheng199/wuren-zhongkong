/**
 * 配置界面的纯逻辑：排品、规则默认值、脚本模板。不碰 DOM，方便测试。
 */
import type { ActionKind, Product, SessionConfig, TimelineRule } from '@shared/types'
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
 * 直播脚本里能选的动作。“续弹讲解卡”（explainPop）只由引擎的持续讲解发起，不能写进脚本，所以不在这里。
 */
export const RULE_ACTIONS: { kind: Exclude<ActionKind, 'explainPop'>; label: string }[] = [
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
