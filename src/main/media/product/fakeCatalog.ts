/** 单元测试用的假产品信息表（L 路的 ProductCatalog 还没做好，按 src/shared/productCatalog.ts 的约定写一个最简单的） */
import type { CatalogItem, CatalogQuery, CatalogResolve, CatalogStatus, ProductCatalog } from '@shared/productCatalog'

export function catalogItem(styleNo: string, skuCodes: string[] = [], patch: Partial<CatalogItem> = {}): CatalogItem {
  return { styleNo, skuCodes, productIds: [], title: styleNo, fields: {}, ...patch }
}

/** byCart：本场商品表“序号 → 货号”（真实的由 L 路用开播配置的商品表换算） */
export function fakeCatalog(items: CatalogItem[], byCart: Record<number, string> = {}): ProductCatalog & { queries: CatalogQuery[]; items: CatalogItem[]; emit(): void } {
  const listeners = new Set<(s: CatalogStatus) => void>()
  const queries: CatalogQuery[] = []
  const status = (): CatalogStatus => ({ count: items.length, source: '假表.xlsx', updatedAt: 1 })
  const one = (hits: CatalogItem[], by: 'productId' | 'cartIndex' | 'title'): CatalogResolve | undefined =>
    hits.length === 1 ? { ok: true, item: hits[0]!, by } : hits.length > 1 ? { ok: false, reason: 'ambiguous' } : undefined
  const c = {
    items,
    queries,
    resolve(q: CatalogQuery): CatalogResolve {
      queries.push(q)
      if (!items.length) return { ok: false, reason: 'empty' }
      if (q.productId) {
        const r = one(items.filter((i) => i.productIds.includes(q.productId!)), 'productId')
        if (r) return r
      }
      if (q.cartIndex !== undefined && byCart[q.cartIndex]) {
        const r = one(items.filter((i) => i.styleNo === byCart[q.cartIndex!]), 'cartIndex')
        if (r) return r
      }
      if (q.title) {
        const r = one(items.filter((i) => i.title === q.title), 'title')
        if (r) return r
      }
      return { ok: false, reason: 'notFound' }
    },
    getByStyleNo: (s: string) => items.find((i) => i.styleNo === s),
    list: () => items,
    getStatus: status,
    subscribe(l: (s: CatalogStatus) => void) {
      listeners.add(l)
      return () => void listeners.delete(l)
    },
    emit() {
      for (const l of listeners) l(status())
    }
  }
  return c
}
