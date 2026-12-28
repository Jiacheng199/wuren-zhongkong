/** 产品信息表现在是哪一份、什么时候更新的 */
import type { CatalogStatus } from '@shared/productCatalog'

export function CatalogSyncLine({ catalog }: { catalog: CatalogStatus }) {
  const { count, updatedAt, source, error } = catalog
  const when = updatedAt && new Date(updatedAt).toLocaleString('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false })
  return (
    <p className="hint">
      {count ? `产品信息${when ? `更新于 ${when}，` : ''}共 ${count} 款${source ? `（${source}）` : ''}` : '产品信息表还是空的'}
      {error && <span className="warn">　⚠ {error}</span>}
    </p>
  )
}
