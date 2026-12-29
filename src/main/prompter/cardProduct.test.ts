import { describe, expect, it } from 'vitest'
import { splitCardFacts } from '@shared/productCard'
import { PRODUCT_FACT_COLUMNS } from '@shared/productCatalog'
import type { CartRow, EngineState, Product } from '@shared/types'
import { feishuRows } from '../catalog/feishu'
import { buildTable } from '../catalog/table'
import { STALE_EXPLAIN_MS } from '../comments/replies'
import { pickProductCard } from './cardProduct'

const NOW = 1_700_000_000_000
const A = '3800000000000000001'
const B = '3800000000000000002'
const C = '3800000000000000003'
const INTERNAL = { '售卖价格（元）': '731.5', 成本: '219.9', ROI: '3.3', 剩余库存数量: '8642', 'ERP 编码': 'ERP-77', 工厂货号: 'GC-01', 决策说明: '内部说明' }
const table = buildTable(
  feishuRows([
    { 抖店商品ID: A, 公司货号: 'T01-黑', 商品名称: '测试德训鞋', 颜色: '黑', 内里材料: '猪皮', 内里是否加绒: '是', 加绒款克数和密度: '350g/㎡', 跟高: '3.5', 尺码范围: '38-44', 尺码建议: '按皮鞋码拍', 大底材料: '未定', 品牌: '某牌', ...INTERNAL },
    { 抖店商品ID: A, 公司货号: 'T01-棕', 商品名称: '测试德训鞋', 颜色: '棕', 内里材料: '猪皮', 内里是否加绒: '是', 加绒款克数和密度: '350g/㎡', 跟高: '3.5', ...INTERNAL },
    { 抖店商品ID: B, 公司货号: 'T02', 商品名称: '只有内部资料的', ...INTERNAL },
    { 抖店商品ID: C, 商品名称: '没填货号的', 跟高: '4' }
  ]).rows
)
const pick = (explain: EngineState['currentExplain'], over: { cart?: CartRow[]; cartPartial?: true; products?: Product[]; empty?: boolean; noCatalog?: boolean } = {}) => {
  const products = over.products ?? []
  const catalog = { resolve: (q: Parameters<typeof table.resolve>[0]) => (over.empty ? ({ ok: false, reason: 'empty' } as const) : table.resolve(q, () => products)), list: () => table.items }
  return pickProductCard({ explain, ...(over.cart ? { cart: over.cart } : {}), cartPartial: over.cartPartial, products, ...(over.noCatalog ? {} : { catalog }), now: NOW })
}
const row = (cartIndex: number, pageRowId: string | undefined, title = '页面上的标题'): CartRow => ({ cartIndex, title, explaining: true, ...(pageRowId ? { pageRowId } : {}) })

describe('弹哪一款、上屏什么', () => {
  it('按页面这一行的商品编号认出来：几号、名称、货号、重点在前；空的列不出现', () => {
    const r = pick(row(3, A), { cart: [row(3, A), row(4, B)] })
    expect(r).toMatchObject({ ok: true })
    expect(r.ok && r.content).toEqual({
      cartIndex: 3,
      name: '测试德训鞋',
      styleNo: 'T01-黑 等 2 个',
      key: [
        { label: '跟高', value: '3.5 厘米' },
        { label: '内里材料', value: '猪皮' },
        { label: '内里加绒', value: '加绒' },
        { label: '加绒克数', value: '350g/㎡' },
        { label: '尺码建议', value: '按皮鞋码拍' },
        { label: '尺码范围', value: '38-44' }
      ],
      more: [{ label: '颜色', value: '黑、棕' }]
    })
  })

  it('价格、成本、库存、ROI、ERP、工厂货号、决策说明不管认没认出来都不出现', () => {
    for (const r of [pick(row(3, A)), pick(row(4, B))]) expect(JSON.stringify(r)).not.toMatch(/731|219|8642|3\.3|ERP|GC-|内部/)
  })

  it('讲解行暂时没核实、列表里也没有它（滚出屏幕、列表正在重读）：几分钟内照样弹，太久了不弹', () => {
    expect(pick({ ...row(3, A), unverifiedSince: NOW - 60_000 }, { cart: [row(4, B)] })).toMatchObject({ ok: true, content: { cartIndex: 3 } })
    expect(pick({ ...row(3, A), unverifiedSince: NOW - STALE_EXPLAIN_MS - 1 })).toEqual({ ok: false, cartIndex: 3, message: '有几分钟没在页面上读到 3 号了，没弹。把百应的商品列表滚到 3 号，或在操作台点“读全部商品”，再点一次' })
  })

  it('没弹都说清楚为什么', () => {
    const why = (...args: Parameters<typeof pick>): string => {
      const r = pick(...args)
      return r.ok ? '弹了' : r.message
    }
    const idle = { ...row(4, B), explaining: false }
    expect(why(undefined, { cart: [idle] })).toBe('现在没有正在讲解的商品，没弹')
    // 列表没读到、只读到一部分：正在讲的可能在没读到的那几行里，不能说没在讲
    const unread = '还没读到谁在讲解，没弹。在操作台点“读全部商品”，读到再点一次'
    expect(why(undefined)).toBe(unread)
    expect(why(undefined, { cart: [] })).toBe(unread)
    expect(why(undefined, { cart: [idle], cartPartial: true })).toBe(unread)
    expect(why(row(3, A), { empty: true })).toBe('产品信息表还是空的，没弹')
    expect(why(row(3, A), { noCatalog: true })).toBe('产品信息表还是空的，没弹')
    expect(why(row(5, '3800000000000000009'))).toBe('产品信息表里没有 5 号这一款，没弹')
    expect(why(row(5, undefined))).toBe('没认出 5 号是哪一款：页面上没读到商品编号，按标题也没对上，没弹')
    expect(why(row(4, B))).toBe('产品信息表里有 4 号，但能给主播看的几列都没填，没弹')
    // 列表里同一个号是另一款，或者有两行
    expect(why(row(3, A), { cart: [row(3, B)] })).toBe('商品列表里的 3 号和正在讲解的对不上，分不清是哪一款，没弹')
    expect(why(row(3, undefined, '甲'), { cart: [row(3, undefined, '乙')] })).toContain('对不上')
    expect(why(row(3, A), { cart: [row(3, A), row(3, B)] })).toContain('对不上')
  })

  it('表里没填公司货号：不写货号，商品 ID 不当货号上屏、也不进日志', () => {
    expect(table.items.some((i) => i.styleNo.includes(C))).toBe(true)
    const r = pick(row(6, C))
    expect(r.ok && r.content).toEqual({ cartIndex: 6, name: '没填货号的', key: [{ label: '跟高', value: '4 厘米' }], more: [] })
  })

  it('没弹的也带上几号、货号，好记日志', () => {
    expect(pick(row(4, B))).toMatchObject({ ok: false, cartIndex: 4 })
  })

  it('手动商品表里这个号是别的商品：按页面的来，不拿手动表的去查', () => {
    const products: Product[] = [{ id: B, cartIndex: 3, title: '只有内部资料的', aliases: [] }]
    expect(pick(row(3, A), { products })).toMatchObject({ ok: true, content: { name: '测试德训鞋' } })
    expect(pick(row(3, undefined, '页面上换成了别的'), { products })).toMatchObject({ ok: false })
  })
})

describe('资料分成重点和其余', () => {
  it('能公开的列都排上了，只有品牌不上屏；名单以外的不出现', () => {
    const all = splitCardFacts([...PRODUCT_FACT_COLUMNS.map((c) => ({ label: c.label, value: '有' })), { label: '价格', value: '99' }])
    const labels = [...all.key, ...all.more].map((f) => f.label)
    expect(labels).not.toContain('价格')
    expect(PRODUCT_FACT_COLUMNS.map((c) => c.label).filter((l) => !labels.includes(l))).toEqual(['品牌'])
  })
  it('空的不要；太长被截掉的，不留半个数字', () => {
    expect(splitCardFacts([{ label: '跟高', value: ' ' }, { label: '尺码建议', value: '平时穿 42 的拍 4…' }, { label: '卖点', value: '很轻…' }])).toEqual({
      key: [{ label: '尺码建议', value: '平时穿 42 的拍 …' }],
      more: [{ label: '卖点', value: '很轻…' }]
    })
  })
})
