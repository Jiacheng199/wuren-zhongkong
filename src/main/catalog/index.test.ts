import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Product } from '@shared/types'
import { createProductMediaService } from '../media/product/service'
import { defaultProductMediaSettings } from '../media/product/types'
import { createProductCatalog } from './index'
import { buildTable } from './table'

let dir: string
let products: Product[]
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'wzk-catalog-'))
  products = []
})
afterEach(() => rmSync(dir, { recursive: true, force: true }))

const open = () => createProductCatalog(dir, () => products)
const csv = (content: string) => {
  const path = join(dir, '导入.csv')
  writeFileSync(path, '\uFEFF' + content)
  return path
}
const sample = '商品ID,款号,SKU,标题,短名,面料\n123,A,A-1,男鞋,鞋,皮革\n456,B,B-2,女鞋,,'
const ambiguous = { ok: false, reason: 'ambiguous' }

describe('本机产品信息表', () => {
  it('首次无数据，读取 Excel 第一张表，保留长 ID 和同款多个 SKU，重启从缓存恢复', async () => {
    const cat = open()
    expect(cat.resolve({ title: '男款跑鞋' })).toEqual({ ok: false, reason: 'empty' })
    const listener = vi.fn()
    const off = cat.subscribe(listener)
    await cat.importFile(join(__dirname, 'fixtures', '产品信息表.xlsx'))
    expect(listener).toHaveBeenCalledWith(expect.objectContaining({ source: '产品信息表.xlsx', count: 3 }))
    const restarted = open()
    expect(restarted.getStatus()).toEqual(cat.getStatus())
    expect(restarted.list()).toEqual(cat.list())
    expect(restarted.resolve({ productId: '3712345678901234567' })).toMatchObject({
      ok: true, by: 'productId', item: { styleNo: 'ABC123', skuCodes: ['ABC123-BLK-40', 'ABC123-BLK-41'] }
    })
    expect(restarted.getByStyleNo(' xy-900 ')?.skuCodes).toEqual(['XY-900-S', 'XY-900-M'])
    off()
    await cat.importFile(csv(sample))
    expect(listener).toHaveBeenCalledTimes(1)
    expect(cat.getStatus().count).toBe(2)
    expect(cat.getByStyleNo('ABC123')).toBeUndefined()
  })

  it('真实表接素材扫描和口令，优先匹配 SKU，换表后旧货号立即失效', async () => {
    const cat = open()
    const settings = { ...defaultProductMediaSettings(), enabled: true, folder: dir }
    const svc = createProductMediaService({
      getSettings: () => settings,
      getCatalog: () => cat,
      getContext: () => ({ explain: { cartIndex: 3, title: '男鞋' } })
    })
    const off = cat.subscribe(() => svc.catalogChanged())
    writeFileSync(join(dir, 'A-上脚效果.mp4'), 'spu')
    writeFileSync(join(dir, 'A-1-上脚效果.mp4'), 'sku')
    await svc.rescan()
    expect(svc.resolve(settings.types[0])).toMatchObject({ ok: false, reason: 'noCatalog' })
    await cat.importFile(csv(sample))
    expect(svc.view().scan?.productsWithMedia).toBe(1)
    expect(svc.resolve(settings.types[0])).toMatchObject({ ok: true, code: 'A-1', codeKind: 'sku' })
    expect(svc.test({ text: '给大家看一下上脚效果' })).toMatchObject({ ok: true, chosen: 'A-1-上脚效果.mp4' })
    await cat.importFile(csv('货号,标题\nB,男鞋'))
    expect(svc.view().scan?.productsWithMedia).toBe(0)
    expect(svc.resolve(settings.types[0])).toMatchObject({ ok: false })
    off()
  })

  it('CSV 支持多 ID、多 SKU、原文列和同款不同标题，不按部分标题猜测', async () => {
    const cat = open()
    await cat.importFile(csv('说明\n商品 ID（文本）,SPU 货号,规格编码,商品标题,简称,材质\n"001,002", 009 ,S1；S2,鞋子,鞋,"棉,麻"\n003,009,S2,鞋子加厚,,'))
    expect(cat.list()).toHaveLength(1)
    expect(cat.getByStyleNo('009')).toEqual({ styleNo: '009', title: '鞋子', shortName: '鞋', skuCodes: ['S1', 'S2'], productIds: ['001', '002', '003'], fields: { 材质: '棉,麻' }, facts: [{ label: '材质', value: '棉,麻' }] })
    expect(cat.resolve({ title: '鞋子加厚' })).toMatchObject({ ok: true, by: 'title' })
    expect(cat.resolve({ title: '鞋' })).toEqual({ ok: false, reason: 'notFound' })
    expect(cat.resolve({ productId: '002' })).toMatchObject({ ok: true, by: 'productId' })
  })

  it('本场序号查实时商品配置，排品变更不沿用旧映射，不把 kb-序号当作商品 ID', async () => {
    const cat = open()
    await cat.importFile(csv(sample))
    expect(cat.resolve({ cartIndex: 3 })).toEqual({ ok: false, reason: 'notFound' })
    products = [{ id: '123', title: '男鞋', aliases: [], cartIndex: 3 }]
    expect(cat.resolve({ cartIndex: 3 })).toMatchObject({ ok: true, by: 'cartIndex', item: { styleNo: 'A' } })
    expect(cat.resolve({ cartIndex: 3, title: '女鞋' })).toEqual(ambiguous)
    expect(cat.resolve({ cartIndex: 3, title: '换成新商品' })).toEqual(ambiguous)
    expect(cat.resolve({ cartIndex: 3, productId: '999' })).toEqual(ambiguous)
    products = [{ id: '999', title: '男鞋', aliases: [], cartIndex: 3 }]
    expect(cat.resolve({ cartIndex: 3, title: '男鞋' })).toEqual(ambiguous)
    products = [{ id: 'kb-3', title: '女鞋', aliases: [], cartIndex: 3 }]
    expect(cat.resolve({ cartIndex: 3, productId: 'kb-3' })).toMatchObject({ ok: true, by: 'cartIndex', item: { styleNo: 'B' } })
    products = [{ id: 'kb-3', skuId: 'A-1', title: '店内昵称', aliases: [], cartIndex: 3 }]
    expect(cat.resolve({ cartIndex: 3 })).toMatchObject({ ok: true, by: 'cartIndex', item: { styleNo: 'A' } })
    products.push({ id: '456', title: '女鞋', aliases: [], cartIndex: 3 })
    expect(cat.resolve({ cartIndex: 3 })).toEqual(ambiguous)
  })

  it('ID、标题关联多款或明确冲突时不降级误配', async () => {
    const cat = open()
    await cat.importFile(csv('商品ID,款号,标题\n11,A,跑鞋\n11,B,卫衣\n22,C,跑鞋\n33,D,裤子'))
    expect(cat.resolve({ productId: '11', title: '卫衣' })).toEqual(ambiguous)
    expect(cat.resolve({ title: '跑鞋' })).toEqual(ambiguous)
    expect(cat.resolve({ productId: '22', title: '跑鞋' })).toMatchObject({ ok: true, by: 'productId', item: { styleNo: 'C' } })
    expect(cat.resolve({ productId: '33', title: '卫衣' })).toEqual(ambiguous)
    expect(cat.resolve({ productId: '404', title: '裤子' })).toEqual(ambiguous)
  })

  it('失败和重复请求保留之前的内存索引和磁盘内容，不误通知', async () => {
    const cat = open()
    const first = cat.importFile(csv(sample))
    await expect(cat.importFile('busy')).rejects.toThrow('还在导入')
    await first
    const listener = vi.fn()
    cat.subscribe(listener)
    const cache = join(dir, 'product-catalog.json')
    const before = readFileSync(cache)
    for (const content of ['货号,标题\nA,', '标题,ID\n测试,1', '货号,商品ID', '货号,商品ID\n,1', '货号,商品ID\nA,1.2E+18', '货号,SKU\nA,S\nB,s', '款号,货号,标题\nA,B,商品']) {
      await expect(cat.importFile(csv(content))).rejects.toThrow()
    }
    await expect(cat.importFile('不存在.xlsx')).rejects.toThrow('找不到')
    await expect(cat.importFile('老文件.xls')).rejects.toThrow('只支持')
    expect(cat.getStatus().count).toBe(2)
    expect(listener).not.toHaveBeenCalled()
    expect(readFileSync(cache)).toEqual(before)
  })

  it('Excel 数字型长 ID 拒绝导入，防止尾数丢失', () => {
    expect(() => buildTable([['货号', '商品ID'], ['ABC', 3712345678901234567]])).toThrow('设为文本')
  })

  it('缓存损坏时安全降级为空表，可重新导入恢复', async () => {
    writeFileSync(join(dir, 'product-catalog.json'), '{')
    const cat = open()
    expect(cat.getStatus()).toMatchObject({ count: 0, error: expect.stringContaining('重新导入') })
    await cat.importFile(csv(sample))
    expect(cat.getStatus().error).toBeUndefined()
    expect(open().getStatus().count).toBe(2)
  })
})
