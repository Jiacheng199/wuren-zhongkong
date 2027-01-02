import { describe, expect, it } from 'vitest'
import type { Product } from '@shared/types'
import { avoidWords, buildModelInput, MAX_INDEX_CHARS, productIndexText, productsByName, shopAvoidText, splitAvoid } from './knowledge'
import { buildReplyMessages } from './model'
import { validateModelReply } from './replies'

const P = (cartIndex: number, title: string, extra: Partial<Product> = {}): Product => ({ id: `p${cartIndex}`, cartIndex, title, aliases: [], ...extra })

const PRODUCTS: Product[] = [
  P(3, '测试款真皮小白鞋 春秋百搭', { shortName: '小白鞋', aliases: ['白鞋'], price: 99, knowledge: { material: '头层牛皮', sizing: '标准码', avoid: '不能说纯羊皮、不承诺不磨脚' } }),
  P(5, '测试款法式连衣裙', { shortName: '连衣裙', aliases: ['裙子'], price: 159, knowledge: { material: '醋酸', avoid: '不能说真丝' } }),
  P(7, '测试款阔腿裤', { shortName: '阔腿裤', price: 89 }),
  P(8, '测试款短裙', { shortName: '短裙', price: 69 })
]
const SHOP = '发货：下单后 48 小时内发货\n不能说的话：最低价、全网第一\n售后：七天无理由'

describe('按需挑商品资料', () => {
  it('页面把商品 ID 识别成标题时，商品、讲解和简表都不把编号发给模型', () => {
    const id = '1800000000000000123'
    const title = '白鞋 ID：' + id
    const products = [P(3, title), P(4, id)]
    const explain = { cartIndex: 3, title }
    for (const ctx of [{ products }, { knowledge: '', selected: products, avoid: [] }]) {
      const { input } = buildModelInput('3号鞋面是什么', [], ctx, explain)
      expect(input.products[0]?.title).toBe('白鞋')
      expect(input.currentExplain?.title).toBe('白鞋')
      expect(JSON.stringify(input)).not.toContain(id)
    }
    expect(productIndexText(products)).not.toContain(id)
  })

  it('评论点了序号：只给那个序号的商品（带商品知识）', () => {
    const { input } = buildModelInput('3号什么皮的', [], { knowledge: SHOP, products: PRODUCTS })
    expect(input.products.map((p) => p.cartIndex)).toEqual([3])
    expect(input.products[0]!.knowledge?.material).toBe('头层牛皮')
    expect(input.productIndex).toBeUndefined()
  })

  it('点了序号但表里没有：一个都不给', () => {
    const { input } = buildModelInput('12号有吗', [], { products: PRODUCTS }, { cartIndex: 3 })
    expect(input.products).toEqual([])
    expect(input.productIndex).toBeUndefined()
  })

  it('评论里出现短名 / 别名：给命中的商品，最多 3 个，长的名字优先', () => {
    expect(buildModelInput('白鞋是什么皮', [], { products: PRODUCTS }).input.products.map((p) => p.cartIndex)).toEqual([3])
    expect(buildModelInput('裙子和阔腿裤哪个显瘦', [], { products: PRODUCTS }).input.products.map((p) => p.cartIndex)).toEqual([7, 5])
    expect(productsByName('小白鞋 连衣裙 阔腿裤 短裙都要', PRODUCTS)).toHaveLength(3)
  })

  it('都没有：给正在讲解的商品', () => {
    const { input } = buildModelInput('什么材质', [], { products: PRODUCTS }, { cartIndex: 5, title: '测试款法式连衣裙' })
    expect(input.products.map((p) => p.cartIndex)).toEqual([5])
  })

  it('都拿不到：只给简表（每个商品一行，2000 字内）', () => {
    const { input } = buildModelInput('什么材质', [], { products: PRODUCTS })
    expect(input.products).toEqual([])
    expect(input.productIndex).toBe('3 号：小白鞋，价格 99 元\n5 号：连衣裙，价格 159 元\n7 号：阔腿裤，价格 89 元\n8 号：短裙，价格 69 元')
    const many = Array.from({ length: 300 }, (_, i) => P(i + 1, `测试款商品名字比较长的一个链接第${i + 1}个`, { price: 100 }))
    expect(productIndexText(many).length).toBeLessThanOrEqual(MAX_INDEX_CHARS)
  })

  it('简表里的名字：放得下就写全名，放不下才截短，好多放几行', () => {
    const long = (n: number): Product[] => Array.from({ length: n }, (_, i) => P(i + 1, '测试款头层牛皮男士商务休闲德比鞋春秋百搭英伦风系带款'))
    expect(productIndexText(long(3))).toBe([1, 2, 3].map((n) => `${n} 号：测试款头层牛皮男士商务休闲德比鞋春秋百搭英伦风系带款`).join('\n'))
    const many = productIndexText(long(64)).split('\n')
    expect(many).toHaveLength(64)
    expect(many[0]).toBe('1 号：测试款头层牛皮男士商务休闲德比鞋春秋百搭英伦风系…')
  })

  it('全店规则和通用问答每次都给；* 关键词不给', () => {
    const { input } = buildModelInput('3号什么皮的', [{ id: 'a', keywords: ['*'], answer: '好的' }, { id: 'b', answer: '停用', enabled: false }], { knowledge: SHOP, products: PRODUCTS })
    expect(input.knowledge).toBe(SHOP)
    expect(input.answers).toEqual([{ answer: '好的', keywords: [] }])
  })
})

describe('不能说', () => {
  it('从全店规则里认出“不能说”的行，拆成一条一条', () => {
    expect(shopAvoidText(SHOP)).toEqual(['最低价、全网第一'])
    expect(splitAvoid('不能说纯羊皮、不承诺不磨脚')).toEqual(['不能说纯羊皮', '不承诺不磨脚'])
    expect(avoidWords(['不能说纯羊皮、不承诺不磨脚'])).toEqual(['不能说纯羊皮', '纯羊皮', '不承诺不磨脚', '不磨脚'])
  })

  it('全店的和挑出来的商品的“不能说”写进系统提示词作硬约束；没挑出来的商品的不进', () => {
    const built = buildModelInput('3号什么皮的', [], { knowledge: SHOP, products: PRODUCTS })
    const [system] = buildReplyMessages(built.input)
    expect(system!.content).toContain('不能说（硬性要求')
    expect(system!.content).toContain('- 最低价')
    expect(system!.content).toContain('- 不能说纯羊皮')
    expect(system!.content).not.toContain('真丝')
  })

  it('本地校验：回复里原样出现了“不能说”的词就拦', () => {
    const { avoid } = buildModelInput('3号什么皮的', [], { knowledge: SHOP, products: PRODUCTS })
    expect(validateModelReply('3 号是纯羊皮的哦', avoid)).toBeUndefined()
    expect(validateModelReply('3 号穿着不磨脚', avoid)).toBeUndefined()
    expect(validateModelReply('3 号链接是头层牛皮', avoid)).toBe('3 号链接是头层牛皮')
  })

  it('提示词里告诉模型可以说“X 号链接”、商品不在资料里不回', () => {
    const [system, user] = buildReplyMessages(buildModelInput('3号什么皮的', [], { products: PRODUCTS }).input)
    expect(system!.content).toContain('X 号链接')
    expect(system!.content).toContain('不在资料里')
    expect(user!.content).toContain('3 号链接：测试款真皮小白鞋 春秋百搭（小白鞋），价格 99 元')
    expect(user!.content).toContain('材质：头层牛皮')
  })
})
