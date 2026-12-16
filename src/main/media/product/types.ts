/**
 * 货号素材（S 路）的类型和常量。
 *
 * 主播说“给大家看一下这双鞋的上脚效果”→ 看现在讲解的是哪号链接 → 拿到商品 ID → 查产品信息表得到 SPU / SKU 货号
 * → 在“货号素材总文件夹”里找这个货号的素材 → 有就播（播放窗口或 OBS），没有就在提词屏上提示一句。
 *
 * 这个文件不引用 node / electron，界面（src/renderer/media-config）也直接用它。
 */

/** 一类素材：名字和口令词。文件路径里包含名字或任何一个口令词就归到这一类 */
export interface ProductMediaType {
  id: string
  name: string
  words: string[]
}

export type ProductPlayMode = 'window' | 'obs'

export interface ProductMediaSettings {
  /** 总开关，默认关 */
  enabled: boolean
  /** 货号素材总文件夹（绝对路径）。软件只读，不改、不搬里面的文件 */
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
  /** 产品信息表文件最大 20 MB */
  maxTableBytes: 20 * 1024 * 1024,
  /** 扫描上限：总文件夹下的文件数（防止误选了整个磁盘） */
  maxScanFiles: 20_000,
  /** 货号子文件夹里往下最多找几层 */
  maxScanDepth: 4,
  /** 素材文件扩展名，和现有素材一样 */
  exts: ['.mp4', '.webm', '.mp3', '.wav', '.m4a'] as readonly string[]
} as const

export const DEFAULT_ACTION_WORDS: readonly string[] = ['看一下', '给大家看', '展示一下', '播一下']

export const DEFAULT_PRODUCT_TYPES: readonly ProductMediaType[] = [
  { id: 'shangjiao', name: '上脚效果', words: ['上脚', '上身', '穿上', '试穿'] },
  { id: 'xijie', name: '细节', words: ['做工', '特写', '近看'] },
  { id: 'zhengti', name: '整体', words: ['全身', '搭配', '穿搭'] }
]

export function defaultProductMediaSettings(): ProductMediaSettings {
  return {
    enabled: false,
    folder: '',
    actionWords: [...DEFAULT_ACTION_WORDS],
    types: DEFAULT_PRODUCT_TYPES.map((t) => ({ ...t, words: [...t.words] })),
    playWithoutType: true,
    cooldownSec: PRODUCT_LIMITS.defaultCooldownSec,
    hintSec: PRODUCT_LIMITS.defaultHintSec,
    maxPlaySec: PRODUCT_LIMITS.defaultPlaySec,
    volume: 100,
    playMode: 'window',
    obs: { scene: '', mediaInput: '' }
  }
}

/** 产品信息表的几列 */
export type ProductColumnField = 'productId' | 'spu' | 'sku' | 'title'

export const PRODUCT_COLUMN_LABEL: Record<ProductColumnField, string> = {
  productId: '商品 ID',
  spu: 'SPU 货号',
  sku: 'SKU 货号',
  title: '商品名称'
}

/** 运营指定的列：字段 → 表头原文 */
export type ProductColumnMap = Partial<Record<ProductColumnField, string>>

/** 产品信息表里的一个商品 */
export interface ProductInfoEntry {
  productId: string
  spu?: string
  skus: string[]
  title?: string
}

/** 导入后的概况（给界面看） */
export interface ProductTableMeta {
  /** 运营选的文件名（不含目录） */
  originalName: string
  /** 原文件的路径（点“重新导入”时从这里再读一次） */
  sourcePath: string
  importedAt: number
  /** 数据行数（不算表头和空行） */
  rowCount: number
  productCount: number
  skuCount: number
  /** 实际用的列（表头原文） */
  columns: ProductColumnMap
  /** 导入时的提醒（最多 20 条） */
  warnings: string[]
}

export interface ProductImportResult {
  ok: boolean
  message?: string
  meta?: ProductTableMeta
  /** 列名认不出来：让运营在界面上指定哪一列是什么 */
  needsMapping?: { fileName: string; headers: string[]; detected: ProductColumnMap; missing: string }
}

/** 扫描结果概况 */
export interface ProductScanView {
  folder: string
  scanning: boolean
  at?: number
  /** 扫到多少个货号（按顶层子文件夹名 / 文件名前缀算） */
  codes: number
  files: number
  /** 产品信息表里有素材的商品数（两样都有时才算） */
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

export type ProductMissReason = 'notExplaining' | 'noProductId' | 'noTable' | 'notInTable' | 'noFolder' | 'noMedia'

export interface ProductMediaView {
  enabled: boolean
  table?: ProductTableMeta
  /** 启动时产品信息表的缓存读不了的原因 */
  tableProblem?: string
  scan?: ProductScanView
}

export interface ProductTestRequest {
  /** 不填用现在讲解的商品 */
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
  /** 商品 ID 是从哪来的 */
  productIdFrom?: string
  cartIndex?: number
  title?: string
  spu?: string
  skus?: string[]
  /** 按货号列出的素材（先 SKU 后 SPU） */
  groups?: Array<{ code: string; kind: 'sku' | 'spu'; files: ProductTestFile[] }>
  /** 主播的话认成了什么 */
  intent?: string
  /** 这句话会播哪个文件 */
  chosen?: string
}
