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

/** linked = 挂上了；empty = 产品信息表还是空的；notFound = 表里没有这个商品 ID；noId = 页面这一行没读到商品编号，别的办法也没对上；ambiguous = 对上不止一个，不猜 */
export type ProductInfoStatus = 'linked' | 'empty' | 'notFound' | 'noId' | 'ambiguous'

export const SHOP_PRODUCT_ID = /^[1-9]\d{14,21}$/

/**
 * 页面这一行的抖店商品 ID。真实百应的行上没有写明商品 ID，但行标识（data-rbd-draggable-id）就是它
 * （2026-12-29 核对：百应商品接口 14 万多行里推广 ID 和商品 ID 全部相同）。只用来查产品资料、给人看，不用来决定点哪里。
 */
export function pageProductId(row: { productId?: string; pageRowId?: string } | null | undefined): string | undefined {
  const id = row?.productId?.trim()
  if (id && !id.startsWith('kb-')) return id
  const rowId = row?.pageRowId?.trim()
  return rowId && SHOP_PRODUCT_ID.test(rowId) ? rowId : undefined
}

/** 按商品 ID 在产品信息表里查公司货号：查到的几个（一个颜色一个，没读到货号就是空的），查不到写为什么 */
export type StyleNoLookup = readonly string[] | 'empty' | 'notFound' | 'ambiguous'

export interface SessionProductRow {
  cartIndex: number
  title: string
  info: ProductInfoStatus
  /** 页面这一行的抖店商品 ID（pageProductId）；没读到就没有 */
  productId?: string
  /** 公司货号，只按 productId 查，不按标题、序号对（RD-0101）；没读到 ID 就没有 */
  styleNos?: StyleNoLookup
  facts?: readonly ProductFact[]
  /** 手动商品表这一行和页面对不上，价格和资料没用上 */
  manualUnused?: true
}

export interface ReplyBookStatus {
  source: 'admin' | 'local'
  paired: boolean
  online: boolean
  /** 仅本次配对已有可用缓存时才有，发布空库也算 */
  updatedAt?: number
  count: number
  products: number
  /** 全店规则或商品资料，不含“不能说” */
  hasText: boolean
  error?: string
}

export interface SessionProductsView {
  replyBook?: ReplyBookStatus
  rows: SessionProductRow[]
  /** 挂上了几个 */
  linked: number
  /** 读到商品编号的有几个 */
  withId: number
  catalog: CatalogStatus
}

// ───── 飞书产品信息表：Mac 管理后台读好、筛好，跟着心跳发给已配对的直播电脑（RD-0092） ─────
// 这个文件不能引别的模块：Mac 后台用 node 直接跑，也从这里取白名单。

/** 认商品用的三列；不给模型 */
export const PRODUCT_KEY_COLUMNS = ['抖店商品ID', '公司货号', '商品名称'] as const
/** 表头比较：去掉括号里的说明、空格和标点 */
export const productHeaderKey = (s: string): string =>
  s.normalize('NFKC').replace(/[(【[].*?[)】\]]/g, '').replace(/[\s*:_-]/g, '').toUpperCase()
const ALLOWED = new Set([...PRODUCT_KEY_COLUMNS, ...PRODUCT_FACT_COLUMNS.flatMap((c) => c.columns)].map(productHeaderKey))
/**
 * 这一列能不能离开 Mac：两端都用它，不在白名单里的一律丢掉。
 * 括号里只放行单位：比表头时括号会被去掉，不拦的话飞书里新加的“颜色（工厂）”会被当成“颜色”
 */
export const isPublicProductColumn = (name: string): boolean =>
  ALLOWED.has(productHeaderKey(name)) && !/[(【[]/.test(name.normalize('NFKC').replace(/\((cm|厘米|g|克)\)$/i, ''))

/** 一行一个颜色，和飞书表一样；几个颜色怎么合由直播电脑的 feishuRows / mergeFacts 管 */
export interface ProductTableWire {
  /** columns 和 rows 的摘要，没变就不重发 */
  rev: string
  columns: string[]
  rows: string[][]
}

export interface ProductTableStatus {
  rev: string
  /** Mac 最近一次从飞书读成功的时间；从没成功过是 null */
  syncedAt: number | null
  /** 有几个不同的抖店商品 ID */
  products: number
  /** 店铺已上架、但没填抖店商品 ID 的行数 */
  listedWithoutId: number
  /** 白名单里有、飞书里没找到的列（改名或删掉了） */
  missingColumns: string[]
  /** 正在读飞书 */
  syncing: boolean
  /** 最近一次没读成的原因；这时继续用上一份 */
  error?: string
}

/** 开播配置“商品”页：产品信息表现在用哪一份、飞书那份新不新 */
export interface ProductTableView {
  /** notPaired 没配对；offline 连不上 Mac；oldAdmin Mac 后台还是旧版；ok 正常 */
  link: 'notPaired' | 'offline' | 'oldAdmin' | 'ok'
  using: 'none' | 'file' | 'feishu'
  fileCount: number
  feishuCount: number
  feishu?: ProductTableStatus
  /** 收到了新表但本机用不了（继续用旧的） */
  error?: string
}

export const PRODUCT_TABLE_MAX_ROWS = 2000
/** 产品表 JSON 的上限：和反馈进度一起放进一次响应也不超过通道的 512 KB */
export const PRODUCT_TABLE_MAX_BYTES = 256 * 1024
const MAX_CELL = 300

/** 两端共用的清洗：结构不对返回 undefined，白名单以外的列、没有商品 ID 的行丢掉 */
export function cleanProductTable(raw: unknown): ProductTableWire | undefined {
  const v = raw as ProductTableWire | undefined
  if (!v || typeof v !== 'object' || typeof v.rev !== 'string' || !/^[0-9a-f]{16}$/.test(v.rev)) return undefined
  if (!Array.isArray(v.columns) || !v.columns.every((c) => typeof c === 'string')) return undefined
  if (!Array.isArray(v.rows) || v.rows.length === 0 || v.rows.length > PRODUCT_TABLE_MAX_ROWS) return undefined
  if (!v.rows.every((r) => Array.isArray(r) && r.every((c) => typeof c === 'string'))) return undefined
  const keep = v.columns.map((name, i) => ({ name, i })).filter((c) => isPublicProductColumn(c.name))
  const id = keep.findIndex((c) => c.name === PRODUCT_KEY_COLUMNS[0])
  if (id < 0) return undefined
  const rows = v.rows.map((r) => keep.map((c) => (r[c.i] ?? '').slice(0, MAX_CELL))).filter((r) => /^\d{15,22}$/.test(r[id]!))
  return rows.length ? { rev: v.rev, columns: keep.map((c) => c.name), rows } : undefined
}
