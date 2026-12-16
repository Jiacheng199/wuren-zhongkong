/**
 * 货号素材索引里的纯函数（不读文件，界面和调度也能引用）：按货号找文件、按类型归类、按 SKU / SPU 挑素材。
 * 命名规则见 scan.ts。
 */
import { normalizeCueText } from '../match'
import { PRODUCT_LIMITS, type ProductMediaType } from './types'

export interface ProductMediaFile {
  /** 绝对路径 */
  path: string
  /** 相对总文件夹的路径（用 / 隔开，给人看、排序、归类用） */
  rel: string
  kind: 'audio' | 'video'
  /** 播放服务里用的名字（随机不可猜，只认扫描到的文件） */
  token: string
}

export interface TopEntry {
  /** 顶层文件夹名或文件名（不含扩展名），规范化后 */
  norm: string
  files: ProductMediaFile[]
}

export interface ProductMediaIndex {
  root: string
  at: number
  entries: TopEntry[]
  files: number
  /** 按顶层名字的第一个分隔符之前那段算的货号数 */
  codes: number
  truncated: boolean
  byToken: Map<string, ProductMediaFile>
}

/** 货号规范化：全角转半角、去首尾空格、不分大小写 */
export const normCode = (s: string): string => s.normalize('NFKC').trim().toLowerCase()

const SEPARATOR = /[\s\-_.()[\]#·+,、，=~@&]/

/** 规范化后的名字是不是属于这个货号：等于货号，或者货号后面紧跟分隔符 */
export function belongsToCode(normName: string, code: string): boolean {
  if (!code || !normName.startsWith(code)) return false
  if (normName.length === code.length) return true
  return SEPARATOR.test(normName[code.length]!)
}

export const headOf = (normName: string): string => {
  const m = SEPARATOR.exec(normName)
  return (m ? normName.slice(0, m.index) : normName) || normName
}

const extOf = (name: string): string => {
  const i = name.lastIndexOf('.')
  return i > 0 ? name.slice(i).toLowerCase() : ''
}

export function mediaKindOf(name: string): 'audio' | 'video' | null {
  const ext = extOf(name)
  if (!PRODUCT_LIMITS.exts.includes(ext)) return null
  return ext === '.mp4' || ext === '.webm' ? 'video' : 'audio'
}

const byRel = (a: ProductMediaFile, b: ProductMediaFile): number => a.rel.localeCompare(b.rel, 'zh-CN', { numeric: true })

/** 这个货号的所有素材，按相对路径（文件名）排序 */
export function filesForCode(index: ProductMediaIndex, code: string): ProductMediaFile[] {
  const c = normCode(code)
  if (!c) return []
  const out: ProductMediaFile[] = []
  for (const e of index.entries) if (belongsToCode(e.norm, c)) out.push(...e.files)
  return [...new Set(out)].sort(byRel)
}

/** 文件归到哪几类：相对路径（规范化）里包含类型名或任一口令词（至少 2 个字） */
export function typesOfFile(file: Pick<ProductMediaFile, 'rel'>, types: readonly ProductMediaType[]): ProductMediaType[] {
  const rel = normalizeCueText(file.rel.replace(/\.[^./]+$/, ''))
  return types.filter((t) =>
    [t.name, ...t.words].some((w) => {
      const n = normalizeCueText(w)
      return n.length >= PRODUCT_LIMITS.minWordChars && rel.includes(n)
    })
  )
}

export interface PickedFiles {
  code: string
  codeKind: 'sku' | 'spu'
  files: ProductMediaFile[]
}

/**
 * 按货号挑素材：先找 SKU 货号的（更具体，按表里的顺序），再找 SPU 货号的。
 * type 不填（只说了动作词）时这个货号的全部素材都算。
 * 都没有返回 null；这个商品有素材、但没有这一类的，返回 { anyFiles: true }。
 */
export function pickProductFiles(
  index: ProductMediaIndex,
  codes: { spu?: string; skus: readonly string[] },
  types: readonly ProductMediaType[],
  type?: ProductMediaType
): PickedFiles | { anyFiles: boolean } {
  let anyFiles = false
  const tries: Array<{ code: string; codeKind: 'sku' | 'spu' }> = [...codes.skus.map((code) => ({ code, codeKind: 'sku' as const })), ...(codes.spu ? [{ code: codes.spu, codeKind: 'spu' as const }] : [])]
  for (const t of tries) {
    const all = filesForCode(index, t.code)
    if (all.length) anyFiles = true
    const files = type ? all.filter((f) => typesOfFile(f, types).some((x) => x.id === type.id)) : all
    if (files.length) return { ...t, files }
  }
  return { anyFiles }
}
