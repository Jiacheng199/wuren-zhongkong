/** 货号素材缓存。配对方只提供逻辑名称和内容，OBS 使用的路径完全由本机生成。
 * index.json 是唯一发布点。下载日志只用于恢复，不参与播放索引。 */
import { createHash, randomBytes } from 'node:crypto'
import { createReadStream, type Stats } from 'node:fs'
import { appendFile, lstat, mkdir, open, readdir, readFile, realpath, rename, statfs, unlink, writeFile } from 'node:fs/promises'
import { dirname, extname, join, relative, resolve } from 'node:path'
import { setImmediate } from 'node:timers/promises'
import { checkMediaEntries, MEDIA_CHUNK, type MediaEntry } from '@shared/mediaLibrary'
import { tokenFor } from './scan'

export type CachedMedia = { root: string; rev: string; entries: (MediaEntry & { path: string; token: string })[] }
type ObjectRef = { name: string; token: string }
type Manifest = { rev: string; entries: (MediaEntry & ObjectRef)[]; retired: ObjectRef[] }

const objectName = /^[a-f0-9]{64}-[a-f0-9]{16}\.(mp4|webm|m4a|mp3|wav)(\.part)?$/
const checksumOf = (data: Manifest) => createHash('sha256').update(JSON.stringify(data)).digest('hex')
const suffix = () => randomBytes(8).toString('hex')
const identity = (st: Stats) => [st.dev, st.ino, st.birthtimeMs].join(':')
const objectKey = (e: MediaEntry) => e.sha256 + extname(e.rel).toLowerCase()
const validRev = (rev: string) => typeof rev === 'string' && rev.length > 0 && rev.length <= 128
const failure = (code: string, text: string) => Object.assign(new Error(text), { code })
const unsafe = () => failure('EACCES', '货号素材缓存路径不安全')
const badChunk = () => failure('EBADMSG', '货号素材校验失败')

async function stat(path: string) {
  return lstat(path).catch((err: NodeJS.ErrnoException) => {
    if (err.code !== 'ENOENT') throw err
    return undefined
  })
}

async function regular(path: string) {
  const st = await stat(path)
  if (st && (!st.isFile() || st.nlink !== 1)) throw unsafe()
  return st
}

async function readText(path: string) {
  const st = await regular(path)
  if (!st) return ''
  if (st.size > 192 * 1024 * 1024) throw unsafe()
  return readFile(path, 'utf8')
}

async function digest(path: string, signal: AbortSignal) {
  const hash = createHash('sha256')
  // 实读落盘内容，防止续传前缀或写入期间的文件损坏。分小块，给直播事件让出执行时间。
  let bytes = 0
  for await (const chunk of createReadStream(path, { signal, highWaterMark: 64 * 1024 })) {
    hash.update(chunk)
    bytes += chunk.length
    if (bytes >= 4 * 1024 * 1024) {
      bytes = 0
      await setImmediate()
    }
  }
  return hash.digest('hex')
}

async function readManifest(root: string): Promise<Manifest | undefined> {
  const text = await readText(join(root, 'index.json'))
  if (!text) return
  try {
    const { checksum, ...data }: Manifest & { checksum: string } = JSON.parse(text)
    if (checksum !== checksumOf(data)) return
    checkMediaEntries(data.entries)
    if (!validRev(data.rev) || !Array.isArray(data.retired)) return
    for (const e of data.entries) {
      if (typeof e.name !== 'string' || !objectName.test(e.name) || !e.name.startsWith(e.sha256 + '-') ||
        extname(e.name) !== extname(e.rel).toLowerCase()) return
    }
    return data
  } catch {
    return undefined
  }
}

// 临时文件长度随下载增长，只认本次创建的文件身份。成片还要核对大小和修改时间。
async function owned(root: string, ref: ObjectRef) {
  if (!ref || typeof ref.name !== 'string' || !objectName.test(ref.name)) return
  const path = join(root, ref.name)
  const st = await stat(path)
  if (!st?.isFile() || st.nlink !== 1) return
  const token = ref.name.endsWith('.part') ? identity(st) : tokenFor(path, st)
  if (ref.token === token) return st
}

function snapshot(root: string, rev: string, entries: Manifest['entries']): CachedMedia {
  return { root, rev, entries: entries.map(({ rel, size, sha256, name, token }) => ({ rel, size, sha256, path: join(root, name), token })) }
}

export function createMediaCache(options: { dir: string; peerId: string; protected: (path: string) => boolean }) {
  if (!/^[a-f0-9]{32}$/.test(options.peerId)) throw unsafe()
  const dir = resolve(options.dir)
  // macOS 的 /var、/tmp 本身是系统链接，临时用户目录也会在这里。
  const base = process.platform === 'darwin' ? dir.replace(/^\/(var|tmp)\//, '/private/$1/') : dir
  let root: string
  let rootId: string | undefined

  async function directory() {
    if (!rootId) {
      // Windows 的临时目录可能是 8.3 短路径。逐级拒绝链接，再采用磁盘返回的长路径。
      for (let p = base; p !== dirname(p); p = dirname(p)) {
        if (!(await lstat(p)).isDirectory()) throw unsafe()
      }
      const parent = join(await realpath(base), 'product-media')
      root = join(parent, options.peerId)
      for (const path of [parent, root]) {
        if (!(await stat(path))) await mkdir(path)
        if (!(await lstat(path)).isDirectory() || relative(path, await realpath(path))) throw unsafe()
      }
      const marker = join(root, '.owner')
      const id = options.peerId + ':' + identity(await lstat(root))
      if (!(await regular(marker)) && !(await readdir(root)).length) {
        await writeFile(marker, id, { flag: 'wx', flush: true })
      }
      if (await readText(marker) !== id) throw unsafe()
      rootId = identity(await lstat(root))
    }
    const st = await lstat(root)
    if (!st.isDirectory() || rootId !== identity(st) || relative(root, await realpath(root))) throw unsafe()
  }

  async function load(): Promise<CachedMedia | undefined> {
    await directory()
    const manifest = await readManifest(root)
    if (!manifest) return
    const entries: Manifest['entries'] = []
    for (const entry of manifest.entries) {
      if ((await owned(root, entry))?.size === entry.size) entries.push(entry)
    }
    await directory()
    return snapshot(root, entries.length === manifest.entries.length ? manifest.rev : '', entries)
  }

  async function apply(
    rev: string, entries: MediaEntry[], fetchChunk: (entry: MediaEntry, offset: number) => Promise<Buffer>,
    progress: (done: number, total: number) => void, signal: AbortSignal
  ): Promise<CachedMedia> {
    signal.throwIfAborted()
    if (!validRev(rev)) throw failure('EINVAL', '货号素材版本无效')
    const total = checkMediaEntries(entries)
    const files = entries.map(({ rel, size, sha256 }) => ({ rel, size, sha256 }))
    await directory()
    const previous = await readManifest(root)
    const journal = join(root, 'downloads.jsonl')
    const staged = new Map<string, ObjectRef>()
    for (const line of (await readText(journal)).split('\n')) {
      if (!line) continue
      try {
        const ref: ObjectRef = JSON.parse(line)
        if (typeof ref?.name === 'string' && objectName.test(ref.name)) staged.set(ref.name.replace(/\.part$/, ''), ref)
      } catch { /* 进程中断可能留下半行 */ }
    }

    const retired = new Map<string, ObjectRef>()
    const ready = new Map<string, ObjectRef>()
    const parts = new Map<string, ObjectRef & { size: number }>()
    const wanted = new Map(files.map(e => [objectKey(e), e.size]))
    for (const ref of [...previous?.retired ?? [], ...previous?.entries ?? [], ...staged.values()]) {
      signal.throwIfAborted()
      let st = await owned(root, ref)
      // 成片刚改名就退出，日志里只有原临时文件的身份。核对身份和完整内容后才复用。
      if (!st && typeof ref?.name === 'string' && ref.name.endsWith('.part') && objectName.test(ref.name)) {
        const final = ref.name.slice(0, -5)
        const path = join(root, final)
        const found = await stat(path)
        if (found?.isFile() && found.nlink === 1 && identity(found) === ref.token && await digest(path, signal) === final.slice(0, 64)) {
          ref.name = final
          ref.token = tokenFor(path, found)
          st = await owned(root, ref)
        }
      }
      if (!st) continue
      const { name, token } = ref
      retired.set(name, { name, token })
      const key = name.slice(0, 64) + extname(name.replace(/\.part$/, ''))
      const size = wanted.get(key)
      if (!size) continue
      if (name.endsWith('.part') && st.size <= size) parts.set(key, { name, token, size: st.size })
      else if (st.size === size && !name.endsWith('.part')) ready.set(key, { name, token })
    }

    const disk = await statfs(root)
    // 临时索引、回收记录和下载日志也占空间，旧版要等发布后才能清理。
    let needed = disk.bsize + Buffer.byteLength(JSON.stringify(files)) + 512 * files.length + 192 * retired.size
    for (const [key, size] of wanted) {
      if (!ready.has(key)) needed += Math.ceil((size - (parts.get(key)?.size ?? 0)) / disk.bsize) * disk.bsize
    }
    if (needed > disk.bavail * disk.bsize) throw failure('ENOSPC', '货号素材缓存空间不足')

    let done = 0
    progress(done, total)
    const remember = async (ref: ObjectRef) => {
      await regular(journal)
      await appendFile(journal, '\n' + JSON.stringify(ref), 'utf8')
    }

    async function download(entry: MediaEntry): Promise<ObjectRef> {
      const part = parts.get(objectKey(entry))
      const name = part?.name ?? entry.sha256 + '-' + suffix() + extname(entry.rel).toLowerCase() + '.part'
      const path = join(root, name)
      await directory()
      if (part && !(await owned(root, part))) throw unsafe()
      const file = await open(path, part ? 'r+' : 'wx+')
      let token: string
      try {
        const st = await file.stat()
        token = identity(st)
        if (st.nlink !== 1 || (part && (part.token !== token || part.size !== st.size))) throw unsafe()
        if (!part) await remember({ name, token })
        let offset = st.size
        done += offset
        while (offset < entry.size) {
          signal.throwIfAborted()
          const bytes = await fetchChunk(entry, offset)
          signal.throwIfAborted()
          if (!Buffer.isBuffer(bytes) || !bytes.length || bytes.length > MEDIA_CHUNK || bytes.length > entry.size - offset) throw badChunk()
          const { bytesWritten } = await file.write(bytes, 0, bytes.length, offset)
          if (bytesWritten !== bytes.length) throw failure('ENOSPC', '货号素材缓存写入不完整')
          offset += bytesWritten
          done += bytesWritten
          progress(done, total)
        }
        await file.sync()
      } finally {
        await file.close()
      }
      await directory()
      const before = await owned(root, { name, token })
      if (!before) throw unsafe()
      const hash = await digest(path, signal)
      await directory()
      const after = await owned(root, { name, token })
      if (!after || tokenFor(path, before) !== tokenFor(path, after)) throw unsafe()
      if (hash !== entry.sha256) {
        await unlink(path)
        throw badChunk()
      }
      signal.throwIfAborted()
      const final = name.slice(0, -5)
      const target = join(root, final)
      if (await stat(target)) throw unsafe()
      await rename(path, target)
      const st = await regular(target)
      if (!st || identity(st) !== token || st.size !== entry.size) throw unsafe()
      const ref = { name: final, token: tokenFor(target, st) }
      await remember(ref)
      return ref
    }

    const next: Manifest['entries'] = []
    for (const entry of files) {
      signal.throwIfAborted()
      const key = objectKey(entry)
      let ref = ready.get(key)
      if (!ref) {
        ref = await download(entry)
        ready.set(key, ref)
      } else {
        done += entry.size
      }
      retired.delete(ref.name)
      retired.delete(ref.name + '.part')
      next.push({ ...entry, ...ref })
      progress(done, total)
    }

    for (const ref of ready.values()) {
      signal.throwIfAborted()
      if (!(await owned(root, ref))) throw unsafe()
    }
    await directory()
    const index = join(root, 'index.json')
    const temp = join(root, 'index-' + suffix() + '.tmp')
    const manifest = { rev, entries: next, retired: [...retired.values()] }
    const data = JSON.stringify({ ...manifest, checksum: checksumOf(manifest) })
    const file = await open(temp, 'wx')
    try {
      try {
        await file.writeFile(data)
        await file.sync()
      } finally {
        await file.close()
      }
      await directory()
      await regular(index)
      signal.throwIfAborted()
      await rename(temp, index)
    } catch (error) {
      await directory().then(() => unlink(temp)).catch(() => {})
      throw error
    }
    await directory().then(() => unlink(journal)).catch(() => {})
    return snapshot(root, rev, next)
  }

  async function collect() {
    try {
      await directory()
      const current = await readManifest(root)
      if (!current) return
      const live = new Set(current.entries.map(e => e.name))
      for (const ref of current.retired) {
        if (!await owned(root, ref) || live.has(ref.name)) continue
        await directory()
        const path = join(root, ref.name)
        if (!options.protected(path)) await unlink(path).catch(() => {})
      }
    } catch { /* 目录异常或文件还在占用，留给下次回收 */ }
  }

  return { load, apply, collect }
}
