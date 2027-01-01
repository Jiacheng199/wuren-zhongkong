import { createHash } from 'node:crypto'
import { chmod, mkdir, mkdtemp, open, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { mp4, wav } from '../../../tests/mediaFixtures'

const { createMediaLibrary } = await import('../../../admin/mediaLibrary.mjs' as string)
let dir: string, root: string, source: ReturnType<typeof createMediaLibrary>
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'media-library-'))
  root = join(dir, '素材')
  await mkdir(root)
  source = createMediaLibrary(dir)
})
afterEach(async () => {
  source.close()
  await rm(dir, { recursive: true, force: true })
})

it('只发布货号素材相对路径，分页、分块受版本和边界约束', async () => {
  expect(source.head()).toEqual({ state: 'unset' })
  const video = (fill: number) => mp4(Buffer.alloc(192 * 1024 + 3, fill))
  const bytes = video(7), audio = wav(16)
  const sha256 = createHash('sha256').update(bytes).digest('hex')
  await mkdir(join(root, 'A'))
  await writeFile(join(root, 'A', 'e\u0301.MP4'), bytes)
  for (const name of ['.a.mp4', '~$复制.mp4', '说明.txt']) await writeFile(join(root, name), '忽略')
  for (let n = 0; n < 48; n++) await writeFile(join(root, 'B' + n + '.wav'), audio)
  await source.select(root)
  expect(source.head()).toMatchObject({ state: 'ready', files: 49, bytes: bytes.length + 48 * audio.length })
  const { rev } = source.head()
  const page = { op: 'page', rev, offset: 0 }
  const chunk = { op: 'chunk', rev, sha256, offset: 0 }
  const { entries } = await source.read(page)
  expect(entries).toHaveLength(48)
  expect(entries[0]).toEqual({ rel: 'A/é.MP4', size: bytes.length, sha256 })
  expect((await source.read({ ...page, offset: 48 })).entries).toHaveLength(1)
  const [a, b] = await Promise.all([source.read(chunk), source.read({ ...chunk, offset: 192 * 1024 })])
  expect(Buffer.concat([Buffer.from(a.data, 'base64'), Buffer.from(b.data, 'base64')]).equals(bytes)).toBe(true)
  for (const req of [null, { ...page, offset: 49 }, { ...page, offset: -1 }, { ...chunk, offset: 0.1 },
    { ...chunk, offset: bytes.length }, { ...chunk, sha256: '../素材' }, { ...chunk, rev: '旧版本' }]) {
    expect(await source.read(req)).toEqual({ op: 'stale' })
  }
  await source.rescan()
  expect(source.head().rev).toBe(rev)
  await writeFile(join(root, 'A', 'e\u0301.MP4'), video(3))
  expect(await source.read(chunk)).toEqual({ op: 'stale' })
})

it('重启后仍确认原目录身份，同名空目录不能清掉缓存，原目录恢复后可以删最后一条', async () => {
  await writeFile(join(root, 'A.mp4'), mp4('1'))
  await source.select(root)
  const head = source.head()
  expect(head).toMatchObject({ state: 'ready', files: 1 })
  await rename(root, join(dir, '离线'))
  await source.rescan()
  expect(source.head()).toEqual({ state: 'unavailable' })
  source.close()
  await mkdir(root)
  source = createMediaLibrary(dir)
  await source.rescan()
  expect(source.head()).toEqual({ state: 'unavailable' })
  expect(source.status().error).toBeTruthy()
  await rm(root, { recursive: true })
  await rename(join(dir, '离线'), root)
  await source.rescan()
  expect(source.head()).toEqual(head)
  await rm(join(root, 'A.mp4'))
  await source.rescan()
  expect(source.head()).toMatchObject({ state: 'ready', files: 0, bytes: 0 })
})

it('切换目录后首次扫描失败，重启不会回到已经清空的旧目录', async () => {
  const old = join(root, 'A.wav'), next = join(dir, '新目录')
  await writeFile(old, wav(8))
  await source.select(root)
  await mkdir(next)
  const path = join(next, 'B.wav')
  await writeFile(path, '')
  await source.select(next)
  expect(source.head()).toEqual({ state: 'unavailable' })
  source.close()
  await rm(old)
  source = createMediaLibrary(dir)
  await source.rescan()
  expect(source.status()).toMatchObject({ folder: await realpath(next), state: 'unavailable' })
  await writeFile(path, wav(16))
  await source.rescan()
  expect(source.head()).toMatchObject({ state: 'ready', files: 1 })
})

it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)('无法保存新目录时显示原目录，恢复权限后重扫仍沿用原目录', async () => {
  const next = join(dir, '新目录')
  await mkdir(next)
  await writeFile(join(next, 'B.wav'), wav(16))
  await source.select(root)
  await chmod(dir, 0o500)
  try {
    await source.select(next)
    expect(source.status()).toMatchObject({ folder: await realpath(root), state: 'unavailable' })
  } finally {
    await chmod(dir, 0o700)
  }
  await source.rescan()
  expect(source.head()).toMatchObject({ state: 'ready', files: 0 })
})

it.skipIf(process.platform === 'win32')('目录或文件被换成符号链接时不能继续分发，即使指向原文件', async () => {
  const folder = join(root, 'A'), moved = join(dir, 'B')
  await mkdir(folder)
  await writeFile(join(folder, '1.wav'), wav(16))
  await source.select(root)
  const { rev } = source.head()
  const { entries } = await source.read({ op: 'page', rev, offset: 0 })
  const chunk = { op: 'chunk', rev, sha256: entries[0].sha256, offset: 0 }
  await rename(folder, moved)
  await symlink(moved, folder)
  expect(await source.read(chunk)).toEqual({ op: 'stale' })
  await source.rescan()
  expect(source.head()).toEqual({ state: 'unavailable' })
  await rm(folder)
  await mkdir(folder)
  await symlink(join(moved, '1.wav'), join(folder, '1.wav'))
  await source.rescan()
  expect(source.head()).toEqual({ state: 'unavailable' })
  await source.select(join(folder, '1.wav'))
  expect(source.head()).toEqual({ state: 'unavailable' })
})

it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)('读不了子目录时拒绝整份清单，恢复权限后重试', async () => {
  const folder = join(root, 'A')
  await mkdir(folder)
  // EBML 头声明 webm，Segment 内含 Info。
  await writeFile(join(folder, '上脚.webm'), Buffer.from('1a45dfa3874282847765626d18538067851549a96680', 'hex'))
  await source.select(root)
  await chmod(folder, 0)
  try {
    await source.rescan()
    expect(source.head()).toEqual({ state: 'unavailable' })
  } finally {
    await chmod(folder, 0o700)
  }
  await source.rescan()
  expect(source.head()).toMatchObject({ state: 'ready', files: 1 })
})

it('空文件和超出目录层数不发布，复制过程中不能读到半个文件', async () => {
  const path = join(root, 'A.mp4')
  await writeFile(path, mp4('1'))
  await source.select(root)
  await writeFile(path, '')
  await source.rescan()
  expect(source.head()).toEqual({ state: 'unavailable' })
  const complete = mp4('写完了')
  await writeFile(path, mp4('正在写'))
  const scan = source.rescan()
  await new Promise(resolve => setTimeout(resolve, 80))
  await writeFile(path, complete)
  await scan
  const head = source.head()
  if (head.state === 'ready') {
    const { entries } = await source.read({ op: 'page', rev: head.rev, offset: 0 })
    expect(entries[0].sha256).toBe(createHash('sha256').update(complete).digest('hex'))
  } else expect(head.state).toBe('unavailable')
  const deep = join(root, '1', '2', '3', '4', '5')
  await mkdir(deep, { recursive: true })
  await writeFile(join(deep, 'A.wav'), wav(16))
  await source.rescan()
  expect(source.head()).toEqual({ state: 'unavailable' })
})

it('WAV 覆盖复制中途停住，声明的声音数据写完才发布新版本', async () => {
  const path = join(root, 'A.wav')
  const initial = wav(8000), full = wav(16000)
  await writeFile(path, initial)
  await source.select(root)
  expect(source.head()).toMatchObject({ state: 'ready', bytes: initial.length })
  const file = await open(path, 'w')
  try {
    await file.write(full.subarray(0, 48))
    await source.rescan()
    expect(source.head()).toEqual({ state: 'unavailable' })
    await file.write(full.subarray(48))
  } finally {
    await file.close()
  }
  await vi.waitFor(() => expect(source.head()).toMatchObject({ state: 'ready', bytes: full.length }), { timeout: 5000 })
  const { entries } = await source.read({ op: 'page', rev: source.head().rev, offset: 0 })
  expect(entries[0].sha256).toBe(createHash('sha256').update(full).digest('hex'))
})

it.each([
  ['A.mp4', '\0\0\0\x20mdat部分内容'],
  ['B.m4a', '\0\0\0\x01mdat\0\0'],
  ['C.mp4', '\0\0\0\x10md']
])('MP4 或 M4A 复制中断，拒绝发布残缺的 %s', async (name, tail) => {
  await writeFile(join(root, name), '\0\0\0\x10ftypisom\0\0\0\0' + tail)
  await source.select(root)
  expect(source.head()).toEqual({ state: 'unavailable' })
})

it.each([
  ['A.m4a', mp4('a').subarray(0, 20)],
  ['B.mp4', mp4('b').subarray(20 + 116)],
  ['C.mp4', mp4('')],
  ['D.wav', wav(0)],
  ['E.mp3', Buffer.from('ID3\x04\0\0\0\0\0\0')],
  ['F.webm', Buffer.from('1a45dfa3874282847765626d', 'hex')],
  ['G.mp4', Buffer.from('corrupt')]
] as const)('阻止只有文件头或载荷缺失的 %s 替换现有素材', async (name, data) => {
  await writeFile(join(root, name), data)
  await source.select(root)
  expect(source.head()).toEqual({ state: 'unavailable' })
  expect(source.status().error).toContain(name)
})

it('空清单下发前重新确认目录可读，掉盘或刚放入新片时拒绝旧清单', async () => {
  await source.select(root)
  const empty = { op: 'page', rev: source.head().rev, offset: 0 }
  expect(await source.read(empty)).toEqual({ op: 'page', entries: [] })
  const moved = join(dir, '离线')
  await rename(root, moved)
  expect(await source.read(empty)).toEqual({ op: 'stale' })
  expect(source.head().state).toBe('unavailable')
  await rename(moved, root)
  await source.rescan()
  await writeFile(join(root, 'A.mp4'), mp4('a'))
  expect(await source.read(empty)).toEqual({ op: 'stale' })
  expect(source.head()).toMatchObject({ state: 'ready', files: 1 })
})

it('自动监听新增、替换、跨货号改名、删除，通知订阅者并保留未变的货号', async () => {
  await mkdir(join(root, 'A'))
  await mkdir(join(root, 'B'))
  const fixed = mp4('c'), first = mp4('a'), replacement = mp4('aa')
  await writeFile(join(root, 'C.mp4'), fixed)
  await source.select(root)
  const changed = vi.fn()
  const unsubscribe = source.subscribe(changed)
  const a = join(root, 'A', '展示.mp4'), b = join(root, 'B', '展示.mp4')
  const ready = (files: number, bytes: number) => vi.waitFor(() => {
    expect(source.head()).toMatchObject({ state: 'ready', files, bytes })
  }, { timeout: 5000 })
  await writeFile(a, first)
  await ready(2, fixed.length + first.length)
  expect(changed).toHaveBeenCalled()
  unsubscribe()
  changed.mockClear()
  await writeFile(a, replacement)
  await ready(2, fixed.length + replacement.length)
  const { rev } = source.head()
  await rename(a, b)
  await vi.waitFor(async () => {
    const page = await source.read({ op: 'page', rev: source.head().rev, offset: 0 })
    expect(page.entries?.[0].rel).toBe('B/展示.mp4')
  }, { timeout: 5000 })
  expect(await source.read({ op: 'page', rev, offset: 0 })).toEqual({ op: 'stale' })
  await rm(b)
  await ready(1, fixed.length)
  expect(changed).not.toHaveBeenCalled()
})

it('批量替换短暂清空目录期间不通知设备删除，完整的新目录可重启恢复', async () => {
  const first = join(root, 'A.mp4')
  await writeFile(first, mp4('A'))
  await source.select(root)
  const notices: number[] = []
  source.subscribe(() => {
    const head = source.head()
    if (head.state === 'ready') notices.push(head.files)
  })
  await rm(first)
  const scan = source.rescan()
  await new Promise(resolve => setTimeout(resolve, 80))
  const replacement = mp4('内容')
  await writeFile(join(root, 'B.mp4'), replacement)
  await scan
  await source.rescan()
  const stable = source.head()
  expect(stable).toMatchObject({ state: 'ready', files: 1, bytes: replacement.length })
  expect(notices).not.toContain(0)
  source.close()
  source = createMediaLibrary(dir)
  await vi.waitFor(() => expect(source.head()).toEqual(stable), { timeout: 3000 })
})

it('允许先配置空文件夹，连续切换只发布最后选定的目录', async () => {
  await source.select(root)
  expect(source.head()).toMatchObject({ state: 'ready', files: 0, bytes: 0 })
  const next = join(dir, '另一个')
  await mkdir(next)
  const frame = Buffer.alloc(417)
  frame.writeUInt32BE(0xfffb9000) // MPEG-1 Layer III，128 kbps，44.1 kHz，无填充。
  await writeFile(join(next, 'C.mp3'), frame)
  await Promise.all([source.rescan(), source.select(next), source.rescan()])
  expect(source.head()).toMatchObject({ state: 'ready', files: 1, bytes: frame.length })
  expect(source.status().folder).toContain('另一个')
})

it('首次扫描遇到空文件自动重试，配置和素材同目录也不会循环重扫', async () => {
  source.close()
  source = createMediaLibrary(root)
  const path = join(root, 'A.wav')
  await writeFile(path, '')
  await source.select(root)
  expect(source.head()).toEqual({ state: 'unavailable' })
  await writeFile(path, wav(16))
  await vi.waitFor(() => expect(source.head()).toMatchObject({ state: 'ready', files: 1 }), { timeout: 5000 })
  const { scannedAt } = source.status()
  await new Promise(resolve => setTimeout(resolve, 900))
  expect(source.status().scannedAt).toBe(scannedAt)
})
