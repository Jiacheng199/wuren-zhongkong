import { describe, expect, it } from 'vitest'
import { fieldOfHeader, parseProductTable, splitCodes } from './infoTable'

describe('产品信息表的列名', () => {
  it('认几种常见写法（不分大小写、去掉空格和括号里的说明）', () => {
    for (const h of ['商品ID', '商品 id', '抖音商品ID', '商品ID（必填）', '抖店商品 ID']) expect(fieldOfHeader(h)).toBe('productId')
    for (const h of ['款号', '货号', 'SPU', 'spu货号', '商家编码', 'SPU 货号']) expect(fieldOfHeader(h)).toBe('spu')
    for (const h of ['SKU', 'sku', '规格编码', 'SKU编码', 'SKU 货号']) expect(fieldOfHeader(h)).toBe('sku')
    for (const h of ['商品名称', '标题']) expect(fieldOfHeader(h)).toBe('title')
    expect(fieldOfHeader('库存')).toBeUndefined()
    expect(fieldOfHeader('')).toBeUndefined()
  })
  it('一个格子里的多个 SKU 用逗号、顿号、分号、换行隔开', () => {
    expect(splitCodes('A-1, A-2，A-3、A-4;A-5\nA-6 ')).toEqual(['A-1', 'A-2', 'A-3', 'A-4', 'A-5', 'A-6'])
    expect(splitCodes('A-1,A-1')).toEqual(['A-1'])
    expect(splitCodes('')).toEqual([])
  })
})

describe('解析产品信息表', () => {
  it('一个商品 ID 一个 SPU、多个 SKU（一行一个 SKU）', () => {
    const r = parseProductTable([
      ['商品ID', '款号', '规格编码'],
      ['1001', 'ABC123', 'ABC123-BLK-40'],
      ['1001', 'ABC123', 'ABC123-BLK-41'],
      ['1002', 'XY900', '']
    ])
    expect(r.ok).toBe(true)
    expect(r.entries).toEqual([
      { productId: '1001', spu: 'ABC123', skus: ['ABC123-BLK-40', 'ABC123-BLK-41'] },
      { productId: '1002', spu: 'XY900', skus: [] }
    ])
    expect(r.rowCount).toBe(3)
    expect(r.columns).toEqual({ productId: '商品ID', spu: '款号', sku: '规格编码' })
  })
  it('一个格子里写多个 SKU 也行；只有 SKU 列、没有 SPU 列也行', () => {
    const r = parseProductTable([
      ['商品 id', 'SKU'],
      ['1001', 'A-1，A-2']
    ])
    expect(r.entries).toEqual([{ productId: '1001', skus: ['A-1', 'A-2'] }])
  })
  it('表头不在第一行时，找前面几行里认得出商品 ID 的那一行', () => {
    const r = parseProductTable([['店铺导出'], [], ['抖音商品ID', '商品名称', '货号'], ['1001', '跑鞋', 'ABC']])
    expect(r.entries).toEqual([{ productId: '1001', spu: 'ABC', skus: [], title: '跑鞋' }])
  })
  it('数字格式的商品 ID：15 位以内照用，超过 15 位（后几位丢了）跳过并提醒', () => {
    const r = parseProductTable([
      ['商品ID', '货号'],
      [1001, 'A'],
      [3712345678901234567, 'B'],
      ['3.71234567890123E+18', 'C']
    ])
    expect(r.entries.map((e) => e.productId)).toEqual(['1001'])
    expect(r.warnings.join('\n')).toContain('第 3 行')
    expect(r.warnings.join('\n')).toContain('科学计数法')
  })
  it('数字格式的货号转成字符串', () => {
    const r = parseProductTable([
      ['商品ID', '货号'],
      ['1001', 20231]
    ])
    expect(r.entries[0]!.spu).toBe('20231')
  })
  it('空 ID、没有货号的行跳过并提醒；SPU 前后不一样用前面的', () => {
    const r = parseProductTable([
      ['商品ID', '货号', 'SKU'],
      ['', 'A', ''],
      ['1001', '', ''],
      ['1002', 'A', 'A1'],
      ['1002', 'B', 'A2']
    ])
    expect(r.entries).toEqual([{ productId: '1002', spu: 'A', skus: ['A1', 'A2'] }])
    expect(r.warnings).toHaveLength(3)
  })
  it('认不出列：返回 needsMapping，带上表头让运营指定', () => {
    const r = parseProductTable([
      ['编号', '款式', '颜色'],
      ['1001', 'ABC', '黑']
    ])
    expect(r.ok).toBe(false)
    expect(r.needsMapping?.headers).toEqual(['编号', '款式', '颜色'])
    expect(r.needsMapping?.missing).toContain('商品 ID')
    expect(r.needsMapping?.missing).toContain('SPU 货号')
  })
  it('运营指定列以后能导入；指定的优先于自动认的', () => {
    const rows = [
      ['编号', '款式', '货号'],
      ['1001', 'ABC', 'IGNORED']
    ]
    const r = parseProductTable(rows, { productId: '编号', spu: '款式' })
    expect(r.ok).toBe(true)
    expect(r.entries).toEqual([{ productId: '1001', spu: 'ABC', skus: [] }])
  })
  it('空表、只有表头', () => {
    expect(parseProductTable([]).message).toBe('表格是空的')
    expect(parseProductTable([['商品ID', '货号']]).message).toContain('只有表头')
  })
  it('提醒最多列 20 条，再多的合成一句', () => {
    const rows: (string | number)[][] = [['商品ID', '货号']]
    for (let i = 0; i < 30; i++) rows.push(['', 'x'])
    rows.push(['1', 'A'])
    const r = parseProductTable(rows)
    expect(r.warnings).toHaveLength(21)
    expect(r.warnings.at(-1)).toContain('还有 10 条')
  })
})
