/** 收 Mac 后台发来的飞书产品信息表，换进内存里的产品信息表；给开播配置“商品”页看同步情况。直播中照收，整份换，查询不等它 */
import type { ProductTableStatus, ProductTableView } from '@shared/productCatalog'
import type { ProductTableReceiver } from '../admin/device'
import type { LocalProductCatalog } from './index'

export interface FeishuSync extends ProductTableReceiver {
  view(): ProductTableView
  /** 下一次心跳（5 秒内）请 Mac 立刻重读飞书 */
  requestSync(): void
}

export function createFeishuSync(catalog: LocalProductCatalog, peer: () => { address: string; online: boolean }): FeishuSync {
  let status: ProductTableStatus | undefined
  /** 收到过带产品表的心跳回应没有；刚启动那几秒还没有，不能说 Mac 是旧版 */
  let heard = false
  let wanted = false
  let error: string | undefined
  let badRev = ''
  return {
    // 用不了的那一版也报上去，免得每 5 秒重发一遍
    rev: () => badRev || catalog.feishuRev(),
    takeSyncRequest() {
      const w = wanted
      wanted = false
      return w
    },
    setStatus(s) {
      status = s
      heard = true
    },
    apply(table, syncedAt) {
      try {
        catalog.applyFeishu(table, syncedAt)
        error = undefined
        badRev = ''
      } catch (e) {
        badRev = table.rev
        error = `飞书发来的产品信息表用不了，继续用原来的：${e instanceof Error ? e.message : '格式不对'}`
      }
    },
    requestSync() {
      wanted = true
    },
    view() {
      const p = peer()
      return {
        link: !p.address ? 'notPaired' : !p.online || !heard ? 'offline' : status ? 'ok' : 'oldAdmin',
        ...catalog.sources(),
        ...(status ? { feishu: status } : {}),
        ...(error ? { error } : {})
      }
    }
  }
}
