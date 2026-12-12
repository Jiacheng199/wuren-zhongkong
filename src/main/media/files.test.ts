import { mkdtempSync, readdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { createMediaFiles, kindOfFile } from './files'
import { cue, settingsWith } from './testkit'
import { CUE_LIMITS } from './types'

let root: string
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'wzk-media-files-'))
})
afterEach(() => rmSync(root, { recursive: true, force: true }))

const src = (name: string, bytes = 10): string => {
  const p = join(root, name)
  writeFileSync(p, Buffer.alloc(bytes, 1))
  return p
}

describe('素材文件', () => {
  it('按扩展名认种类', () => {
    expect(kindOfFile('a.MP3')).toBe('audio')
    expect(kindOfFile('a.m4a')).toBe('audio')
    expect(kindOfFile('a.webm')).toBe('video')
    expect(kindOfFile('a.mov')).toBeNull()
  })
  it('复制进 media 文件夹，换成自己的文件名，记下原文件名', () => {
    const f = createMediaFiles(join(root, 'media'))
    const r = f.importFile(src('备注 加急.mp3'))
    expect(r).toMatchObject({ ok: true, kind: 'audio', originalName: '备注 加急.mp3' })
    expect(r.file).toMatch(/^audio-[\w-]+\.mp3$/)
    expect(f.resolve(r.file!)).toBe(join(root, 'media', r.file!))
  })
  it('不支持的格式、种类不对、空文件、太大都拒绝', () => {
    const f = createMediaFiles(join(root, 'media'))
    expect(f.importFile(src('a.mov')).message).toMatch(/不支持/)
    expect(f.importFile(src('a.mp4'), 'audio').message).toMatch(/请选音频/)
    expect(f.importFile(src('a.mp3', 0)).message).toMatch(/空的/)
    expect(f.importFile(src('big.mp3', CUE_LIMITS.maxAudioBytes + 1)).message).toMatch(/太大/)
    expect(f.importFile(join(root, 'nope.mp3')).message).toMatch(/读不了/)
  })
  it('resolve 不许带目录，文件不在返回 null', () => {
    const f = createMediaFiles(join(root, 'media'))
    expect(f.resolve('../x.mp3')).toBeNull()
    expect(f.resolve('audio-none.mp3')).toBeNull()
  })
  it('保存后删掉没被用到的自己的文件，别的文件不碰，试听只留最近 20 个', () => {
    const dir = join(root, 'media')
    const f = createMediaFiles(dir)
    f.write('audio-used.mp3', Buffer.from('a'))
    f.write('audio-old.mp3', Buffer.from('a'))
    f.write('tts-abc.mp3', Buffer.from('a'))
    writeFileSync(join(dir, '运营自己放的.mp3'), 'x')
    for (let i = 0; i < 22; i++) {
      const n = f.write(`preview-${i}.mp3`, Buffer.from('a'))
      utimesSync(join(dir, n), 1000 + i, 1000 + i)
    }
    const removed = f.cleanup(settingsWith([cue({ id: 'a', source: { type: 'audio', file: 'audio-used.mp3', originalName: 'x' } })]))
    expect(removed).toEqual(expect.arrayContaining(['audio-old.mp3', 'tts-abc.mp3', 'preview-0.mp3', 'preview-1.mp3']))
    const left = readdirSync(dir)
    expect(left).toContain('audio-used.mp3')
    expect(left).toContain('运营自己放的.mp3')
    expect(left).toContain('preview-21.mp3')
    expect(left.filter((n) => n.startsWith('preview-'))).toHaveLength(20)
  })
  it('write 不许带目录', () => {
    expect(() => createMediaFiles(root).write('../x.mp3', Buffer.from('a'))).toThrow()
  })
})
