/**
 * 货号素材总文件夹：扫描、按货号找文件、按类型归类。
 *
 * 命名规则（运营不用一条条配）：
 * - 总文件夹下以货号命名的子文件夹：`ABC123/上脚效果.mp4`，子文件夹里再分文件夹也行（`ABC123/上脚/1.mp4`），最多往下 4 层；
 * - 或者直接放在总文件夹下、以货号开头命名的文件：`ABC123-上脚效果.mp4`、`ABC123_细节.mp4`、`ABC123.mp4`。
 * 货号后面要么什么都没有，要么紧跟一个分隔符（- _ 空格 . 括号 # 等），所以货号 ABC1 不会认到 ABC123 的文件。
 * 子文件夹名也按这条规则，`ABC123-黑色/` 算 ABC123 的。货号比对忽略大小写、首尾空格和全角半角。
 *
 * 只认 mp4 / webm / mp3 / wav / m4a；不跟随快捷方式和符号链接（免得播放服务被引到总文件夹外面）；跳过隐藏文件和 Office 临时文件。
 * 文件只读，不改、不搬。
 *
 * 纯函数（按货号找文件、归类、挑素材）在 mediaIndex.ts。
 *
 * 类型归类在查的时候做（改了类型不用重新扫描）：文件在总文件夹里的相对路径（含子文件夹名）包含类型名或任一口令词，就归到这一类，
 * 一个文件可以同时属于几类。
 */
import { createHash } from 'node:crypto'
import type { Stats } from 'node:fs'
import { lstat, readdir } from 'node:fs/promises'
import { extname, join, relative, sep } from 'node:path'
import { skipMediaName } from '@shared/mediaLibrary'
import type { CachedMedia } from './mediaCache'
import { compareMediaNames, headOf, mediaKindOf, normCode, type ProductMediaFile, type ProductMediaIndex, type TopEntry } from './mediaIndex'
import { PRODUCT_LIMITS } from './types'

export * from './mediaIndex'

/** 令牌包含扫描时的文件身份。原路径换了文件，需要重新扫描。 */
export function tokenFor(path: string, st: Stats): string {
  const stamp = [path, st.dev, st.ino, st.size, st.mtimeMs, st.ctimeMs].join('\0')
  return `pm-${createHash('sha256').update(stamp).digest('hex').slice(0, 24)}${extname(path).toLowerCase()}`
}

const toRel = (root: string, p: string): string => relative(root, p).split(sep).join('/')

export interface ScanOptions {
  maxFiles?: number
  maxDepth?: number
  now?: () => number
  signal?: AbortSignal
}

/** 按原始相对路径归类。同一份缓存文件可有多个素材名，播放令牌只对应一个物理文件。 */
function buildIndex(root: string, files: ProductMediaFile[], at: number, truncated = false): ProductMediaIndex {
  const groups = new Map<string, TopEntry>()
  const byToken = new Map<string, ProductMediaFile>()
  const heads = new Set<string>()
  for (const f of files) {
    const slash = f.rel.indexOf('/')
    const name = f.rel.slice(0, slash < 0 ? f.rel.lastIndexOf('.') : slash)
    let entry = groups.get(name)
    if (!entry) {
      entry = { norm: normCode(name), files: [] }
      groups.set(name, entry)
      heads.add(headOf(entry.norm))
    }
    entry.files.push(f)
    byToken.set(f.token, f)
  }
  return { root, at, entries: [...groups.values()], files: files.length, codes: heads.size, truncated, byToken }
}

export function indexCachedMedia(cache: CachedMedia, at: number): ProductMediaIndex {
  return buildIndex(cache.root, cache.entries.map(({ rel, path, token }) => ({ rel, path, token, kind: mediaKindOf(rel)! })), at)
}

/** 扫一遍总文件夹。文件夹读不了时抛出给运营看的话 */
export async function scanProductMedia(root: string, options: ScanOptions = {}): Promise<ProductMediaIndex> {
  const maxFiles = options.maxFiles ?? PRODUCT_LIMITS.maxScanFiles
  const maxDepth = options.maxDepth ?? PRODUCT_LIMITS.maxScanDepth
  const now = options.now ?? Date.now
  const files: ProductMediaFile[] = []
  let truncated = false
  const walk = async (dir: string, depth: number): Promise<void> => {
    if (depth > maxDepth || truncated) return
    let list
    try {
      list = await readdir(dir, { withFileTypes: true })
    } catch (e) {
      if (!depth) throw new Error(`素材文件夹读不了（${root}）：${e instanceof Error ? e.message : String(e)}`)
      return
    }
    options.signal?.throwIfAborted()
    list.sort((a, b) => compareMediaNames(a.name, b.name))
    for (const d of list) {
      options.signal?.throwIfAborted()
      if (files.length >= maxFiles) {
        truncated = true
        return
      }
      if (skipMediaName(d.name) || d.isSymbolicLink()) continue
      const p = join(dir, d.name)
      if (d.isDirectory()) await walk(p, depth + 1)
      else if (d.isFile()) {
        const kind = mediaKindOf(d.name)
        if (!kind) continue
        const st = await lstat(p).catch(() => undefined)
        if (st?.isFile()) files.push({ path: p, rel: toRel(root, p), kind, token: tokenFor(p, st) })
      }
    }
  }
  await walk(root, 0)
  options.signal?.throwIfAborted()
  return buildIndex(root, files, now(), truncated)
}
