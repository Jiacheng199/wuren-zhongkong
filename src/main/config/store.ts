/**
 * 存盘的配置：一个 JSON 文件。不依赖 electron（文件选择框、提示框由调用方传进来），方便测试。
 */
import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { extname, join } from 'node:path'
import { readSheet } from 'read-excel-file/node'
import type { SessionConfig } from '@shared/types'
import { decodeText, parseCsv, rowsToProducts, type ImportIssue, type ImportResult, type SheetRows } from './products'
import { sanitizeConfig } from './sanitize'

export interface ConfigStore {
  get(): SessionConfig
  set(config: SessionConfig): void
  subscribe(listener: (config: SessionConfig) => void): () => void
  /** 弹文件选择框导入商品表；取消或表格有错返回 null */
  importProducts(): Promise<SessionConfig | null>
}

export interface ImportReport {
  file: string
  ok: boolean
  count: number
  errors: ImportIssue[]
  warnings: ImportIssue[]
}

export interface FileConfigStoreOptions {
  /** 存盘目录；传函数时到第一次读写才取（electron 的 userData 要等 app 初始化） */
  dir: string | (() => string)
  fileName?: string
  allowAuto?: boolean
  /** 让运营选商品表，返回文件路径；取消返回 null */
  pickProductFile?: () => Promise<string | null>
  /** 告诉运营导入结果（有错时列出哪一行哪一列） */
  reportImport?: (report: ImportReport) => Promise<void> | void
  /** 读盘时发现坏文件、修正了数据 */
  onLoadProblems?: (problems: string[]) => void
  now?: () => number
}

export const PRODUCT_FILE_EXTENSIONS = ['csv', 'txt', 'xlsx']

/** 按扩展名读商品表文件，返回解析结果（不改配置） */
export async function readProductFile(path: string): Promise<ImportResult> {
  const ext = extname(path).toLowerCase()
  if (ext === '.xls') return { products: [], warnings: [], errors: [{ message: '不支持老的 .xls 格式，请在 Excel 里“另存为” .xlsx 或 CSV 再导入' }] }
  let rows: SheetRows
  try {
    const bytes = await readFile(path)
    rows = ext === '.xlsx' ? ((await readSheet(bytes)) as SheetRows) : parseCsv(decodeText(bytes))
  } catch (e) {
    return { products: [], warnings: [], errors: [{ message: `文件读不出来：${e instanceof Error ? e.message : String(e)}` }] }
  }
  return rowsToProducts(rows)
}

export function createFileConfigStore(options: FileConfigStoreOptions): ConfigStore {
  let resolvedDir: string | undefined
  const dir = (): string => (resolvedDir ??= typeof options.dir === 'function' ? options.dir() : options.dir)
  const filePath = (): string => join(dir(), options.fileName ?? 'session-config.json')
  const now = options.now ?? Date.now
  const sanitizeOpts = { allowAuto: options.allowAuto ?? false }
  const listeners = new Set<(c: SessionConfig) => void>()
  let config: SessionConfig | undefined

  function load(): SessionConfig {
    const file = filePath()
    if (!existsSync(file)) return sanitizeConfig({}, sanitizeOpts).config
    let raw: unknown
    try {
      raw = JSON.parse(readFileSync(file, 'utf8'))
    } catch (e) {
      // 坏文件挪到一边留着排查，软件照常用默认配置起来
      const broken = file.replace(/\.json$/, '') + `.broken-${now()}.json`
      try {
        renameSync(file, broken)
      } catch {
        /* 挪不动也不影响启动 */
      }
      options.onLoadProblems?.([`配置文件损坏（${e instanceof Error ? e.message : String(e)}），已改用默认配置，坏文件留在 ${broken}`])
      return sanitizeConfig({}, sanitizeOpts).config
    }
    const { config: clean, problems } = sanitizeConfig(raw, sanitizeOpts)
    if (problems.length) options.onLoadProblems?.(problems)
    return clean
  }

  function save(next: SessionConfig): void {
    const file = filePath()
    mkdirSync(dir(), { recursive: true })
    // 先写临时文件再改名，写到一半断电也不会留下半个文件
    const tmp = `${file}.tmp`
    const text = JSON.stringify(next, null, 2)
    writeFileSync(tmp, text, 'utf8')
    try {
      renameSync(tmp, file)
    } catch {
      // Windows 上杀毒软件或同步盘偶尔锁住目标文件，改名会报 EPERM：退回直接覆盖写
      writeFileSync(file, text, 'utf8')
      try {
        unlinkSync(tmp)
      } catch {
        /* 临时文件删不掉不影响 */
      }
    }
  }

  const current = (): SessionConfig => (config ??= load())

  const store: ConfigStore = {
    get: current,
    set(next) {
      const { config: clean } = sanitizeConfig(next, sanitizeOpts)
      save(clean)
      config = clean
      listeners.forEach((l) => l(clean))
    },
    subscribe(listener) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    async importProducts() {
      const path = await options.pickProductFile?.()
      if (!path) return null
      const result = await readProductFile(path)
      const ok = result.errors.length === 0
      await options.reportImport?.({ file: path, ok, count: result.products.length, errors: result.errors, warnings: result.warnings })
      if (!ok) return null
      store.set({ ...current(), products: result.products })
      return current()
    }
  }
  return store
}
