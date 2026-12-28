import { existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs'
import { mkdir, readFile, rename, stat, unlink, writeFile } from 'node:fs/promises'
import { basename, extname, join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { readSheet } from 'read-excel-file/node'
import { cleanProductTable, type CatalogStatus, type ProductCatalog, type ProductTableWire } from '@shared/productCatalog'
import type { Product } from '@shared/types'
import { decodeText, parseCsv, type SheetRows } from '../config/products'
import { feishuRows } from './feishu'
import { buildTable } from './table'

const MAX_SOURCE = 20 * 1024 * 1024
const MAX_CACHE = 64 * 1024 * 1024

async function readRows(path: string): Promise<SheetRows> {
  const ext = extname(path).toLowerCase()
  if (!['.csv', '.txt', '.xlsx'].includes(ext)) throw new Error('产品信息表只支持 .xlsx、.csv、.txt')
  const info = await stat(path).catch(() => null)
  if (!info?.isFile()) throw new Error('找不到产品信息表，请重新选择')
  if (info.size > MAX_SOURCE) throw new Error('产品信息表不能超过 20 MB')
  try {
    const bytes = await readFile(path)
    return ext === '.xlsx' ? await readSheet(bytes) as SheetRows : parseCsv(decodeText(bytes))
  } catch {
    throw new Error('产品信息表读取失败，请检查文件内容和格式')
  }
}

export interface LocalProductCatalog extends ProductCatalog {
  importFile(path: string): Promise<void>
  /** 这次启动后收到的飞书表的版本；还没收到是空字符串，Mac 会发一遍 */
  feishuRev(): string
  /** Mac 发来新表：建好索引、存盘、整份换掉内存里的。表用不了会抛错，旧的不动。返回有没有变化 */
  applyFeishu(table: ProductTableWire, syncedAt: number): boolean
  /** 两份都有时，运营选用哪一份 */
  use(origin: 'file' | 'feishu'): void
  sources(): { using: 'none' | 'file' | 'feishu'; fileCount: number; feishuCount: number }
}

type Table = ReturnType<typeof buildTable>
interface FeishuTable {
  wire: ProductTableWire
  table: Table
  syncedAt: number
  /** 用飞书这份。本机导入过文件时默认不用，等运营选 */
  active: boolean
}

function buildFeishu(raw: unknown): { wire: ProductTableWire; table: Table } {
  const wire = cleanProductTable(raw)
  if (!wire) throw new Error('飞书产品信息表的格式不对')
  const records = wire.rows.map((r) => Object.fromEntries(wire.columns.map((c, i) => [c, r[i] ?? ''])))
  const { rows, shared } = feishuRows(records)
  const table = buildTable(rows)
  // 共用的公司货号补给后出现的那个链接，两个链接都找得到素材
  for (const [id, codes] of shared) table.items.find((i) => i.productIds.includes(id))?.skuCodes.push(...codes)
  return { wire, table }
}

export function createProductCatalog(dir: string, getProducts: () => readonly Product[]): LocalProductCatalog {
  const file = join(dir, 'product-catalog.json')
  const listeners = new Set<(s: CatalogStatus) => void>()
  // 单独一个文件：不动本机导入的那份，退回旧版软件也不受影响
  const feishuFile = join(dir, 'product-catalog-feishu.json')
  let table: Table | undefined
  let feishu: FeishuTable | undefined
  // 存盘的那份是当时的软件筛过的，升级后能收的列可能多了，所以每次启动都重收一遍（几十 KB）
  let received = false
  let status: CatalogStatus = { count: 0 }
  let importing = false

  // 缓存仅保留本机表格数据。重启时复用同一套校验和索引，不依赖原文件。
  if (existsSync(file)) {
    try {
      if (statSync(file).size > MAX_CACHE) throw new Error()
      const data = JSON.parse(readFileSync(file, 'utf8'))
      if (data.version !== 1 || typeof data.source !== 'string' || !Number.isFinite(data.updatedAt) ||
          !Array.isArray(data.rows) || !data.rows.every((r: unknown) => Array.isArray(r) &&
          r.every((v) => v === null || ['string', 'number', 'boolean'].includes(typeof v)))) throw new Error()
      table = buildTable(data.rows)
      status = { count: table.items.length, source: basename(data.source), updatedAt: data.updatedAt }
    } catch {
      status = { count: 0, error: '产品信息表缓存读不出来，请重新导入' }
    }
  }
  if (existsSync(feishuFile)) {
    try {
      if (statSync(feishuFile).size > MAX_CACHE) throw new Error()
      const data = JSON.parse(readFileSync(feishuFile, 'utf8'))
      if (!Number.isFinite(data.syncedAt)) throw new Error()
      feishu = { ...buildFeishu(data.table), syncedAt: data.syncedAt, active: data.active === true }
    } catch {
      console.warn('飞书产品信息表的本机缓存读不出来，等连上 Mac 重新收')
    }
  }
  const saveFeishu = (f: FeishuTable): void => {
    mkdirSync(dir, { recursive: true })
    writeFileSync(feishuFile + '.tmp', JSON.stringify({ version: 1, syncedAt: f.syncedAt, active: f.active, table: f.wire }), { mode: 0o600 })
    renameSync(feishuFile + '.tmp', feishuFile)
  }
  const using = (): 'none' | 'file' | 'feishu' => (feishu && (feishu.active || !table) ? 'feishu' : table ? 'file' : 'none')
  const current = (): Table | undefined => (using() === 'feishu' ? feishu!.table : table)
  const getStatus = (): CatalogStatus =>
    using() === 'feishu' ? { count: feishu!.table.items.length, source: '飞书产品信息表', updatedAt: feishu!.syncedAt } : { ...status }
  const notify = (): void => {
    for (const fn of listeners) {
      try { fn(getStatus()) } catch { console.warn('产品信息表更新通知失败') }
    }
  }
  return {
    getStatus,
    getByStyleNo: (s) => current()?.getByStyleNo(s),
    list: () => current()?.items ?? [],
    resolve: (q) => current()?.resolve(q, getProducts) ?? { ok: false, reason: 'empty' },
    feishuRev: () => (received && feishu ? feishu.wire.rev : ''),
    sources: () => ({ using: using(), fileCount: table?.items.length ?? 0, feishuCount: feishu?.table.items.length ?? 0 }),
    applyFeishu(raw, syncedAt) {
      const next = buildFeishu(raw)
      received = true
      if (JSON.stringify(next.wire) === JSON.stringify(feishu?.wire)) return false
      feishu = { ...next, syncedAt, active: feishu?.active ?? !table }
      // 存不进去也先用新的；下次启动会再收一遍
      try { saveFeishu(feishu) } catch { console.warn('飞书产品信息表没能存到本机') }
      if (using() === 'feishu') notify()
      return true
    },
    use(origin) {
      if (!feishu || (origin === 'file' && !table) || using() === origin) return
      feishu = { ...feishu, active: origin === 'feishu' }
      try { saveFeishu(feishu) } catch { console.warn('没能记住用哪一份产品信息表') }
      notify()
    },
    subscribe(fn) {
      listeners.add(fn)
      return () => { listeners.delete(fn) }
    },
    async importFile(path) {
      if (importing) throw new Error('上一份产品信息表还在导入，请稍后重试')
      importing = true
      try {
        const rows = await readRows(path)
        const next = buildTable(rows)
        const source = basename(path)
        const updatedAt = Date.now()
        const json = JSON.stringify({ version: 1, source, updatedAt, rows })
        if (Buffer.byteLength(json) > MAX_CACHE) throw new Error('产品信息表数据太多，请删去空白行列后重试')
        const tmp = file + '.' + randomUUID() + '.tmp'
        try {
          await mkdir(dir, { recursive: true })
          await writeFile(tmp, json, { flag: 'wx', mode: 0o600 })
          await rename(tmp, file)
        } catch {
          await unlink(tmp).catch(() => {})
          throw new Error('产品信息表未能保存，请检查磁盘空间和权限')
        }
        table = next
        status = { count: next.items.length, source, updatedAt }
        // 运营特意导入了文件就用它；飞书那份照样收着，可以再换回去
        if (feishu?.active) {
          feishu = { ...feishu, active: false }
          try { saveFeishu(feishu) } catch { console.warn('没能记住用哪一份产品信息表') }
        }
        notify()
      } finally {
        importing = false
      }
    }
  }
}
