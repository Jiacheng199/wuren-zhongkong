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
  /** 表里其余的列：列名 → 原文。可能混着内部列（成本、库存、决策说明……），不能整份给模型 */
  fields: Record<string, string>
  /** 可以给回复模型看的资料：只有 PRODUCT_FACT_COLUMNS 里的列，几个颜色合成一份。没有就不写 */
  facts?: readonly ProductFact[]
}

export interface ProductFact {
  label: string
  value: string
}

/**
 * 可以给回复模型看的列。三处都用这一份白名单：Mac 后台从飞书取列、直播电脑收下来、拼给模型。
 * 不在这里的列（价格、ROI、库存、ERP、工厂货号、淘宝、推进阶段、决策说明……）一律不下发、不给模型。
 * columns 是表头的几种写法，比的时候去掉括号里的说明和空格。
 */
export const PRODUCT_FACT_COLUMNS: readonly { label: string; columns: readonly string[]; unit?: string }[] = [
  { label: '品牌', columns: ['品牌'] },
  { label: '颜色', columns: ['颜色'] },
  { label: '材质', columns: ['材质', '面料'] },
  { label: '鞋面材料', columns: ['鞋面材料'] },
  { label: '内里材料', columns: ['内里材料'] },
  { label: '内里加绒', columns: ['内里是否加绒'] },
  { label: '加绒克数', columns: ['加绒款克数和密度'] },
  { label: '中底材料', columns: ['中底材料'] },
  { label: '大底材料', columns: ['大底材料'] },
  { label: '跟高', columns: ['跟高'], unit: '厘米' },
  { label: '增高', columns: ['跟高或增高'] },
  { label: '尺码范围', columns: ['尺码范围'] },
  { label: '尺码建议', columns: ['尺码建议'] },
  { label: '特殊工艺', columns: ['特殊工艺'] },
  { label: '卖点', columns: ['已确认卖点'] }
]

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

// ───── 本场商品（页面上读到的列表）挂上了哪些产品信息，给开播配置看 ─────

/** linked = 挂上了；empty = 产品信息表还是空的；notFound = 表里没有；ambiguous = 对上不止一个，不猜 */
export type ProductInfoStatus = 'linked' | 'empty' | 'notFound' | 'ambiguous'

export interface SessionProductRow {
  cartIndex: number
  title: string
  info: ProductInfoStatus
  facts?: readonly ProductFact[]
}

export interface SessionProductsView {
  rows: SessionProductRow[]
  /** 挂上了几个 */
  linked: number
  catalog: CatalogStatus
}
