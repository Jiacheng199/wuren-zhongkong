import { describe, expect, it } from 'vitest'
import { checkMediaEntries, validMediaEntry } from './mediaLibrary'

const entry = { rel: 'A123/上脚/近景/细节/试穿.MP4', size: 123, sha256: 'a'.repeat(64) }

describe('货号素材同步清单', () => {
  it('接受四层文件夹和顶层文件，同一内容按每个文件计入总大小', () => {
    expect(checkMediaEntries([])).toBe(0)
    const entries = ['A.webm', 'B.mp3', 'C.wav', 'D.m4a'].map((rel) => ({ ...entry, rel }))
    expect(checkMediaEntries([entry, ...entries])).toBe(615)
  })

  it('按 UTF-8 字节限制路径，拒绝不规范的 Unicode', () => {
    const rel = '鞋'.repeat(1364) + '.mp4'
    expect(validMediaEntry({ ...entry, rel })).toBe(true)
    for (const path of ['a' + rel, 'e\u0301.mp4', '\ud800.mp4']) expect(validMediaEntry({ ...entry, rel: path })).toBe(false)
  })

  it.each([
    '', 'a/b/c/d/e/f.mp4', '/a.mp4', 'C:/a.mp4', 'a\\b.mp4', '../a.mp4', 'a//a.mp4', '.a/b.mp4', 'a/~$b.mp4',
    'Thumbs.db/a.mp4', '$RECYCLE.BIN/a.mp4', 'desktop.ini/a.mp4', 'System Volume Information/a.mp4',
    'a.lnk', 'a.mp4.lnk', 'a.zip', 'a/.mp4', 'a\u0000.mp4', 'a\u202e.mp4', 'a./b.mp4', 'a /b.mp4',
    'NUL.mp4', 'con .mp4', 'LPT1/a.mp4', 'aux.test.mp4', 'COM².mp4', 'a:b.mp4', 'a?.mp4', 'a|b.mp4', '　/b.mp4', 'a\u2028b.mp4'
  ])('拒绝不支持或不安全的路径 %j', (rel) => {
    expect(validMediaEntry({ ...entry, rel })).toBe(false)
  })

  it('拒绝缺失、损坏和超出安全范围的清单项', () => {
    for (const bad of [null, [], {}]) expect(validMediaEntry(bad)).toBe(false)
    for (const bad of [{ rel: 3 }, { size: 0 }, { size: -1 }, { size: 0.1 }, { size: 2 ** 53 },
      { sha256: 'a'.repeat(63) }, { sha256: 'A'.repeat(64) }, { sha256: 'x'.repeat(64) }]) {
      expect(validMediaEntry({ ...entry, ...bad })).toBe(false)
    }
    expect(() => checkMediaEntries([{ ...entry, rel: '../a.mp4' }])).toThrow()
  })

  it('拒绝重复、大小写冲突和同一内容大小不一致', () => {
    expect(() => checkMediaEntries([entry, entry])).toThrow()
    expect(() => checkMediaEntries([{ ...entry, rel: 'É/ς.mp4' }, { ...entry, rel: 'é/Σ.MP4' }])).toThrow()
    expect(() => checkMediaEntries([{ ...entry, rel: 'ẞ.mp4' }, { ...entry, rel: 'ß.mp4' }])).toThrow()
    expect(() => checkMediaEntries([entry, { ...entry, rel: 'B.mp4', size: 1 }])).toThrow()
  })

  it('拒绝文件数量或总字节数溢出', () => {
    const entries = Array.from({ length: 20_000 }, (_, i) => ({ ...entry, rel: i + '.mp4', size: 1 }))
    expect(checkMediaEntries(entries)).toBe(20_000)
    expect(() => checkMediaEntries([...entries, { ...entry, size: 1 }])).toThrow()
    expect(() => checkMediaEntries([{ ...entry, size: Number.MAX_SAFE_INTEGER }, { ...entry, rel: 'A.wav', sha256: 'b'.repeat(64) }])).toThrow()
  })
})
