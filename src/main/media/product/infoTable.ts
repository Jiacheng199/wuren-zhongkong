/**
 * 产品信息表：表格的行 → 商品 ID 对应的 SPU / SKU 货号（纯函数，不读文件）。
 *
 * - 表头认几种常见写法（去掉空格、括号里的说明，不分大小写）；认不出时返回 needsMapping，让运营在界面上指定哪一列是什么。
 * - 必须有“商品 ID”列，“SPU 货号”和“SKU 货号”至少有一列；“商品名称”可选。
 * - 一个商品 ID 可以有一个 SPU、多个 SKU：可以一行一个 SKU（商品 ID 重复），也可以一个格子里用逗号、顿号、分号或换行隔开多个 SKU。
 * - 表头不一定在第一行：前 20 行里第一个认得出“商品 ID”列的行当表头；都认不出就用第一个非空行。
 * - 商品 ID 被 Excel 当成数字、后几位丢了（超过 15 位），这一行跳过并提醒。
 */
import type { CellValue, SheetRows } from '../../config/products'
import type { ProductColumnField, ProductColumnMap, ProductInfoEntry } from './types'
import { PRODUCT_COLUMN_LABEL } from './types'

export const PRODUCT_COLUMN_ALIASES: Record<ProductColumnField, string[]> = {
  productId: ['商品ID', '抖音商品ID', '抖店商品ID', '商品编号', '平台商品ID', '线上商品ID', '商品Id'],
  spu: ['SPU货号', 'SPU', '款号', '货号', '商家编码', '商品编码', '款式编码', '商家货号', 'SPU编码', '商品货号', '款式货号'],
  sku: ['SKU货号', 'SKU', '规格编码', 'SKU编码', '规格货号', '商家SKU编码', 'SKU商家编码', 'SKU编号'],
  title: ['商品名称', '商品标题', '标题', '商品名', '名称']
}

export const normalizeHeader = (s: string): string =>
  s
    .normalize('NFKC')
    .replace(/[（(【[].*?[）)】\]]/g, '')
    .replace(/[\s*＊:：_\-]/g, '')
    .toUpperCase()

export function cellText(v: CellValue): string {
  if (v === null || v === undefined) return ''
  if (v instanceof Date) return v.toISOString()
  if (typeof v === 'number') return Number.isInteger(v) ? String(v) : String(v)
  return String(v).trim()
}

const isBlank = (v: CellValue): boolean => cellText(v) === ''

/** 一个表头格子是哪个字段 */
export function fieldOfHeader(header: string): ProductColumnField | undefined {
  const h = normalizeHeader(header)
  if (!h) return undefined
  for (const f of ['productId', 'sku', 'spu', 'title'] as const) {
    if (PRODUCT_COLUMN_ALIASES[f].some((a) => normalizeHeader(a) === h)) return f
  }
  return undefined
}

/** 一个格子里的多个货号：逗号、顿号、分号、换行隔开 */
export function splitCodes(s: string): string[] {
  const out: string[] = []
  for (const part of s.split(/[,，;；、\n\r]+/)) {
    const t = part.trim()
    if (t && !out.includes(t)) out.push(t)
  }
  return out
}

function parseProductId(v: CellValue): { ok: true; value: string } | { ok: false; message: string } {
  if (typeof v === 'number') {
    if (!Number.isSafeInteger(v) || v >= 1e15) return { ok: false, message: '商品 ID 被 Excel 当成了数字，后几位已经丢了。请把这一列设成“文本”格式，重新粘贴商品 ID' }
    return { ok: true, value: String(v) }
  }
  const s = cellText(v)
  if (/^\d+(\.\d+)?E\+?\d+$/i.test(s)) return { ok: false, message: `“${s}”是科学计数法，商品 ID 已经丢了。请把这一列设成“文本”格式，重新粘贴商品 ID` }
  return { ok: true, value: s }
}

export interface ParsedProductTable {
  ok: boolean
  entries: ProductInfoEntry[]
  rowCount: number
  columns: ProductColumnMap
  headers: string[]
  warnings: string[]
  /** 整张表用不了的原因 */
  message?: string
  /** 列认不全：界面上让运营指定 */
  needsMapping?: { headers: string[]; detected: ProductColumnMap; missing: string }
}

const MAX_WARNINGS = 20

/** columns：运营指定的列（字段 → 表头原文）；不填就自动认 */
export function parseProductTable(rows: SheetRows, columns?: ProductColumnMap): ParsedProductTable {
  const empty = (message: string): ParsedProductTable => ({ ok: false, entries: [], rowCount: 0, columns: {}, headers: [], warnings: [], message })
  const firstNonBlank = rows.findIndex((r) => r.some((c) => !isBlank(c)))
  if (firstNonBlank < 0) return empty('表格是空的')
  // 表头：前 20 行里第一个认得出“商品 ID”列（或者运营指定的商品 ID 列名）的行
  const wantedId = columns?.productId ? normalizeHeader(columns.productId) : undefined
  let headerAt = -1
  for (let r = firstNonBlank; r < Math.min(rows.length, firstNonBlank + 20); r++) {
    const row = rows[r] ?? []
    if (row.some((c) => (wantedId ? normalizeHeader(cellText(c)) === wantedId : fieldOfHeader(cellText(c)) === 'productId'))) {
      headerAt = r
      break
    }
  }
  if (headerAt < 0) headerAt = firstNonBlank
  const headerRow = rows[headerAt] ?? []
  const headers = headerRow.map((c) => cellText(c))

  const colOf = new Map<ProductColumnField, number>()
  const detected: ProductColumnMap = {}
  headers.forEach((h, i) => {
    const f = fieldOfHeader(h)
    if (f && !colOf.has(f)) {
      colOf.set(f, i)
      detected[f] = h
    }
  })
  // 运营指定的列优先
  if (columns) {
    for (const f of ['productId', 'spu', 'sku', 'title'] as const) {
      const want = columns[f]
      if (want === undefined) continue
      if (want === '') {
        colOf.delete(f)
        delete detected[f]
        continue
      }
      const i = headers.findIndex((h) => h === want)
      const j = i >= 0 ? i : headers.findIndex((h) => normalizeHeader(h) === normalizeHeader(want))
      if (j >= 0) {
        colOf.set(f, j)
        detected[f] = headers[j]!
      }
    }
  }
  const named = headers.filter(Boolean)
  const missingParts: string[] = []
  if (!colOf.has('productId')) missingParts.push(`「${PRODUCT_COLUMN_LABEL.productId}」`)
  if (!colOf.has('spu') && !colOf.has('sku')) missingParts.push(`「${PRODUCT_COLUMN_LABEL.spu}」或「${PRODUCT_COLUMN_LABEL.sku}」`)
  if (missingParts.length) {
    const missing = `认不出${missingParts.join('和')}列`
    return { ok: false, entries: [], rowCount: 0, columns: detected, headers: named, warnings: [], message: `${missing}，请在下面指定哪一列是什么`, needsMapping: { headers: named, detected, missing } }
  }
  const idCol = colOf.get('productId')!
  if ([colOf.get('spu'), colOf.get('sku'), colOf.get('title')].includes(idCol)) return { ...empty('同一列不能既是商品 ID 又是货号或名称'), headers: named, columns: detected }

  const warnings: string[] = []
  let warnCount = 0
  const warn = (m: string): void => {
    warnCount++
    if (warnings.length < MAX_WARNINGS) warnings.push(m)
  }
  const byId = new Map<string, ProductInfoEntry>()
  let rowCount = 0
  for (let r = headerAt + 1; r < rows.length; r++) {
    const row = rows[r] ?? []
    if (row.every(isBlank)) continue
    rowCount++
    const rowNo = r + 1
    const get = (f: ProductColumnField): CellValue => {
      const c = colOf.get(f)
      return c === undefined ? undefined : row[c]
    }
    const id = parseProductId(get('productId'))
    if (!id.ok) {
      warn(`第 ${rowNo} 行：${id.message}，这一行跳过了`)
      continue
    }
    if (!id.value) {
      warn(`第 ${rowNo} 行：商品 ID 是空的，这一行跳过了`)
      continue
    }
    const spu = cellText(get('spu'))
    const skus = splitCodes(cellText(get('sku')))
    const title = cellText(get('title'))
    if (!spu && !skus.length) {
      warn(`第 ${rowNo} 行：商品 ${id.value} 没填货号，这一行跳过了`)
      continue
    }
    let e = byId.get(id.value)
    if (!e) {
      e = { productId: id.value, skus: [] }
      byId.set(id.value, e)
    }
    if (spu) {
      if (!e.spu) e.spu = spu
      else if (e.spu !== spu) warn(`第 ${rowNo} 行：商品 ${id.value} 的 SPU 货号和前面不一样（${e.spu} / ${spu}），用前面的`)
    }
    for (const s of skus) if (!e.skus.includes(s)) e.skus.push(s)
    if (title && !e.title) e.title = title
  }
  if (warnCount > warnings.length) warnings.push(`……还有 ${warnCount - warnings.length} 条类似的提醒没列出来`)
  const entries = [...byId.values()]
  const usedColumns: ProductColumnMap = {}
  for (const [f, i] of colOf) usedColumns[f] = headers[i]!
  if (!entries.length) return { ok: false, entries: [], rowCount, columns: usedColumns, headers: named, warnings, message: rowCount ? '表格里没有一行能用（商品 ID 或货号都是空的）' : '表格里只有表头，没有数据' }
  return { ok: true, entries, rowCount, columns: usedColumns, headers: named, warnings }
}
