/**
 * 产品信息表查不到时的兜底查询（以后接万里牛 ERP 的商品接口）。这次不接，默认的实现是“没有”。
 *
 * 以后接万里牛时：
 * - 实现一个 SkuFallback，enabled 为 true，lookupSkus 按抖音商品 ID 查出 SPU / SKU 货号；
 * - 接口文档：万里牛（湖畔网络）开放平台，地址大概是 https://open.hupun.com （没核实，要找用户或万里牛要正式文档），用“商品查询”一类接口按平台商品 ID / 商家编码查，要用户提供 appKey 和 appSecret；
 * - appKey / appSecret 和别的密钥一样：在设置里填，用系统的加密存储（safeStorage）保存在本机，只写不读，不进配置文件、不进日志、不进仓库；
 * - 这是联网查询，按 CLAUDE.md 第 16 条，没开播时不调用；查询有超时（调用方 1.5 秒），超时或出错当作“查不到”。
 */
import type { ProductInfoEntry } from './types'

export interface SkuFallback {
  /** false 时调用方根本不调 lookupSkus（查询保持同步，不多等） */
  readonly enabled: boolean
  readonly name: string
  lookupSkus(productId: string): Promise<ProductInfoEntry | null>
}

export const NO_FALLBACK: SkuFallback = {
  enabled: false,
  name: '没有',
  lookupSkus: async () => null
}

/** 兜底查询最多等多久 */
export const FALLBACK_TIMEOUT_MS = 1500
