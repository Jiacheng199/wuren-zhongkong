import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { link, lstat, mkdir, mkdtemp, readdir, readFile, realpath, rename, rm, statfs, symlink, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { MEDIA_CHUNK, type MediaEntry } from '@shared/mediaLibrary'
import { createMediaCache } from './mediaCache'
import { tokenFor } from './scan'

vi.mock('node:fs/promises', async original => {
  const fs = await original<typeof import('node:fs/promises')>()
  return { ...fs, statfs: vi.fn(fs.statfs), readFile: vi.fn(fs.readFile), writeFile: vi.fn(fs.writeFile), rename: vi.fn(fs.rename) }
})

const peer = 'a'.repeat(32)
let dir: string
let playing: string | undefined
const cache = (peerId = peer) => createMediaCache({ dir, peerId, protected: path => path === playing })
const signal = () => new AbortController().signal
const ignore = () => {}
const file = (rel: string, data: string): MediaEntry => ({
  rel, size: Buffer.byteLength(data), sha256: createHash('sha256').update(data).digest('hex')
})
const old = file('123/上脚.mp4', 'old')
const next = file(old.rel, 'new')
const getOld = async () => Buffer.from('old')
const getNew = async () => Buffer.from('new')
const install = () => cache().apply('old', [old], getOld, ignore, signal())

beforeEach(async () => {
  vi.resetAllMocks()
  dir = await mkdtemp(join(tmpdir(), 'wzk-cache-'))
  playing = undefined
})
afterEach(async () => rm(dir, { recursive: true, force: true }))

it('按配对隔离，重复内容只下载一次，离线重启、换货号和改名仍复用', async () => {
  const fetch = vi.fn(getOld)
  const progress = vi.fn()
  const entries = [old, { ...old, rel: 'ABC/效果.MP4' }]
  expect(await cache().load()).toBeUndefined()
  const saved = await cache().apply('one', entries, fetch, progress, signal())
  expect(fetch).toHaveBeenCalledTimes(1)
  expect(progress).toHaveBeenLastCalledWith(6, 6)
  const { path, token } = saved.entries[0]!
  expect(saved.entries[1]!.path).toBe(path)
  expect(dirname(path)).toBe(await realpath(saved.root))
  expect(token).toBe(tokenFor(path, await lstat(path)))
  expect(await cache().load()).toEqual(saved)
  expect(await cache('b'.repeat(32)).load()).toBeUndefined()
  const moved = await cache().apply('two', [{ ...old, rel: 'ABC-上脚.mp4' }], fetch, progress, signal())
  expect(fetch).toHaveBeenCalledTimes(1)
  expect(moved.entries[0]!.path).toEqual(path)
  expect(progress).toHaveBeenLastCalledWith(3, 3)
})

it('中断时保留旧版，重启后跳过完成的文件，未完成的文件按字节续传', async () => {
  const first = await install()
  const other = file('B.mp3', 'voice')
  const fetch = vi.fn(async (entry: MediaEntry, offset: number) => {
    if (entry.rel === next.rel) return Buffer.from('new')
    if (!offset) return Buffer.from('vo')
    throw new Error('断网')
  })
  await expect(cache().apply('two', [next, other], fetch, ignore, signal())).rejects.toThrow('断网')
  await cache().collect()
  expect(await cache().load()).toEqual(first)
  const resume = vi.fn(async () => Buffer.from('ice'))
  const saved = await cache().apply('two', [next, other], resume, ignore, signal())
  expect(resume).toHaveBeenCalledExactlyOnceWith(other, 2)
  expect(await readFile(saved.entries[1]!.path, 'utf8')).toBe('voice')
})

it('调换和删除后保留正在播的文件，切回后只清理本程序写入且没有被改动的旧文件', async () => {
  const first = await install()
  playing = first.entries[0]!.path
  const original = join(first.root, old.sha256 + '.mp4')
  await writeFile(original, '用户原片')
  const second = await cache().apply('two', [next], getNew, ignore, signal())
  const changed = second.entries[0]!.path
  expect(changed).not.toBe(playing)
  await cache().collect()
  expect(await readFile(playing, 'utf8')).toBe('old')
  await writeFile(changed, '用户替换')
  const empty = await cache().apply('three', [], getOld, ignore, signal())
  expect(await cache().load()).toEqual({ ...empty, rev: 'three', entries: [] })
  await cache().collect()
  expect(await readFile(playing, 'utf8')).toBe('old')
  const retired = playing
  playing = undefined
  await cache().collect()
  await expect(lstat(retired)).rejects.toMatchObject({ code: 'ENOENT' })
  expect(await readFile(changed, 'utf8')).toBe('用户替换')
  expect(await readFile(original, 'utf8')).toBe('用户原片')
})

it('播放结束回收只重查在播旧片，不反复读取整份索引', async () => {
  const pc = cache()
  const first = await pc.apply('one', [old], getOld, ignore, signal())
  playing = first.entries[0]!.path
  const retired = playing
  await pc.apply('two', [next], getNew, ignore, signal())
  const restarted = cache()
  await restarted.load()
  vi.mocked(readFile).mockClear()
  await pc.collect()
  expect(existsSync(retired)).toBe(true)
  playing = undefined
  await restarted.collect()
  await restarted.collect()
  expect(existsSync(retired)).toBe(false)
  expect(vi.mocked(readFile).mock.calls.some(([path]) => path === join(first.root, 'index.json'))).toBe(false)
})

it('索引被替换后不能用旧回收清单删除已重新启用的片', async () => {
  const pc = cache()
  const first = await pc.apply('one', [old], getOld, ignore, signal())
  await pc.apply('two', [next], getNew, ignore, signal())
  const latest = await cache().apply('three', [old], getOld, ignore, signal())
  expect(latest.entries[0]!.path).toBe(first.entries[0]!.path)
  await pc.collect()
  expect(await cache().load()).toEqual(latest)
})

it('原连接也不能在归属标记失效后继续回收或同步', async () => {
  const pc = cache()
  const first = await pc.apply('one', [old], getOld, ignore, signal())
  await pc.apply('two', [next], getNew, ignore, signal())
  await writeFile(join(first.root, '.owner'), '其他目录')
  await pc.collect()
  expect(await readFile(first.entries[0]!.path, 'utf8')).toBe('old')
  await expect(pc.apply('three', [], getNew, ignore, signal())).rejects.toMatchObject({ code: 'EACCES' })
})

it('本地坏片不进索引，其他片继续可用，修复时不原地覆盖', async () => {
  const other = file('B.mp3', 'old')
  const first = await cache().apply('one', [old, other], getOld, ignore, signal())
  playing = first.entries[0]!.path
  await writeFile(playing, 'bad')
  expect(await cache().load()).toEqual({ root: first.root, rev: '', entries: [first.entries[1]] })
  const fetch = vi.fn(getOld)
  const fixed = await cache().apply('one', [old, other], fetch, ignore, signal())
  expect(fixed.entries[0]!.path).not.toBe(playing)
  expect(fetch).toHaveBeenCalledTimes(1)
  expect(await readFile(playing, 'utf8')).toBe('bad')
  await unlink(fixed.entries[0]!.path)
  expect((await cache().load())?.rev).toBe('')
})

it('磁盘不够时在拉取前停止，取消时不发布，坏分块和校验错误可重试', async () => {
  const first = await install()
  const fetch = vi.fn(getNew)
  const apply = (data: Buffer) => cache().apply('two', [next], async () => data, ignore, signal())
  await expect(cache().apply('two', [{ ...next, size: Number.MAX_SAFE_INTEGER }], fetch, ignore, signal()))
    .rejects.toMatchObject({ code: 'ENOSPC' })
  expect(fetch).not.toHaveBeenCalled()
  const control = new AbortController()
  await expect(cache().apply('two', [next], async () => {
    control.abort()
    return Buffer.from('new')
  }, ignore, control.signal)).rejects.toThrow()
  for (const bad of [Buffer.alloc(0), Buffer.alloc(MEDIA_CHUNK + 1), Buffer.from('bad')]) {
    await expect(apply(bad)).rejects.toMatchObject({ code: 'EBADMSG' })
    expect(await cache().load()).toEqual(first)
  }
  expect((await apply(Buffer.from('new'))).rev).toBe('two')
})

it('空间不足时仅回收废弃下载，保留旧索引、在播文件和本次续传进度', async () => {
  const first = await install()
  const chunk = 'a'.repeat(MEDIA_CHUNK)
  const stale = file(old.rel, chunk + 'b')
  const current = file(old.rel, chunk + 'c')
  for (const entry of [stale, current]) {
    await expect(cache().apply('partial', [entry], async (_, offset) => {
      if (offset) throw new Error('断网')
      return Buffer.from(chunk)
    }, ignore, signal())).rejects.toThrow('断网')
  }
  const names = await readdir(first.root)
  const abandoned = join(first.root, names.find(n => n.startsWith(stale.sha256))!)
  const disk = await statfs(dir)
  vi.mocked(statfs).mockImplementation(async () => ({ ...disk, bsize: 4096, bavail: existsSync(abandoned) ? 1 : 49 }))
  const fetch = vi.fn(async () => Buffer.from('c'))
  const retry = () => cache().apply('new', [current], fetch, ignore, signal())
  playing = abandoned
  await expect(retry()).rejects.toMatchObject({ code: 'ENOSPC' })
  expect(fetch).not.toHaveBeenCalled()
  expect(await cache().load()).toEqual(first)
  playing = undefined
  const saved = await retry()
  expect(fetch).toHaveBeenCalledExactlyOnceWith(current, MEDIA_CHUNK)
  expect(existsSync(abandoned)).toBe(false)
  expect(await readFile(first.entries[0]!.path, 'utf8')).toBe('old')
  expect(await readFile(saved.entries[0]!.path, 'utf8')).toBe(chunk + 'c')
})

it('空间不足也不删除已替换的临时文件和原片', async () => {
  const first = await install()
  await expect(cache().apply('partial', [next], async () => { throw new Error('断网') }, ignore, signal()))
    .rejects.toThrow('断网')
  const part = join(first.root, (await readdir(first.root)).find(n => n.endsWith('.part'))!)
  await rename(part, join(dir, '备份'))
  await writeFile(part, '用户原片')
  vi.mocked(statfs).mockResolvedValue({ ...await statfs(dir), bavail: 0 })
  await expect(cache().apply('other', [], getNew, ignore, signal())).rejects.toMatchObject({ code: 'ENOSPC' })
  expect(await readFile(part, 'utf8')).toBe('用户原片')
  expect(await cache().load()).toEqual(first)
})

it('清单不能指定缓存路径，硬链接不能用于播放和回收', async () => {
  expect(() => cache('../x')).toThrow()
  const first = await install()
  const path = first.entries[0]!.path
  const original = join(dir, '原片.mp4')
  await link(path, original)
  expect((await cache().load())?.entries).toEqual([])
  await expect(cache().apply('two', [{ ...next, rel: '../原片.mp4' }], getNew, ignore, signal())).rejects.toThrow()
  await cache().apply('two', [], getNew, ignore, signal())
  await cache().collect()
  expect(await readFile(original, 'utf8')).toBe('old')
  expect(await readFile(path, 'utf8')).toBe('old')
})

it('手动删除整份缓存后，原连接下重新检查会清空索引并允许重新下载', async () => {
  const pc = cache()
  const first = await pc.apply('one', [old], getOld, ignore, signal())
  await rm(first.root, { recursive: true })
  expect(await pc.load()).toBeUndefined()
  const restored = await pc.apply('one', [old], getOld, ignore, signal())
  expect(await readFile(restored.entries[0]!.path, 'utf8')).toBe('old')
  await rm(dirname(first.root), { recursive: true })
  const second = await pc.apply('two', [next], getNew, ignore, signal())
  expect(await cache().load()).toEqual(second)
})

it.each(['root', 'parent', 'link'])('目录已被调包时不能当作缓存丢失后重建 %s', async which => {
  const pc = cache()
  const first = await pc.apply('one', [old], getOld, ignore, signal())
  const path = which === 'root' ? first.root : dirname(first.root)
  const backup = join(dir, '备份')
  const outside = join(dir, '用户目录')
  await rename(path, backup)
  await mkdir(outside)
  if (which === 'link') await symlink(outside, path, 'junction')
  else await mkdir(path)
  await expect(pc.load()).rejects.toMatchObject({ code: 'EACCES' })
  await expect(pc.apply('two', [next], getNew, ignore, signal())).rejects.toMatchObject({ code: 'EACCES' })
  await expect(lstat(join(first.root, '.owner'))).rejects.toMatchObject({ code: 'ENOENT' })
})

it.each(['root', 'parent'])('缓存目录被替换成链接时拒绝更新和回收 %s', async which => {
  const first = await install()
  await cache().apply('empty', [], getNew, ignore, signal())
  const path = which === 'root' ? first.root : dirname(first.root)
  const outside = join(dir, '用户目录')
  await rename(path, outside)
  await symlink(outside, path, 'junction')
  await expect(cache().apply('two', [next], getNew, ignore, signal())).rejects.toThrow()
  await cache().collect()
  expect(await readFile(first.entries[0]!.path, 'utf8')).toBe('old')
})

it('下载中目录调包不会写入替换目录', async () => {
  const first = await install()
  const outside = join(dir, '外部')
  await mkdir(outside)
  await expect(cache().apply('two', [next], async () => {
    await rename(first.root, join(dir, '原缓存'))
    await symlink(outside, first.root, 'junction')
    return Buffer.from('new')
  }, ignore, signal())).rejects.toThrow()
  await expect(lstat(join(outside, 'index.json'))).rejects.toMatchObject({ code: 'ENOENT' })
})

it('首次写归属标记时磁盘满，释放空间后能直接重试', async () => {
  const fs = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises')
  vi.mocked(writeFile).mockImplementationOnce(async (file, _data, options) => {
    await fs.writeFile(file, '', options)
    throw Object.assign(new Error('disk full'), { code: 'ENOSPC' })
  })
  await expect(cache().load()).rejects.toMatchObject({ code: 'ENOSPC' })
  expect(await readdir(join(dir, 'product-media'))).toEqual([])
  await expect(cache().load()).resolves.toBeUndefined()
  expect(await install()).toEqual(await cache().load())
})

it('新建目录失败也不清理途中被换入的标记', async () => {
  const fs = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises')
  let marker = ''
  vi.mocked(rename).mockImplementationOnce(async from => {
    marker = join(String(from), '.owner')
    await fs.rename(marker, join(dir, '原标记'))
    await writeFile(marker, '')
    throw Object.assign(new Error('disk full'), { code: 'ENOSPC' })
  })
  await expect(cache().load()).rejects.toMatchObject({ code: 'ENOSPC' })
  await expect(cache().load()).resolves.toBeUndefined()
  expect(await readFile(marker, 'utf8')).toBe('')
})

it('不接管已有的同名空目录', async () => {
  const folder = join(dir, 'product-media', peer)
  await mkdir(folder, { recursive: true })
  await expect(cache().load()).rejects.toMatchObject({ code: 'EACCES' })
  expect(await readdir(folder)).toEqual([])
})

it('已有空标记不能当作本程序写入失败而删除或重建', async () => {
  const folder = join(dir, 'product-media', peer)
  await mkdir(folder, { recursive: true })
  const marker = join(folder, '.owner')
  await writeFile(marker, '')
  await expect(cache().load()).rejects.toMatchObject({ code: 'EACCES' })
  expect(await readFile(marker, 'utf8')).toBe('')
})

it('已有同名用户目录不接管，保留原索引和素材', async () => {
  const folder = join(dir, 'product-media', peer)
  await mkdir(folder, { recursive: true })
  await writeFile(join(folder, 'index.json'), '用户索引')
  await expect(install()).rejects.toMatchObject({ code: 'EACCES' })
  expect(await readFile(join(folder, 'index.json'), 'utf8')).toBe('用户索引')
})

it('已改名但未记入下载日志的成片，重启后重新校验并复用', async () => {
  const first = await install()
  const saved = join(first.root, 'downloads.jsonl')
  const other = file('B.mp3', 'second')
  await expect(cache().apply('two', [next, other], async e => {
    if (e.rel === other.rel) throw new Error('断电')
    return Buffer.from('new')
  }, ignore, signal())).rejects.toThrow('断电')
  const lines = (await readFile(saved, 'utf8')).trim().split('\n')
  await writeFile(saved, lines[0]! + '\n{"name":')
  const fetch = vi.fn(getNew)
  const restarted = await cache().apply('two', [next], fetch, ignore, signal())
  expect(fetch).not.toHaveBeenCalled()
  expect(await readFile(restarted.entries[0]!.path, 'utf8')).toBe('new')
})

it('旧文件在新清单提交前变化，禁止发布混合版本', async () => {
  const first = await install()
  await expect(cache().apply('two', [old, { ...next, rel: 'A.mp4' }], async () => {
    await writeFile(first.entries[0]!.path, 'bad')
    return Buffer.from('new')
  }, ignore, signal())).rejects.toThrow()
  expect((await cache().load())?.rev).toBe('')
})

it('清单损坏即使保留原版本也不能当作最新版本，重新同步可恢复', async () => {
  const first = await install()
  const path = join(first.root, 'index.json')
  const index = JSON.parse(await readFile(path, 'utf8'))
  index.retired = index.entries
  index.entries = []
  await writeFile(path, JSON.stringify(index))
  expect(await cache().load()).toMatchObject({ root: first.root, rev: '', entries: [], damaged: true })
  await cache().collect()
  expect(await readFile(first.entries[0]!.path, 'utf8')).toBe('old')
  const repaired = await install()
  expect(await cache().load()).toEqual(repaired)
  expect(repaired.entries).toHaveLength(1)
})

it('提交时索引被占用，解除后重试只发布校验过的成片', async () => {
  const first = await install()
  const path = join(first.root, 'index.json')
  await expect(cache().apply('two', [next], async () => {
    await rename(path, path + '.old')
    await mkdir(path)
    return Buffer.from('new')
  }, ignore, signal())).rejects.toThrow()
  await rm(path, { recursive: true })
  await rename(path + '.old', path)
  expect(await cache().load()).toEqual(first)
  const fetch = vi.fn(getNew)
  const second = await cache().apply('two', [next], fetch, ignore, signal())
  expect(fetch).not.toHaveBeenCalled()
  expect(await readFile(second.entries[0]!.path, 'utf8')).toBe('new')
})
