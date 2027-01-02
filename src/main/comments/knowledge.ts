/**
 * 给回复模型挑资料（2026-12-12 定，知识库从飞书表格导入，见 docs/知识库模版.md）：
 * 1. 全店规则（comments.knowledge.text）和通用问答每次都给。
 * 2. 商品资料按需给：评论点了序号 → 那几个序号的商品（最多 3 个）；评论里出现商品短名 / 别名 → 命中的商品（最多 3 个）；
 *    都没有 → 正在讲解的商品；都拿不到 → 只给“序号 + 名字 + 价格”的简表（2000 字以内）。
 *    评论点了序号但本场没有这个号、或者分不清“42 号”说的是链接还是鞋码 → 一个商品都不给（模型按规则不回）。
 *    商品列表没读全（productsComplete 不为 true）时，没见过的号也可能是真链接，不能当成鞋码去答正在讲解的。
 *    本场商品来自 sessionProducts.ts：页面上读到的列表，挂上产品信息表里的公开资料（facts）。
 * 3. “不能说”：全店规则里“不能说”那几行 + 挑出来的商品的 knowledge.avoid，写进提示词作硬约束，本地校验也拦。
 */
import type { ProductFact } from '@shared/productCatalog'
import type { Product } from '@shared/types'
import type { ReplyModelInput, ReplyModelProduct } from './model'
import { extractCartIndexes, normalizeText } from './rules'
import type { StandardAnswer } from './types'

export const MAX_NAME_MATCHES = 3
export const MAX_INDEX_CHARS = 2000
/** 简表放不下时，名字截到几个字：页面标题动辄三十个字，截短了才放得下更多行 */
const MAX_INDEX_NAME = 24

/** 带公开资料的商品；没有 facts 的就是普通商品 */
export type ContextProduct = Product & { facts?: readonly ProductFact[] }

export interface KnowledgeContext {
  /** 全店规则 */
  knowledge?: string
  products?: readonly ContextProduct[]
  /** 本场的商品列表读全了。不知道就不写，当作没读全 */
  productsComplete?: boolean
}

function modelTitle(title: string): string {
  return title.replace(/(?:(?:商品\s*)?id\s*[：:]?\s*)?[0-9０-９]{15,}/gi, '').trim()
}

function toModelProduct(p: ContextProduct, keepFullKnowledge: boolean): ReplyModelProduct {
  const knowledge = p.knowledge && !keepFullKnowledge
    ? Object.fromEntries(Object.entries(p.knowledge).map(([key, value]) => [key, typeof value === 'string' ? value.trim().slice(0, 600) : value]))
    : p.knowledge
  return {
    cartIndex: p.cartIndex,
    title: modelTitle(p.title),
    ...(p.shortName ? { shortName: modelTitle(p.shortName) } : {}),
    ...(p.price !== undefined ? { price: p.price } : {}),
    ...(p.facts?.length ? { facts: p.facts } : {}),
    ...(knowledge ? { knowledge } : {})
  }
}

/** 评论里提到的商品（按短名、别名；长的名字先匹配，最多 3 个） */
export function productsByName<T extends Product>(comment: string, products: readonly T[]): T[] {
  const norm = normalizeText(comment)
  const hits: { p: T; len: number }[] = []
  for (const p of products) {
    const names = [p.shortName, ...(p.aliases ?? [])].filter((n): n is string => typeof n === 'string').map(normalizeText).filter((n) => n.length >= 2)
    const best = names.filter((n) => norm.includes(n)).sort((a, b) => b.length - a.length)[0]
    if (best) hits.push({ p, len: best.length })
  }
  return hits
    .sort((a, b) => b.len - a.len || a.p.cartIndex - b.p.cartIndex)
    .slice(0, MAX_NAME_MATCHES)
    .map((h) => h.p)
}

/** 简表：每个商品一行“N 号：名字，价格 X 元”，控制在 2000 字内 */
export function productIndexText(products: readonly Product[], maxName = Infinity): string {
  const lines: string[] = []
  let total = 0
  for (const p of [...products].sort((a, b) => a.cartIndex - b.cartIndex)) {
    const price = typeof p.price === 'number' && Number.isFinite(p.price) ? `，价格 ${p.price} 元` : ''
    const title = modelTitle(p.shortName || p.title)
    const name = title.length > maxName ? `${title.slice(0, maxName)}…` : title
    const line = `${p.cartIndex} 号：${name}${price}`
    if (total + line.length + 1 > MAX_INDEX_CHARS) {
      if (maxName === Infinity) return productIndexText(products, MAX_INDEX_NAME)
      break
    }
    lines.push(line)
    total += line.length + 1
  }
  return lines.join('\n')
}

const AVOID_PREFIX = /^(不能说|不要说|不准说|禁止说|别说|不说|不能提|不要提|不提|不能承诺|不要承诺|不承诺|禁用词?|不能用)[:：]?\s*/

/** 把“不能说”的原话拆成一条一条（顿号、逗号、分号、换行隔开） */
export function splitAvoid(text: string | undefined): string[] {
  if (typeof text !== 'string') return []
  return text
    .split(/[、，,；;\n\r。/|]+/)
    .map((s) => s.replace(/^[\s\-•·*\d.、)）]+/, '').replace(/^["“'‘]+|["”'’]+$/g, '').trim())
    .filter((s) => s.length >= 2)
}

/** 全店规则里“不能说”的那几行（“不能说的话：……”“禁用词：……”） */
export function shopAvoidText(knowledge: string | undefined): string[] {
  if (typeof knowledge !== 'string') return []
  const out: string[] = []
  for (const line of knowledge.split(/\r?\n/)) {
    const m = /^\s*([^:：]{0,20}(不能说|禁用|禁止|不能提|不能承诺)[^:：]{0,20})[:：](.+)$/.exec(line)
    if (m) out.push(m[3]!.trim())
  }
  return out
}

/** 本地校验用的词：每条原样拦；“不能说 xx / 不承诺 xx”这类带前缀的，也拦掉前缀后面的部分 */
export function avoidWords(avoid: readonly string[]): string[] {
  const words = new Set<string>()
  for (const raw of avoid) {
    for (const item of splitAvoid(raw)) {
      words.add(item)
      const bare = item.replace(AVOID_PREFIX, '').trim()
      if (bare.length >= 2) words.add(bare)
    }
  }
  return [...words]
}

export interface BuiltModelInput {
  input: ReplyModelInput
  /** 本地校验要拦的词 */
  avoid: string[]
}

function localProducts(comment: string, ctx: KnowledgeContext, currentExplain?: { cartIndex: number }) {
  const products = ctx.products ?? []
  let picked: ContextProduct[] = []
  let index: string | undefined
  const asked = extractCartIndexes(comment, new Set(products.map((p) => p.cartIndex)), ctx.productsComplete)
  if (asked.indexes.length > 0 || asked.unsure) {
    // 点了序号：只给点到的（最多 3 个）；本场没有就一个都不给，不拿正在讲解的顶替
    picked = asked.indexes.slice(0, MAX_NAME_MATCHES).flatMap((n) => products.filter((p) => p.cartIndex === n).slice(0, 1))
  } else {
    picked = productsByName(comment, products)
    if (picked.length === 0 && currentExplain) picked = products.filter((p) => p.cartIndex === currentExplain.cartIndex).slice(0, 1)
    if (picked.length === 0 && products.length > 0) index = productIndexText(products)
  }
  return { picked, index }
}

/** 共享库已经按整场商品判过一次，不能用过滤后的单款列表重新判断鞋码和链接号。 */
export function buildModelInput(
  comment: string,
  answers: readonly StandardAnswer[],
  ctx: KnowledgeContext | { knowledge: string; selected: ContextProduct[]; avoid: string[] },
  currentExplain?: { cartIndex: number; title?: string }
): BuiltModelInput {
  const shopRules = typeof ctx.knowledge === 'string' ? ctx.knowledge : ''
  const selected = 'selected' in ctx
  const { picked, index } = selected ? { picked: ctx.selected, index: undefined } : localProducts(comment, ctx, currentExplain)
  const avoidTexts = [...(selected ? ctx.avoid : []), ...shopAvoidText(shopRules)]
  for (const p of picked) if (p.knowledge?.avoid?.trim()) avoidTexts.push(p.knowledge.avoid)
  const avoidList = avoidTexts.flatMap(splitAvoid)
  return {
    input: {
      comment,
      knowledge: shopRules,
      answers: answers
        .filter((a) => a.enabled !== false && a.answer.trim() !== '')
        .map((a) => ({
          answer: a.answer.trim(),
          ...(a.keywords ? { keywords: a.keywords.filter((k) => k.trim() !== '*') } : {}),
          ...(a.cartIndex !== undefined ? { cartIndex: a.cartIndex } : {})
        })),
      products: picked.map((p) => toModelProduct(p, selected)),
      ...(index ? { productIndex: index } : {}),
      ...(currentExplain ? { currentExplain: {
        cartIndex: currentExplain.cartIndex,
        ...(currentExplain.title ? { title: modelTitle(currentExplain.title) } : {})
      } } : {}),
      ...(avoidList.length > 0 ? { avoid: avoidList } : {})
    },
    avoid: avoidWords(avoidTexts)
  }
}
