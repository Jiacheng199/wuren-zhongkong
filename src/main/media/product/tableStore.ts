/**
 * 产品信息表的导入和缓存。
 *
 * - 运营选的文件复制一份到用户数据目录的 product-media 文件夹（product-info.xlsx / .csv），同时把解析好的结果
 *   存成 product-info.json。软件启动时只读这个 JSON 进内存，查询不碰表格文件、不碰网络。
 * - 改了表格点“重新导入”：从原来选的那个文件再读一次（原文件不在了就读上次复制的那份，并说明）。
 * - 导入失败（读不了、列认不出来、一行能用的都没有）时不动原来的数据。
 * - 支持 .xlsx（第一个工作表）和 .csv / .txt（UTF-8、UTF-16、GBK 都行，做法和开播配置的商品表一样）；老的 .xls 不支持。
 */
import { copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { basename, extname, join } from 'node:path'
import { readSheet } from 'read-excel-file/node'
import { decodeText, parseCsv, type SheetRows } from '../../config/products'
import { parseProductTable } from './infoTable'
import { PRODUCT_LIMITS, type ProductColumnMap, type ProductImportResult, type ProductInfoEntry, type ProductTableMeta } from './types'

export const PRODUCT_DIR_NAME = 'product-media'
const CACHE_FILE = 'product-info.json'
const COPY_BASE = 'product-info'

interface CacheFile {
  version: 1
  meta: ProductTableMeta
  entries: ProductInfoEntry[]
}

export interface ProductTable {
  meta: ProductTableMeta
  byId: ReadonlyMap<string, ProductInfoEntry>
}

export interface ProductTableStore {
  get(): ProductTable | undefined
  /** 读运营选的文件。columns：运营指定的列 */
  importFile(sourcePath: string, columns?: ProductColumnMap): Promise<ProductImportResult>
  /** 从原文件再读一次 */
  reimport(columns?: ProductColumnMap): Promise<ProductImportResult>
  /** 启动时读缓存时出的问题（给界面看） */
  loadProblem(): string | undefined
}

export async function readTableRows(path: string): Promise<SheetRows> {
  const ext = extname(path).toLowerCase()
  if (ext === '.xls') throw new Error('不支持老的 .xls 格式，请在 Excel 里“另存为” .xlsx 或 CSV 再导入')
  if (!['.xlsx', '.csv', '.txt'].includes(ext)) throw new Error('只支持 .xlsx、.csv 和 .txt')
  const st = statSync(path)
  if (!st.isFile()) throw new Error('选的不是文件')
  if (st.size > PRODUCT_LIMITS.maxTableBytes) throw new Error(`文件太大（${Math.round(st.size / 1024 / 1024)} MB），最大 20 MB`)
  const bytes = await readFile(path)
  return ext === '.xlsx' ? ((await readSheet(bytes)) as SheetRows) : parseCsv(decodeText(bytes))
}

const toMap = (entries: ProductInfoEntry[]): Map<string, ProductInfoEntry> => new Map(entries.map((e) => [e.productId, e]))

export function createProductTableStore(options: { dir: string; now?: () => number }): ProductTableStore {
  const now = options.now ?? Date.now
  const cachePath = join(options.dir, CACHE_FILE)
  let table: ProductTable | undefined
  let problem: string | undefined

  try {
    if (existsSync(cachePath)) {
      const raw = JSON.parse(readFileSync(cachePath, 'utf8')) as CacheFile
      if (raw?.version === 1 && raw.meta && Array.isArray(raw.entries)) {
        const entries = raw.entries.filter((e) => e && typeof e.productId === 'string' && Array.isArray(e.skus))
        table = { meta: raw.meta, byId: toMap(entries) }
      } else problem = '产品信息表的缓存格式不对，请重新导入'
    }
  } catch (e) {
    problem = `产品信息表的缓存读不了（${e instanceof Error ? e.message : String(e)}），请重新导入`
  }

  const run = async (readPath: string, sourcePath: string, columns: ProductColumnMap | undefined, note?: string): Promise<ProductImportResult> => {
    let rows: SheetRows
    try {
      rows = await readTableRows(readPath)
    } catch (e) {
      return { ok: false, message: `表格读不出来：${e instanceof Error ? e.message : String(e)}` }
    }
    const parsed = parseProductTable(rows, columns)
    if (!parsed.ok) {
      return {
        ok: false,
        message: parsed.message ?? '表格用不了',
        ...(parsed.needsMapping ? { needsMapping: { fileName: basename(sourcePath), ...parsed.needsMapping } } : {})
      }
    }
    const meta: ProductTableMeta = {
      originalName: basename(sourcePath),
      sourcePath,
      importedAt: now(),
      rowCount: parsed.rowCount,
      productCount: parsed.entries.length,
      skuCount: parsed.entries.reduce((n, e) => n + e.skus.length, 0),
      columns: parsed.columns,
      warnings: parsed.warnings
    }
    try {
      mkdirSync(options.dir, { recursive: true })
      const ext = extname(readPath).toLowerCase()
      const copy = join(options.dir, `${COPY_BASE}${ext}`)
      if (readPath !== copy) copyFileSync(readPath, copy)
      const tmp = `${cachePath}.tmp`
      writeFileSync(tmp, JSON.stringify({ version: 1, meta, entries: parsed.entries } satisfies CacheFile), 'utf8')
      renameSync(tmp, cachePath)
    } catch (e) {
      return { ok: false, message: `读出来了，但存不下来：${e instanceof Error ? e.message : String(e)}` }
    }
    table = { meta, byId: toMap(parsed.entries) }
    problem = undefined
    return { ok: true, meta, ...(note ? { message: note } : {}) }
  }

  return {
    get: () => table,
    loadProblem: () => problem,
    importFile: (sourcePath, columns) => run(sourcePath, sourcePath, columns),
    async reimport(columns) {
      if (!table) return { ok: false, message: '还没导入过产品信息表，请先选文件' }
      const { sourcePath } = table.meta
      const cols = columns ?? table.meta.columns
      if (existsSync(sourcePath)) return run(sourcePath, sourcePath, cols)
      const ext = extname(sourcePath).toLowerCase()
      const copy = join(options.dir, `${COPY_BASE}${ext}`)
      if (!existsSync(copy)) return { ok: false, message: `原来的文件找不到了（${sourcePath}），请重新选文件` }
      return run(copy, sourcePath, cols, `原来的文件找不到了（${sourcePath}），这次读的是上次导入时存的副本；要用新表请重新选文件`)
    }
  }
}
