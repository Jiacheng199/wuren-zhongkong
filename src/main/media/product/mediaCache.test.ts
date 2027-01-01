import { createHash } from 'node:crypto'
import { link, lstat, mkdir, mkdtemp, readFile, realpath, rename, rm, symlink, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { MEDIA_CHUNK, type MediaEntry } from '@shared/mediaLibrary'
import { createMediaCache } from './mediaCache'
import { tokenFor } from './scan'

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
  index.entries = []
  await writeFile(path, JSON.stringify(index))
  expect((await cache().load())?.rev).not.toBe('old')
  expect((await install()).entries).toHaveLength(1)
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
