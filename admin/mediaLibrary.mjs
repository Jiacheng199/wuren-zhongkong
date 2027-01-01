import { createHash, randomUUID } from 'node:crypto'
import { constants, watch } from 'node:fs'
import { lstat, mkdir, open, readFile, readdir, realpath, rename, unlink, writeFile } from 'node:fs/promises'
import { extname, isAbsolute, join, resolve, sep } from 'node:path'
import { checkMediaEntries, MEDIA_CHUNK, MEDIA_PAGE, MEDIA_RULES, skipMediaName } from '../src/shared/mediaLibrary.ts'

const mediaStat = path => lstat(path, { bigint: true })
const mediaIdentity = st => [st.dev, st.ino, st.birthtimeNs].join('/')
const mediaStamp = st => [mediaIdentity(st), st.size, st.mtimeNs, st.ctimeNs].join('/')
const mediaChanged = () => new Error('素材正在变化，稍后会自动重扫')

async function mediaDirectory(path) {
  const st = await mediaStat(path)
  if (!st.isDirectory() || await realpath(path) !== path) throw new Error('请选择真实素材文件夹，不能使用符号链接')
  return st
}

// 复制可能恰好停在完整的文件头之后。跳读容器头，确认必要的媒体块也已写入。
async function checkMediaContent(file, size, rel) {
  const ext = extname(rel).toLowerCase()
  const incomplete = () => new Error(`「${rel}」内容不完整或格式不符，请确认文件可播放后重新扫描`)
  const header = Buffer.alloc(ext === '.webm' ? Math.min(4096, size) : 16)
  async function read(offset) {
    const length = Math.min(header.length, size - offset)
    if ((await file.read(header, 0, length, offset)).bytesRead !== length) throw mediaChanged()
  }
  if (size < 8) throw incomplete()
  await read(0)
  if (ext === '.webm') {
    const segment = header.indexOf(Buffer.from('18538067', 'hex'), 4)
    if (header.readUInt32BE() !== 0x1a45dfa3 || segment < 0 || segment + 5 >= size) throw incomplete()
    return
  }
  if (ext === '.mp3') {
    if (header.toString('latin1', 0, 3) === 'ID3') {
      const tag = header.subarray(6, 10)
      if (tag.some(n => n > 127)) throw incomplete()
      const start = 10 + tag.reduce((n, b) => n * 128 + b, 0)
      if (start + 4 >= size) throw incomplete()
      await read(start)
    }
    if ((header.readUInt16BE() & 0xffe0) !== 0xffe0) throw incomplete()
    return
  }
  let metadata = false, payload = false
  if (ext === '.wav') {
    const format = header.toString('latin1', 0, 4)
    if (header.toString('latin1', 8, 12) !== 'WAVE' || !['RIFF', 'RIFX', 'RF64', 'BW64'].includes(format)) throw incomplete()
    const length32 = () => format === 'RIFX' ? header.readUInt32BE(4) : header.readUInt32LE(4)
    let end = 8 + length32(), largeData = 0
    if (format === 'RF64' || format === 'BW64') {
      if (size < 48 || header.toString('latin1', 12, 16) !== 'ds64') throw incomplete()
      await read(20)
      end = 8 + Number(header.readBigUInt64LE())
      largeData = Number(header.readBigUInt64LE(8))
    }
    if (end < 12 || end > size) throw incomplete()
    for (let pos = 12; pos < end;) {
      if (end - pos < 8) throw incomplete()
      await read(pos)
      const kind = header.toString('latin1', 0, 4)
      const length = kind === 'data' && length32() === 0xffffffff ? largeData : length32()
      if (length > end - pos - 8) throw incomplete()
      if (kind === 'fmt ' && length >= 16) metadata = true
      if (kind === 'data' && length > 0) payload = true
      pos += 8 + length + length % 2
    }
    if (!metadata || !payload) throw incomplete()
    return
  }
  for (let pos = 0; pos < size;) {
    if (size - pos < 8) throw incomplete()
    if (pos) await read(pos)
    const kind = header.toString('latin1', 4, 8)
    const short = header.readUInt32BE(0)
    const prefix = short === 1 ? 16 : 8
    if (size - pos < prefix) throw incomplete()
    const length = short === 1 ? Number(header.readBigUInt64BE(8)) : short || size - pos
    if (length < prefix || length > size - pos) throw incomplete()
    if (kind === 'moov' && length > prefix) metadata = true
    if (kind === 'mdat' && length > prefix) payload = true
    pos += length
  }
  if (!metadata || !payload) throw incomplete()
}

// 文件名只来自本机扫描。打开前后核对路径和句柄，改名、替换或写入中的内容都不下发。
async function withMediaFile({ path, stamp }, read) {
  const checkPath = async () => {
    if (mediaStamp(await mediaStat(path)) !== stamp || await realpath(path) !== path) throw mediaChanged()
  }
  await checkPath()
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const check = async () => {
      const st = await file.stat({ bigint: true })
      if (!st.isFile() || mediaStamp(st) !== stamp) throw mediaChanged()
    }
    await check()
    const result = await read(file)
    await check()
    await checkPath()
    return result
  } finally {
    await file.close()
  }
}

export function createMediaLibrary(dir) {
  let config, tmp
  const listeners = new Set()
  let root, snapshot, watcher, timer, debounce, closed = false
  let head = { state: 'unset' }, status = { folder: '', state: 'unset', files: 0, bytes: 0 }
  let dirty = new Set(), hashes = new Map()

  function publish(next, error) {
    if (closed) return
    const changed = next.state !== head.state || next.rev !== head.rev
    head = next
    status = { ...status, state: next.state, error }
    if (next.state === 'ready') Object.assign(status, { files: next.files, bytes: next.bytes, scannedAt: Date.now() })
    if (changed) for (const notify of listeners) notify()
  }

  function schedule(name) {
    if (closed) return
    const path = name && join(root.folder, name)
    if (path === config || path === tmp) return
    dirty.add(name?.split(sep)[0].normalize() ?? '')
    clearTimeout(debounce)
    debounce = setTimeout(() => {
      const affected = dirty
      dirty = new Set()
      enqueue(undefined, affected.has('') ? undefined : affected)
    }, 600).unref()
  }

  function listen() {
    if (watcher || closed) return
    try {
      watcher = watch(root.folder, { recursive: true, persistent: false }, (_, name) => schedule(name))
      watcher.on('error', () => {
        watcher?.close()
        watcher = undefined
        schedule()
      })
    } catch { /* 不支持监听的卷仍可定期核对 */ }
  }

  async function checkRoot() {
    const st = await mediaDirectory(root.folder)
    if (mediaIdentity(st) !== root.id) throw new Error('原素材目录已更换，请检查磁盘或重新选择文件夹')
    return st
  }

  async function save(data) {
    await mkdir(dir, { recursive: true })
    try {
      await writeFile(tmp, JSON.stringify(data), { mode: 0o600, flag: 'wx' })
      if (closed) throw mediaChanged()
      await rename(tmp, config)
    } catch (e) {
      if (e.code !== 'EEXIST') await unlink(tmp).catch(() => {})
      throw e
    }
  }

  async function scan(affected) {
    const files = [], directories = []
    const walk = async (path, raw, depth, before) => {
      if (depth > MEDIA_RULES.maxScanDepth) throw new Error('素材文件夹超过 4 层，请减少目录层级')
      directories.push([path, mediaStamp(before)])
      for (const d of await readdir(path, { withFileTypes: true })) {
        if (closed) throw mediaChanged()
        if (skipMediaName(d.name)) continue
        if (d.isSymbolicLink()) throw new Error('素材文件夹内有符号链接，请移出后重扫')
        if (!depth && affected && !affected.has(d.name.normalize())) continue
        const p = join(path, d.name), name = raw + d.name
        if (d.isDirectory()) {
          await walk(p, name + '/', depth + 1, await mediaDirectory(p))
        } else if (MEDIA_RULES.exts.includes(extname(d.name).toLowerCase())) {
          const st = await mediaStat(p)
          if (!st.isFile() || st.size <= 0n) throw new Error('素材文件为空或无法读取，请检查文件是否复制完成')
          if (files.length >= MEDIA_RULES.maxScanFiles) throw new Error('货号素材文件数量超过上限')
          files.push({ path: p, stamp: mediaStamp(st), rel: name.normalize(), size: Number(st.size) })
        }
      }
    }
    const before = await checkRoot()
    listen()
    if (affected) {
      for (const file of snapshot.files) if (!affected.has(file.rel.split('/')[0])) files.push(file)
    }
    await walk(root.folder, '', 0, before)
    files.sort((a, b) => a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0)
    const names = new Set(files.map(f => f.rel))
    const removed = snapshot ? snapshot.files.some(f => !names.has(f.rel)) : hashes.size > files.length
    // 局部事件可能漏报改名的另一端。删减前必须确认整个目录都能读。
    if (affected && removed) return scan()
    const added = files.some(f => !hashes.has(f.stamp))
    if (removed || added) await new Promise(resolve => setTimeout(resolve, 600))
    const nextHashes = new Map()
    for (const f of files) {
      if (closed) throw mediaChanged()
      const sha = hashes.get(f.stamp) ?? nextHashes.get(f.stamp)
      f.sha256 ??= sha ?? await withMediaFile(f, async file => {
        await checkMediaContent(file, f.size, f.rel)
        const hash = createHash('sha256')
        let size = 0
        for await (const block of file.createReadStream({ start: 0, autoClose: false, highWaterMark: 512 * 1024 })) {
          if (closed) throw mediaChanged()
          hash.update(block)
          size += block.length
        }
        if (size !== f.size) throw mediaChanged()
        return hash.digest('hex')
      })
      nextHashes.set(f.stamp, f.sha256)
    }
    for (const f of files) {
      if (!hashes.has(f.stamp) && mediaStamp(await mediaStat(f.path)) !== f.stamp) throw mediaChanged()
    }
    for (const [path, stamp] of directories) if (mediaStamp(await mediaDirectory(path)) !== stamp) throw mediaChanged()
    const entries = files.map(({ rel, size, sha256 }) => ({ rel, size, sha256 }))
    const bytes = checkMediaEntries(entries)
    const rev = createHash('sha256').update(JSON.stringify(entries)).digest('hex')
    if (snapshot?.rev !== rev || added) await save({ ...root, hashes: [...nextHashes] })
    await checkRoot()
    hashes = nextHashes
    snapshot = { rev, files, entries, byHash: new Map(files.map(f => [f.sha256, f])) }
    publish({ state: 'ready', rev, files: files.length, bytes })
  }

  async function refresh(folder, affected) {
    if (closed || (folder === undefined && !root)) return
    if (!affected) {
      clearTimeout(timer)
      timer = undefined
    }
    status = { ...status, state: 'scanning', error: undefined }
    if (head.state === 'unset') publish({ state: 'scanning' })
    try {
      if (folder !== undefined) {
        if (typeof folder !== 'string' || !isAbsolute(folder) || !(await mediaStat(resolve(folder))).isDirectory()) {
          throw new Error('请选择有效的素材文件夹')
        }
        const path = await realpath(folder)
        const id = mediaIdentity(await mediaDirectory(path))
        if (path !== root?.folder || id !== root.id) {
          // 首次扫描可能失败，重启后也只能重试已确认的新目录。
          const next = { folder: path, id }
          await save(next)
          watcher?.close()
          watcher = snapshot = undefined
          hashes.clear()
          root = next
          status = { state: 'scanning', folder: path, files: 0, bytes: 0 }
          publish({ state: 'scanning' })
        }
      }
      await scan(head.state === 'ready' ? affected : undefined)
    } catch (e) {
      if (watcher) await checkRoot().catch(() => {
        watcher.close()
        watcher = undefined
      })
      clearTimeout(timer)
      timer = undefined
      publish({ state: 'unavailable' }, e.code ? '无法读取或保存素材清单，请检查磁盘、文件夹和权限' : e.message)
    }
    if (!closed && root && !timer) timer = setTimeout(rescan, head.state === 'ready' && watcher ? 300_000 : 10_000).unref()
  }

  let queue = realpath(dir).catch(() => resolve(dir)).then(path => {
    config = join(path, '货号素材.json')
    tmp = config + '.' + randomUUID()
    return readFile(config, 'utf8')
  }).then(async data => {
    const saved = JSON.parse(data)
    if (!isAbsolute(saved.folder) || !saved.id) throw new Error()
    root = { folder: saved.folder, id: saved.id }
    status.folder = root.folder
    if (Array.isArray(saved.hashes)) hashes = new Map(saved.hashes.filter(row => Array.isArray(row) && /^[a-f0-9]{64}$/.test(row[1])))
    await refresh()
  }).catch(e => {
    if (e.code !== 'ENOENT') publish({ state: 'unavailable' }, '素材目录设置损坏，请重新选择文件夹')
  })
  function enqueue(folder, affected) {
    queue = queue.then(() => refresh(folder, affected))
    return queue
  }
  const rescan = () => enqueue()

  async function read(req) {
    const stale = { op: 'stale' }
    const current = snapshot
    const active = () => !closed && head.state === 'ready' && req?.rev === head.rev
    if (!active()) return stale
    const { op, offset, sha256 } = req
    if (!Number.isSafeInteger(offset) || offset < 0) return stale
    try {
      if (op === 'page' && offset === 0 && !current.entries.length) {
        // 空清单会清掉整份缓存，不能单凭掉盘前的扫描结果下发。
        await rescan()
        return active() ? { op, entries: [] } : stale
      }
      if (op === 'page' && offset < current.entries.length) {
        await checkRoot()
        if (!active()) return stale
        return { op, entries: current.entries.slice(offset, offset + MEDIA_PAGE) }
      }
      const file = current.byHash.get(sha256)
      if (op !== 'chunk' || !file || offset >= file.size) return stale
      await checkRoot()
      const data = await withMediaFile(file, async handle => {
        const block = Buffer.allocUnsafe(Math.min(MEDIA_CHUNK, file.size - offset))
        const { bytesRead } = await handle.read(block, 0, block.length, offset)
        if (bytesRead !== block.length) throw mediaChanged()
        return block.toString('base64')
      })
      await checkRoot()
      return active() ? { op, data } : stale
    } catch {
      schedule()
      return stale
    }
  }

  return {
    select: folder => enqueue(folder), rescan, read,
    status: () => ({ ...status }), head: () => ({ ...head }),
    subscribe(cb) { listeners.add(cb); return () => listeners.delete(cb) },
    close() {
      closed = true
      clearTimeout(timer)
      clearTimeout(debounce)
      watcher?.close()
      listeners.clear()
    }
  }
}
