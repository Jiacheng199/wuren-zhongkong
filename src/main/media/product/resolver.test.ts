import { describe, expect, it } from 'vitest'
import type { ProductMediaFile, ProductMediaIndex } from './mediaIndex'
import { currentProduct, resolveProductMedia, type ResolveContext } from './resolver'
import { DEFAULT_PRODUCT_TYPES, type ProductInfoEntry } from './types'

const file = (rel: string): ProductMediaFile => ({ path: `/root/${rel}`, rel, kind: 'video', token: `pm-${rel}` })
/** 手搭一个索引：顶层名字 → 文件 */
const index = (tops: Record<string, string[]>): ProductMediaIndex => {
  const entries = Object.entries(tops).map(([norm, rels]) => ({ norm: norm.toLowerCase(), files: rels.map(file) }))
  return { root: '/root', at: 1, entries, files: entries.reduce((n, e) => n + e.files.length, 0), codes: entries.length, truncated: false, byToken: new Map() }
}
const table = (...entries: ProductInfoEntry[]) => new Map(entries.map((e) => [e.productId, e]))
const types = DEFAULT_PRODUCT_TYPES
const [shangjiao, xijie] = types

const ctx = (patch: Partial<ResolveContext> = {}): ResolveContext => ({
  explain: { cartIndex: 3, productId: '1001' },
  table: table({ productId: '1001', spu: 'ABC123', skus: ['ABC123-BLK'] }),
  index: index({ ABC123: ['ABC123/上脚效果.mp4', 'ABC123/上脚2.mp4'] }),
  settings: { types, folder: '/root' },
  ...patch
})

describe('现在讲解的商品是哪个商品 ID', () => {
  it('页面上的 → 页面商品列表同一行的 → 开播配置商品表同一序号的（kb- 开头的不算）→ 产品信息表里名称一样的', () => {
    expect(currentProduct(ctx())).toMatchObject({ cartIndex: 3, productId: '1001', from: '页面上讲解中的商品' })
    expect(currentProduct(ctx({ explain: { cartIndex: 3 }, cart: [{ cartIndex: 3, productId: '2002', title: '鞋' }] }))).toMatchObject({ productId: '2002', from: '页面商品列表', title: '鞋' })
    expect(currentProduct(ctx({ explain: { cartIndex: 3 }, products: [{ id: '3003', cartIndex: 3 }] }))).toMatchObject({ productId: '3003', from: '开播配置的商品表' })
    expect(currentProduct(ctx({ explain: { cartIndex: 3, title: '男款 跑鞋' }, products: [{ id: 'kb-3', cartIndex: 3 }], table: table({ productId: '4004', title: '男款跑鞋', skus: ['X'] }) }))).toMatchObject({
      productId: '4004'
    })
    expect(currentProduct(ctx({ explain: { cartIndex: 3, title: '跑鞋' }, table: table({ productId: 'a', title: '跑鞋', skus: [] }, { productId: 'b', title: '跑鞋', skus: [] }) }))?.productId).toBeUndefined()
    expect(currentProduct(ctx({ explain: undefined }))).toBeUndefined()
  })
})

describe('查素材', () => {
  it('找到：带上哪号链接、商品 ID、货号、文件（按文件名排序）', () => {
    const r = resolveProductMedia(ctx(), shangjiao)
    expect(r).toMatchObject({ ok: true, cartIndex: 3, productId: '1001', code: 'ABC123', codeKind: 'spu' })
    expect(r.ok && r.files.map((f) => f.rel)).toEqual(['ABC123/上脚2.mp4', 'ABC123/上脚效果.mp4'])
  })
  it('没在讲解', () => {
    expect(resolveProductMedia(ctx({ explain: undefined }), shangjiao)).toMatchObject({ ok: false, reason: 'notExplaining', hint: '现在没在讲解商品，没有可播的素材' })
  })
  it('读不到商品 ID', () => {
    expect(resolveProductMedia(ctx({ explain: { cartIndex: 3 } }), shangjiao)).toMatchObject({ ok: false, reason: 'noProductId', hint: '3 号链接读不到商品 ID，找不到素材' })
  })
  it('没导入产品信息表 / 表里查不到', () => {
    expect(resolveProductMedia(ctx({ table: undefined }), shangjiao)).toMatchObject({ reason: 'noTable' })
    expect(resolveProductMedia(ctx({ explain: { cartIndex: 3, productId: '9' } }), shangjiao)).toMatchObject({ reason: 'notInTable', hint: '3 号链接在产品信息表里查不到，没有素材' })
  })
  it('表里查不到时用兜底查询查到的', () => {
    const r = resolveProductMedia(ctx({ explain: { cartIndex: 3, productId: '9' } }), shangjiao, { productId: '9', spu: 'ABC123', skus: [] })
    expect(r.ok).toBe(true)
  })
  it('没选素材文件夹', () => {
    expect(resolveProductMedia(ctx({ settings: { types, folder: '' }, index: undefined }), shangjiao)).toMatchObject({ reason: 'noFolder' })
  })
  it('没有这一类的素材：提示里写哪号链接、货号、哪一类', () => {
    const r = resolveProductMedia(ctx(), xijie)
    expect(r).toMatchObject({ ok: false, reason: 'noMedia', hint: '3 号链接（ABC123）没有细节的素材' })
    expect(!r.ok && r.detail).toContain('有别的类的素材')
  })
  it('没说哪一类、也一个素材都没有', () => {
    expect(resolveProductMedia(ctx({ index: index({}) }), undefined)).toMatchObject({ reason: 'noMedia', hint: '3 号链接（ABC123）没有素材' })
  })
})
