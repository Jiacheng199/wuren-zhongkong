/**
 * 现在讲解的商品 → 产品信息表（ProductCatalog）→ 货号 → 素材文件（纯函数，数据都由外面传进来）。
 *
 * 查表时把商品 ID、序号、标题一起交给 catalog.resolve，由它依次去对。真实百应的商品行没有写明商品 ID，
 * 用这一行的行标识（就是抖店商品 ID，见 pageProductId）；它只用来查表，不写进结果和说明，免得进了日志。
 * 表没接上、是空的、没有这个商品、对上不止一条，都按“没有相关素材”处理，不猜。
 * 查不到时不播，给一句主播大屏上的提示（不是故障，不告警）。
 */
import { pageProductId, type CatalogItem, type CatalogQuery, type ProductCatalog } from '@shared/productCatalog'
import { pickProductFiles, type ProductMediaFile, type ProductMediaIndex } from './mediaIndex'
import type { ProductMediaType, ProductMissReason } from './types'

export interface ExplainInfo {
  cartIndex: number
  productId?: string
  pageRowId?: string
  title?: string
}

export interface ResolveContext {
  explain: ExplainInfo | undefined
  /** 页面上读到的商品列表（讲解中那一行的标题、商品 ID 可能在这里） */
  cart?: ReadonlyArray<ExplainInfo>
  catalog: ProductCatalog | undefined
  index: ProductMediaIndex | undefined
  unavailable?: string
  settings: { types: readonly ProductMediaType[]; folder: string }
}

export type ProductResolution =
  | {
      ok: true
      cartIndex: number
      productId?: string
      title?: string
      code: string
      codeKind: 'sku' | 'spu'
      files: ProductMediaFile[]
      type?: ProductMediaType
      item: CatalogItem
    }
  | { ok: false; reason: ProductMissReason; hint: string; detail: string; cartIndex?: number; productId?: string; code?: string }

export const linkLabel = (cartIndex: number): string => `${cartIndex} 号链接`

const realId = (id: string | undefined): string | undefined => {
  const t = id?.trim()
  return t && !/^kb-/.test(t) ? t : undefined
}

const idOf = (r: ExplainInfo | undefined): string | undefined => realId(r?.productId) ?? pageProductId({ pageRowId: r?.pageRowId })

/** 现在讲解的商品，拼成查表用的条件 */
export function currentQuery(ctx: Pick<ResolveContext, 'explain' | 'cart'>): CatalogQuery | undefined {
  const ex = ctx.explain
  if (!ex) return undefined
  const rows = ctx.cart?.filter((r) => r.cartIndex === ex.cartIndex)
  if (rows && rows.length > 1) return undefined
  const row = rows?.[0]
  const id = idOf(ex)
  const rowId = idOf(row)
  if (id && rowId && id !== rowId) return undefined
  if (ex.title?.trim() && row?.title?.trim() && ex.title.trim() !== row.title.trim()) return undefined
  const productId = id ?? rowId
  const title = (ex.title ?? row?.title)?.trim()
  return { cartIndex: ex.cartIndex, ...(productId ? { productId } : {}), ...(title ? { title } : {}) }
}

const MISS_DETAIL: Record<'empty' | 'notFound' | 'ambiguous', { reason: ProductMissReason; text: string }> = {
  empty: { reason: 'noCatalog', text: '产品信息表还没加载或是空的' },
  notFound: { reason: 'notFound', text: '产品信息表里没有这个商品' },
  ambiguous: { reason: 'ambiguous', text: '产品信息表里对上了不止一个商品，不猜' }
}

/** 真正的货号。飞书里的货号没填、或者和别的链接重复时，导入拿“ID+商品 ID”占着货号那一格（catalog/feishu.ts），那不是货号 */
export const styleNoOf = (item: Pick<CatalogItem, 'styleNo'>): string => (/^ID\d{15,22}$/.test(item.styleNo) ? '' : item.styleNo)

const describeQuery = (q: CatalogQuery): string => [q.productId ? `商品 ID ${q.productId}` : '', q.title ? `标题“${q.title}”` : ''].filter(Boolean).join('，')

export function resolveProductMedia(ctx: ResolveContext, type: ProductMediaType | undefined): ProductResolution {
  const q = currentQuery(ctx)
  const what = type ? `${type.name}的素材` : '相关素材'
  if (!q || q.cartIndex === undefined) return { ok: false, reason: 'notExplaining', hint: `现在没在讲解商品，没有${what}`, detail: '现在没有讲解中的商品' }
  const cartIndex = q.cartIndex
  const link = linkLabel(cartIndex)
  // 结果和说明会进日志：只写页面明确标着的商品 ID，从行标识认出来的不写
  const marked = [ctx.explain, ...(ctx.cart ?? [])].some((r) => r?.cartIndex === cartIndex && realId(r.productId) === q.productId)
  const shown: CatalogQuery = { ...q, productId: marked ? q.productId : undefined }
  const base = { cartIndex, ...(shown.productId ? { productId: shown.productId } : {}) }
  const who = `${link}${describeQuery(shown) ? `（${describeQuery(shown)}）` : ''}`
  if (!ctx.catalog) return { ok: false, reason: 'noCatalog', hint: `${link}没有${what}`, detail: `${who}：产品信息表没接上`, ...base }
  const r = ctx.catalog.resolve(q)
  if (!r.ok) {
    const m = MISS_DETAIL[r.reason]
    return { ok: false, reason: m.reason, hint: `${link}没有${what}`, detail: `${who}：${m.text}`, ...base }
  }
  const item = r.item
  const styleNo = styleNoOf(item)
  const code = styleNo || item.skuCodes[0] || ''
  if (!ctx.settings.folder || !ctx.index) {
    const detail = ctx.unavailable ?? (ctx.settings.folder ? '货号素材文件夹还没扫描好或读不了' : '还没选货号素材文件夹')
    return { ok: false, reason: 'noFolder', hint: `${link}没有${what}`, detail, ...base, code }
  }
  const picked = pickProductFiles(ctx.index, { ...(styleNo ? { spu: styleNo } : {}), skus: item.skuCodes }, ctx.settings.types, type)
  if (!('files' in picked)) {
    const codes = [...item.skuCodes, ...(styleNo ? [styleNo] : [])].join('、')
    return {
      ok: false,
      reason: 'noMedia',
      hint: `${link}${code ? `（${code}）` : ''}没有${what}`,
      detail: `${link}（${codes ? `货号 ${codes}` : '没有可用的货号：表里没填，或者和别的链接重复'}）没有${what}${type && picked.anyFiles ? '（有别的类的素材）' : ''}`,
      ...base,
      code
    }
  }
  return { ok: true, ...base, ...(q.title ? { title: q.title } : {}), code: picked.code, codeKind: picked.codeKind, files: picked.files, ...(type ? { type } : {}), item }
}
