import { describe, expect, it } from 'vitest'
import type { CartRow, EngineState, Product } from '@shared/types'
import { feishuRows } from '../catalog/feishu'
import { mergeFacts } from '../catalog/facts'
import { buildTable } from '../catalog/table'
import { buildModelInput } from './knowledge'
import { buildReplyMessages, createLimitedModel, type ReplyModelInput } from './model'
import { createReplyProposer, validateModelReply } from './replies'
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
    expect(buildSessionProducts({ products: [manual], cart: [row(1), row(2), row(2)] })).toEqual([{ id: '', cartIndex: 1, title: '页面标题1', aliases: [], info: 'empty', manualUnused: true }])
    // 只填了短名、没填价格和资料的，没什么可说
    expect(buildSessionProducts({ products: [{ ...manual, price: undefined, knowledge: undefined }], cart: [row(1)] })[0]).not.toHaveProperty('manualUnused')
  })
})
describe('手动表和页面对不对得上', () => {
  const manual = (extra: Partial<Product>): Product => ({ id: 'kb-1', cartIndex: 1, title: '测试款德比鞋', aliases: [], price: 9, knowledge: { material: '老材质' }, ...extra })
  const one = (p: Product, r: CartRow) => {
    products.splice(0, products.length, p)
    try {
      return buildSessionProducts({ products: [p], cart: [r], catalog })[0]!
    } finally {
      products.length = 0
    }
  }
  it('两边都有商品 ID 就按 ID：标题改过也算同一个；标题一样、ID 不同就是换了商品', () => {
    expect(one(manual({ id: A }), row(1, { productId: A }))).toMatchObject({ title: '测试款德比鞋', price: 9, info: 'linked' })
    const swapped = one(manual({ id: A }), row(1, { productId: B, title: '测试款德比鞋' }))
    expect(swapped).toMatchObject({ id: B, info: 'linked', facts: [{ label: '颜色', value: '白色' }, { label: '鞋面材料', value: '织物' }] })
    expect(swapped).not.toHaveProperty('price')
    expect(swapped).not.toHaveProperty('knowledge')
  })
  it('页面标题没读到：没法比，手动表照用', () => {
    expect(one(manual({}), row(1, { title: '' }))).toMatchObject({ title: '测试款德比鞋', price: 9 })
  })
  it('页面标题只是多了前后缀：手动表里的商品 ID 照样挂得上产品信息', () => {
    expect(one(manual({ id: A }), row(1, { title: '【秒杀】测试款德比鞋 男款' }))).toMatchObject({ price: 9, info: 'linked' })
  })
  it('真实页面的行只有行标识（就是商品 ID）：和手动表的商品 ID 一样算同一个，不一样就是换了商品，旧价格不能用', () => {
    expect(one(manual({ id: A, title: '店里自己起的名字' }), row(1, { pageRowId: A }))).toMatchObject({ title: '店里自己起的名字', price: 9, knowledge: { material: '老材质' }, info: 'linked' })
    const swapped = one(manual({ id: A }), row(1, { title: '测试款德比鞋', pageRowId: B }))
    expect(swapped).toMatchObject({ title: '测试款德比鞋', info: 'linked', facts: [{ label: '颜色', value: '白色' }, { label: '鞋面材料', value: '织物' }] })
    expect(swapped).not.toHaveProperty('price')
    expect(swapped).not.toHaveProperty('knowledge')
    // 不像商品 ID 的行标识不拿来比
    expect(one(manual({ id: A }), row(1, { title: '测试款德比鞋', pageRowId: 'row-1' }))).toMatchObject({ price: 9 })
  })
  it('手动表的标题、短名、别名整个出现在页面标题里就算同一个，三个字的“小白鞋”也认；两个字的太泛，不认', () => {
    const page = row(1, { title: '2026新款头层小白鞋男百搭透气板鞋' })
    expect(one(manual({ title: '小白鞋' }), page)).toMatchObject({ title: '小白鞋', price: 9 })
    expect(one(manual({ title: '店里自己起的名字', shortName: '小白鞋' }), page)).toMatchObject({ price: 9 })
    expect(one(manual({ title: '店里自己起的名字', aliases: ['白鞋', '板鞋', '百搭透气'] }), page)).toMatchObject({ price: 9 })
    expect(one(manual({ title: '店里自己起的名字', aliases: ['白鞋', '板鞋'] }), page)).not.toHaveProperty('price')
    expect(one(manual({ title: '马丁靴' }), page)).not.toHaveProperty('price')
  })
  it('对不上时标题、价格、知识都不用，但这一行的“不能说”留着：只会多拦，不会答错', () => {
    const r = one(manual({ title: '加绒雪地靴', knowledge: { material: '老材质', avoid: '不能说纯羊毛' } }), row(1, { title: '2026冬季加绒加厚女士雪地靴', productId: A }))
    expect(r).toMatchObject({ title: '2026冬季加绒加厚女士雪地靴', knowledge: { avoid: '不能说纯羊毛' }, info: 'linked' })
    expect(r).not.toHaveProperty('price')
    expect(r.knowledge).not.toHaveProperty('material')
    const { input, avoid } = buildModelInput('1号里面是什么毛', [], { products: [r] })
    expect(input.avoid).toEqual(['不能说纯羊毛'])
    expect(validateModelReply('1 号链接内里是纯羊毛的', avoid)).toBeUndefined()
    expect(buildReplyMessages(input)[1]!.content).not.toContain('老材质')
  })
  it('产品信息表里两款同名：行标识说得清是哪一款就给，说不清才不给', () => {
    const twins = buildTable(feishuRows([{ 抖店商品ID: A, 公司货号: 'T01', 商品名称: '加绒马丁靴', 鞋面材料: '牛反绒' }, { 抖店商品ID: B, 公司货号: 'T02', 商品名称: '加绒马丁靴', 鞋面材料: '织物' }]).rows)
    const build = (extra: Partial<CartRow>) => buildSessionProducts({ products: [], cart: [row(1, { title: '加绒马丁靴', ...extra })], catalog: { resolve: (q) => twins.resolve(q, () => []) } })[0]!
    for (const extra of [{ productId: A }, { pageRowId: A }]) expect(build(extra)).toMatchObject({ info: 'linked', facts: [{ label: '鞋面材料', value: '牛反绒' }] })
    expect(build({}).info).toBe('ambiguous')
  })
  it('给界面看的只有序号、标题、商品 ID、资料，不带手动表的价格；没传产品信息表就不带货号', () => {
    const view = sessionProductsView(buildSessionProducts({ products: [manual({})], cart: [row(1, { title: '测试款德比鞋' }), row(2, { productId: A }), row(3)], catalog }), { count: 2 })
    expect(view).toMatchObject({ linked: 1, catalog: { count: 2 } })
    expect(view.rows.map((r) => [r.cartIndex, r.info])).toEqual([[1, 'noId'], [2, 'linked'], [3, 'noId']])
    expect(JSON.stringify(view)).not.toMatch(/price|knowledge|T01/)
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
  it('给界面的：读到商品 ID 的都带上，货号只按 ID 查，不按标题；另外数出读到 ID 的有几个', () => {
    const cart = [row(1), row(2, { pageRowId: B }), row(3, { pageRowId: C }), row(4, { title: '切尔西短靴', pageRowId: B }), row(5, { title: '切尔西短靴' }), row(6, { pageRowId: 'row-6' })]
    const v = sessionProductsView(build({ cart }), { count: 2 }, { resolve: (q) => t2.resolve(q, () => []) })
    expect(v).toMatchObject({ withId: 3, linked: 2 })
    expect(v.rows.map((r) => [r.info, r.productId, r.styleNos])).toEqual([
      ['noId', undefined, undefined],
      ['linked', B, ['NEW']],
      ['notFound', C, 'notFound'],
      // 标题碰巧和 A 那一款一样，货号还是 B 的
      ['ambiguous', B, ['NEW']],
      // 标题对得上，但没读到 ID：资料照挂，货号不写
      ['linked', undefined, undefined],
      ['noId', undefined, undefined]
    ])
  })
  it('一个 ID 几个颜色就几个货号；货号没填不拿“ID+编号”充数；表是空的、一个 ID 对上两款，各说各的', () => {
    const nos = (cart: CartRow[], t: Pick<typeof table, 'resolve'> | undefined) =>
      sessionProductsView(buildSessionProducts({ products: [], cart }), { count: 0 }, { resolve: (q) => t?.resolve(q, () => []) ?? { ok: false, reason: 'empty' } }).rows.map((r) => r.styleNos)
    expect(nos([row(1, { pageRowId: A }), row(2, { pageRowId: B })], table)).toEqual([['T01-黑', 'T01-棕'], []])
    expect(nos([row(1, { pageRowId: A })], undefined)).toEqual(['empty'])
    expect(nos([row(1, { pageRowId: A })], buildTable([['货号', '商品ID'], ['甲', A], ['乙', A]]))).toEqual(['ambiguous'])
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
    // 只写数字、没带“号”：认不准是哪一款，也不能拿正在讲解的顶替
    expect(ask('2什么材质', 1).input.products).toEqual([])
    expect(ask('我穿42号拍多大', 1).input.products.map((p) => p.cartIndex)).toEqual([1])
  })
  it('一句话三个以上的号只取前三个；分不清是鞋码还是链接号、本场没有的号，都不拿正在讲解的顶替', () => {
    const many = buildSessionProducts({ products: [], cart: Array.from({ length: 45 }, (_, i) => row(i + 1, { productId: A })), catalog })
    const pick = (c: string) => buildModelInput(c, [], { products: many }, { cartIndex: 7 }).input
    expect(pick('1号2号3号4号都什么材质').products.map((p) => p.cartIndex)).toEqual([1, 2, 3])
    for (const c of ['42号有吗', '第三双什么材质', '二二号多高', '60号多高']) expect(pick(c)).toMatchObject({ products: [] })
    for (const c of ['42号有吗', '60号多高']) expect(pick(c)).not.toHaveProperty('productIndex')
    expect(pick('我平时穿42号，这双拍多大').products.map((p) => p.cartIndex)).toEqual([7])
  })
  it('列表没读全时“38 号”可能是还没读到的链接，不拿正在讲解的顶替；读全了没有 38 号才当鞋码', () => {
    const products = buildSessionProducts({ products: [], cart: [3, 4, 5, 6, 7].map((n) => row(n, { productId: A })), catalog })
    const pick = (c: string, productsComplete?: boolean) => buildModelInput(c, [], { products, ...(productsComplete !== undefined ? { productsComplete } : {}) }, { cartIndex: 5 }).input.products.map((p) => p.cartIndex)
    for (const c of ['38号多高', '三十八号加绒吗', '38链接多高', '链接38多高']) {
      expect(pick(c)).toEqual([])
      expect(pick(c, false)).toEqual([])
    }
    expect(pick('38号拍多大', true)).toEqual([5])
    for (const c of ['38链接多高', '链接38多高']) expect(pick(c, true)).toEqual([])
    for (const c of ['我穿38号，拍多大', '要拍大一号吗', '第二双半价吗', '平时42，拍小一号可以吗']) expect(pick(c)).toEqual([5])
  })
  it('不管从哪条路挑商品，内部列、商品 ID、货号都进不了发给模型的文字', () => {
    const secret = Object.fromEntries(['售卖价格（元）', 'ROI', '剩余库存数量', 'ERP编码', '工厂货号', '淘宝链接', '决策说明', '推进阶段', '备注'].map((h, i) => [h, `泄漏${i}`]))
    const t = buildTable(feishuRows(RECORDS.map((r) => ({ ...r, ...secret, 商品名称: `泄漏名称${r['抖店商品ID']}` }))).rows)
    const manual: Product[] = [{ id: B, cartIndex: 2, title: '页面标题2', shortName: '小白鞋', aliases: ['白鞋'], skuId: 'T01-别处的货号' }]
    const all = buildSessionProducts({ products: manual, cart: [row(1, { productId: A }), row(2), row(3, { pageRowId: A })], catalog: { resolve: (q) => t.resolve(q, () => manual) } })
    expect(all.map((p) => p.info)).toEqual(['linked', 'linked', 'linked'])
    for (const comment of ['这个什么材质', '1号多少钱', '白鞋什么材质', '3号还有货吗', '1号2号3号', '有哪些款', '42号有吗', '9号有吗']) {
      for (const explain of [undefined, { cartIndex: 1, title: '页面标题1' }]) {
        const built = buildModelInput(comment, [], { knowledge: '48 小时内发货', products: all }, explain)
        const sent = buildReplyMessages(built.input).map((m) => m.content).join('\n') + JSON.stringify(built)
        expect(sent).not.toMatch(new RegExp(`泄漏|T01|${A}|${B}`))
      }
    }
    expect(JSON.stringify(sessionProductsView(all, { count: 1 }))).not.toMatch(/泄漏|T01/)
  })
  it('发出去的只有白名单里的列，没有价格、货号、ID、内部列', () => {
    const text = buildReplyMessages(ask('这个什么材质', 1).input).map((m) => m.content).join('\n')
    expect(text).toContain('- 鞋面材料：黑色 牛反绒；棕色 头层牛皮')
    for (const w of [A, 'T01', '决策', '内部', '库存数量', '售卖价格', '未定']) expect(text).not.toContain(w)
  })
})
