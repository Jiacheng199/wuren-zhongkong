import { describe, expect, it } from 'vitest'
import type { CatalogQuery } from '@shared/productCatalog'
import { feishuRows } from '../../catalog/feishu'
import { buildTable } from '../../catalog/table'
import { catalogItem, fakeCatalog } from './fakeCatalog'
import type { ProductMediaFile, ProductMediaIndex } from './mediaIndex'
import { currentQuery, resolveProductMedia, type ResolveContext } from './resolver'
import { DEFAULT_PRODUCT_TYPES } from './types'

const file = (rel: string): ProductMediaFile => ({ path: `/root/${rel}`, rel, kind: 'video', token: `pm-${rel}` })
/** 手搭一个索引：顶层名字 → 文件 */
const index = (tops: Record<string, string[]>): ProductMediaIndex => {
  const entries = Object.entries(tops).map(([norm, rels]) => ({ norm: norm.toLowerCase(), files: rels.map(file) }))
  return { root: '/root', at: 1, entries, files: entries.reduce((n, e) => n + e.files.length, 0), codes: entries.length, truncated: false, byToken: new Map() }
}
const types = DEFAULT_PRODUCT_TYPES
const ROW = '3800000000000000001'
const [shangjiao, xijie] = types

const ctx = (patch: Partial<ResolveContext> = {}): ResolveContext => ({
  explain: { cartIndex: 3, title: '男款跑鞋' },
  catalog: fakeCatalog([catalogItem('ABC123', ['ABC123-BLK'], { title: '男款跑鞋' })]),
  index: index({ ABC123: ['ABC123/上脚效果.mp4', 'ABC123/上脚2.mp4'] }),
  settings: { types, folder: '/root' },
  ...patch
})

describe('查表用的条件', () => {
  it('序号和标题一起交；商品 ID 读得到才带（页面上的、页面商品列表同一行的；kb- 开头的不算）', () => {
    expect(currentQuery(ctx())).toEqual({ cartIndex: 3, title: '男款跑鞋' })
    expect(currentQuery({ explain: { cartIndex: 3, productId: '1001' } })).toEqual({ cartIndex: 3, productId: '1001' })
    expect(currentQuery({ explain: { cartIndex: 3 }, cart: [{ cartIndex: 3, productId: '2002', title: '鞋' }] })).toEqual({ cartIndex: 3, productId: '2002', title: '鞋' })
    expect(currentQuery({ explain: { cartIndex: 3, productId: 'kb-3' } })).toEqual({ cartIndex: 3 })
    expect(currentQuery({ explain: undefined })).toBeUndefined()
  })
  it('页面同一序号重复，或讲解与列表的 ID、标题不一致时放弃匹配', () => {
    const explain = { cartIndex: 3, productId: 'a', title: '白鞋' }
    expect(currentQuery({ explain, cart: [explain, explain] })).toBeUndefined()
    expect(currentQuery({ explain, cart: [{ ...explain, productId: 'b' }] })).toBeUndefined()
    expect(currentQuery({ explain, cart: [{ ...explain, title: '黑鞋' }] })).toBeUndefined()
  })
  it('没有明确标着的商品 ID：用行标识（要是 15–22 位数字）；讲解和列表的不一致就放弃', () => {
    const explain = { cartIndex: 3, pageRowId: ROW }
    expect(currentQuery({ explain })).toEqual({ cartIndex: 3, productId: ROW })
    expect(currentQuery({ explain: { cartIndex: 3 }, cart: [explain] })).toEqual({ cartIndex: 3, productId: ROW })
    expect(currentQuery({ explain: { ...explain, productId: '1001' } })).toEqual({ cartIndex: 3, productId: '1001' })
    expect(currentQuery({ explain: { cartIndex: 3, pageRowId: 'row-3' } })).toEqual({ cartIndex: 3 })
    expect(currentQuery({ explain, cart: [{ cartIndex: 3, pageRowId: '3800000000000000002' }] })).toBeUndefined()
  })
  it('交给产品信息表的就是这些', () => {
    const c = ctx()
    resolveProductMedia(c, shangjiao)
    expect((c.catalog as ReturnType<typeof fakeCatalog>).queries).toEqual([{ cartIndex: 3, title: '男款跑鞋' }])
  })
})

describe('查素材', () => {
  it('找到：带上哪号链接、货号、文件（按文件名排序）', () => {
    const r = resolveProductMedia(ctx(), shangjiao)
    expect(r).toMatchObject({ ok: true, cartIndex: 3, code: 'ABC123', codeKind: 'spu' })
    expect(r.ok && r.files.map((f) => f.rel)).toEqual(['ABC123/上脚2.mp4', 'ABC123/上脚效果.mp4'])
  })
  it('SKU 货号的素材优先', () => {
    const r = resolveProductMedia(ctx({ index: index({ ABC123: ['ABC123/上脚.mp4'], 'ABC123-BLK': ['ABC123-BLK/上脚.mp4'] }) }), shangjiao)
    expect(r).toMatchObject({ ok: true, code: 'ABC123-BLK', codeKind: 'sku' })
  })
  it('标题对不上、行标识是表里的商品 ID：查得到；编号不写进结果和说明（会进日志）', () => {
    const explain = { cartIndex: 3, title: '页面上的长标题', pageRowId: ROW }
    const catalog = fakeCatalog([catalogItem('ABC123', [], { productIds: [ROW] })])
    expect(resolveProductMedia(ctx({ explain, catalog }), shangjiao)).toMatchObject({ ok: true, code: 'ABC123' })
    const noCode = fakeCatalog([catalogItem(`ID${ROW}`, [], { productIds: [ROW] })])
    const all = [
      resolveProductMedia(ctx({ explain, catalog, index: index({}) }), shangjiao),
      resolveProductMedia(ctx({ explain, catalog: fakeCatalog([catalogItem('别的')]) }), shangjiao),
      resolveProductMedia(ctx({ explain, catalog: noCode }), shangjiao)
    ]
    expect(all.map((r) => !r.ok && r.reason)).toEqual(['noMedia', 'notFound', 'noMedia'])
    expect(all.map((r) => !r.ok && r.hint)).toEqual(['3 号链接（ABC123）没有上脚效果的素材', '3 号链接没有上脚效果的素材', '3 号链接没有上脚效果的素材'])
    expect(JSON.stringify(all)).not.toContain(ROW)
    // 页面明确标着的商品 ID 照旧写
    expect(resolveProductMedia(ctx({ explain: { ...explain, productId: '1001' }, catalog }), shangjiao)).toMatchObject({ productId: '1001', detail: expect.stringContaining('商品 ID 1001') })
  })
  it('飞书里填了货号、但和另一个链接重复：不说成“表里没填”', () => {
    const t = buildTable(feishuRows([ROW, '3800000000000000002'].map((id) => ({ 抖店商品ID: id, 公司货号: 'S1' }))).rows)
    const catalog = { ...fakeCatalog([]), resolve: (q: CatalogQuery) => t.resolve(q, () => []) }
    const r = resolveProductMedia(ctx({ explain: { cartIndex: 3, pageRowId: '3800000000000000002' }, catalog, index: index({ S1: ['S1/上脚.mp4'] }) }), shangjiao)
    expect(r).toMatchObject({ ok: false, reason: 'noMedia', detail: '3 号链接（没有可用的货号：表里没填，或者和别的链接重复）没有上脚效果的素材' })
  })
  it('没在讲解', () => {
    expect(resolveProductMedia(ctx({ explain: undefined }), shangjiao)).toMatchObject({ ok: false, reason: 'notExplaining', hint: '现在没在讲解商品，没有上脚效果的素材' })
  })
  it('产品信息表没接上、是空的、没有这个商品、对上不止一条：都是“没有相关素材”，不猜', () => {
    expect(resolveProductMedia(ctx({ catalog: undefined }), undefined)).toMatchObject({ ok: false, reason: 'noCatalog', hint: '3 号链接没有相关素材' })
    expect(resolveProductMedia(ctx({ catalog: fakeCatalog([]) }), undefined)).toMatchObject({ reason: 'noCatalog', hint: '3 号链接没有相关素材' })
    expect(resolveProductMedia(ctx({ explain: { cartIndex: 3, title: '别的' } }), shangjiao)).toMatchObject({ reason: 'notFound', hint: '3 号链接没有上脚效果的素材' })
    const two = fakeCatalog([catalogItem('A', [], { title: '跑鞋' }), catalogItem('B', [], { title: '跑鞋' })])
    const r = resolveProductMedia(ctx({ catalog: two, explain: { cartIndex: 3, title: '跑鞋' } }), shangjiao)
    expect(r).toMatchObject({ reason: 'ambiguous' })
    expect(!r.ok && r.detail).toContain('不猜')
  })
  it('没选素材文件夹', () => {
    expect(resolveProductMedia(ctx({ settings: { types, folder: '' }, index: undefined }), shangjiao)).toMatchObject({ reason: 'noFolder', hint: '3 号链接没有上脚效果的素材' })
  })
  it('没有这一类的素材：提示里写哪号链接、货号、哪一类', () => {
    const r = resolveProductMedia(ctx(), xijie)
    expect(r).toMatchObject({ ok: false, reason: 'noMedia', hint: '3 号链接（ABC123）没有细节的素材' })
    expect(!r.ok && r.detail).toContain('有别的类的素材')
  })
  it('没说哪一类、也一个素材都没有', () => {
    expect(resolveProductMedia(ctx({ index: index({}) }), undefined)).toMatchObject({ reason: 'noMedia', hint: '3 号链接（ABC123）没有相关素材' })
  })
})
