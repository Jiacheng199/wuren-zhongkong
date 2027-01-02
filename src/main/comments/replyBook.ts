import { pageProductId, SHOP_PRODUCT_ID } from '@shared/productCatalog'
import type { ReplyQA, ReplyShop, ReplySnapshot } from '@shared/replyBook'
import type { EngineState, Product } from '@shared/types'
import { buildModelInput, productsByName, shopAvoidText } from './knowledge'
import { MAX_ANSWERS } from './model'
import type { ReplyContext } from './replies'
import { extractCartIndexes, normalizeText } from './rules'
import { productsFor } from './sessionProducts'
import type { StandardAnswer } from './types'

/** 多款都叫“皮鞋”时，“2号的皮鞋”只问一款，“2号和皮鞋”仍有歧义。 */
function qualifiedAlias(comment: string, index: number, item: Product, manual: readonly Product[]) {
  const text = normalizeText(comment)
  const names = (p: Product) => [p.shortName ?? '', ...p.aliases].map(normalizeText)
  const matches = new Set(manual.flatMap(names).filter(a => a.length >= 2 && text.includes(a)))
  const [alias] = matches
  if (!alias || matches.size > 1 || !names(item).includes(alias)) return false
  const parts = text.split(alias)
  return parts.length === 2 && (parts[0]!.endsWith(`${index}号`) || parts[0]!.endsWith(`${index}号的`))
}

/** 点号或提到短名时不能改答讲解款。没有明确商品时，只有全场店别一致才用店铺特答。 */
export function replyTarget(comment: string, snapshot: ReplySnapshot, ctx: ReplyContext, state: Pick<EngineState, 'cart' | 'currentExplain' | 'liveStartedAt'>) {
  const current = state.currentExplain
  const products = productsFor(comment, ctx.products ?? [], current?.cartIndex, ctx.productsComplete)
  const indexes = new Set(products.map(p => p.cartIndex))
  const asked = extractCartIndexes(comment, indexes, ctx.productsComplete)
  if (asked.unsure || asked.indexes.length > 1) return
  const manual = ctx.manualProducts ?? products
  const named = productsByName(comment, manual)
  let explicit = asked.indexes[0]
  let item = named[0]
  if (named.length > 1) {
    if (explicit === undefined) return
    const pageId = products.find(p => p.cartIndex === explicit)?.pageId
    item = manual.find(p => p.id === pageId)
    if (!item || !qualifiedAlias(comment, explicit, item, manual)) return
  }
  if (item) {
    // 只有真实商品 ID 能跨号认款。手动表没填编号时，沿用本场商品已核对过的同一行。
    const { id, cartIndex } = item
    const matches = SHOP_PRODUCT_ID.test(id)
      ? products.filter(p => p.pageId === id)
      : products.filter(p => p.cartIndex === cartIndex && p.id === id)
    const index = matches[0]?.cartIndex
    if (index === undefined || matches.length > 1 || (explicit !== undefined && explicit !== index)) return
    explicit = index
  }
  if (explicit === undefined && (current?.unverifiedSince !== undefined || /(?:[上下前后]一|刚才那)[个款双件条]/.test(normalizeText(comment)))) return
  const cartIndex = explicit ?? current?.cartIndex
  const hits = products.filter(p => p.cartIndex === cartIndex)
  const product = hits[0]
  const id = product?.pageId
  let shop: ReplyShop | undefined
  if (cartIndex !== undefined) {
    if (hits.length !== 1 || product?.unverified || !id || !SHOP_PRODUCT_ID.test(id)) return
    const rows = state.cart?.filter(row => row.cartIndex === cartIndex) ?? []
    if (rows.length > 1 || (pageProductId(rows[0]) ?? id) !== id) return
    if (current?.cartIndex === cartIndex && (pageProductId(current) ?? id) !== id) return
    shop = snapshot.shops[id]
  } else {
    const shops = new Set(products.map(p => p.pageId && !p.unverified ? snapshot.shops[p.pageId] : undefined))
    const conflicts = indexes.size !== products.length || state.cart?.some(r => !indexes.has(r.cartIndex))
    if (!conflicts && shops.size === 1) shop = shops.values().next().value
  }
  const avoid = shopAvoidText(ctx.knowledge)
  if (product?.knowledge?.avoid) avoid.push(product.knowledge.avoid)
  for (const p of ctx.manualProducts ?? []) {
    const word = p.knowledge?.avoid
    if (p.id === id && word && !avoid.includes(word)) avoid.push(word)
  }
  const explaining = !!current && current.cartIndex === cartIndex && current.unverifiedSince === undefined
  const key = JSON.stringify([snapshot.rev, state.liveStartedAt, id, cartIndex, shop, product?.price, product?.facts, avoid])
  return { product, shop, avoid, explaining, key }
}

export function bookReply(comment: string, snapshot: ReplySnapshot, target: NonNullable<ReturnType<typeof replyTarget>>) {
  const { product, shop, avoid, explaining } = target
  const { book } = snapshot
  const entryIndex = product ? book.entries.findIndex(e => e.one === product.pageId || e.two === product.pageId) : -1
  const entry = book.entries[entryIndex]
  const cartIndex = product?.cartIndex
  const norm = normalizeText(comment)
  const hits: StandardAnswer[] = []
  const related: StandardAnswer[] = []
  const overridden = new Set<string>()
  function add(rows: ReplyQA[], index: number) {
    for (const [i, row] of rows.entries()) {
      const answer = (shop && row[shop]) || row.answer
      if (!answer) continue
      const keywords = row.keywords.map(normalizeText)
      if (index < 0 && keywords.some(k => overridden.has(k))) continue
      const list = keywords.some(k => norm.includes(k)) ? hits : related
      list.push({ id: `shared-${index + 1}-${i + 1}`, keywords: row.keywords, answer, cartIndex })
      if (index >= 0) for (const k of keywords) overridden.add(k)
    }
  }
  if (entry) add(entry.answers, entryIndex)
  add(book.answers, -1)
  const built = buildModelInput(comment, [...hits, ...related].slice(0, MAX_ANSWERS), {
    knowledge: book.text,
    selected: product ? [{ ...product, knowledge: entry?.knowledge }] : [],
    avoid
  }, explaining && product ? { cartIndex: product.cartIndex, title: product.title } : undefined)
  return { built, answers: hits, cartIndex }
}
