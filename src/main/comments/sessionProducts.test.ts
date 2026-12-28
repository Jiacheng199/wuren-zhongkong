import { describe, expect, it, vi } from 'vitest'
import type { CartRow, Product } from '@shared/types'
import { feishuRows } from '../catalog/feishu'
import { mergeFacts } from '../catalog/facts'
import { buildTable } from '../catalog/table'
import { buildModelInput } from './knowledge'
import { buildReplyMessages } from './model'
import { extractCartIndex, extractCartIndexes } from './rules'
import { buildSessionProducts } from './sessionProducts'

const A = '3800000000000000001'
const B = '3800000000000000002'
const RECORDS: Record<string, string>[] = [
  { 抖店商品ID: A, 公司货号: 'T01-黑', 颜色: '黑色', 鞋面材料: '牛反绒', 内里是否加绒: '否', 中底材料: '未定', '跟高（cm）': '3.5', 尺码建议: '按皮鞋尺码拍', '售卖价格（元）': '1', 决策说明: '内部', 剩余库存数量: '9' },
  { 抖店商品ID: A, 公司货号: 'T01-棕', 颜色: '棕色', 鞋面材料: '头层牛皮', 内里是否加绒: '是', '跟高（cm）': '3.5' },
  { 抖店商品ID: B, 公司货号: '', 颜色: '白色', 鞋面材料: '织物' },
  { 抖店商品ID: '', 公司货号: 'T09', 颜色: '灰色' }
]
const products: Product[] = []
const table = buildTable(feishuRows(RECORDS).rows)
const catalog = { resolve: (q: Parameters<typeof table.resolve>[0]) => table.resolve(q, () => products) }
const row = (cartIndex: number, extra: Partial<CartRow> = {}): CartRow => ({ cartIndex, title: `页面标题${cartIndex}`, explaining: false, ...extra })

describe('产品信息合并', () => {
  it('一个 ID 几个颜色合成一份；一样的写一个，不一样按颜色写；占位词和内部列不进', () => {
    const r = catalog.resolve({ productId: A })
    expect(r.ok && r.item.skuCodes).toEqual(['T01-棕'])
    expect(r.ok && r.item.facts).toEqual([
      { label: '颜色', value: '黑色、棕色' },
      { label: '鞋面材料', value: '黑色 牛反绒；棕色 头层牛皮' },
      { label: '内里加绒', value: '黑色 不加绒；棕色 加绒' },
      { label: '跟高', value: '3.5 厘米' },
      { label: '尺码建议', value: '按皮鞋尺码拍' }
    ])
    expect(catalog.resolve({ productId: B })).toMatchObject({ ok: true })
  })
  it('分不清是哪个颜色的就不给', () => {
    expect(mergeFacts([{ 鞋面材料: '牛反绒' }, { 颜色: '黑', 鞋面材料: '头层牛皮' }])).toEqual([{ label: '颜色', value: '黑' }])
  })
})
describe('本场商品', () => {
  it('没有手动商品表：按页面列表自动出，按 ID 挂资料；行标识正好是表里的 ID 也认；没挂上的如实写', () => {
    const s = buildSessionProducts({ products: [], cart: [row(1, { productId: A }), row(2, { pageRowId: B }), row(3, { pageRowId: '1800000000000000009' })], catalog })
    expect(s.map((p) => [p.cartIndex, p.info, !!p.facts])).toEqual([[1, 'linked', true], [2, 'linked', true], [3, 'notFound', false]])
    expect(s.every((p) => p.price === undefined)).toBe(true)
  })
  it('手动表和页面对不上：按页面的来，不用手动表的价格和知识；序号重复的不给', () => {
    const manual: Product = { id: 'kb-1', cartIndex: 1, title: '完全不同的老商品', aliases: [], price: 9, knowledge: { material: '老材质' } }
    expect(buildSessionProducts({ products: [manual], cart: [row(1), row(2), row(2)] })).toEqual([{ id: '', cartIndex: 1, title: '页面标题1', aliases: [], info: 'empty' }])
  })
})
describe('挑进这一次请求', () => {
  const session = buildSessionProducts({ products: [], cart: [row(1, { productId: A }), row(2, { productId: B }), row(3)], catalog })
  const ask = (c: string, explain?: number) => buildModelInput(c, [], { knowledge: '材质：全场真皮', products: session }, explain ? { cartIndex: explain, title: `页面标题${explain}` } : undefined)
  it('“这个什么材质”给正在讲解的；点了号给那个号，不给正在讲解的；两个号给两个', () => {
    expect(ask('这个什么材质', 1).input.products.map((p) => p.cartIndex)).toEqual([1])
    expect(ask('2号什么材质', 1).input.products.map((p) => p.cartIndex)).toEqual([2])
    expect(ask('1号和2号哪个是皮的', 1).input.products.map((p) => p.cartIndex)).toEqual([1, 2])
    expect(ask('9号什么材质', 1).input.products).toEqual([])
    expect(ask('我穿42号拍多大', 1).input.products.map((p) => p.cartIndex)).toEqual([1])
  })
  it('发出去的只有白名单里的列，没有价格、货号、ID、内部列', () => {
    const text = buildReplyMessages(ask('这个什么材质', 1).input).map((m) => m.content).join('\n')
    expect(text).toContain('- 鞋面材料：黑色 牛反绒；棕色 头层牛皮')
    for (const w of [A, 'T01', '决策', '内部', '库存数量', '售卖价格', '未定']) expect(text).not.toContain(w)
  })
})
it('链接号和鞋码分开；中文数字读对', () => {
  const known = new Set(Array.from({ length: 50 }, (_, i) => i + 1))
  expect(['三十八号链接', '二十号链接加绒吗', '十二号多高', '42.5号有吗', '我平时穿42号', '12月3号到吗'].map((c) => extractCartIndex(c))).toEqual([38, 20, 12, undefined, undefined, undefined])
  expect(extractCartIndexes('5号链接42号有吗', known)).toEqual({ indexes: [5], unsure: false })
  expect(extractCartIndexes('40号有吗', known)).toEqual({ indexes: [], unsure: true })
  expect(extractCartIndexes('40号链接有吗', known)).toEqual({ indexes: [40], unsure: false })
})
