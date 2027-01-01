/**
 * 货号素材（S 路）的类型和常量。
 *
 * 主播说“播一下这双鞋的上脚效果视频”→ 看现在讲解的是哪号链接 → 用商品 ID、序号、标题去产品信息表
 *（L 路做的 ProductCatalog，src/shared/productCatalog.ts）查出货号和 SKU 货号 → 在“货号素材总文件夹”里找这个货号的素材
 * → 有就播（播放窗口或 OBS），没有就在主播大屏上提示一句。
 *
 * 设置单独存在用户数据目录的 media-product.json（不和素材条目放一份：两个面板各自有草稿，放一份会互相覆盖）。
 *
 * 这个文件不引用 node / electron，界面（src/renderer/media-config）也直接用它。
 */

import { MEDIA_RULES, type MediaSyncStatus } from '@shared/mediaLibrary'

/** 一类素材：名字和口令词。文件路径里包含名字或任何一个口令词就归到这一类 */
export interface ProductMediaType {
  id: string
  name: string
  words: string[]
}

export type ProductPlayMode = 'window' | 'obs'

export interface ProductMediaSettings {
  version: 1
  /** 总开关，默认关 */
  enabled: boolean
  /** 未指定时，首次完成后台同步后自动切换，保留本地目录。 */
  source?: 'local' | 'admin'
  /** 直播时同步限速，单位 MB/s */
  liveLimitMBps: number
  /** 本地货号素材总文件夹（绝对路径）。软件只读，不改、不搬里面的文件 */
  folder: string
  /** 动作词：主播的话里有动作词，才看是哪一类 */
  actionWords: string[]
  types: ProductMediaType[]
  /** 只说了动作词、没说哪一类时也播：这个货号只有一个素材就播它，有多个就播文件名排第一的 */
  playWithoutType: boolean
  /** 同一货号同一类多少秒内不重复（语音触发），默认 20 */
  cooldownSec: number
  /** “没有素材”的提示在提词屏上显示几秒，默认 5 */
  hintSec: number
  /** 拿不到素材时长时，最多播多少秒就停（OBS 也按这个切回），默认 60 */
  maxPlaySec: number
  /** 0–100（只对播放窗口有用；OBS 的音量在 OBS 里调） */
  volume: number
  playMode: ProductPlayMode
  /** 播放方式为 OBS 时：切到哪个场景、换哪个媒体源的文件 */
  obs: { scene: string; mediaInput: string }
}

export const PRODUCT_LIMITS = {
  minWordChars: 2,
  maxWordChars: 20,
  maxWords: 12,
  maxTypes: 10,
  maxTypeNameChars: 10,
  minCooldownSec: 3,
  maxCooldownSec: 3600,
  defaultCooldownSec: 20,
  minHintSec: 1,
  maxHintSec: 30,
  defaultHintSec: 5,
  minPlaySec: 5,
  maxPlaySec: 600,
  defaultPlaySec: 60,
  minLiveLimitMBps: 0.5,
  maxLiveLimitMBps: 20,
  ...MEDIA_RULES
} as const

export const DEFAULT_ACTION_WORDS: readonly string[] = ['看一下', '给大家看', '展示一下', '播一下']

export const DEFAULT_PRODUCT_TYPES: readonly ProductMediaType[] = [
  { id: 'shangjiao', name: '上脚效果', words: ['上脚', '上身', '穿上', '试穿'] },
  { id: 'xijie', name: '细节', words: ['做工', '特写', '近看'] },
  { id: 'zhengti', name: '整体', words: ['全身', '搭配', '穿搭'] }
]

export function defaultProductMediaSettings(): ProductMediaSettings {
  return {
    version: 1,
    enabled: false,
    folder: '',
    liveLimitMBps: 2,
    actionWords: [...DEFAULT_ACTION_WORDS],
    types: DEFAULT_PRODUCT_TYPES.map((t) => ({ ...t, words: [...t.words] })),
    playWithoutType: true,
    cooldownSec: PRODUCT_LIMITS.defaultCooldownSec,
    hintSec: PRODUCT_LIMITS.defaultHintSec,
    maxPlaySec: PRODUCT_LIMITS.defaultPlaySec,
    volume: 100,
    playMode: 'obs',
    obs: { scene: '', mediaInput: '' }
  }
}

/** 扫描结果概况 */
export interface ProductScanView {
  folder: string
  scanning: boolean
  at?: number
  /** 扫到多少个货号（按顶层子文件夹名 / 文件名前缀算） */
  codes: number
  files: number
  /** 产品信息表里有素材的款数（两样都有时才算） */
  productsWithMedia?: number
  /** 文件太多，只扫了前面一部分 */
  truncated?: boolean
  error?: string
}

/** “没有素材”的提示：提词屏显示 text，到 until 消失 */
export interface ProductHint {
  id: number
  text: string
  at: number
  until: number
  reason: ProductMissReason
}

/**
 * noCatalog：产品信息表没接上或是空的；notFound：表里没有这个商品；ambiguous：对上不止一条（不猜）；
 * noFolder：没选素材文件夹或还没扫描好；noMedia：这个货号没有（这一类的）素材
 */
export type ProductMissReason = 'notExplaining' | 'noCatalog' | 'notFound' | 'ambiguous' | 'noFolder' | 'noMedia'

/** 产品信息表的概况（L 路的 ProductCatalog.getStatus） */
export interface ProductCatalogView {
  connected: boolean
  count: number
  updatedAt?: number
  source?: string
  error?: string
}

export interface ProductMediaView {
  enabled: boolean
  catalog: ProductCatalogView
  scan?: ProductScanView
  sync?: MediaSyncStatus
  /** 当前索引用的是同步缓存，即使这份缓存为空。 */
  usingCache?: boolean
}

/** 货号素材写进操作日志的信息 */
export interface ProductLogInfo {
  cartIndex?: number
  productId?: string
  /** 货号（命中的 SKU 货号或款号） */
  code?: string
  /** 相对素材总文件夹的路径 */
  file?: string
  type?: string
}

export interface ProductSaveResult {
  ok: boolean
  settings: ProductMediaSettings
  errors: Array<{ message: string }>
  warnings: Array<{ message: string }>
}

export interface ProductTestRequest {
  /** 不填用现在讲解的商品（商品 ID、序号、标题一起去查） */
  productId?: string
  /** 主播的话（不填只看能找到哪些素材） */
  text?: string
}

export interface ProductTestFile {
  name: string
  /** 归到的类（类名） */
  types: string[]
}

export interface ProductTestResult {
  ok: boolean
  /** 一句话结论 */
  message: string
  productId?: string
  cartIndex?: number
  title?: string
  /** 产品信息表是按什么对上的 */
  matchedBy?: 'productId' | 'cartIndex' | 'title'
  styleNo?: string
  skus?: string[]
  /** 按货号列出的素材（先 SKU 后 SPU） */
  groups?: Array<{ code: string; kind: 'sku' | 'spu'; files: ProductTestFile[] }>
  /** 主播的话认成了什么 */
  intent?: string
  /** 这句话会播哪个文件 */
  chosen?: string
}
