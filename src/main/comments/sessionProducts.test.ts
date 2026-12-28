import { describe, expect, it } from 'vitest'
import type { CartRow, EngineState, Product } from '@shared/types'
import { feishuRows } from '../catalog/feishu'
import { mergeFacts } from '../catalog/facts'
import { buildTable } from '../catalog/table'
import { buildModelInput } from './knowledge'
import { buildReplyMessages, createLimitedModel, type ReplyModelInput } from './model'
import { createReplyProposer } from './replies'
import { extractCartIndex, extractCartIndexes } from './rules'
import { buildSessionProducts, pageIdSummary, sessionProductsView } from './sessionProducts'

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
describe('先认页面这一行的编号，再认手动表和标题', () => {
  const C = '3800000000000000003'
  const t2 = buildTable(feishuRows([
    { 抖店商品ID: A, 公司货号: 'OLD', 商品名称: '切尔西短靴', 颜色: '黑色', 鞋面材料: '旧料' },
    { 抖店商品ID: B, 公司货号: 'NEW', 颜色: '白色', 鞋面材料: '新料' }
  ]).rows)
  const build = (input: { products?: Product[]; cart?: CartRow[]; explain?: Parameters<typeof buildSessionProducts>[0]['explain'] }) => {
    const ps = input.products ?? []
    return buildSessionProducts({ ...input, products: ps, catalog: { resolve: (q) => t2.resolve(q, () => ps) } })
  }
  const face = (s: ReturnType<typeof build>[number] | undefined) => [s?.info, s?.facts?.find((f) => f.label === '鞋面材料')?.value]
  const manual = (extra: Partial<Product>): Product => ({ id: 'kb-1', cartIndex: 4, title: '切尔西短靴男', aliases: [], price: 9, knowledge: { material: '老材质' }, ...extra })

  it('手动表标题少个前缀，编号在表里：照样挂上，手动表的价格还用', () => {
    const s = build({ products: [manual({})], cart: [row(4, { title: '[店名] 切尔西短靴男', pageRowId: B })] })
    expect(face(s[0])).toEqual(['linked', '新料'])
    expect(s[0]?.price).toBe(9)
  })
  it('标题一样但已经换了一款（手动表的货号或商品 ID 是旧的）：资料按页面的给，手动表的价格和知识不用', () => {
    for (const old of [{ skuId: 'OLD' }, { id: A }, { id: C }]) {
      const s = build({ products: [manual(old)], cart: [row(4, { title: '切尔西短靴男', pageRowId: B })] })
      expect(face(s[0])).toEqual(['linked', '新料'])
      expect(s[0]).not.toHaveProperty('price')
      expect(s[0]).not.toHaveProperty('knowledge')
    }
  })
  it('标题碰巧和表里另一款一样、编号不在表里：不给资料，写“表里没有”', () => {
    expect(face(build({ cart: [row(4, { title: '切尔西短靴', pageRowId: C })] })[0])).toEqual(['notFound', undefined])
  })
  it('编号和标题指向两款：不给', () => {
    expect(face(build({ cart: [row(4, { title: '切尔西短靴', pageRowId: B })] })[0])).toEqual(['ambiguous', undefined])
  })
  it('讲解中的那一行不在列表里（刚清空重读）：按钉住的编号认；和列表矛盾时核实过的为准，没核实的不给', () => {
    const explain = { cartIndex: 4, title: '页面标题4', pageRowId: B }
    expect(face(build({ cart: [], explain })[0])).toEqual(['linked', '新料'])
    expect(face(build({ cart: [], explain: { ...explain, unverifiedSince: 1 } })[0])).toEqual(['linked', '新料'])
    expect(face(build({ cart: [row(4, { pageRowId: A })], explain })[0])).toEqual(['linked', '新料'])
    expect(build({ cart: [row(4, { pageRowId: A })], explain: { ...explain, unverifiedSince: 1 } })).toEqual([])
    expect(build({ cart: [row(4), row(4)], explain })).toEqual([])
  })
  it('没读到编号（行标识不像商品 ID 也算）、标题也对不上：noId', () => {
    expect(build({ cart: [row(1), row(2, { pageRowId: 'row-2' })] }).map((s) => s.info)).toEqual(['noId', 'noId'])
  })
  it('给界面的：只有“表里没有”的带商品 ID，另外数出读到编号的有几个', () => {
    const v = sessionProductsView(build({ cart: [row(1), row(2, { pageRowId: B }), row(3, { pageRowId: C }), row(4, { title: '切尔西短靴', pageRowId: B })] }), { count: 2 })
    expect(v).toMatchObject({ withId: 3, linked: 1 })
    expect(v.rows.map((r) => [r.info, r.productId])).toEqual([['noId', undefined], ['linked', undefined], ['notFound', C], ['ambiguous', undefined]])
  })
  it('讲解行没核实、又不在列表里：序号可能已经移位，只回答“这个”，点了号码的不用它', async () => {
    const seen = async (comment: string, products: Product[] = []): Promise<ReplyModelInput['products']> => {
      const currentExplain = { cartIndex: 4, title: '页面标题4', pageRowId: B, unverifiedSince: Date.now() }
      let got: ReplyModelInput['products'] = []
      const state = { mode: 'running', liveStartedAt: 1, pending: [], recent: [], currentExplain } as unknown as EngineState
      const replier = createReplyProposer({
        engine: { getState: () => state, submit: () => { throw new Error('不该提') } },
        getConfig: () => ({ enabled: true, level: 'auto', minIntervalSec: 30, maxPerSession: 60, source: 'model' }),
        model: createLimitedModel({ configured: true, draft: async (i) => { got = i.products; return { reply: false, text: '' } } }),
        getContext: () => ({ knowledge: '默认中通', products: build({ products, cart: [row(20, { pageRowId: A })], explain: currentExplain }) })
      })
      replier.consider({ text: comment, category: 'other', flagged: false }, [], 0)
      await Promise.resolve()
      return got
    }
    expect((await seen('这个什么材质')).map((p) => [p.cartIndex, p.facts?.find((f) => f.label === '鞋面材料')?.value])).toEqual([[4, '新料']])
    expect(await seen('4号什么材质')).toEqual([])
    expect((await seen('20号什么材质')).map((p) => p.cartIndex)).toEqual([20])
    // 手动商品表里有这个号：点号码的照旧按手动表答，不带钉住那一款的资料
    const four = manual({ title: '页面标题4' })
    expect(await seen('4号什么材质', [four])).toEqual([{ cartIndex: 4, title: '页面标题4', price: 9, knowledge: four.knowledge }])
    expect(await seen('这个什么材质', [four])).toMatchObject([{ price: 9, facts: expect.arrayContaining([{ label: '鞋面材料', value: '新料' }]) }])
    // 给界面的一个号只有一行，写的是正在讲的那一款
    const v = sessionProductsView(build({ products: [four], explain: { cartIndex: 4, title: '页面标题4', pageRowId: B, unverifiedSince: 1 } }), { count: 2 })
    expect(v.rows.map((r) => [r.cartIndex, r.info])).toEqual([[4, 'linked']])
  })
  it('反馈里的那一行只数页面上按编号对上的；手动表、标题对上的不算，也不带编号', () => {
    const ps = [manual({ id: A, cartIndex: 10 }), manual({ id: 'kb-2', skuId: 'NEW', cartIndex: 11 }), manual({ id: 'kb-3', title: '切尔西短靴', cartIndex: 12 })]
    const catalog = { resolve: (q: Parameters<typeof t2.resolve>[0]) => t2.resolve(q, () => ps), getStatus: () => ({ count: 2 }) }
    const cart = [row(1, { pageRowId: C }), row(2, { pageRowId: B }), row(12, { title: '切尔西短靴' })]
    expect(buildSessionProducts({ products: ps, cart, catalog }).filter((s) => s.info === 'linked')).toHaveLength(4)
    expect(pageIdSummary(cart, catalog)).toBe('本场商品：页面 3 个，读到编号 2 个，按编号对上产品信息 1 个（表里 2 个）')
    expect(pageIdSummary(undefined, undefined)).toBe('本场商品：页面 0 个，读到编号 0 个，按编号对上产品信息 0 个（表里 0 个）')
  })
  it('发给模型的文字里没有编号和货号', () => {
    const explain = { cartIndex: 4, title: '页面标题4', pageRowId: B }
    const text = JSON.stringify(buildModelInput('这个什么材质', [], { products: build({ explain }) }, { cartIndex: 4, title: '页面标题4' }).input)
    expect(text).toContain('新料')
    for (const w of [B, 'NEW', 'pageId', 'pageRowId']) expect(text).not.toContain(w)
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
