/**
 * 货号素材的“家当”打包在一起给 app.ts 用：产品信息表（缓存在内存）、素材文件夹的索引、查素材、播放地址、测试入口。
 *
 * - 启动时：产品信息表从缓存 JSON 读进内存（tableStore 建的时候就读了）；设置里开着并选了文件夹就扫描一遍（异步，不卡启动）。
 * - 设置里的文件夹改了（保存素材后）自动重新扫描；运营点“重新扫描”也扫。同时只认最后一次扫描的结果。
 * - 播放窗口取文件：只认最近一次扫描到的文件（按随机名字找），而且取的时候再核对一遍：还在总文件夹里、是普通文件、不是链接。
 *   所以本机素材服务不会变成“任意文件读取”。
 * - 查询不碰表格文件、不碰网络；产品信息表里没有时才走兜底查询（以后接万里牛；现在没有，见 lookup.ts），并且只在直播中查。
 */
import { lstatSync, realpathSync } from 'node:fs'
import { sep } from 'node:path'
import type { MediaCue } from '../types'
import type { Timers } from '../controller'
import { realTimers } from '../controller'
import { intentLabel, matchProductIntent } from './intent'
import { FALLBACK_TIMEOUT_MS, NO_FALLBACK, type SkuFallback } from './lookup'
import { currentProduct, linkLabel, resolveProductMedia, type ExplainInfo, type ProductResolution, type ResolveContext } from './resolver'
import { filesForCode, pickProductFiles, scanProductMedia, typesOfFile, type ProductMediaFile, type ProductMediaIndex } from './scan'
import { createProductTableStore, type ProductTableStore } from './tableStore'
import type { ProductColumnMap, ProductImportResult, ProductMediaSettings, ProductMediaType, ProductMediaView, ProductScanView, ProductTestRequest, ProductTestResult } from './types'

export interface ProductContext {
  explain: ExplainInfo | undefined
  cart?: ResolveContext['cart']
  products?: ResolveContext['products']
}

export interface ProductMediaServiceOptions {
  /** 用户数据目录下的 product-media 文件夹 */
  dir: string
  getSettings(): ProductMediaSettings
  /** 素材条目（挖掉素材自己说的话时用） */
  getCues?(): readonly MediaCue[]
  /** 现在讲解的是哪个、页面商品列表、开播配置的商品表 */
  getContext(): ProductContext
  /** 播放服务里这个名字的地址 */
  urlForToken(token: string): string
  fallback?: SkuFallback
  /** 在不在直播（兜底查询是联网的，没开播不查） */
  isLive?(): boolean
  onChange?(): void
  timers?: Timers
  scan?: typeof scanProductMedia
}

export interface ProductMediaService {
  readonly tables: ProductTableStore
  /** 启动：选了文件夹就扫描一遍 */
  start(): void
  /** 设置保存后调：文件夹变了就重新扫描 */
  settingsChanged(): void
  rescan(): Promise<ProductScanView>
  importTable(path: string, columns?: ProductColumnMap): Promise<ProductImportResult>
  reimport(columns?: ProductColumnMap): Promise<ProductImportResult>
  resolve(type: ProductMediaType | undefined): ProductResolution | Promise<ProductResolution>
  urlFor(file: ProductMediaFile): string
  /** 本机素材服务用：随机名字 → 绝对路径；不是扫描到的、或者已经不在总文件夹里了返回 null */
  resolveToken(name: string): string | null
  test(req: ProductTestRequest): ProductTestResult
  view(): ProductMediaView
  index(): ProductMediaIndex | undefined
}

const errText = (e: unknown): string => (e instanceof Error ? e.message : String(e))

export function createProductMediaService(options: ProductMediaServiceOptions): ProductMediaService {
  const timers = options.timers ?? realTimers
  const doScan = options.scan ?? scanProductMedia
  const fallback = options.fallback ?? NO_FALLBACK
  const tables = createProductTableStore({ dir: options.dir, now: timers.now })
  let index: ProductMediaIndex | undefined
  let realRoot: string | undefined
  let scanning = false
  let scanError: string | undefined
  let scannedFolder = ''
  let scanSeq = 0
  let withMedia: number | undefined

  const changed = (): void => {
    try {
      options.onChange?.()
    } catch (e) {
      console.error('[product-media] 通知出错:', errText(e))
    }
  }

  const countWithMedia = (): void => {
    const t = tables.get()
    if (!t || !index) {
      withMedia = undefined
      return
    }
    let n = 0
    for (const e of t.byId.values()) {
      if ([...e.skus, ...(e.spu ? [e.spu] : [])].some((code) => filesForCode(index!, code).length > 0)) n++
    }
    withMedia = n
  }

  const scanView = (): ProductScanView | undefined => {
    const folder = options.getSettings().folder
    if (!folder && !index && !scanning) return undefined
    return {
      folder: scannedFolder || folder,
      scanning,
      ...(index ? { at: index.at, codes: index.codes, files: index.files, ...(index.truncated ? { truncated: true } : {}) } : { codes: 0, files: 0 }),
      ...(withMedia !== undefined ? { productsWithMedia: withMedia } : {}),
      ...(scanError ? { error: scanError } : {})
    }
  }

  const rescan = async (): Promise<ProductScanView> => {
    const folder = options.getSettings().folder
    const my = ++scanSeq
    if (!folder) {
      index = undefined
      realRoot = undefined
      scannedFolder = ''
      scanError = undefined
      scanning = false
      withMedia = undefined
      changed()
      return { folder: '', scanning: false, codes: 0, files: 0 }
    }
    scanning = true
    changed()
    try {
      const next = await doScan(folder, { now: timers.now })
      if (my !== scanSeq) return scanView() ?? { folder, scanning: true, codes: 0, files: 0 }
      index = next
      scannedFolder = folder
      try {
        realRoot = realpathSync(folder)
      } catch {
        realRoot = undefined
      }
      scanError = undefined
    } catch (e) {
      if (my !== scanSeq) return scanView() ?? { folder, scanning: true, codes: 0, files: 0 }
      index = undefined
      realRoot = undefined
      scannedFolder = folder
      scanError = errText(e)
    }
    scanning = false
    countWithMedia()
    changed()
    return scanView()!
  }

  const context = (): ResolveContext => {
    const c = options.getContext()
    const s = options.getSettings()
    return { explain: c.explain, ...(c.cart ? { cart: c.cart } : {}), ...(c.products ? { products: c.products } : {}), table: tables.get()?.byId, index, settings: s }
  }

  return {
    tables,
    start() {
      if (options.getSettings().folder) void rescan()
    },
    settingsChanged() {
      if (options.getSettings().folder !== scannedFolder) void rescan()
      else changed()
    },
    rescan,
    async importTable(path, columns) {
      const r = await tables.importFile(path, columns)
      countWithMedia()
      changed()
      return r
    },
    async reimport(columns) {
      const r = await tables.reimport(columns)
      countWithMedia()
      changed()
      return r
    },
    resolve(type) {
      const ctx = context()
      const first = resolveProductMedia(ctx, type)
      // 产品信息表里没有：有兜底查询、并且在直播中才查（联网），最多等 1.5 秒
      if (first.ok || first.reason !== 'notInTable' || !fallback.enabled || !first.productId || options.isLive?.() === false) return first
      const productId = first.productId
      return new Promise<ProductResolution>((resolve) => {
        const timer = timers.setTimeout(() => resolve(first), FALLBACK_TIMEOUT_MS)
        fallback.lookupSkus(productId).then(
          (entry) => {
            timers.clearTimeout(timer)
            resolve(entry ? resolveProductMedia(context(), type, { ...entry, productId }) : first)
          },
          () => {
            timers.clearTimeout(timer)
            resolve(first)
          }
        )
      })
    },
    urlFor: (file) => options.urlForToken(file.token),
    resolveToken(name) {
      const f = index?.byToken.get(name)
      if (!f || !realRoot) return null
      try {
        const st = lstatSync(f.path)
        if (!st.isFile()) return null
        const real = realpathSync(f.path)
        return real.startsWith(realRoot + sep) ? f.path : null
      } catch {
        return null
      }
    },
    test(req) {
      const settings = options.getSettings()
      const ctx = context()
      const table = ctx.table
      const typed = req.productId?.trim()
      const cur = currentProduct(ctx)
      const productId = typed || cur?.productId
      const from = typed ? '手填' : cur?.from
      const head = {
        ...(productId ? { productId } : {}),
        ...(from ? { productIdFrom: from } : {}),
        ...(!typed && cur ? { cartIndex: cur.cartIndex, ...(cur.title ? { title: cur.title } : {}) } : {})
      }
      if (!productId) {
        return { ok: false, ...head, message: cur ? `${linkLabel(cur.cartIndex)}读不到商品 ID（页面上没有，开播配置的商品表里也没有这个序号）。可以手填商品 ID 试` : '现在没在讲解商品。可以手填商品 ID 试' }
      }
      if (!table) return { ok: false, ...head, message: '还没导入产品信息表' }
      const entry = table.get(productId)
      if (!entry) return { ok: false, ...head, message: `产品信息表里没有商品 ID ${productId}` }
      const base = { ...head, ...(entry.spu ? { spu: entry.spu } : {}), skus: entry.skus }
      if (!index) return { ok: false, ...base, message: settings.folder ? (scanError ?? '素材文件夹还没扫描好') : '还没选素材总文件夹' }
      const groups = [...entry.skus.map((code) => ({ code, kind: 'sku' as const })), ...(entry.spu ? [{ code: entry.spu, kind: 'spu' as const }] : [])].map((g) => ({
        ...g,
        files: filesForCode(index!, g.code).map((f) => ({ name: f.rel, types: typesOfFile(f, settings.types).map((t) => t.name) }))
      }))
      const total = new Set(groups.flatMap((g) => g.files.map((f) => f.name))).size
      let intent: string | undefined
      let chosen: string | undefined
      let message = total ? `找到 ${total} 个素材` : '这个商品的货号没有素材'
      if (req.text?.trim()) {
        const i = matchProductIntent(req.text, { ...settings, enabled: true }, options.getCues?.() ?? [])
        if (!i) {
          intent = '这句话不会触发（没有动作词，或者只有动作词但设置里关了“没说哪一类也播”）'
        } else {
          intent = intentLabel(i)
          const picked = pickProductFiles(index, entry, settings.types, i.type)
          if ('files' in picked) {
            chosen = picked.files[0]!.rel
            message = `会播“${chosen}”${i.type && picked.files.length > 1 ? `（这一类有 ${picked.files.length} 个，按文件名轮着播）` : ''}`
          } else message = `没有${i.type ? `${i.type.name}的` : ''}素材，会在提词屏上提示`
        }
      }
      return { ok: total > 0, ...base, groups, ...(intent ? { intent } : {}), ...(chosen ? { chosen } : {}), message }
    },
    view() {
      const s = options.getSettings()
      const meta = tables.get()?.meta
      const scan = scanView()
      const problem = tables.loadProblem()
      return { enabled: s.enabled, ...(meta ? { table: meta } : {}), ...(problem ? { tableProblem: problem } : {}), ...(scan ? { scan } : {}) }
    },
    index: () => index
  }
}
