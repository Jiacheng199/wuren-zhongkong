/**
 * 商品表：读 CSV / Excel 的行，转成 Product，并逐行校验。
 * 这里全是纯函数，不依赖 electron，配置界面也直接用 checkProduct / checkProductList 做即时校验。
 */
import type { Product } from '@shared/types'

export type CellValue = string | number | boolean | Date | null | undefined
export type SheetRows = CellValue[][]

type ProductField = 'cartIndex' | 'id' | 'title' | 'shortName' | 'aliases' | 'price' | 'stock' | 'priceMin' | 'priceMax' | 'flashPrice' | 'flashStock'

interface ColumnDef {
  field: ProductField
  /** 模板里的列名，也是报错时说的列名 */
  label: string
  required: boolean
  /** 表头的其他写法（去掉空格、括号里的说明之后比较） */
  aliases: string[]
}

export const PRODUCT_COLUMNS: ColumnDef[] = [
  { field: 'cartIndex', label: '序号', required: true, aliases: ['购物车序号', '链接序号', '链接号', '号'] },
  { field: 'id', label: '商品ID', required: false, aliases: ['商品编号', 'ID', '商品id'] },
  { field: 'title', label: '标题', required: true, aliases: ['商品标题', '商品名称', '商品名', '名称'] },
  { field: 'shortName', label: '短名', required: false, aliases: ['简称', '商品简称'] },
  { field: 'aliases', label: '别名', required: false, aliases: ['商品别名'] },
  { field: 'price', label: '价格', required: false, aliases: ['售价', '原价', '日常价'] },
  { field: 'stock', label: '库存', required: false, aliases: ['原库存', '日常库存', '现有库存'] },
  { field: 'priceMin', label: '价格下限', required: false, aliases: ['最低价', '下限'] },
  { field: 'priceMax', label: '价格上限', required: false, aliases: ['最高价', '上限'] },
  { field: 'flashPrice', label: '秒杀价', required: false, aliases: [] },
  { field: 'flashStock', label: '秒杀库存', required: false, aliases: [] }
]

export const FIELD_LABEL: Record<ProductField, string> = Object.fromEntries(PRODUCT_COLUMNS.map((c) => [c.field, c.label])) as Record<
  ProductField,
  string
>

export interface ImportIssue {
  /** 表格里的行号（和 Excel 左边显示的一致，表头是第 1 行）；整张表的问题没有行号 */
  row?: number
  column?: string
  message: string
}

export interface ImportResult {
  products: Product[]
  errors: ImportIssue[]
  warnings: ImportIssue[]
}

export function formatIssue(issue: ImportIssue): string {
  const where = [issue.row !== undefined ? `第 ${issue.row} 行` : '', issue.column ? `「${issue.column}」` : ''].filter(Boolean).join(' ')
  return where ? `${where}：${issue.message}` : issue.message
}

/** 空白模板（CSV，带 BOM，Excel 直接打开不乱码） */
export function productTemplateCsv(): string {
  return '﻿' + PRODUCT_COLUMNS.map((c) => c.label).join(',') + '\r\n'
}

// ---------- 文本和 CSV ----------

/** 读出文件文字：兼容 UTF-8（带不带 BOM 都行）、UTF-16（Excel“Unicode 文本”）、GBK（Excel 在中文 Windows 上另存的 CSV） */
export function decodeText(bytes: Uint8Array): string {
  if (bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) return new TextDecoder('utf-8').decode(bytes.subarray(3))
  if (bytes[0] === 0xff && bytes[1] === 0xfe) return new TextDecoder('utf-16le').decode(bytes.subarray(2))
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes)
  } catch {
    return new TextDecoder('gb18030').decode(bytes)
  }
}

/** 解析 CSV（也认 Tab 分隔）。支持双引号包住的逗号、换行和 "" 转义。 */
export function parseCsv(text: string): string[][] {
  const firstLine = text.split(/\r?\n/, 1)[0] ?? ''
  const sep = firstLine.includes('\t') && !firstLine.includes(',') ? '\t' : ','
  const rows: string[][] = []
  let row: string[] = []
  let cell = ''
  let quoted = false
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!
    if (quoted) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          cell += '"'
          i++
        } else quoted = false
      } else cell += ch
    } else if (ch === '"' && cell === '') quoted = true
    else if (ch === sep) {
      row.push(cell)
      cell = ''
    } else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && text[i + 1] === '\n') i++
      row.push(cell)
      rows.push(row)
      row = []
      cell = ''
    } else cell += ch
  }
  if (cell !== '' || row.length > 0) {
    row.push(cell)
    rows.push(row)
  }
  return rows
}

// ---------- 单元格 ----------

const normalizeHeader = (s: string): string =>
  s
    .replace(/[（(【[].*?[）)】\]]/g, '')
    .replace(/[\s*＊:：]/g, '')
    .toUpperCase()

function cellText(v: CellValue): string {
  if (v === null || v === undefined) return ''
  if (v instanceof Date) return v.toISOString()
  return String(v).trim()
}

const isBlank = (v: CellValue): boolean => cellText(v) === ''

type Parsed<T> = { ok: true; value: T | undefined } | { ok: false; message: string }

function parseNumberCell(v: CellValue): Parsed<number> {
  if (isBlank(v)) return { ok: true, value: undefined }
  if (typeof v === 'number') return { ok: true, value: v }
  const s = cellText(v).replace(/[¥￥元,，\s]/g, '')
  const n = Number(s)
  if (s === '' || !Number.isFinite(n)) return { ok: false, message: `“${cellText(v)}”不是数字` }
  return { ok: true, value: n }
}

function parsePrice(v: CellValue): Parsed<number> {
  const r = parseNumberCell(v)
  if (!r.ok || r.value === undefined) return r
  if (r.value <= 0) return { ok: false, message: `价格必须大于 0，现在是 ${r.value}` }
  if (Math.abs(Math.round(r.value * 100) - r.value * 100) > 1e-6) return { ok: false, message: `${r.value} 超过两位小数` }
  return { ok: true, value: Math.round(r.value * 100) / 100 }
}

function parseInteger(v: CellValue, min: number, what: string): Parsed<number> {
  const r = parseNumberCell(v)
  if (!r.ok || r.value === undefined) return r
  if (!Number.isInteger(r.value)) return { ok: false, message: `${what}必须是整数，现在是 ${r.value}` }
  if (r.value < min) return { ok: false, message: `${what}不能小于 ${min}，现在是 ${r.value}` }
  return r
}

function parseId(v: CellValue): Parsed<string> {
  if (typeof v === 'number') {
    // 抖音商品 ID 有 19 位，超过 15 位的数字 Excel 会把后几位变成 0
    if (!Number.isSafeInteger(v) || v >= 1e15)
      return { ok: false, message: '商品 ID 被 Excel 当成了数字，后几位已经丢失。请把这一列设成“文本”格式，重新粘贴商品 ID' }
    return { ok: true, value: String(v) }
  }
  const s = cellText(v)
  if (/^\d+(\.\d+)?E\+?\d+$/i.test(s))
    return { ok: false, message: `“${s}”是科学计数法，商品 ID 已经丢失。请把这一列设成“文本”格式，重新粘贴商品 ID` }
  return { ok: true, value: s || undefined }
}

export function splitAliases(s: string): string[] {
  const out: string[] = []
  for (const part of s.split(/[、,，;；\n]+/)) {
    const t = part.trim()
    if (t && !out.includes(t)) out.push(t)
  }
  return out
}

// ---------- 校验（导入和界面共用） ----------

export interface FieldIssue {
  field: ProductField
  message: string
}

/** 一个商品自身的问题：必填、上下限、秒杀价 */
export function checkProduct(p: Product): FieldIssue[] {
  const issues: FieldIssue[] = []
  if (!Number.isInteger(p.cartIndex) || p.cartIndex < 1) issues.push({ field: 'cartIndex', message: '序号必须是 1 以上的整数' })
  if (!p.id.trim()) issues.push({ field: 'id', message: '商品 ID 不能为空' })
  if (!p.title.trim()) issues.push({ field: 'title', message: '标题不能为空' })
  const { price, priceMin, priceMax, flashPrice } = p
  for (const [field, v] of [
    ['price', price],
    ['priceMin', priceMin],
    ['priceMax', priceMax],
    ['flashPrice', flashPrice]
  ] as const) {
    if (v !== undefined && !(v > 0)) issues.push({ field, message: `${FIELD_LABEL[field]}必须大于 0` })
  }
  if (priceMin !== undefined && priceMax !== undefined && priceMin > priceMax) {
    // 上下限本身就反了，再拿价格去比只会多出几条看不懂的错误
    issues.push({ field: 'priceMin', message: `价格下限 ${priceMin} 高于价格上限 ${priceMax}` })
    return issues
  }
  if (price !== undefined) {
    if (priceMin !== undefined && price < priceMin) issues.push({ field: 'price', message: `价格 ${price} 低于价格下限 ${priceMin}` })
    if (priceMax !== undefined && price > priceMax) issues.push({ field: 'price', message: `价格 ${price} 高于价格上限 ${priceMax}` })
  }
  if (flashPrice !== undefined) {
    if (priceMin === undefined || priceMax === undefined)
      issues.push({ field: 'flashPrice', message: '填了秒杀价，就必须同时填价格下限和价格上限' })
    else if (flashPrice < priceMin) issues.push({ field: 'flashPrice', message: `秒杀价 ${flashPrice} 低于价格下限 ${priceMin}` })
    else if (flashPrice > priceMax) issues.push({ field: 'flashPrice', message: `秒杀价 ${flashPrice} 高于价格上限 ${priceMax}` })
  }
  if (p.stock !== undefined && (!Number.isInteger(p.stock) || p.stock < 0)) issues.push({ field: 'stock', message: '库存必须是 0 以上的整数' })
  if (p.flashStock !== undefined && (!Number.isInteger(p.flashStock) || p.flashStock < 0))
    issues.push({ field: 'flashStock', message: '秒杀库存必须是 0 以上的整数' })
  if (p.flashStock !== undefined && flashPrice === undefined) issues.push({ field: 'flashStock', message: '填了秒杀库存，但没填秒杀价' })
  return issues
}

/** 整张表：每个商品自身的问题 + 序号、商品 ID 重复。index 是数组下标。 */
export function checkProductList(products: Product[]): (FieldIssue & { index: number })[] {
  const out: (FieldIssue & { index: number })[] = []
  const byCart = new Map<number, number>()
  const byId = new Map<string, number>()
  products.forEach((p, index) => {
    for (const issue of checkProduct(p)) out.push({ ...issue, index })
    const sameCart = byCart.get(p.cartIndex)
    if (sameCart !== undefined) out.push({ index, field: 'cartIndex', message: `序号 ${p.cartIndex} 重复（和第 ${sameCart + 1} 个商品一样）` })
    else byCart.set(p.cartIndex, index)
    const id = p.id.trim()
    if (id) {
      const sameId = byId.get(id)
      if (sameId !== undefined) out.push({ index, field: 'id', message: `商品 ID ${id} 重复（和第 ${sameId + 1} 个商品一样）` })
      else byId.set(id, index)
    }
  })
  return out
}

// ---------- 整张表 ----------

/** 把表格的行（第一个非空行是表头）转成商品，并给出逐行的错误 */
export function rowsToProducts(rows: SheetRows): ImportResult {
  const errors: ImportIssue[] = []
  const warnings: ImportIssue[] = []
  const headerAt = rows.findIndex((r) => r.some((c) => !isBlank(c)))
  if (headerAt < 0) return { products: [], errors: [{ message: '表格是空的' }], warnings }
  const header = rows[headerAt]!

  const colOf = new Map<ProductField, number>()
  header.forEach((cell, col) => {
    const h = normalizeHeader(cellText(cell))
    if (!h) return
    const def = PRODUCT_COLUMNS.find((c) => normalizeHeader(c.label) === h || c.aliases.some((a) => normalizeHeader(a) === h))
    if (!def) warnings.push({ row: headerAt + 1, column: cellText(cell), message: '认不出这一列，已忽略' })
    else if (colOf.has(def.field)) warnings.push({ row: headerAt + 1, column: cellText(cell), message: `和前面的「${def.label}」列重复，已忽略` })
    else colOf.set(def.field, col)
  })
  for (const c of PRODUCT_COLUMNS) {
    if (c.required && !colOf.has(c.field)) errors.push({ message: `缺少「${c.label}」列。请用空白模板，表头写成：${PRODUCT_COLUMNS.map((x) => x.label).join('、')}` })
  }
  if (errors.length) return { products: [], errors, warnings }

  const products: Product[] = []
  const rowOf: number[] = []
  for (let r = headerAt + 1; r < rows.length; r++) {
    const row = rows[r]!
    const rowNo = r + 1
    if (row.every(isBlank)) continue
    const get = (f: ProductField): CellValue => {
      const col = colOf.get(f)
      return col === undefined ? undefined : row[col]
    }
    let bad = false
    const take = <T,>(field: ProductField, parsed: Parsed<T>): T | undefined => {
      if (parsed.ok) return parsed.value
      bad = true
      errors.push({ row: rowNo, column: FIELD_LABEL[field], message: parsed.message })
      return undefined
    }
    const cartIndex = take('cartIndex', parseInteger(get('cartIndex'), 1, '序号'))
    const id = take('id', parseId(get('id')))
    const title = cellText(get('title'))
    const shortName = cellText(get('shortName'))
    const p: Product = {
      // 没有商品 ID 时按序号生成（页面上读不到真实的商品 ID；飞书知识库表格也是这样）
      id: id ?? (cartIndex !== undefined ? `kb-${cartIndex}` : ''),
      cartIndex: cartIndex ?? 0,
      title,
      aliases: splitAliases(cellText(get('aliases')))
    }
    if (shortName) p.shortName = shortName
    const price = take('price', parsePrice(get('price')))
    const stock = take('stock', parseInteger(get('stock'), 0, '库存'))
    const priceMin = take('priceMin', parsePrice(get('priceMin')))
    const priceMax = take('priceMax', parsePrice(get('priceMax')))
    const flashPrice = take('flashPrice', parsePrice(get('flashPrice')))
    const flashStock = take('flashStock', parseInteger(get('flashStock'), 0, '秒杀库存'))
    if (price !== undefined) p.price = price
    if (stock !== undefined) p.stock = stock
    if (priceMin !== undefined) p.priceMin = priceMin
    if (priceMax !== undefined) p.priceMax = priceMax
    if (flashPrice !== undefined) p.flashPrice = flashPrice
    if (flashStock !== undefined) p.flashStock = flashStock
    if (cartIndex === undefined && !bad) errors.push({ row: rowNo, column: '序号', message: '序号不能为空' })
    if (cartIndex === undefined) bad = true
    if (bad) {
      // 单元格本身就读不出来，不再做上下限之类的检查，免得一条错误报两遍
      continue
    }
    for (const issue of checkProduct(p)) errors.push({ row: rowNo, column: FIELD_LABEL[issue.field], message: issue.message })
    products.push(p)
    rowOf.push(rowNo)
  }

  // 跨行：序号、商品 ID 重复
  const seenCart = new Map<number, number>()
  const seenId = new Map<string, number>()
  products.forEach((p, i) => {
    const rowNo = rowOf[i]!
    const c = seenCart.get(p.cartIndex)
    if (c !== undefined) errors.push({ row: rowNo, column: '序号', message: `序号 ${p.cartIndex} 和第 ${c} 行重复` })
    else seenCart.set(p.cartIndex, rowNo)
    if (p.id) {
      const d = seenId.get(p.id)
      if (d !== undefined) errors.push({ row: rowNo, column: '商品ID', message: `商品 ID ${p.id} 和第 ${d} 行重复` })
      else seenId.set(p.id, rowNo)
    }
  })

  if (!errors.length && !products.length) errors.push({ message: '表格里只有表头，没有商品' })
  errors.sort((a, b) => (a.row ?? 0) - (b.row ?? 0))
  products.sort((a, b) => a.cartIndex - b.cartIndex)
  return { products, errors, warnings }
}
