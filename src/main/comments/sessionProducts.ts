/**
 * 本场商品 = 百应页面上读到的商品列表，先按页面这一行的商品编号、再按手动商品表和标题，挂上产品信息表里的资料。
 * 只用来给回复模型挑资料和在配置页显示；不写回开播配置，不影响讲解、改价按哪张表认商品（CLAUDE.md 第 21 条）。
 */
import { pageProductId, type CatalogResolve, type CatalogStatus, type ProductCatalog, type ProductFact, type ProductInfoStatus, type SessionProductsView } from '@shared/productCatalog'
import type { CartRow, EngineState, Product } from '@shared/types'
import { titlesMatch } from '../executor/flash'
import { extractCartIndexes } from './rules'

export interface SessionProduct extends Product {
  /** 产品信息表里的公开资料；没挂上就没有 */
  facts?: readonly ProductFact[]
  /** 产品信息挂上没有、没挂上是为什么 */
  info: ProductInfoStatus
  /** 页面这一行的商品编号；不给模型 */
  pageId?: string
  /** 讲解行没核实、列表里也没有它：序号可能已经移位，只能用来答“正在讲的这一款”（productsFor） */
  unverified?: true
}

export interface SessionProductsInput {
  /** 开播配置里手动填的商品表（可以是空的） */
  products: readonly Product[]
  /** 页面上读到的商品列表（EngineState.cart） */
  cart?: readonly CartRow[]
  /** 正在讲解的那一行。列表刚清空重读时它不在 cart 里，用这里钉住的编号认；太久没核实的由外面去掉。没核实的另出一行，标 unverified */
  explain?: EngineState['currentExplain']
  catalog?: Pick<ProductCatalog, 'resolve'>
}

export function buildSessionProducts(input: SessionProductsInput): SessionProduct[] {
  const cart = new Map<number, CartRow | null>()
  for (const r of input.cart ?? []) cart.set(r.cartIndex, cart.has(r.cartIndex) ? null : r)
  const ex = input.explain
  const exId = pageProductId(ex)
  let unverified: CartRow | undefined
  if (ex?.title && exId) {
    const row = cart.get(ex.cartIndex)
    const pinned: CartRow = { cartIndex: ex.cartIndex, title: ex.title, explaining: true, ...(ex.productId ? { productId: ex.productId } : {}), ...(ex.pageRowId ? { pageRowId: ex.pageRowId } : {}) }
    if (ex.unverifiedSince === undefined) {
      if (row !== null) cart.set(ex.cartIndex, pinned)
    } else if (row === undefined) {
      unverified = pinned
    } else if (row && (pageProductId(row) ?? exId) !== exId) {
      // 讲解行没核实，又和列表里的编号矛盾：分不清，不给
      cart.set(ex.cartIndex, null)
    }
  }
  const table = new Map<number, Product | null>()
  for (const p of input.products) table.set(p.cartIndex, table.has(p.cartIndex) ? null : p)
  const one = (cartIndex: number, row: CartRow | null | undefined): SessionProduct | undefined => {
    const manual = table.get(cartIndex)
    // 序号重复：分不清是哪个，不给
    if (row === null || manual === null) return undefined
    // 页面明确标着的编号优先；真实百应没有，用行标识
    const pageId = row?.productId ?? pageProductId(row)
    const manualId = pageProductId({ productId: manual?.id })
    // 页面上这个序号已经换成别的商品（标题对不上，或者编号不是同一个）：手动表里的标题、价格、知识都不能用
    let base = manual && (!row || titlesMatch(manual.title, row.title)) && !(pageId && manualId && pageId !== manualId) ? manual : undefined
    if (!base && !row) return undefined
    const title = row?.title ?? base?.title
    let hit: CatalogResolve = { ok: false, reason: 'empty' }
    if (input.catalog) {
      hit = input.catalog.resolve({ ...(pageId ? { productId: pageId } : {}), ...(base ? { cartIndex } : {}), ...(title ? { title } : {}) })
      if (hit.ok && hit.by === 'productId' && base) {
        // 标题一样、手动表的货号却是另一款：同样是没跟着换品，价格、知识也不用
        const other = input.catalog.resolve({ cartIndex })
        if (other.ok && other.item !== hit.item) base = undefined
      } else if (!hit.ok && hit.reason === 'ambiguous' && pageId) {
        // 编号读到了、表里没有它，而手动表或标题指向另一款：是“表里没有”，不是“对上不止一个”
        const byId = input.catalog.resolve({ productId: pageId })
        if (!byId.ok) hit = byId
      }
    }
    const product: Product = base ?? { id: row?.productId ?? '', cartIndex, title: title ?? '', aliases: [] }
    const info = hit.ok ? 'linked' : hit.reason === 'notFound' && !pageId ? 'noId' : hit.reason
    return { ...product, info, ...(pageId ? { pageId } : {}), ...(hit.ok && hit.item.facts?.length ? { facts: hit.item.facts } : {}) }
  }
  const out = [...new Set([...cart.keys(), ...table.keys()])].flatMap((i) => one(i, cart.get(i)) ?? [])
  const loose = unverified && one(unverified.cartIndex, unverified)
  if (loose) out.push({ ...loose, unverified: true })
  return out.sort((a, b) => a.cartIndex - b.cartIndex)
}

/** 答这一条评论能用哪些商品：没核实的讲解行只在没点号码时用，这时它顶掉手动表里同一个号的 */
export function productsFor<T extends Product & { unverified?: true }>(comment: string, products: readonly T[], explainIndex: number | undefined): readonly T[] {
  const loose = products.find((p) => p.unverified)
  if (!loose) return products
  const listed = products.filter((p) => !p.unverified)
  const asked = extractCartIndexes(comment, new Set(listed.map((p) => p.cartIndex)))
  if (loose.cartIndex !== explainIndex || asked.unsure || asked.indexes.length > 0) return listed
  return [loose, ...listed.filter((p) => p.cartIndex !== loose.cartIndex)]
}

/** 反馈里的一行，只写个数：看真机上行标识还是不是商品 ID（RD-0092）。所以只数按编号对上的，手动表、标题对上的不算 */
export function pageIdSummary(cart: readonly CartRow[] | undefined, catalog: Pick<ProductCatalog, 'resolve' | 'getStatus'> | undefined): string {
  const ids = (cart ?? []).flatMap((r) => r.productId ?? pageProductId(r) ?? [])
  const hits = ids.filter((productId) => catalog?.resolve({ productId }).ok).length
  return `本场商品：页面 ${cart?.length ?? 0} 个，读到编号 ${ids.length} 个，按编号对上产品信息 ${hits} 个（表里 ${catalog?.getStatus().count ?? 0} 个）`
}

/** 给开播配置“商品”页看的：序号、页面标题、资料，不带手动表里的价格；表里没有的带上商品 ID，方便补飞书 */
export function sessionProductsView(products: readonly SessionProduct[], catalog: CatalogStatus): SessionProductsView {
  // 一个号只列一行：有没核实的讲解行时列它，控制台的标签说的就是正在讲的那一款
  const shown = products.filter((p) => p.unverified || !products.some((q) => q.unverified && q.cartIndex === p.cartIndex))
  const rows = shown.map((p) => ({ cartIndex: p.cartIndex, title: p.title, info: p.info, ...(p.facts ? { facts: p.facts } : {}), ...(p.info === 'notFound' && p.pageId ? { productId: p.pageId } : {}) }))
  return { rows, withId: shown.filter((p) => p.pageId).length, linked: rows.filter((r) => r.info === 'linked').length, catalog }
}
