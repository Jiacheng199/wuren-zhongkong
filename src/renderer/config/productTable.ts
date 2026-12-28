/** 开播配置“商品”页的“产品信息表”一节：把同步情况说成人话（纯函数，能单测） */
import type { ProductTableView } from '@shared/productCatalog'

const time = (at: number): string => new Date(at).toLocaleString('zh-CN', { hour12: false, month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' })

export interface ProductTableText {
  /** 现在用的是哪一份 */
  main: string
  ok: boolean
  /** 需要运营知道的事，一行一条 */
  notes: string[]
  canSync: boolean
  /** 可以换成另一份 */
  switchTo?: 'file' | 'feishu'
}

export function describeProductTable(v: ProductTableView): ProductTableText {
  const f = v.feishu
  const notes: string[] = []
  if (v.link === 'notPaired') notes.push('还没和 Mac 管理后台配对，收不到飞书的产品信息表。到“这台电脑”页配对。')
  if (v.link === 'offline') notes.push(v.feishuCount ? '现在连不上 Mac，先用上次收到的这份，连上后自动更新。' : '现在连不上 Mac，连上后自动取。')
  if (v.link === 'oldAdmin') notes.push('Mac 上的管理后台还是旧版，不会读产品信息表，要先更新它。')
  if (v.error) notes.push(v.error)
  if (v.link === 'ok' && f) {
    if (f.error) notes.push(`Mac 这次没读成飞书：${f.error}${v.feishuCount ? '。先用原来那份' : ''}`)
    if (f.listedWithoutId > 0) notes.push(`飞书里有 ${f.listedWithoutId} 行已上架但没填“抖店商品ID”，这些商品用不上，补上后自动更新。`)
    if (f.missingColumns.length > 0) notes.push(`飞书里没找到这几列：${f.missingColumns.join('、')}。改过列名的话要改回来。`)
  }
  const synced = f?.syncedAt ? `，${time(f.syncedAt)} 从飞书读的` : ''
  return {
    main:
      v.using === 'feishu' ? `正在用飞书的产品信息表：${v.feishuCount} 个商品${synced}`
        : v.using === 'file' ? `正在用本机导入的表：${v.fileCount} 款${v.feishuCount ? `。飞书那份也收到了（${v.feishuCount} 个商品）` : ''}`
          : '还没有产品信息表',
    ok: v.using !== 'none',
    notes,
    canSync: v.link === 'ok' && !f?.syncing,
    ...(v.using === 'file' && v.feishuCount ? { switchTo: 'feishu' as const } : v.using === 'feishu' && v.fileCount ? { switchTo: 'file' as const } : {})
  }
}
