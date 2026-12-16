/**
 * 现在讲解的商品 → 商品 ID → 货号 → 素材文件（纯函数，数据都由外面传进来）。
 *
 * 商品 ID 按这个顺序找：
 * 1. 引擎状态里讲解中的商品自带的商品 ID（页面上读到的 “ID: 123”）；
 * 2. 页面商品列表里同一序号那一行读到的商品 ID；
 * 3. 开播配置商品表里同一序号的商品 ID（真实百应页面的行里常常读不到商品 ID，靠这一步）；
 *    按序号自动生成的“kb-3”这种不算；
 * 4. 都没有时，产品信息表里有“商品名称”列、并且和讲解中商品的标题（去掉空白后）一模一样、只有一个商品对得上，就用它。
 * 查不到时不播，给一句提词屏上的提示（不是故障，不告警）。
 */
import type { ProductMediaIndex, ProductMediaFile } from './mediaIndex'
import { pickProductFiles } from './mediaIndex'
import type { ProductMediaType, ProductInfoEntry, ProductMissReason } from './types'

export interface ExplainInfo {
  cartIndex: number
  productId?: string
  title?: string
}

export interface ResolveContext {
  explain: ExplainInfo | undefined
  cart?: ReadonlyArray<{ cartIndex: number; productId?: string; title?: string }>
  products?: ReadonlyArray<{ id: string; cartIndex: number }>
  /** 产品信息表；没导入为 undefined */
  table: ReadonlyMap<string, ProductInfoEntry> | undefined
  index: ProductMediaIndex | undefined
  settings: { types: readonly ProductMediaType[]; folder: string }
}

export interface CurrentProduct {
  cartIndex: number
  title?: string
  productId?: string
  /** 商品 ID 是从哪来的（给运营看） */
  from?: string
}

const realId = (id: string | undefined): string | undefined => {
  const t = id?.trim()
  return t && !/^kb-/.test(t) ? t : undefined
}

const squash = (s: string): string => s.normalize('NFKC').replace(/\s+/g, '').toLowerCase()

export function currentProduct(ctx: Pick<ResolveContext, 'explain' | 'cart' | 'products' | 'table'>): CurrentProduct | undefined {
  const ex = ctx.explain
  if (!ex) return undefined
  const row = ctx.cart?.find((r) => r.cartIndex === ex.cartIndex)
  const title = ex.title ?? row?.title
  const base = { cartIndex: ex.cartIndex, ...(title ? { title } : {}) }
  const fromPage = realId(ex.productId)
  if (fromPage) return { ...base, productId: fromPage, from: '页面上讲解中的商品' }
  const fromRow = realId(row?.productId)
  if (fromRow) return { ...base, productId: fromRow, from: '页面商品列表' }
  const fromConfig = realId(ctx.products?.find((p) => p.cartIndex === ex.cartIndex)?.id)
  if (fromConfig) return { ...base, productId: fromConfig, from: '开播配置的商品表' }
  if (title && ctx.table) {
    const t = squash(title)
    const hits = [...ctx.table.values()].filter((e) => e.title && squash(e.title) === t)
    if (hits.length === 1) return { ...base, productId: hits[0]!.productId, from: '产品信息表里的商品名称（和页面标题一样）' }
  }
  return base
}

export type ProductResolution =
  | {
      ok: true
      cartIndex: number
      productId: string
      title?: string
      code: string
      codeKind: 'sku' | 'spu'
      files: ProductMediaFile[]
      type?: ProductMediaType
      entry: ProductInfoEntry
    }
  | { ok: false; reason: ProductMissReason; hint: string; detail: string; cartIndex?: number; productId?: string; code?: string; entry?: ProductInfoEntry }

export const linkLabel = (cartIndex: number): string => `${cartIndex} 号链接`

/**
 * fallbackEntry：产品信息表里没有时，兜底查询（以后接万里牛）查到的结果；没查或没查到不填。
 */
export function resolveProductMedia(ctx: ResolveContext, type: ProductMediaType | undefined, fallbackEntry?: ProductInfoEntry | null): ProductResolution {
  const cur = currentProduct(ctx)
  if (!cur) return { ok: false, reason: 'notExplaining', hint: '现在没在讲解商品，没有可播的素材', detail: '现在没有讲解中的商品' }
  const link = linkLabel(cur.cartIndex)
  if (!cur.productId) {
    return {
      ok: false,
      reason: 'noProductId',
      hint: `${link}读不到商品 ID，找不到素材`,
      detail: `${link}：页面上读不到商品 ID，开播配置的商品表里也没有这个序号的商品 ID`,
      cartIndex: cur.cartIndex
    }
  }
  const base = { cartIndex: cur.cartIndex, productId: cur.productId }
  const entry = ctx.table?.get(cur.productId) ?? fallbackEntry ?? undefined
  if (!entry) {
    if (!ctx.table) return { ok: false, reason: 'noTable', hint: '还没导入产品信息表，找不到素材', detail: `${link}（商品 ID ${cur.productId}）：还没导入产品信息表`, ...base }
    return { ok: false, reason: 'notInTable', hint: `${link}在产品信息表里查不到，没有素材`, detail: `${link}：商品 ID ${cur.productId} 不在产品信息表里`, ...base }
  }
  const code = entry.spu ?? entry.skus[0] ?? ''
  const what = type ? `${type.name}的素材` : '素材'
  if (!ctx.settings.folder || !ctx.index) {
    return { ok: false, reason: 'noFolder', hint: `还没选货号素材文件夹，没有${what}`, detail: ctx.settings.folder ? '货号素材文件夹还没扫描好或读不了' : '还没选货号素材文件夹', ...base, code, entry }
  }
  const picked = pickProductFiles(ctx.index, entry, ctx.settings.types, type)
  if (!('files' in picked)) {
    const codes = [...entry.skus, ...(entry.spu ? [entry.spu] : [])].join('、')
    return {
      ok: false,
      reason: 'noMedia',
      hint: `${link}（${code}）没有${what}`,
      detail: `${link}（商品 ID ${cur.productId}，货号 ${codes}）没有${what}${type && picked.anyFiles ? '（有别的类的素材）' : ''}`,
      ...base,
      code,
      entry
    }
  }
  return { ok: true, ...base, ...(cur.title ? { title: cur.title } : {}), code: picked.code, codeKind: picked.codeKind, files: picked.files, ...(type ? { type } : {}), entry }
}
