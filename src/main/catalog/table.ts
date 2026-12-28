import type { CatalogItem, CatalogQuery, CatalogResolve } from '@shared/productCatalog'
import type { Product } from '@shared/types'
import { splitAliases, type CellValue, type SheetRows } from '../config/products'
import { mergeFacts } from './facts'

const columns = {
  style: ['货号', '款号', 'SPU', 'SPU货号', 'SPU编码', '款式编码', '商家编码', '商品编码', '商家货号', '商品货号', '款式货号'],
  id: ['商品ID', '抖音商品ID', '抖店商品ID', '商品编号', '平台商品ID', '线上商品ID', 'ID'],
  sku: ['SKU', 'SKU货号', 'SKU编码', '规格货号', '规格编码', '商家SKU编码', 'SKU商家编码', 'SKU编号'],
  title: ['商品名称', '商品标题', '标题', '商品名', '名称'],
  shortName: ['短名', '商品简称', '简称']
}
type Column = keyof typeof columns
const text = (v: CellValue): string => v instanceof Date ? v.toISOString() : String(v ?? '').trim()
const header = (v: CellValue): string => text(v).normalize('NFKC').replace(/[(【[].*?[)】\]]/g, '').replace(/[\s*:_-]/g, '').toUpperCase()
const code = (s: string): string => s.normalize('NFKC').trim().toLowerCase()
const realId = (s?: string): string => {
  const id = s?.trim()
  return id && !id.startsWith('kb-') ? id : ''
}
type Index = Map<string, CatalogItem | null>

// 不同款占用同一个查询键时保留歧义，禁止被最后一行覆盖。
function add(map: Index, key: string, item: CatalogItem) {
  if (key) map.set(key, map.has(key) && map.get(key) !== item ? null : item)
}

export function buildTable(rows: SheetRows) {
  const start = rows.slice(0, 20).findIndex((row) => row.some((v) => columns.style.includes(header(v))))
  if (start < 0) throw new Error('前 20 行找不到货号列，请使用“货号”“款号”或“SPU 货号”')
  const names = rows[start]!.map(text)
  const indexes = new Map<Column, number>()
  names.forEach((name, i) => {
    const key = (Object.keys(columns) as Column[]).find((k) => columns[k].includes(header(name)))
    if (!key) return
    if (indexes.has(key)) throw new Error(`重复的“${columns[key][0]}”列，请只保留一列`)
    indexes.set(key, i)
  })
  if (!indexes.has('id') && !indexes.has('title') && !indexes.has('sku')) throw new Error('请提供商品 ID、商品标题或 SKU 货号列')
  const known = new Set(indexes.values())
  const extra = names.map((name, i) => known.has(i) ? '' : name)
  const styles = new Map<string, CatalogItem>()
  const ids: Index = new Map()
  const titles: Index = new Map()
  const codes = new Map<string, CatalogItem>()
  const variants = new Map<CatalogItem, Record<string, string>[]>()
  for (let n = start + 1; n < rows.length; n++) {
    const row = rows[n]!
    if (row.every((v) => !text(v))) continue
    const get = (field: Column): string => {
      const v = row[indexes.get(field) ?? -1]
      if (field === 'style' || field === 'sku' || field === 'id') {
        if ((typeof v === 'number' && (!Number.isSafeInteger(v) || Math.abs(v) >= 1e15)) ||
            v instanceof Date || typeof v === 'boolean' || /^\d+(\.\d+)?e[+-]?\d+$/i.test(text(v))) {
          throw new Error(`第 ${n + 1} 行的${columns[field][0]}可能失真，请设为文本并重新粘贴原值`)
        }
      }
      return text(v)
    }
    const styleNo = get('style')
    if (!styleNo) throw new Error(`第 ${n + 1} 行缺少货号`)
    let item = styles.get(code(styleNo))
    if (!item) {
      item = { styleNo, skuCodes: [], productIds: [], title: '', fields: Object.create(null) }
      styles.set(code(styleNo), item)
    }
    if (item.styleNo !== styleNo) throw new Error(`第 ${n + 1} 行货号与其他行仅大小写或全半角不同，请统一写法`)
    for (const key of [styleNo, ...splitAliases(get('sku'))]) {
      const normalized = code(key)
      const owner = codes.get(normalized)
      if (owner && owner !== item) throw new Error(`第 ${n + 1} 行货号或 SKU 被不同款共用`)
      if (!owner && key !== styleNo) item.skuCodes.push(key)
      codes.set(normalized, item)
    }
    for (const id of splitAliases(get('id'))) {
      if (/^\d+(\.\d+)?e[+-]?\d+$/i.test(id)) throw new Error(`第 ${n + 1} 行商品 ID 请改用文本`)
      if (!item.productIds.includes(id)) item.productIds.push(id)
      add(ids, id, item)
    }
    const title = get('title')
    item.title ||= title
    const shortName = get('shortName')
    if (shortName) item.shortName ??= shortName
    add(titles, title, item)
    const cells: Record<string, string> = Object.create(null)
    for (const [i, name] of extra.entries()) {
      if (!name || !text(row[i])) continue
      item.fields[name] ??= text(row[i])
      cells[name] ??= text(row[i])
    }
    variants.set(item, [...(variants.get(item) ?? []), cells])
  }
  const items = [...styles.values()]
  for (const item of items) {
    const facts = mergeFacts(variants.get(item) ?? [])
    if (facts.length) item.facts = facts
  }
  if (!items.length) throw new Error('产品信息表没有商品数据')
  if (items.some((item) => !item.productIds.length && !item.skuCodes.length && !item.title)) {
    throw new Error('每款请至少填写商品 ID、商品标题或 SKU 货号中的一项')
  }
  const missing = { ok: false, reason: 'notFound' } as const
  const ambiguous = { ok: false, reason: 'ambiguous' } as const
  function resolve(q: CatalogQuery, getProducts: () => readonly Product[]): CatalogResolve {
    const id = realId(q.productId)
    const title = q.title?.trim()
    const byId = id ? ids.get(id) : undefined
    const byTitle = title ? titles.get(title) : undefined
    if (byId === null) return ambiguous
    if (byId) return byTitle && byTitle !== byId ? ambiguous : { ok: true, item: byId, by: 'productId' }
    const rows = q.cartIndex === undefined ? [] : getProducts().filter((p) => p.cartIndex === q.cartIndex)
    if (rows.length > 1) return ambiguous
    const p = rows[0]
    const sessionId = realId(p?.id)
    if (id && sessionId && id !== sessionId) return ambiguous
    const expectedId = id || sessionId
    const conflicts = (item: CatalogItem) => !!expectedId && item.productIds.length > 0 && !item.productIds.includes(expectedId)
    if (p) {
      const match = sessionId ? ids.get(sessionId) : undefined
      const sku = p.skuId ? codes.get(code(p.skuId)) : undefined
      const name = titles.get(p.title.trim())
      if (match === null || (match && sku && match !== sku)) return ambiguous
      const item = match ?? sku ?? name
      if (item === null) return ambiguous
      if (item) {
        // 序号可能已换品，页面出现不同的商品证据时不要沿用本场旧表。
        if (conflicts(item) || (name && name !== item) || (byTitle && byTitle !== item)) return ambiguous
        if (title && title !== p.title.trim() && byTitle !== item) return ambiguous
        return { ok: true, item, by: 'cartIndex' }
      }
    }
    if (byTitle === null) return ambiguous
    if (byTitle && conflicts(byTitle)) return ambiguous
    return byTitle ? { ok: true, item: byTitle, by: 'title' } : missing
  }
  return { items, resolve, getByStyleNo: (s: string) => styles.get(code(s)) }
}
