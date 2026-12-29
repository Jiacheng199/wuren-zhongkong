/** 弹商品信息：正在讲解的是产品信息表里的哪一款，上屏哪些资料。纯函数，数据都由外面传进来 */
import { splitCardFacts } from '@shared/productCard'
import { pageProductId, type ProductCatalog } from '@shared/productCatalog'
import type { CartRow, EngineState, Product } from '@shared/types'
import { STALE_EXPLAIN_MS } from '../comments/replies'
import { buildSessionProducts } from '../comments/sessionProducts'
import { styleNoOf } from '../media/product/resolver'
import type { CardPick } from './productCard'

export interface PickInput {
  explain: EngineState['currentExplain']
  /** 页面上读到的商品列表 */
  cart?: readonly CartRow[]
  /** 商品列表只读到了一部分 */
  cartPartial?: EngineState['cartPartial']
  /** 开播配置里手动填的商品表 */
  products: readonly Product[]
  catalog?: Pick<ProductCatalog, 'resolve' | 'list'>
  now: number
}

/** 正在讲解的那一款和它的资料。认法和评论回复、控制台“资料已对上”的标签一样；分不清就不给，不猜 */
export function pickProductCard({ explain: ex, cart, cartPartial, products, catalog, now }: PickInput): CardPick {
  // 列表没读全：正在讲的可能就在没读到的那几行里，不能说没有
  if (!ex) return { ok: false, message: cart?.length && !cartPartial ? '现在没有正在讲解的商品，没弹' : '还没读到谁在讲解，没弹。在操作台点“读全部商品”，读到再点一次' }
  const n = ex.cartIndex
  const no = (message: string, styleNo?: string): CardPick => ({ ok: false, message, cartIndex: n, ...(styleNo ? { styleNo } : {}) })
  if (ex.unverifiedSince !== undefined && now - ex.unverifiedSince > STALE_EXPLAIN_MS) return no(`有几分钟没在页面上读到 ${n} 号了，没弹。把百应的商品列表滚到 ${n} 号，或在操作台点“读全部商品”，再点一次`)
  const [row, ...others] = (cart ?? []).filter((r) => r.cartIndex === n)
  const exId = pageProductId(ex)
  const rowId = pageProductId(row)
  const differs = exId && rowId ? exId !== rowId : !!ex.title && !!row?.title && ex.title.trim() !== row.title.trim()
  if (others.length > 0 || differs) return no(`商品列表里的 ${n} 号和正在讲解的对不上，分不清是哪一款，没弹`)
  const title = ex.title || row?.title || ''
  const productId = ex.productId ?? row?.productId
  const pageRowId = ex.pageRowId ?? row?.pageRowId
  const [p] = buildSessionProducts({
    products: products.filter((x) => x.cartIndex === n),
    cart: [{ cartIndex: n, title, explaining: true, ...(productId ? { productId } : {}), ...(pageRowId ? { pageRowId } : {}) }],
    ...(catalog ? { catalog } : {})
  })
  if (!p || p.info === 'ambiguous') return no(`${n} 号对上不止一款，分不清，没弹`)
  if (p.info === 'empty') return no('产品信息表还是空的，没弹')
  if (p.info === 'notFound') return no(`产品信息表里没有 ${n} 号这一款，没弹`)
  if (p.info === 'noId') return no(`没认出 ${n} 号是哪一款：页面上没读到商品编号，按标题也没对上，没弹`)
  // facts 就是表里那一款自己的那份，按它找回货号和名称
  const item = p.facts && catalog?.list().find((i) => i.facts === p.facts)
  const codes = item ? [...new Set([styleNoOf(item), ...item.skuCodes])].filter(Boolean) : []
  const styleNo = codes.length > 1 ? `${codes[0]} 等 ${codes.length} 个` : codes[0]
  const facts = splitCardFacts(p.facts ?? [])
  if (facts.key.length + facts.more.length === 0) return no(`产品信息表里有 ${n} 号，但能给主播看的几列都没填，没弹`, styleNo)
  const name = (item?.shortName || item?.title || p.shortName || title).trim()
  return { ok: true, explain: ex, content: { cartIndex: n, name, ...(styleNo ? { styleNo } : {}), ...facts } }
}
