import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { belongsToCode, filesForCode, pickProductFiles, scanProductMedia, typesOfFile } from './scan'
import { DEFAULT_PRODUCT_TYPES } from './types'

let root: string
let outside: string
const put = (rel: string, body = 'x'): void => {
  const p = join(root, ...rel.split('/'))
  mkdirSync(join(p, '..'), { recursive: true })
  writeFileSync(p, body)
}
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'wzk-pm-scan-'))
  outside = mkdtempSync(join(tmpdir(), 'wzk-pm-out-'))
})
afterEach(() => {
  rmSync(root, { recursive: true, force: true })
  rmSync(outside, { recursive: true, force: true })
})

const types = DEFAULT_PRODUCT_TYPES
const names = (files: Array<{ rel: string }>) => files.map((f) => f.rel)

describe('货号和名字对不对得上', () => {
  it('等于货号，或者货号后面紧跟分隔符', () => {
    expect(belongsToCode('abc123', 'abc123')).toBe(true)
    expect(belongsToCode('abc123-上脚', 'abc123')).toBe(true)
    expect(belongsToCode('abc123_细节', 'abc123')).toBe(true)
    expect(belongsToCode('abc123 整体', 'abc123')).toBe(true)
    expect(belongsToCode('abc123(1)', 'abc123')).toBe(true)
    expect(belongsToCode('abc1234', 'abc123')).toBe(false)
    expect(belongsToCode('abc123上脚', 'abc123')).toBe(false)
    expect(belongsToCode('xabc123', 'abc123')).toBe(false)
  })
})

describe('扫描素材总文件夹', () => {
  it('以货号命名的子文件夹（可以再分文件夹）和以货号开头命名的文件都认；别的扩展名不认', async () => {
    put('ABC123/上脚效果.mp4')
    put('ABC123/细节/1.mp4')
    put('ABC123/说明.txt')
    put('XY900-细节.webm')
    put('XY900_上脚.mp3')
    put('BAG01.m4a')
    put('readme.docx')
    const idx = await scanProductMedia(root, { now: () => 5 })
    expect(idx.files).toBe(5)
    expect(idx.codes).toBe(3)
    expect(idx.at).toBe(5)
    expect(names(filesForCode(idx, 'ABC123'))).toEqual(['ABC123/上脚效果.mp4', 'ABC123/细节/1.mp4'])
    expect(names(filesForCode(idx, 'XY900'))).toEqual(['XY900_上脚.mp3', 'XY900-细节.webm'].sort((a, b) => a.localeCompare(b, 'zh-CN', { numeric: true })))
    expect(names(filesForCode(idx, 'BAG01'))).toEqual(['BAG01.m4a'])
    expect(filesForCode(idx, 'ABC12')).toEqual([])
  })
  it('货号比对忽略大小写、首尾空格、全角半角', async () => {
    put('abc123/上脚.mp4')
    put('ＸＹ９００-细节.mp4')
    const idx = await scanProductMedia(root)
    expect(filesForCode(idx, ' ABC123 ')).toHaveLength(1)
    expect(filesForCode(idx, 'xy900')).toHaveLength(1)
  })
  it('视频和音频分得出；每个文件有随机名字，按名字能找回', async () => {
    put('ABC123/a.mp4')
    put('ABC123/b.wav')
    const idx = await scanProductMedia(root)
    const files = filesForCode(idx, 'ABC123')
    expect(files.map((f) => f.kind)).toEqual(['video', 'audio'])
    for (const f of files) {
      expect(f.token).toMatch(/^pm-[0-9a-f]{24}\.(mp4|wav)$/)
      expect(idx.byToken.get(f.token)).toBe(f)
    }
  })
  it('不跟随符号链接（不会被引到总文件夹外面）；跳过隐藏文件和 Office 临时文件', async () => {
    writeFileSync(join(outside, 'secret.mp4'), 'x')
    mkdirSync(join(root, 'ABC123'))
    symlinkSync(join(outside, 'secret.mp4'), join(root, 'ABC123', 'link.mp4'))
    symlinkSync(outside, join(root, 'XY900'))
    put('ABC123/.hidden.mp4')
    put('~$ABC123.mp4')
    put('ABC123/ok.mp4')
    const idx = await scanProductMedia(root)
    expect(names(filesForCode(idx, 'ABC123'))).toEqual(['ABC123/ok.mp4'])
    expect(filesForCode(idx, 'XY900')).toEqual([])
    expect(idx.files).toBe(1)
  })
  it('文件太多只扫前面一部分并标出来；太深的子文件夹不扫', async () => {
    for (let i = 0; i < 5; i++) put(`A${i}.mp4`)
    put('B/1/2/3/4/5/deep.mp4')
    const idx = await scanProductMedia(root, { maxFiles: 3 })
    expect(idx.files).toBe(3)
    expect(idx.truncated).toBe(true)
    const idx2 = await scanProductMedia(root, { maxDepth: 4 })
    expect(filesForCode(idx2, 'B')).toEqual([])
  })
  it('文件夹读不了：说清楚', async () => {
    await expect(scanProductMedia(join(root, '没有这个'))).rejects.toThrow('素材文件夹读不了')
  })
})

describe('按类型归类', () => {
  it('相对路径（含子文件夹名）里有类型名或口令词就归到这一类，可以同时属于几类', () => {
    const t = (rel: string) => typesOfFile({ rel }, types).map((x) => x.name)
    expect(t('ABC123/上脚效果.mp4')).toEqual(['上脚效果'])
    expect(t('ABC123-试穿.mp4')).toEqual(['上脚效果'])
    expect(t('ABC123/细节/1.mp4')).toEqual(['细节'])
    expect(t('ABC123_做工特写.mp4')).toEqual(['细节'])
    expect(t('ABC123-全身穿搭.mp4')).toEqual(['整体'])
    expect(t('ABC123-上脚细节.mp4')).toEqual(['上脚效果', '细节'])
    expect(t('ABC123.mp4')).toEqual([])
  })
})

describe('按 SKU / SPU 挑素材', () => {
  it('先找 SKU 货号的，再找 SPU 货号的', async () => {
    put('ABC123/上脚.mp4')
    put('ABC123-BLK-40/上脚.mp4')
    const idx = await scanProductMedia(root)
    const p = pickProductFiles(idx, { spu: 'ABC123', skus: ['ABC123-RED-40', 'ABC123-BLK-40'] }, types, types[0])
    expect(p).toMatchObject({ code: 'ABC123-BLK-40', codeKind: 'sku' })
    expect('files' in p && names(p.files)).toEqual(['ABC123-BLK-40/上脚.mp4'])
  })
  it('SKU 没有这一类的素材，用 SPU 的', async () => {
    put('ABC123/细节.mp4')
    put('ABC123-BLK-40/上脚.mp4')
    const idx = await scanProductMedia(root)
    const p = pickProductFiles(idx, { spu: 'ABC123', skus: ['ABC123-BLK-40'] }, types, types[1])
    expect(p).toMatchObject({ code: 'ABC123', codeKind: 'spu' })
  })
  it('没说哪一类：这个货号的全部素材都算；都没有返回 anyFiles', async () => {
    put('ABC123/a.mp4')
    const idx = await scanProductMedia(root)
    expect(pickProductFiles(idx, { spu: 'ABC123', skus: [] }, types)).toMatchObject({ code: 'ABC123' })
    expect(pickProductFiles(idx, { spu: 'ABC123', skus: [] }, types, types[0])).toEqual({ anyFiles: true })
    expect(pickProductFiles(idx, { spu: 'NOPE', skus: [] }, types, types[0])).toEqual({ anyFiles: false })
  })
})
