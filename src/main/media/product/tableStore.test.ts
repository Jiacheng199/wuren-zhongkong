import { existsSync, mkdtempSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { createProductTableStore } from './tableStore'

let dir: string
let src: string
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'wzk-pm-table-'))
  src = mkdtempSync(join(tmpdir(), 'wzk-pm-src-'))
})
afterEach(() => {
  rmSync(dir, { recursive: true, force: true })
  rmSync(src, { recursive: true, force: true })
})

const fixture = join(__dirname, 'fixtures', '产品信息表.xlsx')

/** GBK 编码的 CSV（Excel 在中文 Windows 上另存的） */
const gbk = (text: string): Uint8Array => {
  // 测试里只用到这几个字：按 GBK 码表手写
  const table: Record<string, number[]> = { 商: [0xc9, 0xcc], 品: [0xc6, 0xb7], 货: [0xbb, 0xf5], 号: [0xba, 0xc5] }
  const out: number[] = []
  for (const ch of text) out.push(...(table[ch] ?? [ch.charCodeAt(0)]))
  return Uint8Array.from(out)
}

describe('产品信息表导入', () => {
  it('读 xlsx：表头在第 3 行、商品 ID 是文本、一个商品多个 SKU、一个格子写多个 SKU；数字格式的长 ID 跳过并提醒', async () => {
    const store = createProductTableStore({ dir, now: () => 123 })
    const r = await store.importFile(fixture)
    expect(r.ok).toBe(true)
    expect(r.meta).toMatchObject({ originalName: '产品信息表.xlsx', importedAt: 123, productCount: 3, skuCount: 4, rowCount: 5 })
    expect(r.meta!.columns).toEqual({ productId: '抖音商品ID', title: '商品名称', spu: '款号', sku: '规格编码' })
    expect(r.meta!.warnings.join()).toContain('第 8 行')
    const t = store.get()!
    expect(t.byId.get('3712345678901234567')).toEqual({ productId: '3712345678901234567', title: '男款跑鞋', spu: 'ABC123', skus: ['ABC123-BLK-40', 'ABC123-BLK-41'] })
    expect(t.byId.get('3712345678901234568')!.skus).toEqual(['XY-900-S', 'XY-900-M'])
  })
  it('导入后存一份副本和解析好的 JSON；重开软件直接从 JSON 读进内存', async () => {
    const store = createProductTableStore({ dir })
    await store.importFile(fixture)
    expect(existsSync(join(dir, 'product-info.xlsx'))).toBe(true)
    expect(existsSync(join(dir, 'product-info.json'))).toBe(true)
    const again = createProductTableStore({ dir })
    expect(again.get()?.byId.size).toBe(3)
    expect(again.get()?.meta.originalName).toBe('产品信息表.xlsx')
  })
  it('读 GBK 编码的 CSV', async () => {
    const p = join(src, 'gbk.csv')
    writeFileSync(p, gbk('商品ID,货号\r\n1001,ABC\r\n'))
    const store = createProductTableStore({ dir })
    const r = await store.importFile(p)
    expect(r.ok).toBe(true)
    expect(store.get()!.byId.get('1001')!.spu).toBe('ABC')
  })
  it('列名认不出：不动原来的数据，返回表头；指定列后导入成功', async () => {
    const store = createProductTableStore({ dir })
    await store.importFile(fixture)
    const p = join(src, 'odd.csv')
    writeFileSync(p, '编号,款式\n1001,ABC\n')
    const r = await store.importFile(p)
    expect(r.ok).toBe(false)
    expect(r.needsMapping).toMatchObject({ fileName: 'odd.csv', headers: ['编号', '款式'] })
    expect(store.get()!.byId.size).toBe(3)
    const r2 = await store.importFile(p, { productId: '编号', spu: '款式' })
    expect(r2.ok).toBe(true)
    expect(store.get()!.byId.get('1001')!.spu).toBe('ABC')
    expect(store.get()!.meta.columns).toEqual({ productId: '编号', spu: '款式' })
  })
  it('重新导入：从原文件再读；指定过的列沿用', async () => {
    const p = join(src, 'odd.csv')
    writeFileSync(p, '编号,款式\n1001,ABC\n')
    const store = createProductTableStore({ dir })
    await store.importFile(p, { productId: '编号', spu: '款式' })
    writeFileSync(p, '编号,款式\n1001,ABC\n1002,DEF\n')
    const r = await store.reimport()
    expect(r.ok).toBe(true)
    expect(store.get()!.byId.get('1002')!.spu).toBe('DEF')
  })
  it('重新导入时原文件不在了：读上次的副本，并说明', async () => {
    const p = join(src, 'a.csv')
    writeFileSync(p, '商品ID,货号\n1001,ABC\n')
    const store = createProductTableStore({ dir })
    await store.importFile(p)
    unlinkSync(p)
    const r = await store.reimport()
    expect(r.ok).toBe(true)
    expect(r.message).toContain('找不到')
  })
  it('读不了的文件、老的 xls、没导入过就重新导入：说清楚原因', async () => {
    const store = createProductTableStore({ dir })
    expect((await store.reimport()).message).toContain('还没导入过')
    expect((await store.importFile(join(src, '没有.csv'))).message).toContain('读不出来')
    writeFileSync(join(src, 'old.xls'), 'x')
    expect((await store.importFile(join(src, 'old.xls'))).message).toContain('.xls')
  })
  it('缓存文件坏了：当作没导入，给出原因', () => {
    writeFileSync(join(dir, 'product-info.json'), '{坏的')
    const store = createProductTableStore({ dir })
    expect(store.get()).toBeUndefined()
    expect(store.loadProblem()).toContain('重新导入')
  })
})
