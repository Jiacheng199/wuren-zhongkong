import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import type { Product } from '@shared/types'
import { checkProduct, checkProductList, decodeText, formatIssue, parseCsv, productTemplateCsv, rowsToProducts, splitAliases } from './products'
import { readProductFile } from './store'

const fixtures = join(__dirname, 'fixtures')
const HEADER = ['序号', '商品ID', '标题', '短名', '别名', '价格', '价格下限', '价格上限', '秒杀价', '秒杀库存']

describe('parseCsv', () => {
  it('处理引号里的逗号、换行和转义', () => {
    expect(parseCsv('a,"b,c","d ""e"""\r\n1,"多\n行",3\n')).toEqual([
      ['a', 'b,c', 'd "e"'],
      ['1', '多\n行', '3']
    ])
  })
  it('认 Tab 分隔', () => {
    expect(parseCsv('序号\t标题\n1\t鞋')).toEqual([
      ['序号', '标题'],
      ['1', '鞋']
    ])
  })
})

describe('decodeText', () => {
  it('UTF-8 带 BOM、不带 BOM、GBK 都能读', () => {
    const utf8 = new TextEncoder().encode('序号,标题')
    expect(decodeText(utf8)).toBe('序号,标题')
    expect(decodeText(new Uint8Array([0xef, 0xbb, 0xbf, ...utf8]))).toBe('序号,标题')
    // “序号” 的 GBK 编码
    expect(decodeText(new Uint8Array([0xd0, 0xf2, 0xba, 0xc5]))).toBe('序号')
  })
})

describe('splitAliases', () => {
  it('顿号、中英文逗号都能分开，去重去空', () => {
    expect(splitAliases('白鞋、板鞋，小白鞋,白鞋, ')).toEqual(['白鞋', '板鞋', '小白鞋'])
  })
})

describe('rowsToProducts', () => {
  it('正常的一行', () => {
    const r = rowsToProducts([HEADER, ['1', '3701', '小白鞋 女款', '小白鞋', '白鞋、板鞋', '¥199', '89', '259', '99', '50']])
    expect(r.errors).toEqual([])
    expect(r.products).toEqual([
      { id: '3701', cartIndex: 1, title: '小白鞋 女款', shortName: '小白鞋', aliases: ['白鞋', '板鞋'], price: 199, priceMin: 89, priceMax: 259, flashPrice: 99, flashStock: 50 }
    ])
  })

  it('表头顺序随意、认别的写法、跳过空行，按序号排好', () => {
    const r = rowsToProducts([[], ['商品标题', '购物车序号', '商品 ID', '备注'], ['毛衣', 2, 'b'], [null, null, null], ['鞋', 1, 'a']])
    expect(r.errors).toEqual([])
    expect(r.products.map((p) => p.id)).toEqual(['a', 'b'])
    expect(r.warnings).toEqual([{ row: 2, column: '备注', message: '认不出这一列，已忽略' }])
  })

  it('认“库存”列（恢复原价时一并恢复库存）', () => {
    const r = rowsToProducts([['序号', '商品ID', '标题', '库存'], ['1', 'a', '鞋', '300'], ['2', 'b', '袜', '-1']])
    expect(r.errors.map(formatIssue)).toEqual(['第 3 行 「库存」：库存不能小于 0，现在是 -1'])
    expect(rowsToProducts([['序号', '商品ID', '标题', '原库存'], ['1', 'a', '鞋', '300']]).products[0]!.stock).toBe(300)
  })

  it('缺必填列整张表报错', () => {
    const r = rowsToProducts([['序号', '商品ID'], ['1', 'a']])
    expect(r.products).toEqual([])
    expect(r.errors[0]!.message).toContain('缺少「标题」列')
  })

  it('没有商品ID（整列没有或这一格空着）：按序号生成 kb-序号', () => {
    expect(rowsToProducts([['序号', '标题'], ['1', '鞋'], ['3', '杯子']]).products.map((p) => p.id)).toEqual(['kb-1', 'kb-3'])
    const r = rowsToProducts([['序号', '商品ID', '标题'], ['2', '', '袜子']])
    expect(r.errors).toEqual([])
    expect(r.products[0]!.id).toBe('kb-2')
  })

  it('每行错误说清楚第几行、哪一列、为什么', () => {
    const r = rowsToProducts([
      HEADER,
      ['1', 'a', '鞋', '', '', '199', '89', '259', '', ''],
      ['1', 'b', '毛衣', '', '', '', '', '', '', ''], // 序号重复
      ['3', 'c', '杯子', '', '', '', '300', '200', '', ''], // 下限高于上限
      ['4', 'd', '裤子', '', '', '169', '79', '199', '50', ''], // 秒杀价低于下限
      ['5', 'e', '帽子', '', '', '99', '', '', '59', ''], // 秒杀价没有上下限
      ['x', 'a', '袜子', '', '', '十块', '', '', '', ''], // 序号、价格不是数字
      ['7', 'a', '围巾', '', '', '29.999', '', '', '', ''], // 三位小数
      ['8', 'a', '', '', '', '', '', '', '', ''] // 商品 ID 重复、标题空
    ])
    const msgs = r.errors.map(formatIssue)
    expect(msgs).toContain('第 3 行 「序号」：序号 1 和第 2 行重复')
    expect(msgs).toContain('第 4 行 「价格下限」：价格下限 300 高于价格上限 200')
    expect(msgs).toContain('第 5 行 「秒杀价」：秒杀价 50 低于价格下限 79')
    expect(msgs).toContain('第 6 行 「秒杀价」：填了秒杀价，就必须同时填价格下限和价格上限')
    expect(msgs).toContain('第 7 行 「序号」：“x”不是数字')
    expect(msgs).toContain('第 7 行 「价格」：“十块”不是数字')
    expect(msgs).toContain('第 8 行 「价格」：29.999 超过两位小数')
    expect(msgs).toContain('第 9 行 「标题」：标题不能为空')
    expect(r.errors.every((e) => e.row !== undefined)).toBe(true)
  })

  it('商品 ID 被 Excel 变成数字或科学计数法时报错', () => {
    const r = rowsToProducts([HEADER, [1, 3701234567890123401, '鞋'], [2, '3.70123E+18', '毛衣'], [3, 12345, '杯子']])
    expect(r.errors.map((e) => [e.row, e.column])).toEqual([
      [2, '商品ID'],
      [3, '商品ID']
    ])
    expect(r.errors[0]!.message).toContain('文本')
  })

  it('只有表头', () => {
    expect(rowsToProducts([HEADER]).errors[0]!.message).toContain('没有商品')
  })
})

describe('checkProductList', () => {
  const p = (x: Partial<Product>): Product => ({ id: 'a', cartIndex: 1, title: '鞋', aliases: [], ...x })
  it('价格超出上下限、序号和 ID 重复', () => {
    expect(checkProduct(p({ price: 300, priceMin: 10, priceMax: 200 }))).toEqual([{ field: 'price', message: '价格 300 高于价格上限 200' }])
    const issues = checkProductList([p({}), p({ id: 'b' }), p({ cartIndex: 2 })])
    expect(issues).toEqual([
      { index: 1, field: 'cartIndex', message: '序号 1 重复（和第 1 个商品一样）' },
      { index: 2, field: 'id', message: '商品 ID a 重复（和第 1 个商品一样）' }
    ])
  })
})

describe('模板和文件', () => {
  it('空白模板带 BOM，表头能被自己认出来', () => {
    const csv = productTemplateCsv()
    expect(csv.startsWith('﻿')).toBe(true)
    const r = rowsToProducts(parseCsv(decodeText(new TextEncoder().encode(csv.slice(1)))))
    expect(r.errors.map((e) => e.message)).toEqual(['表格里只有表头，没有商品'])
    expect(r.warnings).toEqual([])
  })

  it('读示例 CSV 和 Excel，结果一致', async () => {
    const csv = await readProductFile(join(fixtures, '示例商品表.csv'))
    const xlsx = await readProductFile(join(fixtures, '示例商品表.xlsx'))
    expect(csv.errors).toEqual([])
    expect(xlsx.errors).toEqual([])
    expect(csv.products).toHaveLength(4)
    expect(xlsx.products).toEqual(csv.products)
    expect(csv.products[0]).toMatchObject({ id: '3701234567890123401', cartIndex: 1, shortName: '小白鞋', aliases: ['白鞋', '板鞋'], flashPrice: 99 })
  })

  it('读 Windows Excel 另存的“Unicode 文本”（UTF-16、Tab 分隔、CRLF）', () => {
    const text = '序号\t商品ID\t标题\r\n1\t3701\t小白鞋\r\n'
    const bytes = new Uint8Array([0xff, 0xfe, ...new Uint8Array(new Uint16Array([...text].map((c) => c.charCodeAt(0))).buffer)])
    const r = rowsToProducts(parseCsv(decodeText(bytes)))
    expect(r.errors).toEqual([])
    expect(r.products).toEqual([{ id: '3701', cartIndex: 1, title: '小白鞋', aliases: [] }])
  })

  it('读 GBK 编码的 CSV', async () => {
    const r = await readProductFile(join(fixtures, 'gbk.csv'))
    expect(r.errors).toEqual([])
    expect(r.products.map((p) => p.shortName)).toEqual(['小白鞋', '高领毛衣'])
  })

  it('有错的 Excel 逐行报错', async () => {
    const r = await readProductFile(join(fixtures, '有错的商品表.xlsx'))
    expect(r.errors.map(formatIssue)).toEqual([
      expect.stringMatching(/^第 2 行 「商品ID」：商品 ID 被 Excel 当成了数字/),
      '第 3 行 「价格下限」：价格下限 300 高于价格上限 200'
    ])
  })

  it('不支持 .xls、文件不存在', async () => {
    expect((await readProductFile('/x/商品.xls')).errors[0]!.message).toContain('.xlsx')
    expect((await readProductFile('/不存在/商品.csv')).errors[0]!.message).toContain('文件读不出来')
  })
})
