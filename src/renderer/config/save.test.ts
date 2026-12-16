import { describe, expect, it, vi } from 'vitest'
import { saveSections, type SideResult } from './save'

const time = (): string => '20:00:00'
const ok = (note?: string) => vi.fn(async (): Promise<SideResult> => ({ ok: true, ...(note ? { note } : {}) }))
const bad = (message: string, section?: 'products' | 'media') => vi.fn(async (): Promise<SideResult> => ({ ok: false, message, ...(section ? { section } : {}) }))

describe('统一保存', () => {
  it('三份草稿独立保存，货号失败时说清其他两项已经保存', async () => {
    const config = ok()
    const media = ok()
    const product = bad('请选择文件夹', 'media')
    expect(await saveSections({ config, media, product }, time)).toEqual({ kind: 'error', text: '货号素材没存成：请选择文件夹。开播配置已保存。素材已保存', goto: 'media' })
    for (const save of [config, media, product]) expect(save).toHaveBeenCalledTimes(1)
  })
  it('普通素材出错时仍然存货号素材', async () => {
    expect(await saveSections({ config: null, media: bad('没有触发词', 'media'), product: ok() }, time)).toEqual({ kind: 'error', text: '素材没存成：没有触发词。货号素材已保存', goto: 'media' })
  })
  it('两边都没改动：什么都不做', async () => {
    expect(await saveSections({ config: null, media: null }, time)).toBeNull()
  })
  it('只改了一边就只存那一边', async () => {
    const config = ok()
    expect(await saveSections({ config, media: null }, time)).toEqual({ kind: 'ok', text: '已保存 20:00:00' })
    expect(config).toHaveBeenCalledTimes(1)
    expect(await saveSections({ config: null, media: ok() }, time)).toEqual({ kind: 'ok', text: '已保存 20:00:00' })
  })
  it('两边都存成：带上自动改过的说明', async () => {
    expect((await saveSections({ config: ok('有几项自动改好'), media: ok() }, time))?.text).toBe('已保存 20:00:00（有几项自动改好）')
  })
  it('开播配置没存成：素材照存，说清哪边没存成，跳到出错的那页', async () => {
    const media = ok()
    expect(await saveSections({ config: bad('商品表还有错', 'products'), media }, time)).toEqual({ kind: 'error', text: '开播配置没存成：商品表还有错。素材已保存', goto: 'products' })
    expect(media).toHaveBeenCalledTimes(1)
  })
  it('素材没存成：开播配置照存，跳到素材页', async () => {
    const config = ok()
    expect(await saveSections({ config, media: bad('有 2 处要改', 'media') }, time)).toEqual({ kind: 'error', text: '素材没存成：有 2 处要改。开播配置已保存', goto: 'media' })
    expect(config).toHaveBeenCalledTimes(1)
  })
  it('只有一边有改动又没存成：不提另一边', async () => {
    expect((await saveSections({ config: null, media: bad('x', 'media') }, time))?.text).toBe('素材没存成：x')
    expect((await saveSections({ config: bad('x', 'products'), media: null }, time))?.text).toBe('开播配置没存成：x')
  })
  it('都没存成：两边的原因都说，先去开播配置出错的那页', async () => {
    expect(await saveSections({ config: bad('甲', 'products'), media: bad('乙', 'media') }, time)).toEqual({ kind: 'error', text: '开播配置没存成：甲。素材没存成：乙', goto: 'products' })
  })
  it('一边抛错（写盘失败）：另一边照存；跟哪页无关就不跳', async () => {
    const media = ok()
    const r = await saveSections({ config: () => Promise.reject(new Error('磁盘满了')), media }, time)
    expect(r).toEqual({ kind: 'error', text: '开播配置没存成：磁盘满了。素材已保存' })
    expect(media).toHaveBeenCalledTimes(1)
  })
  it('素材存下了但有文字没合成好：当提醒，不当失败，也不跳页', async () => {
    const media = async (): Promise<SideResult> => ({ ok: true, warn: '素材已保存，但有一条文字没合成' })
    expect(await saveSections({ config: null, media }, time)).toEqual({ kind: 'warn', text: '素材已保存，但有一条文字没合成' })
    expect(await saveSections({ config: ok(), media }, time)).toEqual({ kind: 'warn', text: '开播配置已保存。素材已保存，但有一条文字没合成' })
    expect(await saveSections({ config: bad('甲', 'products'), media }, time)).toEqual({ kind: 'error', text: '开播配置没存成：甲。素材已保存，但有一条文字没合成', goto: 'products' })
  })
})
