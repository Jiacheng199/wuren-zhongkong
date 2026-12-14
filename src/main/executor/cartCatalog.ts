/**
 * 商品列表的“目录”：把每次读到的几行拼成一份尽量完整的商品列表，报给引擎（EngineState.cart），
 * 控制台的操作台照着它列商品。
 *
 * 为什么要拼：真实中控台的商品列表是虚拟列表，只画出屏幕附近的几行（一屏 2～8 行），快照里也就只有这几行。
 * 所以这里按序号记下见过的每一行和见到的时刻；列表滚到哪，哪几行就刷新。没见过的行要靠
 * 软件空闲时慢慢滚一遍（./cartSweep）或者运营自己滚过才补得上。
 *
 * 什么时候整份作废：
 * - 快照里是整份列表（不是虚拟列表，cartPartial 不为 true）：直接换成它；
 * - 同一个序号读到的商品和记下的不一样，或者同一个商品出现在了别的序号上：运营改了排品，
 *   别的序号上记下的东西多半也挪了，只留这次读到的几行；
 * - 页面估计的商品总数变少了：多出来的序号丢掉。
 * 读到空列表（页面正在加载）时不动。
 *
 * 一共几个：页面估的总数（滚动区域总高 ÷ 行高）会差一两个（真实页面上见过同一份列表估成 53 和 54），
 * 而且“滚到底才加载下一页”的列表估出来的只是已经加载的。所以滚到底时由 ./cartSweep 调 confirmEnd 记下确数，
 * 之后以确数为准；读到比确数还大的序号（加了商品、又加载了一页）或者排品变了，确数作废。
 */
import type { CartItem } from '@shared/adapter'
import type { PageSnapshotEx } from '../../preload/page/protocol'

export interface CatalogRow {
  cartIndex: number
  productId?: string
  pageRowId?: string
  title: string
  price?: number
  /** 最后一次在页面上读到这一行的时刻 */
  seenAt: number
}

export interface CartCatalog {
  /** 喂一份中控台快照。返回目录里的商品（不算 seenAt）有没有变 */
  ingest(snap: Pick<PageSnapshotEx, 'at' | 'cart' | 'cartPartial' | 'cartTotalEstimate'>): boolean
  /** 按序号排好的商品 */
  rows(): CatalogRow[]
  /** 目录里最旧的一行是什么时候读到的（目录是空的就没有）。“这份列表至少是这么新的” */
  oldestSeenAt(): number | undefined
  /** 一共有几个商品：滚到底数过的确数，没有就用页面的估计（读到过才有） */
  total(): number | undefined
  /** total() 是滚到底数出来的确数（不是估的） */
  totalConfirmed(): boolean
  /** 列表滚到了底，最后一行是 lastIndex 号：记下确数，丢掉比它大的序号 */
  confirmEnd(lastIndex: number): void
  /** 1 到估计总数之间还没见过的序号（不知道总数时是空的） */
  missing(): number[]
  /** 是虚拟列表（快照里只有一部分）吗。没读到过就是 undefined */
  partial(): boolean | undefined
  clear(): void
}

const sameItem = (a: CatalogRow, b: CartItem): boolean => {
  if (a.productId && b.productId) return a.productId === b.productId
  if (a.pageRowId && b.pageRowId) return a.pageRowId === b.pageRowId && a.title === b.title
  return a.title === b.title
}

export function createCartCatalog(): CartCatalog {
  let byIndex = new Map<number, CatalogRow>()
  let estimate: number | undefined
  /** 滚到底数过的确数 */
  let confirmed: number | undefined
  let isPartial: boolean | undefined

  const toRow = (c: CartItem, at: number): CatalogRow => ({
    cartIndex: c.cartIndex,
    title: c.title,
    ...(c.productId !== undefined ? { productId: c.productId } : {}),
    ...(c.pageRowId !== undefined ? { pageRowId: c.pageRowId } : {}),
    ...(c.price !== undefined ? { price: c.price } : {}),
    seenAt: at
  })
  const keyOf = (): string => JSON.stringify([...byIndex.values()].sort((a, b) => a.cartIndex - b.cartIndex).map((r) => [r.cartIndex, r.productId, r.pageRowId, r.title, r.price]))

  return {
    ingest(snap) {
      if (snap.cart.length === 0) return false
      const before = keyOf()
      const drawn = snap.cart.filter((c) => Number.isInteger(c.cartIndex) && c.cartIndex > 0)
      if (snap.cartPartial !== true) {
        // 整份列表都在快照里
        isPartial = false
        estimate = drawn.length
        confirmed = drawn.length
        byIndex = new Map(drawn.map((c) => [c.cartIndex, toRow(c, snap.at)]))
        return keyOf() !== before
      }
      isPartial = true
      const drawnIndexes = new Set(drawn.map((c) => c.cartIndex))
      // 排品变了：同一个序号是别的商品，或者同一个商品换了序号
      const moved = drawn.some((c) => {
        const old = byIndex.get(c.cartIndex)
        if (old && !sameItem(old, c)) return true
        return [...byIndex.values()].some((r) => !drawnIndexes.has(r.cartIndex) && (
          (r.productId !== undefined && r.productId === c.productId) ||
          (r.pageRowId !== undefined && r.pageRowId === c.pageRowId)
        ))
      })
      if (moved) {
        byIndex = new Map([...byIndex].filter(([i]) => drawnIndexes.has(i)))
        confirmed = undefined
      }
      for (const c of drawn) byIndex.set(c.cartIndex, toRow(c, snap.at))
      const maxDrawn = Math.max(...drawn.map((c) => c.cartIndex))
      // 读到比确数还大的序号：列表变长了（加了商品，或者又加载了一页），确数作废
      if (confirmed !== undefined && maxDrawn > confirmed) confirmed = undefined
      if (snap.cartTotalEstimate !== undefined && snap.cartTotalEstimate > 0) estimate = Math.max(snap.cartTotalEstimate, maxDrawn)
      const limit = confirmed ?? estimate
      if (limit !== undefined) for (const i of [...byIndex.keys()]) if (i > limit) byIndex.delete(i)
      return keyOf() !== before
    },
    rows: () => [...byIndex.values()].sort((a, b) => a.cartIndex - b.cartIndex),
    oldestSeenAt() {
      let oldest: number | undefined
      for (const r of byIndex.values()) if (oldest === undefined || r.seenAt < oldest) oldest = r.seenAt
      return oldest
    },
    total: () => confirmed ?? estimate,
    totalConfirmed: () => confirmed !== undefined,
    confirmEnd(lastIndex) {
      if (!Number.isInteger(lastIndex) || lastIndex <= 0) return
      confirmed = lastIndex
      for (const i of [...byIndex.keys()]) if (i > lastIndex) byIndex.delete(i)
    },
    missing() {
      const total = confirmed ?? estimate
      if (total === undefined) return []
      const out: number[] = []
      for (let i = 1; i <= total; i++) if (!byIndex.has(i)) out.push(i)
      return out
    },
    partial: () => isPartial,
    clear() {
      byIndex = new Map()
      estimate = undefined
      confirmed = undefined
      isPartial = undefined
    }
  }
}
