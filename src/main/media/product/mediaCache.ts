/** 货号素材缓存。配对方只提供逻辑名称和内容，OBS 使用的路径完全由本机生成。
 * index.json 是唯一发布点。下载日志只用于恢复，不参与播放索引。 */
import { createHash, randomBytes } from 'node:crypto'
import { createReadStream, type Stats } from 'node:fs'
import { appendFile, lstat, mkdir, mkdtemp, open, readFile, realpath, rename, rmdir, statfs, unlink, writeFile } from 'node:fs/promises'
import { dirname, extname, join, relative, resolve } from 'node:path'
import { setImmediate } from 'node:timers/promises'
import { checkMediaEntries, MEDIA_CHUNK, type MediaEntry } from '@shared/mediaLibrary'
import { tokenFor } from './scan'

export type CachedMedia = {
  root: string
  rev: string
  entries: (MediaEntry & { path: string; token: string })[]
  damaged?: true
}
type ObjectRef = { name: string; token: string }
type Manifest = { rev: string; entries: (MediaEntry & ObjectRef)[]; retired: ObjectRef[] }

const objectName = /^[a-f0-9]{64}-[a-f0-9]{16}\.(mp4|webm|m4a|mp3|wav)(\.part)?$/
const checksumOf = (data: Manifest) => createHash('sha256').update(JSON.stringify(data)).digest('hex')
const suffix = () => randomBytes(8).toString('hex')
const identity = (st: Stats) => [st.dev, st.ino, st.birthtimeMs].join(':')
const objectKey = (e: MediaEntry) => e.sha256 + extname(e.rel).toLowerCase()
const storedKey = (name: string) => name.slice(0, 64) + extname(name.replace(/\.part$/, ''))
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

async function fileToken(path: string) {
  const st = await regular(path)
  return st && tokenFor(path, st)
}

async function readManifest(root: string) {
  const path = join(root, 'index.json')
  const token = await fileToken(path)
  if (!token) return
  const text = await readText(path)
  try {
    const { checksum, ...data }: Manifest & { checksum: string } = JSON.parse(text)
    if (checksum !== checksumOf(data)) return null
    checkMediaEntries(data.entries)
    if (!validRev(data.rev) || !Array.isArray(data.retired)) return null
    for (const e of data.entries) {
      if (typeof e.name !== 'string' || !objectName.test(e.name) || !e.name.startsWith(e.sha256 + '-') ||
        extname(e.name) !== extname(e.rel).toLowerCase()) return null
    }
    return { ...data, token }
  } catch {
    return null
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

// 写好归属标记后才启用目录。即使磁盘满或中途退出，下一次也不必猜测空标记属于谁。
async function createRoot(root: string, peerId: string) {
  const temp = await mkdtemp(root + '-')
  const rootId = identity(await lstat(temp))
  const marker = join(temp, '.owner')
  const id = peerId + ':' + rootId
  let markerId: string | undefined
  try {
    const file = await open(marker, 'wx')
    try {
      markerId = identity(await file.stat())
      await writeFile(file, id)
      await file.sync()
    } finally {
      await file.close()
    }
    if (await stat(root) || identity(await lstat(temp)) !== rootId) throw unsafe()
    await rename(temp, root)
  } catch (error) {
    const dir = await stat(temp)
    if (dir && identity(dir) === rootId) {
      const st = await regular(marker).catch(() => undefined)
      if (st && identity(st) === markerId && id.startsWith(await readText(marker))) await unlink(marker).catch(() => {})
      await rmdir(temp).catch(() => {})
    }
    throw error
  }
}

export function createMediaCache(options: { dir: string; peerId: string; protected: (path: string) => boolean }) {
  if (!/^[a-f0-9]{32}$/.test(options.peerId)) throw unsafe()
  const dir = resolve(options.dir)
  // macOS 的 /var、/tmp 本身是系统链接，临时用户目录也会在这里。
  const base = process.platform === 'darwin' ? dir.replace(/^\/(var|tmp)\//, '/private/$1/') : dir
  let root: string
  let ids: { base: string; parent: string; root: string; marker: string } | undefined
  let pending: { token: string; refs: Set<ObjectRef> } | undefined

  async function directory(action?: 'open' | 'reclaim') {
    // 只有新一轮检查或同步可以重建已删除的目录，下载和回收中途不能换目录。
    if (!ids || (action === 'open' && !(await stat(root)))) {
      // Windows 的临时目录可能是 8.3 短路径。逐级拒绝链接，再采用磁盘返回的长路径。
      for (let p = base; p !== dirname(p); p = dirname(p)) {
        if (!(await lstat(p)).isDirectory()) throw unsafe()
      }
      const baseId = identity(await lstat(base))
      if (ids && ids.base !== baseId) throw unsafe()
      const parent = join(await realpath(base), 'product-media')
      root = join(parent, options.peerId)
      for (const path of [parent, root]) {
        const existing = await stat(path)
        if (!existing) {
          if (path === root) await createRoot(root, options.peerId)
          else await mkdir(path)
        } else if (ids && (path === root || ids.parent !== identity(existing))) throw unsafe()
        if (!(await lstat(path)).isDirectory() || relative(path, await realpath(path))) throw unsafe()
      }
      const marker = join(root, '.owner')
      const rootId = identity(await lstat(root))
      const id = options.peerId + ':' + rootId
      const token = await fileToken(marker)
      if (!token || await readText(marker) !== id) throw unsafe()
      ids = { base: baseId, parent: identity(await lstat(parent)), root: rootId, marker: token }
    }
    const st = await lstat(root)
    if (!st.isDirectory() || ids.root !== identity(st) || relative(root, await realpath(root))) throw unsafe()
    if (action && (ids.base !== identity(await lstat(base)) || ids.parent !== identity(await lstat(dirname(root))) ||
      ids.marker !== await fileToken(join(root, '.owner')))) throw unsafe()
  }

  async function readIndex() {
    const manifest = await readManifest(root)
    pending = undefined
    if (manifest?.retired.length) {
      const live = new Set(manifest.entries.map(e => e.name))
      const refs = new Set(manifest.retired.filter(ref => ref && !live.has(ref.name)))
      pending = { token: manifest.token, refs }
    }
    return manifest
  }

  async function load(): Promise<CachedMedia | undefined> {
    await directory('open')
    const manifest = await readIndex()
    // 索引存在但损坏时不能退回首次同步前的本地素材，也不能信任其中的回收清单。
    if (manifest === null) return { root, rev: '', entries: [], damaged: true }
    if (!manifest) return
    const entries: Manifest['entries'] = []
    for (const entry of manifest.entries) {
      if ((await owned(root, entry))?.size === entry.size) entries.push(entry)
    }
    await directory()
    return snapshot(root, entries.length === manifest.entries.length ? manifest.rev : '', entries)
  }

  async function reclaim(ref: ObjectRef, token: string | undefined) {
    await directory('reclaim')
    if (await fileToken(join(root, 'index.json')) !== token) throw unsafe()
    if (!await owned(root, ref)) return true
    const path = join(root, ref.name)
    if (options.protected(path)) return false
    return unlink(path).then(() => true, () => false)
  }

  async function apply(
    rev: string, entries: MediaEntry[], fetchChunk: (entry: MediaEntry, offset: number) => Promise<Buffer>,
    progress: (done: number, total: number) => void, signal: AbortSignal
  ): Promise<CachedMedia> {
    signal.throwIfAborted()
    if (!validRev(rev)) throw failure('EINVAL', '货号素材版本无效')
    const total = checkMediaEntries(entries)
    const files = entries.map(({ rel, size, sha256 }) => ({ rel, size, sha256 }))
    await directory('open')
    const previous = await readIndex()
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
    for (let ref of [...previous?.retired ?? [], ...previous?.entries ?? [], ...staged.values()]) {
      signal.throwIfAborted()
      let st = await owned(root, ref)
      // 成片刚改名就退出，日志里只有原临时文件的身份。核对身份和完整内容后才复用。
      if (!st && typeof ref?.name === 'string' && ref.name.endsWith('.part') && objectName.test(ref.name)) {
        const final = ref.name.slice(0, -5)
        const path = join(root, final)
        const found = await stat(path)
        if (found?.isFile() && found.nlink === 1 && identity(found) === ref.token && await digest(path, signal) === final.slice(0, 64)) {
          ref = { name: final, token: tokenFor(path, found) }
          st = await owned(root, ref)
        }
      }
      if (!st) continue
      const { name, token } = ref
      retired.set(name, { name, token })
      const key = storedKey(name)
      const size = wanted.get(key)
      if (!size) continue
      if (name.endsWith('.part') && st.size <= size) parts.set(key, { name, token, size: st.size })
      else if (st.size === size && !name.endsWith('.part')) ready.set(key, { name, token })
    }

    const disk = await statfs(root)
    // 临时索引、回收记录和下载日志也占空间，旧版要等发布后才能清理。
    let needed = disk.bsize + Buffer.byteLength(JSON.stringify(files)) + 512 * files.length
    for (const [key, size] of wanted) {
      if (!ready.has(key)) needed += Math.ceil((size - (parts.get(key)?.size ?? 0)) / disk.bsize) * disk.bsize
    }
    if (needed + 192 * retired.size > disk.bavail * disk.bsize) {
      // 空间不足时先清理两版都不再需要的残留下载，旧版仍可离线播放。
      const keep = new Set(previous?.entries.map(objectKey))
      for (const ref of retired.values()) {
        signal.throwIfAborted()
        const key = storedKey(ref.name)
        if (wanted.has(key) || keep.has(key)) continue
        if (await reclaim(ref, previous?.token)) retired.delete(ref.name)
      }
      const free = await statfs(root)
      if (needed + 192 * retired.size > free.bavail * free.bsize) throw failure('ENOSPC', '货号素材缓存空间不足')
    }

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
    let written: Stats
    try {
      try {
        await file.writeFile(data)
        await file.sync()
        written = await file.stat()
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
    pending = undefined
    if (retired.size) {
      const st = await regular(index).catch(() => undefined)
      if (st && identity(st) === identity(written) && st.size === written.size) {
        pending = { token: tokenFor(index, st), refs: new Set(manifest.retired) }
      }
    }
    await directory().then(() => unlink(journal)).catch(() => {})
    return snapshot(root, rev, next)
  }

  async function collect() {
    try {
      if (!ids) {
        await directory()
        await readIndex()
      }
      if (!pending) return
      const { token, refs } = pending
      for (const ref of refs) {
        if (await reclaim(ref, token)) refs.delete(ref)
      }
    } catch { /* 目录异常或文件还在占用，留给下次回收 */ }
  }

  return { load, apply, collect }
}
