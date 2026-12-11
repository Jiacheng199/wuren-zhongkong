import { afterEach, describe, expect, it } from 'vitest'
import type { PageRules } from '@shared/adapter'
import { MOCK_RULES } from './defaultRules'
import { createPageReader, matchUrl, type PageReader } from './reader'
import { loadMock, userClick, type MockPage } from './testkit'

let page: MockPage | undefined
afterEach(() => {
  page?.close()
  page = undefined
})

function open(search = '', rules: PageRules | null = MOCK_RULES): { page: MockPage; reader: PageReader } {
  page = loadMock(search)
  const p = page
  const reader = createPageReader({ document: p.document, href: () => p.window.location.href, geometry: p.geometry, now: () => 1000 })
  if (rules) reader.setRules(rules)
  return { page: p, reader }
}

describe.each([
  ['原版', ''],
  ['改版（样式名和层级都换了）', 'variant=v2']
])('读页面：%s', (_name, search) => {
  it('读出购物车、福袋和券、在线人数、直播状态，没有缺失', () => {
    const { reader } = open(search)
    const snap = reader.snapshot()
    expect(snap.page).toBe('liveConsole')
    expect(snap.loggedIn).toBe(true)
    expect(snap.live).toBe(true)
    expect(snap.onlineCount).toBe(1234)
    expect(snap.missing).toEqual([])
    expect(snap.at).toBe(1000)
    expect(snap.liveElapsedSec).toBeGreaterThanOrEqual(754)
    expect(snap.liveElapsedSec).toBeLessThan(760)

    expect(snap.cart).toHaveLength(12)
    expect(snap.cart.map((c) => c.cartIndex)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12])
    expect(snap.cart[0]).toEqual({ cartIndex: 1, productId: '10001', title: '透气百搭小白鞋 女款 2026 春季新款', price: 99, stock: 120, explaining: false })
    expect(snap.cart[9]).toMatchObject({ cartIndex: 10, price: 29.9, stock: 57 })
    expect(snap.currentExplainCartIndex).toBeUndefined()

    expect(snap.grants).toEqual([
      { kind: 'luckyBag', name: '开场福袋', available: true },
      { kind: 'luckyBag', name: '整点福袋', available: true },
      { kind: 'luckyBag', name: '下播福袋', available: false },
      { kind: 'coupon', name: '满 99 减 10 券', available: true },
      { kind: 'coupon', name: '粉丝专享 5 元券', available: true },
      // 按钮上写着“发放”但是被禁用了：不算可发放
      { kind: 'coupon', name: '新人立减券', available: false }
    ])
  })

  it('讲解中的商品能读出来，按钮文字变成“取消讲解”', () => {
    const { page, reader } = open(search)
    page.buttons('讲解')[2]!.dispatchEvent(new page.dom.window.Event('click', { bubbles: true }))
    const snap = reader.snapshot()
    expect(snap.currentExplainCartIndex).toBe(3)
    expect(snap.cart.filter((c) => c.explaining).map((c) => c.cartIndex)).toEqual([3])
    expect(reader.locate({ type: 'explainButton', cartIndex: 3 }).text).toBe('取消讲解')
    expect(reader.locate({ type: 'explainButton', cartIndex: 4 }).text).toBe('讲解')
  })

  it('找“讲解”按钮：返回位置、按钮上的文字、可见', () => {
    const { page, reader } = open(search)
    const found = reader.locate({ type: 'explainButton', cartIndex: 3 })
    expect(found).toMatchObject({ found: true, text: '讲解', visible: true })
    expect(found.rect).toEqual(page.geometry.rect(page.buttons('讲解')[2]!))
    expect(reader.locate({ type: 'explainButton', cartIndex: 99 })).toEqual({ found: false })
  })

  it('找“发放”按钮：按种类和名称找，福袋和券不会串', () => {
    const { reader } = open(search)
    expect(reader.locate({ type: 'grantButton', kind: 'luckyBag', name: '整点福袋' })).toMatchObject({ found: true, text: '发放', visible: true })
    expect(reader.locate({ type: 'grantButton', kind: 'luckyBag', name: '下播福袋' })).toMatchObject({ found: true, text: '已发放' })
    expect(reader.locate({ type: 'grantButton', kind: 'coupon', name: '整点福袋' })).toEqual({ found: false })
    expect(reader.locate({ type: 'grantButton', kind: 'coupon', name: '满99减10券' })).toMatchObject({ found: true, text: '发放' })
  })

  it('按钮在屏幕外：先滚进可视区，再返回新的位置', () => {
    const { page, reader } = open(search)
    const before = page.geometry.rect(page.buttons('发放')[0]!)
    expect(before.y).toBeGreaterThan(700)
    const found = reader.locate({ type: 'grantButton', kind: 'luckyBag', name: '开场福袋' })
    expect(page.scrollY()).toBeGreaterThan(0)
    expect(found.visible).toBe(true)
    expect(found.rect!.y).toBeGreaterThanOrEqual(0)
    expect(found.rect!.y).toBeLessThan(700)
  })

  it('按钮被弹窗遮住：找得到但不可见；弹窗关掉后可见', () => {
    const { page, reader } = open([search, 'fault=covered'].filter(Boolean).join('&'))
    expect(reader.locate({ type: 'explainButton', cartIndex: 2 })).toMatchObject({ found: true, text: '讲解', visible: false })
    page.mock.closeOverlay()
    expect(reader.locate({ type: 'explainButton', cartIndex: 2 })).toMatchObject({ found: true, visible: true })
  })

  it('登录失效：页面类型是 login，loggedIn 为 false', () => {
    const { reader } = open([search, 'fault=login'].filter(Boolean).join('&'))
    const snap = reader.snapshot()
    expect(snap.page).toBe('login')
    expect(snap.loggedIn).toBe(false)
    expect(snap.cart).toEqual([])
    expect(reader.locate({ type: 'explainButton', cartIndex: 1 })).toEqual({ found: false })
  })

  it('平台把按钮改了名：必需元素写进 missing，也找不到按钮', () => {
    const { reader } = open([search, 'fault=renamed'].filter(Boolean).join('&'))
    const snap = reader.snapshot()
    expect(snap.missing).toEqual(['cart', 'coupon', 'luckyBag'])
    expect(snap.cart).toEqual([])
    expect(snap.onlineCount).toBe(1234)
    expect(reader.locate({ type: 'explainButton', cartIndex: 1 })).toEqual({ found: false })
    expect(reader.locate({ type: 'grantButton', kind: 'luckyBag', name: '开场福袋' })).toEqual({ found: false })
  })

  it('读评论：旧的在前，新的在后', () => {
    const { page, reader } = open(search)
    expect(reader.readComments()).toHaveLength(5)
    expect(reader.readComments()[0]).toEqual({ user: '小鹿', text: '3 号链接多少钱' })
    page.mock.addComment('晚风', '请问：还有券吗')
    expect(reader.readComments()[5]).toEqual({ user: '晚风', text: '请问：还有券吗' })
  })

  it('评论里出现“讲解”“福袋”“发放”这些字，不会被当成按钮或标题', () => {
    const { page, reader } = open(search)
    page.mock.addComment('福袋', '讲解')
    page.mock.addComment('发放', '优惠券')
    page.mock.addComment('直播商品', '取消讲解')
    const snap = reader.snapshot()
    expect(snap.cart).toHaveLength(12)
    expect(snap.grants).toHaveLength(6)
    expect(snap.missing).toEqual([])
    expect(reader.readComments()).toHaveLength(8)
  })

  it('判断一次点击点的是什么按钮', () => {
    const { page, reader } = open(search)
    const explain = page.buttons('讲解')[4]!
    expect(reader.classify(explain.firstElementChild ?? explain)).toEqual({ kind: 'explain', text: '讲解', cartIndex: 5 })
    expect(reader.classify(page.buttons('发放')[1]!)).toEqual({ kind: 'grantLuckyBag', text: '发放', name: '整点福袋' })
    expect(reader.classify(page.buttons('发放')[2]!)).toEqual({ kind: 'grantCoupon', text: '发放', name: '满 99 减 10 券' })
    expect(reader.classify(page.document.body)).toBeNull()
  })
})

describe('读页面：边界情况', () => {
  it('还没收到规则：missing 里写 rules，什么都找不到', () => {
    const { reader } = open('', null)
    expect(reader.hasRules()).toBe(false)
    expect(reader.snapshot()).toMatchObject({ page: 'other', cart: [], missing: ['rules'] })
    expect(reader.locate({ type: 'explainButton', cartIndex: 1 })).toEqual({ found: false })
    expect(reader.readComments()).toEqual([])
  })

  it('网址不符合规则：页面类型是 other，不读内容', () => {
    const { reader } = open('', { ...MOCK_RULES, urlPatterns: { liveConsole: ['https://example.invalid/'], shopAdmin: [], login: [] } })
    expect(reader.snapshot()).toMatchObject({ page: 'other', cart: [], missing: [] })
  })

  it('规则写错：报出错误，那条规则对应的 key 进 missing，其余规则照常生效', () => {
    const { reader } = open('', null)
    const result = reader.setRules({ ...MOCK_RULES, rules: { ...MOCK_RULES.rules, onlineCount: { kind: 'value', label: { equals: ['在线人数'] }, regex: '(' }, weird: { kind: 'nope' } } })
    expect(result.ok).toBe(false)
    expect(result.errors).toHaveLength(2)
    const snap = reader.snapshot()
    expect(snap.missing).toEqual(['onlineCount', 'weird'])
    expect(snap.cart).toHaveLength(12)
  })

  it('同一个序号出现两行：读得出来，但不给位置（不知道该点哪个）', () => {
    const { page, reader } = open()
    const row = page.buttons('讲解')[2]!.parentElement!
    row.parentElement!.appendChild(row.cloneNode(true))
    expect(reader.snapshot().cart.filter((c) => c.cartIndex === 3)).toHaveLength(2)
    expect(reader.locate({ type: 'explainButton', cartIndex: 3 })).toEqual({ found: false })
    expect(reader.locate({ type: 'explainButton', cartIndex: 4 }).found).toBe(true)
  })

  it('某一行读不出序号：丢掉这一行，并在 missing 里写 cart.index', () => {
    const { page, reader } = open()
    page.buttons('讲解')[0]!.parentElement!.firstElementChild!.textContent = '置顶'
    const snap = reader.snapshot()
    expect(snap.cart).toHaveLength(11)
    expect(snap.missing).toEqual(['cart.index'])
  })

  it('自定义的元素规则：按 key 找', () => {
    const { reader } = open('fault=covered', { ...MOCK_RULES, rules: { ...MOCK_RULES.rules, dismiss: { kind: 'element', required: true, text: { equals: ['我知道了'] } } } })
    expect(reader.locate({ type: 'rule', key: 'dismiss' })).toMatchObject({ found: true, text: '我知道了' })
    expect(reader.locate({ type: 'rule', key: 'cart' })).toEqual({ found: false })
    expect(reader.snapshot().missing).toEqual([])
  })

  it('被隐藏的按钮不算数', () => {
    const { page, reader } = open()
    page.buttons('讲解')[1]!.parentElement!.setAttribute('hidden', '')
    expect(reader.snapshot().cart.map((c) => c.cartIndex)).not.toContain(2)
  })

  it('只有一行的列表也能读', () => {
    const { page, reader } = open()
    const rows = page.buttons('讲解').map((b) => b.parentElement!)
    rows.slice(1).forEach((r) => r.remove())
    expect(reader.snapshot().cart).toEqual([expect.objectContaining({ cartIndex: 1, title: '透气百搭小白鞋 女款 2026 春季新款', price: 99 })])
  })

  it('网址模式：默认按前缀，* 开头按包含', () => {
    expect(matchUrl('https://a.example/x/y', ['https://a.example/x'])).toBe(true)
    expect(matchUrl('https://b.example/x/y', ['https://a.example/x'])).toBe(false)
    expect(matchUrl('file:///Users/me/mock/zhongkong/index.html', ['*/mock/zhongkong/'])).toBe(true)
    expect(matchUrl('https://a.example/', undefined)).toBe(false)
  })

  it('userClick 只是派发事件，页面照常响应', () => {
    const { page } = open()
    userClick(page, page.buttons('讲解')[0]!)
    expect(page.mock.state.explaining).toBe(1)
  })
})
