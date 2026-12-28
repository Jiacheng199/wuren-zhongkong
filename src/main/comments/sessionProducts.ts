/**
 * 本场商品 = 百应页面上读到的商品列表，按商品 ID（读得到时）、手动商品表、标题挂上产品信息表里的资料。
 * 只用来给回复模型挑资料和在配置页显示；不写回开播配置，不影响讲解、改价按哪张表认商品（CLAUDE.md 第 21 条）。
 */
import type { CatalogResolve, CatalogStatus, ProductCatalog, ProductFact, ProductInfoStatus, SessionProductsView } from '@shared/productCatalog'
import type { CartRow, Product } from '@shared/types'
import { titlesMatch } from '../executor/flash'

export interface SessionProduct extends Product {
  /** 产品信息表里的公开资料；没挂上就没有 */
  facts?: readonly ProductFact[]
  /** 产品信息挂上没有、没挂上是为什么 */
  info: ProductInfoStatus
}

export interface SessionProductsInput {
  /** 开播配置里手动填的商品表（可以是空的） */
  products: readonly Product[]
  /** 页面上读到的商品列表（EngineState.cart） */
  cart?: readonly CartRow[]
  catalog?: Pick<ProductCatalog, 'resolve'>
}

/**
 * 手动表的这一行和页面上这个序号是不是同一个商品。两边都有商品 ID 就按 ID；页面标题没读到时没法比，当作同一个。
 * 对不上就按页面的来：序号已经换成别的商品，手动表里的标题、价格、知识都不能用。
 */
function sameProduct(manual: Product, row: CartRow): boolean {
  if (row.productId && /^\d{15,}$/.test(manual.id)) return manual.id === row.productId
  return !row.title.trim() || titlesMatch(manual.title, row.title)
}

export function buildSessionProducts(input: SessionProductsInput): SessionProduct[] {
  const cart = new Map<number, CartRow | null>()
  for (const r of input.cart ?? []) cart.set(r.cartIndex, cart.has(r.cartIndex) ? null : r)
  const table = new Map<number, Product | null>()
  for (const p of input.products) table.set(p.cartIndex, table.has(p.cartIndex) ? null : p)
  const out: SessionProduct[] = []
  for (const cartIndex of [...new Set([...cart.keys(), ...table.keys()])].sort((a, b) => a - b)) {
    const row = cart.get(cartIndex)
    const manual = table.get(cartIndex)
    // 序号重复：分不清是哪个，不给
    if (row === null || manual === null) continue
    const base = manual && (!row || sameProduct(manual, row)) ? manual : undefined
    if (!base && !row) continue
    const product: Product = base ?? { id: row!.productId ?? '', cartIndex, title: row!.title, aliases: [] }
    let hit: CatalogResolve = { ok: false, reason: 'empty' }
    if (input.catalog) {
      // 页面标题常带“【秒杀】”之类的前后缀，信息表里查不到时改用手动表的标题（上面已经确认是同一个商品）
      const byPageTitle = row?.title ? input.catalog.resolve({ title: row.title }) : undefined
      const title = base && (!byPageTitle || (!byPageTitle.ok && byPageTitle.reason === 'notFound')) ? base.title : row?.title
      hit = input.catalog.resolve({
        ...(row?.productId ? { productId: row.productId } : {}),
        ...(base ? { cartIndex } : {}),
        ...(title ? { title } : {})
      })
      // 页面的行标识刚好就是表里的某个商品 ID：19 位一模一样，不会是巧合。只用来查资料，不用来点击
      if (row?.pageRowId && (hit.ok || hit.reason === 'notFound')) {
        const byRow = input.catalog.resolve({ productId: row.pageRowId })
        if (byRow.ok && byRow.by === 'productId') hit = hit.ok && hit.item !== byRow.item ? { ok: false, reason: 'ambiguous' } : byRow
      }
    }
    out.push({ ...product, info: hit.ok ? 'linked' : hit.reason, ...(hit.ok && hit.item.facts?.length ? { facts: hit.item.facts } : {}) })
  }
  return out
}

/** 给开播配置“商品”页看的：只有序号、页面标题、资料，不带商品 ID 和手动表里的价格 */
export function sessionProductsView(products: readonly SessionProduct[], catalog: CatalogStatus): SessionProductsView {
  const rows = products.map((p) => ({ cartIndex: p.cartIndex, title: p.title, info: p.info, ...(p.facts ? { facts: p.facts } : {}) }))
  return { rows, linked: rows.filter((r) => r.info === 'linked').length, catalog }
}
