/**
 * 货号素材的“家当”打包在一起给 app.ts 用：素材文件夹的索引、查素材、播放用的文件名、测试入口、概况。
 * 产品信息表不归这里：用 L 路的 ProductCatalog（src/shared/productCatalog.ts），没接上时一律“没有相关素材”。
 *
 * - 启动时：设置里选了文件夹就扫描一遍（异步，不卡启动）。
 * - 设置里的文件夹改了（保存后）自动重新扫描；运营点“重新扫描”也扫。同时只认最后一次扫描的结果。
 * - 播放窗口取文件：只认最近一次扫描到的文件（按扫描时起的随机名字找），而且取的时候再核对一遍：还在总文件夹里、是普通文件、
 *   不是链接。所以本机素材服务不会变成“任意文件读取”。
 * - 查询全是同步的：catalog 查内存，索引在内存，不碰网络。
 */
import { lstatSync, realpathSync } from 'node:fs'
import { join } from 'node:path'
import type { ProductCatalog } from '@shared/productCatalog'
import type { Timers } from '../controller'
import { realTimers } from '../controller'
import type { MediaCue } from '../types'
import { intentLabel, matchProductIntent } from './intent'
import { currentQuery, linkLabel, resolveProductMedia, styleNoOf, type ExplainInfo, type ProductResolution, type ResolveContext } from './resolver'
import { filesForCode, indexCatalogFiles, pickProductFiles, scanProductMedia, tokenFor, typesOfFile, type ProductMediaIndex } from './scan'
import type { ProductCatalogView, ProductMediaSettings, ProductMediaType, ProductMediaView, ProductScanView, ProductTestRequest, ProductTestResult } from './types'

export interface ProductContext {
  explain: ExplainInfo | undefined
  cart?: ResolveContext['cart']
}

export interface ProductMediaServiceOptions {
  getSettings(): ProductMediaSettings
  /** 素材条目（挖掉素材自己说的话时用） */
  getCues?(): readonly MediaCue[]
  /** 现在讲解的是哪个、页面商品列表 */
  getContext(): ProductContext
  /** 产品信息表；没接上为 undefined */
  getCatalog(): ProductCatalog | undefined
  onChange?(): void
  timers?: Timers
  scan?: typeof scanProductMedia
}

export interface ProductMediaService {
  /** 启动：选了文件夹就扫描一遍 */
  start(): void
  /** 设置保存后调：文件夹变了就重新扫描 */
  settingsChanged(): void
  /** 产品信息表更新了（重算“有素材的款数”） */
  catalogChanged(): void
  rescan(): Promise<ProductScanView>
  resolve(type: ProductMediaType | undefined): ProductResolution
  /** 本机素材服务用：扫描时起的名字 → 绝对路径；不是扫描到的、或者已经不在总文件夹里了返回 null */
  resolveToken(name: string): string | null
  test(req: ProductTestRequest): ProductTestResult
  view(): ProductMediaView
  index(): ProductMediaIndex | undefined
}

const errText = (e: unknown): string => (e instanceof Error ? e.message : String(e))

export function createProductMediaService(options: ProductMediaServiceOptions): ProductMediaService {
  const timers = options.timers ?? realTimers
  const doScan = options.scan ?? scanProductMedia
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
    const catalog = options.getCatalog()
    if (!catalog || !index) {
      withMedia = undefined
      return
    }
    try {
      const items = catalog.list()
      index.byCode = indexCatalogFiles(index.entries, items)
      let n = 0
      for (const item of items) {
        if ([...item.skuCodes, styleNoOf(item)].some((code) => filesForCode(index!, code).length > 0)) n++
      }
      withMedia = n
    } catch {
      index.byCode = new Map()
      withMedia = undefined
    }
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
    // 换目录立刻使旧令牌失效。记录本次请求的目录，快速从 A 换到 B 又换回 A 也能废弃 B 的结果。
    if (folder !== scannedFolder) {
      index = undefined
      realRoot = undefined
      scannedFolder = folder
      scanError = undefined
      withMedia = undefined
    }
    if (!folder) {
      scanning = false
      changed()
      return { folder: '', scanning: false, codes: 0, files: 0 }
    }
    scanning = true
    changed()
    try {
      const next = await doScan(folder, { now: timers.now })
      if (my !== scanSeq) return scanView() ?? { folder, scanning: true, codes: 0, files: 0 }
      index = next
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
      scanError = errText(e)
    }
    scanning = false
    countWithMedia()
    changed()
    return scanView()!
  }

  const context = (): ResolveContext => {
    const c = options.getContext()
    return { explain: c.explain, ...(c.cart ? { cart: c.cart } : {}), catalog: options.getCatalog(), index, settings: options.getSettings() }
  }

  const catalogView = (): ProductCatalogView => {
    const catalog = options.getCatalog()
    if (!catalog) return { connected: false, count: 0 }
    try {
      const s = catalog.getStatus()
      return { connected: true, count: s.count, ...(s.updatedAt !== undefined ? { updatedAt: s.updatedAt } : {}), ...(s.source ? { source: s.source } : {}), ...(s.error ? { error: s.error } : {}) }
    } catch (e) {
      return { connected: true, count: 0, error: errText(e) }
    }
  }

  return {
    start() {
      if (options.getSettings().folder) void rescan()
    },
    settingsChanged() {
      if (options.getSettings().folder !== scannedFolder) void rescan()
      else changed()
    },
    catalogChanged() {
      countWithMedia()
      changed()
    },
    rescan,
    resolve: (type) => resolveProductMedia(context(), type),
    resolveToken(name) {
      const f = index?.byToken.get(name)
      if (!f || !realRoot) return null
      try {
        const st = lstatSync(f.path)
        if (!st.isFile() || tokenFor(f.path, st) !== name) return null
        // 中间目录被替换成指向同一总目录中其他货号的链接也要拦下。
        return realpathSync(f.path) === join(realRoot, f.rel) ? f.path : null
      } catch {
        return null
      }
    },
    test(req) {
      const settings = options.getSettings()
      const ctx = context()
      const typed = req.productId?.trim()
      const q = typed ? { productId: typed } : currentQuery(ctx)
      const head = {
        ...(q?.productId ? { productId: q.productId } : {}),
        ...(q?.cartIndex !== undefined ? { cartIndex: q.cartIndex } : {}),
        ...(q?.title ? { title: q.title } : {})
      }
      if (!q) return { ok: false, message: '现在没在讲解商品。可以手填商品 ID 试' }
      const who = q.cartIndex !== undefined ? linkLabel(q.cartIndex) : `商品 ID ${q.productId}`
      if (!ctx.catalog) return { ok: false, ...head, message: '产品信息表还没接上，所有商品都会提示“没有相关素材”' }
      const r = ctx.catalog.resolve(q)
      if (!r.ok) {
        const why = { empty: '产品信息表还没加载或是空的', notFound: `产品信息表里找不到${who}`, ambiguous: `${who}在产品信息表里对上了不止一个商品（不猜，会提示没有相关素材）` }[r.reason]
        return { ok: false, ...head, message: why }
      }
      const item = r.item
      const styleNo = styleNoOf(item)
      const base = { ...head, matchedBy: r.by, ...(styleNo ? { styleNo } : {}), skus: item.skuCodes }
      if (!index) return { ok: false, ...base, message: settings.folder ? (scanError ?? '素材文件夹还没扫描好') : '还没选素材总文件夹' }
      const groups = [...item.skuCodes.map((code) => ({ code, kind: 'sku' as const })), ...(styleNo ? [{ code: styleNo, kind: 'spu' as const }] : [])].map((g) => ({
        ...g,
        files: filesForCode(index!, g.code).map((f) => ({ name: f.rel, types: typesOfFile(f, settings.types).map((t) => t.name) }))
      }))
      const total = new Set(groups.flatMap((g) => g.files.map((f) => f.name))).size
      let intent: string | undefined
      let chosen: string | undefined
      let message = total ? `找到 ${total} 个素材` : groups.length ? '这个商品的货号没有素材' : '产品信息表里这个商品没有可用的货号：没填，或者和别的链接重复'
      if (req.text?.trim()) {
        const i = matchProductIntent(req.text, { ...settings, enabled: true }, options.getCues?.() ?? [])
        if (!i) {
          intent = '这句话不会触发（没有动作词，或者只有动作词但设置里关了“没说哪一类也播”）'
        } else {
          intent = intentLabel(i)
          const picked = pickProductFiles(index, { ...(styleNo ? { spu: styleNo } : {}), skus: item.skuCodes }, settings.types, i.type)
          if ('files' in picked) {
            chosen = picked.files[0]!.rel
            message = `会播“${chosen}”${i.type && picked.files.length > 1 ? `（这一类有 ${picked.files.length} 个，按文件名轮着播）` : ''}`
          } else message = `没有${i.type ? `${i.type.name}的` : '相关'}素材，会在主播大屏上提示`
        }
      }
      return { ok: total > 0, ...base, groups, ...(intent ? { intent } : {}), ...(chosen ? { chosen } : {}), message }
    },
    view() {
      const s = options.getSettings()
      const scan = scanView()
      return { enabled: s.enabled, catalog: catalogView(), ...(scan ? { scan } : {}) }
    },
    index: () => index
  }
}
