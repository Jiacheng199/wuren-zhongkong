/** 货号素材面板里能单测的部分（S 路） */
import { newTypeId } from '../../main/media/product/settings'
import { PRODUCT_LIMITS, type ProductCatalogView, type ProductMediaType, type ProductMediaView, type ProductScanView } from '../../main/media/product/types'

export function newProductType(): ProductMediaType {
  return { id: newTypeId(), name: '', words: [] }
}

const time = (at: number): string => new Date(at).toLocaleString('zh-CN', { hour12: false, month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' })

/** 产品信息表概况一句话 */
export function describeCatalog(c: ProductCatalogView | undefined): { ok: boolean; text: string } {
  if (!c || !c.connected) return { ok: false, text: '产品信息表还没接上：讲到哪个商品都会提示“没有相关素材”' }
  if (c.error) return { ok: false, text: `产品信息表有问题：${c.error}` }
  if (!c.count) return { ok: false, text: '产品信息表是空的：讲到哪个商品都会提示“没有相关素材”' }
  return { ok: true, text: `产品信息表：${c.count} 款${c.source ? `（${c.source}）` : ''}${c.updatedAt ? `，${time(c.updatedAt)} 更新` : ''}` }
}

/** 扫描概况一句话 */
export function describeScan(scan: ProductScanView | undefined): string {
  if (scan?.scanning) return '正在扫描…'
  if (scan?.error) return '请检查文件夹位置和读取权限。恢复访问后点“重新扫描”，也可以另选文件夹。'
  if (scan?.at === undefined) return '还没扫描，请点“重新扫描”。'
  if (!scan.files) return `没扫到可用素材，请检查文件夹位置和文件格式。最多扫描 ${PRODUCT_LIMITS.maxScanDepth} 层子文件夹，跳过隐藏文件和快捷方式。`
  return `扫到 ${scan.codes} 个货号、${scan.files} 个文件${scan.productsWithMedia !== undefined ? `；产品信息表里有 ${scan.productsWithMedia} 款有素材` : ''}；${time(scan.at)} 扫描${scan.truncated ? `。文件太多，只扫了前 ${PRODUCT_LIMITS.maxScanFiles} 个，请确认选的是素材总文件夹，不是整个磁盘` : ''}`
}

export function describeFallback(folder: string | undefined, scan: ProductScanView | undefined): string {
  if (!folder) return '首次同步完成后即可使用。'
  if (scan?.folder === folder) {
    if (scan.scanning) return '正在扫描本地文件夹…'
    if (scan.error) return '本地文件夹读取失败，请检查文件夹位置和读取权限。'
    if (scan.at !== undefined) return scan.files ? '首次同步完成前仍用本地文件夹。' : '本地文件夹没有可用素材。'
  }
  return '本地文件夹尚未扫描。'
}

export function describeSync(sync: ProductMediaView['sync']): string {
  switch (sync?.phase) {
    case 'unpaired': return '请在“这台电脑”配对 Mac 管理后台'
    case 'unsupported': return '请升级 Mac 管理后台'
    case 'offline': return '管理后台离线'
    case 'waiting': return '等待 Mac 管理后台备好素材'
    case 'checking': return '正在核对素材'
    case 'downloading': return sync.total ? `正在同步 ${Math.floor(100 * sync.done / sync.total)}%` : '正在同步'
    case 'ready': return '同步完成'
    case 'error': return sync.error
    default: return '等待同步'
  }
}
