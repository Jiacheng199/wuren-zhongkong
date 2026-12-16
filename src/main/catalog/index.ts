import { existsSync, readFileSync, statSync } from 'node:fs'
import { mkdir, readFile, rename, stat, unlink, writeFile } from 'node:fs/promises'
import { basename, extname, join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { readSheet } from 'read-excel-file/node'
import type { CatalogStatus, ProductCatalog } from '@shared/productCatalog'
import type { Product } from '@shared/types'
import { decodeText, parseCsv, type SheetRows } from '../config/products'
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

export function createProductCatalog(dir: string, getProducts: () => readonly Product[]): ProductCatalog & { importFile(path: string): Promise<void> } {
  const file = join(dir, 'product-catalog.json')
  const listeners = new Set<(s: CatalogStatus) => void>()
  let table: ReturnType<typeof buildTable> | undefined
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
  return {
    getStatus: () => ({ ...status }),
    getByStyleNo: (s) => table?.getByStyleNo(s),
    list: () => table?.items ?? [],
    resolve: (q) => table?.resolve(q, getProducts) ?? { ok: false, reason: 'empty' },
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
        for (const fn of listeners) {
          try { fn({ ...status }) } catch { console.warn('产品信息表更新通知失败') }
        }
      } finally {
        importing = false
      }
    }
  }
}
