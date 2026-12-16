/**
 * 产品信息表在内存里的查询约定（2026-12-16 定：L 路实现，P 路共用；集成会话管这个文件）。
 * 打开软件时从本机缓存加载好，之后全部同步查内存，不等网络。L 路的实现放 src/main/catalog/。
 *
 * 真实百应的商品行读不到商品编号（CLAUDE.md 第 21 条），所以查找不能只靠 productId：
 * resolve 依次用商品 ID、本场商品表的序号、标题去对；对上不止一条就当没找到，不猜。
 */
export interface CatalogItem {
  /** 货号（款，SPU）：表里的原文，去掉首尾空格 */
  styleNo: string
  /** 这一款下面的 SKU 货号 */
  skuCodes: string[]
  /** 抖音商品 ID；同一款可能挂了几个链接 */
  productIds: string[]
  title: string
  shortName?: string
  /** 表里其余的列：列名 → 原文。给回复评论用，P 路用不到 */
  fields: Record<string, string>
}

export interface CatalogQuery {
  productId?: string
  /** 中控台上的序号。只用本场商品表换算，没有商品表就不用它 */
  cartIndex?: number
  /** 页面上读到的标题 */
  title?: string
}

export type CatalogResolve =
  | { ok: true; item: CatalogItem; by: 'productId' | 'cartIndex' | 'title' }
  /** empty：表还没加载或是空的；notFound：没有这个商品；ambiguous：对上不止一条 */
  | { ok: false; reason: 'empty' | 'notFound' | 'ambiguous' }

export interface CatalogStatus {
  count: number
  /** 这份数据是什么时候导入或更新的（毫秒） */
  updatedAt?: number
  /** 给运营看的来源说明，比如文件名 */
  source?: string
  error?: string
}

export interface ProductCatalog {
  resolve(query: CatalogQuery): CatalogResolve
  getByStyleNo(styleNo: string): CatalogItem | undefined
  list(): readonly CatalogItem[]
  getStatus(): CatalogStatus
  /** 表更新了就调 */
  subscribe(listener: (status: CatalogStatus) => void): () => void
}
