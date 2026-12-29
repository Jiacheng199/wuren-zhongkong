import { afterEach, describe, expect, it } from 'vitest'
import type { PageRules } from '@shared/adapter'
import { BAIYING_RULES, MOCK_RULES } from './defaultRules'
import { createPageReader, detectIdleProtectionModal, findIdleProtectionResumeButton, isIdleProtectionOverlay, matchUrl, type PageReader } from './reader'
import { parseRuleSet, type ListRule } from './rules'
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

  it('确认卡要求核对商品编号时，定位按钮的这次读取也要核对', () => {
    const { reader } = open(search)
    const target = { type: 'explainButton', cartIndex: 1, pageTarget: { productId: '10001' } } as const
    expect(reader.locate(target).found).toBe(true)
    expect(reader.locate({ ...target, cartIndex: 2 }).found).toBe(false)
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

describe.each([
  ['原版（居中弹窗）', ''],
  ['改版（右侧抽屉，输入框没有标签）', 'variant=v2']
])('改价入口和改价窗口：%s', (_name, search) => {
  const join = (extra: string): string => [search, extra].filter(Boolean).join('&')

  it('每一行的“改价”按钮都找得到；窗口没开时读出来是“没开”', () => {
    const { page, reader } = open(search)
    expect(reader.snapshot().missing).toEqual([])
    const found = reader.locate({ type: 'cartButton', cartIndex: 3, button: 'editPrice' })
    expect(found).toMatchObject({ found: true, text: '改价', visible: true })
    expect(found.rect).toEqual(page.geometry.rect(page.buttons('改价')[2]!))
    expect(reader.locate({ type: 'cartButton', cartIndex: 99, button: 'editPrice' })).toEqual({ found: false })
    expect(reader.locate({ type: 'cartButton', cartIndex: 3, button: 'nope' })).toEqual({ found: false })
    expect(reader.readForm('priceForm')).toEqual({ open: false, info: {}, fields: {}, buttons: {} })
    expect(reader.locate({ type: 'formField', form: 'priceForm', field: 'price' })).toEqual({ found: false })
    // 讲解按钮照旧
    expect(reader.locate({ type: 'explainButton', cartIndex: 3 })).toMatchObject({ found: true, text: '讲解' })
  })

  it('窗口开着：读出是哪个商品、两个输入框的值、保存和取消按钮', () => {
    const { page, reader } = open(search)
    page.mock.openEdit(3)
    const form = reader.readForm('priceForm')
    expect(form.open).toBe(true)
    expect(form.info).toEqual({ index: '3', title: '冰丝防晒衣 UPF50+ 轻薄透气' })
    expect(form.fields).toEqual({
      price: { found: true, value: '129.00', focused: false, editable: true },
      stock: { found: true, value: '106', focused: false, editable: true }
    })
    expect(form.buttons).toEqual({ save: { found: true, enabled: true }, cancel: { found: true, enabled: true } })

    const inputs = Array.from(page.document.querySelectorAll('input')).filter((el) => el.value === '129.00' || el.value === '106')
    expect(reader.locate({ type: 'formField', form: 'priceForm', field: 'price' })).toMatchObject({ found: true, text: '129.00', visible: true, rect: page.geometry.rect(inputs[0]!) })
    expect(reader.locate({ type: 'formField', form: 'priceForm', field: 'stock' })).toMatchObject({ found: true, text: '106', visible: true, rect: page.geometry.rect(inputs[1]!) })
    expect(reader.locate({ type: 'formButton', form: 'priceForm', button: 'save' })).toMatchObject({ found: true, text: '保存', visible: true })
    expect(reader.locate({ type: 'formButton', form: 'priceForm', button: 'cancel' })).toMatchObject({ found: true, text: '取消', visible: true })
    expect(reader.locate({ type: 'formButton', form: 'nope', button: 'save' })).toEqual({ found: false })
  })

  it('窗口开着时：后面的按钮被挡住；购物车照样读得对', () => {
    const { page, reader } = open(search)
    page.mock.openEdit(3)
    expect(reader.locate({ type: 'cartButton', cartIndex: 4, button: 'editPrice' })).toMatchObject({ found: true, visible: false })
    expect(reader.locate({ type: 'explainButton', cartIndex: 4 })).toMatchObject({ found: true, visible: false })
    const snap = reader.snapshot()
    expect(snap.cart).toHaveLength(12)
    expect(snap.cart[2]).toMatchObject({ cartIndex: 3, title: '冰丝防晒衣 UPF50+ 轻薄透气', price: 129, stock: 106 })
    expect(snap.grants).toHaveLength(6)
    expect(snap.missing).toEqual([])
    page.mock.closeEdit()
    expect(reader.readForm('priceForm').open).toBe(false)
  })

  it('输入框有焦点时读得出来；输入框被锁住时 editable 为 false', () => {
    const { page, reader } = open(join('fault=inputlocked'))
    page.mock.openEdit(2)
    const stockInput = Array.from(page.document.querySelectorAll('input')).find((el) => el.value === '113')!
    stockInput.focus()
    const form = reader.readForm('priceForm')
    expect(form.fields['price']).toMatchObject({ found: true, focused: false, editable: false })
    expect(form.fields['stock']).toMatchObject({ found: true, focused: true, editable: false })
  })

  it('保存后列表里的价格和库存会更新（假页面自己的行为）', () => {
    const { page, reader } = open(search)
    page.mock.openEdit(3)
    const inputs = Array.from(page.document.querySelectorAll('input')).filter((el) => el.value === '129.00' || el.value === '106')
    inputs[0]!.value = '59.9'
    inputs[1]!.value = '20'
    userClick(page, page.buttons('保存')[0]!)
    expect(reader.readForm('priceForm').open).toBe(false)
    expect(reader.snapshot().cart[2]).toMatchObject({ price: 59.9, stock: 20 })
  })

  it.each([
    ['保存没反应', 'fault=savenoop', true, 129],
    ['保存后价格没变', 'fault=savestale', false, 129]
  ])('开关：%s', (_n, fault, stillOpen, price) => {
    const { page, reader } = open(join(fault))
    page.mock.openEdit(3)
    const input = Array.from(page.document.querySelectorAll('input')).find((el) => el.value === '129.00')!
    input.value = '59.9'
    userClick(page, page.buttons('保存')[0]!)
    expect(page.mock.state.saves).toBe(1)
    expect(reader.readForm('priceForm').open).toBe(stillOpen)
    expect(reader.snapshot().cart[2]!.price).toBe(price)
  })

  it('运营自己点“改价”、点窗口里的“保存”“取消”：都算手动改价', () => {
    const { page, reader } = open(search)
    const edit = page.buttons('改价')[4]!
    expect(reader.classify(edit.firstElementChild ?? edit)).toEqual({ kind: 'flashStart', text: '改价', cartIndex: 5 })
    page.mock.openEdit(5)
    expect(reader.classify(page.buttons('保存')[0]!)).toEqual({ kind: 'flashStart', text: '保存' })
    expect(reader.classify(page.buttons('取消')[0]!)).toEqual({ kind: 'flashStart', text: '取消' })
  })

  it('有一行没有“改价”按钮：missing 里写 cart.editPrice，那一行找不到改价入口', () => {
    const { page, reader } = open(search)
    page.buttons('改价')[1]!.remove()
    expect(reader.snapshot().missing).toEqual(['cart.editPrice'])
    expect(reader.locate({ type: 'cartButton', cartIndex: 2, button: 'editPrice' })).toEqual({ found: false })
    expect(reader.locate({ type: 'cartButton', cartIndex: 3, button: 'editPrice' }).found).toBe(true)
  })
})

describe.each([
  ['原版', ''],
  ['改版', 'variant=v2']
])('“弹出讲解卡”（假页面 %s）', (_name, search) => {
  it('讲解中的那一行多出这个按钮：找得到、点了记一笔、讲解状态不变；没有缺失项', () => {
    const { page, reader } = open(search)
    expect(reader.snapshot().missing).toEqual([])
    expect(reader.locate({ type: 'cartButton', cartIndex: 3, button: 'explainPop' })).toEqual({ found: false })
    userClick(page, page.buttons('讲解')[2]!)
    expect(reader.locate({ type: 'cartButton', cartIndex: 3, button: 'explainPop' })).toMatchObject({ found: true, text: '弹出讲解卡' })
    expect(reader.classify(page.buttons('弹出讲解卡')[0]!)).toEqual({ kind: 'explainPop', cartIndex: 3, text: '弹出讲解卡' })
    userClick(page, page.buttons('弹出讲解卡')[0]!)
    expect(page.mock.state.pops).toEqual([3])
    expect(reader.snapshot()).toMatchObject({ currentExplainCartIndex: 3, missing: [] })
  })
})

describe('读页面：边界情况', () => {
  it('规则里没写改价：找不到改价入口，窗口读出来是没开', () => {
    const { reader } = open('', { ...MOCK_RULES, rules: { ...MOCK_RULES.rules, cart: { ...(MOCK_RULES.rules['cart'] as ListRule), buttons: undefined }, priceForm: undefined } })
    expect(reader.locate({ type: 'cartButton', cartIndex: 3, button: 'editPrice' })).toEqual({ found: false })
    expect(reader.readForm('priceForm').open).toBe(false)
    expect(reader.snapshot().cart).toHaveLength(12)
  })

  it('表单规则写错会报出来', () => {
    const { reader } = open('', null)
    const result = reader.setRules({ ...MOCK_RULES, rules: { priceForm: { kind: 'form', within: { heading: { equals: ['改价'] } }, fields: { price: {} }, buttons: { save: { text: {} } } } } })
    expect(result.errors).toEqual([expect.stringContaining('priceForm.fields.price'), expect.stringContaining('priceForm.buttons.save.text')])
  })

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

  it('按钮卡在滚动区域边上（只有上半截点得到）：先滚到中间再给位置', () => {
    const { page, reader } = open()
    const button = page.buttons('讲解')[2]!
    const real = page.geometry.topElementAt.bind(page.geometry)
    let scrolled = 0
    const realScroll = page.geometry.scrollIntoView.bind(page.geometry)
    page.geometry.scrollIntoView = (el) => {
      scrolled++
      realScroll(el)
    }
    // 没滚动之前，按钮下半截被滚动区域裁掉了
    page.geometry.topElementAt = (x, y) => {
      const r = page.geometry.rect(button)
      if (scrolled === 0 && y > r.y + r.height / 2) return page.document.body
      return real(x, y)
    }
    const found = reader.locate({ type: 'explainButton', cartIndex: 3 })
    expect(scrolled).toBe(1)
    expect(found).toMatchObject({ found: true, visible: true })
    expect(found.rect).toEqual(page.geometry.rect(button))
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

/** 真实中控台的规则，对着“贴近真实结构（没开播）”的假页面测。网址换成假页面的，其余原样 */
const REAL_ON_MOCK: PageRules = { ...BAIYING_RULES, urlPatterns: MOCK_RULES.urlPatterns }

describe('真实中控台的规则（没开播时的结构）', () => {
  it('规则本身没有写错；认真实中控台的网址', () => {
    expect(parseRuleSet(BAIYING_RULES).errors).toEqual([])
    expect(matchUrl('https://buyin.jinritemai.com/dashboard/live/control?x=1', BAIYING_RULES.urlPatterns.liveConsole)).toBe(true)
    expect(matchUrl('https://buyin.jinritemai.com/dashboard/live/list', BAIYING_RULES.urlPatterns.liveConsole)).toBe(false)
  })

  it('读出 11 行商品：序号、标题、到手价、库存；没开播，没有缺失', () => {
    const { reader } = open('variant=real', REAL_ON_MOCK)
    const snap = reader.snapshot()
    expect(snap).toMatchObject({ page: 'liveConsole', loggedIn: true, live: false, grants: [], missing: [] })
    expect(snap.onlineCount).toBeUndefined()
    expect(snap.currentExplainCartIndex).toBeUndefined()
    expect(snap.cart.map((c) => c.cartIndex)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11])
    expect(snap.cart[0]).toEqual({ cartIndex: 1, title: '透气百搭小白鞋 女款 2026 春季新款', price: 99, stock: 120, explaining: false })
    // 第 10 行：售出 27、库存 57，到手价 29.9（成交金额那个 ¥ 不能被当成价格）
    expect(snap.cart[9]).toEqual({ cartIndex: 10, title: '运动休闲短袜 十双装', price: 29.9, stock: 57, explaining: false })
  })

  it('没开播时行里没有讲解按钮：找不到讲解按钮和改价入口，评论读出来是空的', () => {
    const { reader } = open('variant=real', REAL_ON_MOCK)
    expect(reader.locate({ type: 'explainButton', cartIndex: 3 })).toEqual({ found: false })
    expect(reader.locate({ type: 'cartButton', cartIndex: 3, button: 'editPrice' })).toEqual({ found: false })
    expect(reader.readForm('priceForm').open).toBe(false)
    expect(reader.readComments()).toEqual([])
  })

  it('运营点行里的“下架”“预热”：不会被当成讲解、改价或发放', () => {
    const { page, reader } = open('variant=real', REAL_ON_MOCK)
    for (const label of ['下架', '预热', '营销活动', '添加商品']) expect(reader.classify(page.buttons(label)[0]!)).toBeNull()
  })

  it('运营改了序号框里的数字：读到的序号跟着变；填的不是数字，那一行不读，missing 里写 cart.index', () => {
    const { page, reader } = open('variant=real', REAL_ON_MOCK)
    const boxes = Array.from(page.document.querySelectorAll('[role="button"] input[type="text"]')) as HTMLInputElement[]
    boxes[1]!.value = '15'
    expect(reader.snapshot().cart[1]).toMatchObject({ cartIndex: 15, title: '法式碎花连衣裙 收腰显瘦' })
    boxes[1]!.value = ''
    const snap = reader.snapshot()
    expect(snap.cart).toHaveLength(10)
    expect(snap.missing).toEqual(['cart.index'])
  })

  it('一行都读不到（不知道空列表长什么样）：报找不到购物车，不悄悄当成空', () => {
    const { page, reader } = open('variant=real', REAL_ON_MOCK)
    page.document.querySelectorAll('.rl-list [role="button"]').forEach((el) => el.remove())
    expect(reader.snapshot()).toMatchObject({ cart: [], missing: ['cart'] })
  })

  it('行标记“ID”被平台改掉：报找不到购物车', () => {
    const { page, reader } = open('variant=real', REAL_ON_MOCK)
    page.document.querySelectorAll('.rl-list [role="button"] span').forEach((el) => {
      if (el.textContent === 'ID') el.textContent = '编号'
    })
    expect(reader.snapshot()).toMatchObject({ cart: [], missing: ['cart'] })
  })

  it('（规则引擎的能力，不是真实页面的验证）行里出现一个“讲解”按钮时：找得到它，也认得出讲解中', () => {
    const { page, reader } = open('variant=real', REAL_ON_MOCK)
    const row = page.document.querySelectorAll('.rl-list [role="button"]')[2]!
    const button = page.document.createElement('button')
    button.textContent = '讲解'
    row.querySelector('.rl-ops')!.appendChild(button)
    expect(reader.locate({ type: 'explainButton', cartIndex: 3 })).toMatchObject({ found: true, text: '讲解' })
    expect(reader.locate({ type: 'explainButton', cartIndex: 4 })).toEqual({ found: false })
    expect(reader.classify(button)).toMatchObject({ kind: 'explain', cartIndex: 3 })
    button.textContent = '取消讲解'
    const snap = reader.snapshot()
    expect(snap.cart).toHaveLength(11)
    expect(snap.currentExplainCartIndex).toBe(3)
    // 同一行里有两个讲解按钮：不知道该点哪个，当作没有
    row.querySelector('.rl-ops')!.appendChild(button.cloneNode(true))
    expect(reader.locate({ type: 'explainButton', cartIndex: 3 })).toEqual({ found: false })
  })

  it('行标记的规则写错会报出来', () => {
    const base = BAIYING_RULES.rules['cart'] as ListRule
    expect(parseRuleSet({ ...BAIYING_RULES, rules: { cart: { ...base, row: {} } } }).errors).toEqual([expect.stringContaining('cart.row')])
    expect(parseRuleSet({ ...BAIYING_RULES, rules: { cart: { ...base, repeat: true } } }).errors).toEqual([expect.stringContaining('row 和 repeat')])
    // 只写选择器也可以
    const { reader } = open('variant=real', { ...REAL_ON_MOCK, rules: { cart: { ...base, row: { selector: '.rl-list [role="button"]' } } } })
    expect(reader.snapshot().cart).toHaveLength(11)
  })
})

describe('真实中控台的规则（开播中的结构）', () => {
  const LIVE = 'variant=real&live=1'

  it('读出正在直播、11 行商品，价格和库存照样读得对；没有讲解中的商品', () => {
    const { reader } = open(LIVE, REAL_ON_MOCK)
    const snap = reader.snapshot()
    expect(snap).toMatchObject({ page: 'liveConsole', loggedIn: true, live: true, grants: [], missing: [] })
    expect(snap.cart.map((c) => c.cartIndex)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11])
    expect(snap.cart[9]).toEqual({ cartIndex: 10, title: '运动休闲短袜 十双装', price: 29.9, stock: 57, sold: 27, gmvYuan: 807.3, explaining: false })
    expect(snap.currentExplainCartIndex).toBeUndefined()
    // 还空着的：在线人数、已开播时长
    expect(snap.onlineCount).toBeUndefined()
    expect(snap.liveElapsedSec).toBeUndefined()
  })

  it('没开播的结构读出来是没开播；开播页面上“直播中”三个字没了，也读成没开播', () => {
    expect(open('variant=real', REAL_ON_MOCK).reader.snapshot().live).toBe(false)
    page?.close()
    const { page: p, reader } = open(LIVE, REAL_ON_MOCK)
    p.document.querySelectorAll('.rl-title span').forEach((el) => {
      if (el.textContent === '直播中' && el.children.length === 0) el.textContent = '已结束'
    })
    expect(reader.snapshot().live).toBe(false)
  })

  it('按钮还没变成“取消讲解”，但行里已经有“讲解中”标记：也读成讲解中', () => {
    const { page, reader } = open(LIVE, REAL_ON_MOCK)
    const row = page.document.querySelectorAll('.rl-list [role="button"]')[5]!
    const tag = page.document.createElement('div')
    tag.textContent = '讲解中'
    row.querySelector('label')!.after(tag)
    expect(reader.snapshot().currentExplainCartIndex).toBe(6)
  })

  it('找得到每一行的“讲解”按钮；讲解中的那一行按钮是“取消讲解”，读成讲解中', () => {
    const { page, reader } = open(LIVE, REAL_ON_MOCK)
    expect(reader.locate({ type: 'explainButton', cartIndex: 3 })).toMatchObject({ found: true, text: '讲解' })
    userClick(page, page.buttons('讲解')[2]!)
    const snap = reader.snapshot()
    expect(snap.currentExplainCartIndex).toBe(3)
    expect(snap.cart.filter((c) => c.explaining).map((c) => c.cartIndex)).toEqual([3])
    expect(snap.cart).toHaveLength(11)
    expect(reader.locate({ type: 'explainButton', cartIndex: 3 })).toMatchObject({ found: true, text: '取消讲解' })
    expect(reader.locate({ type: 'explainButton', cartIndex: 4 })).toMatchObject({ found: true, text: '讲解' })
  })

  it('运营点“讲解”认得出来；点“弹出讲解卡”算续弹，不算讲解；点“更多数据”“下架”什么都不算', () => {
    const { page, reader } = open(LIVE, REAL_ON_MOCK)
    expect(reader.classify(page.buttons('讲解')[4]!)).toMatchObject({ kind: 'explain', cartIndex: 5, text: '讲解' })
    userClick(page, page.buttons('讲解')[4]!)
    expect(reader.classify(page.buttons('取消讲解')[0]!)).toMatchObject({ kind: 'explain', cartIndex: 5, text: '取消讲解' })
    expect(reader.classify(page.buttons('弹出讲解卡')[0]!)).toEqual({ kind: 'explainPop', cartIndex: 5, text: '弹出讲解卡' })
    for (const label of ['更多数据', '下架', '预热']) expect(reader.classify(page.buttons(label)[0]!)).toBeNull()
  })

  it('“弹出讲解卡”：只有正在讲解的那一行找得到，找到的就是那个按钮（不是“取消讲解”“下架”）', () => {
    const { page, reader } = open(LIVE, REAL_ON_MOCK)
    // 没有商品在讲解：哪一行都找不到
    expect(reader.locate({ type: 'cartButton', cartIndex: 5, button: 'explainPop' })).toEqual({ found: false })
    userClick(page, page.buttons('讲解')[4]!)
    const found = reader.locate({ type: 'cartButton', cartIndex: 5, button: 'explainPop' })
    expect(found).toMatchObject({ found: true, text: '弹出讲解卡', visible: true })
    // 位置就是“弹出讲解卡”那个按钮的位置，和同一行的“取消讲解”“下架”不是一个地方
    const rectOf = (label: string): unknown => page.geometry.rect(page.buttons(label)[label === '下架' ? 4 : 0]!)
    expect(found.rect).toEqual(rectOf('弹出讲解卡'))
    expect(found.rect).not.toEqual(rectOf('取消讲解'))
    expect(found.rect).not.toEqual(rectOf('下架'))
    // 别的行没有这个按钮
    expect(reader.locate({ type: 'cartButton', cartIndex: 4, button: 'explainPop' })).toEqual({ found: false })
    // 点一下：假页面记了一笔，讲解状态不变
    userClick(page, page.buttons('弹出讲解卡')[0]!)
    expect(page.mock.state.pops).toEqual([5])
    expect(reader.snapshot().currentExplainCartIndex).toBe(5)
    expect(reader.snapshot().missing).toEqual([])
  })

  it('读评论：昵称和内容分开，昵称前面的小标记不算进昵称', () => {
    const { page, reader } = open(LIVE, REAL_ON_MOCK)
    expect(reader.readComments()).toEqual([
      { user: '小鹿', text: '3 号链接多少钱' },
      { user: '阿泽', text: '主播身上这件是几号' },
      { user: '橙子汽水', text: '有福袋吗' },
      { user: '路过的风', text: '已拍，什么时候发货' },
      { user: '七七', text: '鞋子偏码吗' }
    ])
    page.mock.addComment('南瓜', '5 号：还有货吗')
    expect(reader.readComments().at(-1)).toEqual({ user: '南瓜', text: '5 号：还有货吗' })
  })

  it('区分明确的页面回复和普通提及，昵称不带身份标签', () => {
    const { page, reader } = open(LIVE, REAL_ON_MOCK)
    page.mock.addComment('测试', '@小鹿 还有吗')
    const rows = page.document.querySelectorAll('section > div > div > div[data-type]')
    rows[0]!.setAttribute('data-type', 'reply')
    rows[1]!.setAttribute('data-reply-to-id', 'message1')
    rows[2]!.firstElementChild!.lastElementChild!.textContent = '回复 @小鹿：可以'
    expect(reader.readComments().slice(0, 3).map((row) => row.type)).toEqual(['观众回复', '观众回复', '观众回复'])
    expect(reader.readComments()[0]?.user).toBe('小鹿')
    expect(reader.readComments().at(-1)?.type).toBeUndefined()
  })

  it('小标记排在昵称后面、或者没有小标记：昵称照样读得对', () => {
    const { page, reader } = open(LIVE, REAL_ON_MOCK)
    const rows = page.document.querySelectorAll('section > div > div > div[data-type]')
    const tag = rows[0]!.querySelector('span')!
    tag.parentElement!.appendChild(tag)
    rows[1]!.querySelector('span')!.remove()
    expect(reader.readComments().slice(0, 2)).toEqual([
      { user: '小鹿', text: '3 号链接多少钱' },
      { user: '阿泽', text: '主播身上这件是几号' }
    ])
  })

  it('没开播时没有评论区：评论读出来是空的', () => {
    expect(open('variant=real', REAL_ON_MOCK).reader.readComments()).toEqual([])
  })
})

const REPLY_HINT = '回复观众或直接发评，enter一键发送'
const HOST_HINT = '输入消息，主播可在主播看板上看到，可输入互动提示'
const REAL_RULES_ON_MOCK: PageRules = { ...BAIYING_RULES, urlPatterns: MOCK_RULES.urlPatterns }

/** 模拟运营在输入框里按了一下回车（jsdom 里只能用脚本触发） */
function pressEnter(p: MockPage, el: Element, init: KeyboardEventInit = {}): void {
  const Key = (p.window as unknown as { KeyboardEvent: typeof KeyboardEvent }).KeyboardEvent
  el.dispatchEvent(new Key('keydown', { key: 'Enter', bubbles: true, cancelable: true, ...init }))
}

describe.each([
  ['原版', '', MOCK_RULES],
  ['改版', 'variant=v2', MOCK_RULES],
  ['贴近真实（开播中）', 'variant=real&live=1', REAL_RULES_ON_MOCK]
])('评论回复框（假页面 %s）', (_name, search, rules) => {
  it('按提示语找到回复框：正好一个、是空的、能输入；“给主播发消息”的输入框是另一个', () => {
    const { page, reader } = open(search, rules)
    expect(reader.snapshot().missing).toEqual([])
    expect(reader.readInput('commentInput')).toEqual({ found: true, count: 1, value: '', focused: false, editable: true, placeholder: REPLY_HINT, tag: 'textarea' })
    expect(reader.readInput('hostMessageInput')).toMatchObject({ found: true, count: 1, placeholder: HOST_HINT })
    expect(reader.isInput(page.mock.replyBox()!, 'commentInput')).toBe(true)
    expect(reader.isInput(page.mock.hostBox()!, 'commentInput')).toBe(false)
    expect(reader.isInput(page.mock.hostBox()!, 'hostMessageInput')).toBe(true)
  })

  it('定位回复框：位置是回复框自己的位置（不是主播消息框），返回的文字是提示语', () => {
    const { page, reader } = open(search, rules)
    const found = reader.locate({ type: 'input', key: 'commentInput' })
    expect(found).toEqual({ found: true, rect: page.geometry.rect(page.mock.replyBox()!), text: REPLY_HINT, visible: true })
    expect(found.rect).not.toEqual(page.geometry.rect(page.mock.hostBox()!))
    expect(reader.locate({ type: 'input', key: 'hostMessageInput' })).toMatchObject({ found: true, text: HOST_HINT })
    expect(reader.locate({ type: 'input', key: 'nope' })).toEqual({ found: false })
  })

  it('读得到框里的字和输入焦点在哪', () => {
    const { page, reader } = open(search, rules)
    const box = page.mock.replyBox()!
    box.value = '亲 这个'
    expect(reader.readInput('commentInput')).toMatchObject({ value: '亲 这个', focused: false })
    box.focus()
    expect(reader.readInput('commentInput')).toMatchObject({ focused: true })
    expect(reader.readInput('commentInput').focusedPlaceholder).toBeUndefined()
    page.mock.hostBox()!.focus()
    expect(reader.readInput('commentInput')).toMatchObject({ focused: false, focusedPlaceholder: HOST_HINT })
    expect(reader.readInput('hostMessageInput')).toMatchObject({ focused: true })
  })

  it('假页面的行为：回复框里按回车 = 发一条评论，框清空，评论列表里多一条；主播消息框要点“发送”，不进评论列表', () => {
    const { page, reader } = open(search, rules)
    const before = reader.readComments().length
    const box = page.mock.replyBox()!
    // 空的时候按回车：什么都不发
    pressEnter(page, box)
    expect(page.mock.state.replies).toEqual([])
    box.value = '亲，有货的'
    // 按着 Shift 的回车、输入法选字时的回车：不发
    pressEnter(page, box, { shiftKey: true })
    pressEnter(page, box, { isComposing: true })
    expect(page.mock.state.replies).toEqual([])
    pressEnter(page, box)
    expect(page.mock.state.replies).toEqual(['亲，有货的'])
    expect(box.value).toBe('')
    const after = reader.readComments()
    expect(after).toHaveLength(before + 1)
    expect(after.at(-1)).toEqual({ user: '我的小店', text: '亲，有货的' })

    const host = page.mock.hostBox()!
    host.value = '提醒主播讲 3 号'
    pressEnter(page, host)
    expect(page.mock.state.hostMessages).toEqual([])
    userClick(page, page.buttons('发送')[0]!)
    expect(page.mock.state.hostMessages).toEqual(['提醒主播讲 3 号'])
    expect(host.value).toBe('')
    expect(reader.readComments()).toHaveLength(before + 1)
    expect(page.mock.state.replies).toEqual(['亲，有货的'])
  })

  it('被弹窗遮住：找得到，但不可见', () => {
    const { reader } = open(`${search}${search ? '&' : ''}fault=covered`, rules)
    expect(reader.locate({ type: 'input', key: 'commentInput' })).toMatchObject({ found: true, visible: false })
  })
})

describe('评论回复框：边界情况', () => {
  it('贴近真实的没开播版本：没有回复框（只有主播消息框），不算缺失', () => {
    const { reader } = open('variant=real', REAL_RULES_ON_MOCK)
    expect(reader.readInput('commentInput')).toEqual({ found: false, count: 0 })
    expect(reader.locate({ type: 'input', key: 'commentInput' })).toEqual({ found: false })
    expect(reader.readInput('hostMessageInput')).toMatchObject({ found: true })
    expect(reader.snapshot().missing).toEqual([])
  })

  it('规则写得太宽、两个输入框都符合：算没找到（宁可不填，不能填错）', () => {
    const rules: PageRules = { ...MOCK_RULES, rules: { ...MOCK_RULES.rules, commentInput: { kind: 'input', placeholder: { regex: '.' } } } }
    const { reader } = open('', rules)
    expect(reader.readInput('commentInput')).toEqual({ found: false, count: 2 })
    expect(reader.locate({ type: 'input', key: 'commentInput' })).toEqual({ found: false })
  })

  it('not：把提示语里带“主播”的排除掉，剩下正好一个', () => {
    const rules: PageRules = { ...MOCK_RULES, rules: { ...MOCK_RULES.rules, commentInput: { kind: 'input', placeholder: { regex: '.' }, not: { contains: ['主播'] } } } }
    const { reader } = open('', rules)
    expect(reader.readInput('commentInput')).toMatchObject({ found: true, count: 1, placeholder: REPLY_HINT })
  })

  it('规则只认主播消息框的提示语：读出来的提示语如实是主播消息框的（执行器靠它拒绝）', () => {
    const rules: PageRules = { ...MOCK_RULES, rules: { ...MOCK_RULES.rules, commentInput: { kind: 'input', placeholder: { contains: ['输入消息'] } } } }
    const { reader } = open('', rules)
    expect(reader.readInput('commentInput')).toMatchObject({ found: true, placeholder: HOST_HINT })
    expect(reader.locate({ type: 'input', key: 'commentInput' }).text).toBe(HOST_HINT)
  })

  it('标了必需的输入框规则找不到：进 missing', () => {
    const rules: PageRules = { ...REAL_RULES_ON_MOCK, rules: { ...REAL_RULES_ON_MOCK.rules, commentInput: { kind: 'input', required: true, placeholder: { contains: ['回复观众'] } } } }
    expect(open('variant=real', rules).reader.snapshot().missing).toContain('commentInput')
    expect(open('variant=real&live=1', rules).reader.snapshot().missing).toEqual([])
  })

  it('输入框规则写错：报出来，这条规则不生效', () => {
    const parsed = parseRuleSet({ ...MOCK_RULES, rules: { a: { kind: 'input' }, b: { kind: 'input', placeholder: { contains: ['x'] }, not: { regex: '(' } }, c: { kind: 'input', placeholder: { equals: ['x'] } } } } as PageRules)
    expect(parsed.errors).toEqual(['a.placeholder：缺少文字匹配条件', 'b.not.regex：正则写错了'])
    expect(Object.keys(parsed.ruleSet)).toEqual(['c'])
  })

  it('回复框里已经有字、限制字数的故障开关', () => {
    expect(open('fault=replyprefill').reader.readInput('commentInput')).toMatchObject({ found: true, value: '亲 这个' })
    expect(open('fault=replymax').page.mock.replyBox()!.getAttribute('maxlength')).toBe('5')
  })

  it('回车没反应、发了但列表里没有 的故障开关', () => {
    const a = open('fault=replynoop')
    a.page.mock.replyBox()!.value = '亲，有货的'
    pressEnter(a.page, a.page.mock.replyBox()!)
    expect(a.page.mock.state.replies).toEqual([])
    expect(a.page.mock.replyBox()!.value).toBe('亲，有货的')
    const b = open('fault=replylost')
    const before = b.reader.readComments().length
    b.page.mock.replyBox()!.value = '亲，有货的'
    pressEnter(b.page, b.page.mock.replyBox()!)
    expect(b.page.mock.state.replies).toEqual(['亲，有货的'])
    expect(b.page.mock.replyBox()!.value).toBe('')
    expect(b.reader.readComments()).toHaveLength(before)
  })

  it('焦点被抢走的故障开关：回复框一拿到焦点，焦点就到主播消息框上', () => {
    const { page, reader } = open('fault=replysteal')
    page.mock.replyBox()!.focus()
    expect(reader.readInput('commentInput')).toMatchObject({ focused: false, focusedPlaceholder: HOST_HINT })
  })
})

describe('RD-0104：左边展开的菜单盖住回复框、按钮', () => {
  const BOX = { x: 25, y: 486, width: 366, height: 72 }
  const PANEL = { x: 10, y: 42, width: 192, height: 650 }
  type Box = typeof BOX
  const inside = (r: Box, x: number, y: number): boolean => x >= r.x && x < r.x + r.width && y >= r.y && y < r.y + r.height

  /** 照着用户截图摆：1000×700 的屏幕，回复框在左边，cover 这个元素盖在 at 那一块上面 */
  function covered(html: string, at: Partial<Box> = {}, button?: Box) {
    page = loadMock('variant=real&live=1')
    const p = page
    const area = { ...PANEL, ...at }
    const holder = p.document.createElement('div')
    holder.innerHTML = html
    const cover = holder.firstElementChild!
    p.document.body.appendChild(cover)
    const box = p.mock.replyBox()!
    const explain = p.buttons('讲解')[2]!
    let scrolled = 0
    const geometry = {
      ...p.geometry,
      scrollIntoView: () => void scrolled++,
      rect: (el: Element) => (el === box ? BOX : cover.contains(el) ? area : button && el === explain ? button : p.geometry.rect(el)),
      topElementAt: (x: number, y: number) => {
        if (cover.isConnected && inside(area, x, y)) return cover.querySelector('li') ?? cover
        if (inside(BOX, x, y)) return box
        return button && inside(button, x, y) ? explain : p.document.body
      }
    }
    const reader = createPageReader({ document: p.document, href: () => p.window.location.href, geometry, now: () => 1000 })
    reader.setRules(REAL_RULES_ON_MOCK)
    return { reader, cover, locate: () => reader.locate({ type: 'input', key: 'commentInput' }, true), explain: () => reader.locate({ type: 'explainButton', cartIndex: 3 }, true), scrolled: () => scrolled }
  }
  const MENU = '<div><div>直播</div><ul><li>直播预告</li><li>直播计划</li><li>直播中控台</li><li>直播明细</li></ul></div>'

  it('菜单盖住左半截：给出右边露着的那一块，说明是菜单；菜单收起来就是整个框', () => {
    const t = covered(MENU)
    const found = t.locate()
    expect(found).toMatchObject({ found: true, visible: true, blockerKind: 'sideMenu', blocker: 'li 192×650，4 个字', text: REPLY_HINT })
    expect(found.hidden).toBeUndefined()
    expect(found.rect!.x).toBeGreaterThanOrEqual(202)
    expect(found.rect!.x + found.rect!.width).toBeLessThanOrEqual(391)
    expect(t.locate()).toEqual(found)
    t.cover.remove()
    expect(t.locate()).toEqual({ found: true, visible: true, rect: BOX, text: REPLY_HINT })
  })

  it('整个框都被菜单盖住：不可见，说清是左边的菜单；菜单项没有认识的字时按 role 认', () => {
    expect(covered(MENU, { width: 400 }).locate()).toMatchObject({ visible: false, hidden: 'covered', blockerKind: 'sideMenu', rect: BOX })
    page!.close()
    const roles = '<ul role="menu"><li role="menuitem">甲</li><li role="menuitem">乙</li><li role="menuitem">丙</li></ul>'
    expect(covered(roles, { width: 400 }).locate()).toMatchObject({ visible: false, hidden: 'covered', blockerKind: 'sideMenu' })
  })

  it.each([
    ['写了 role 的弹窗', '<div role="dialog"><p>平台公告</p></div>'],
    ['没写 role 的验证码', '<div><p>请完成安全验证，拖动滑块</p></div>'],
    ['装在 iframe 里的验证码', '<iframe></iframe>'],
    ['没写 role 的公告', '<div><h3>平台公告</h3><p>今晚维护</p></div>'],
    ['只有“我知道了”的提示', '<div><p>规则有更新</p><a>我知道了</a></div>'],
    ['没写 role 的登录框', '<div><p>登录已过期</p><a>去登录</a></div>'],
    ['弹窗里正好有菜单项的字', '<div role="dialog">直播预告 直播计划 直播中控台</div>']
  ])('%s盖住左半截：不找露着的地方，照样算被弹窗挡住', (_name, html) => {
    const found = covered(html).locate()
    expect(found).toMatchObject({ visible: false, hidden: 'covered', rect: BOX })
    expect(found.blockerKind).toBeUndefined()
  })

  it('“长时间未操作”保护弹窗盖住一部分：认得出来，不给能点的位置', () => {
    const found = covered('<div role="dialog"><h3>检测到您长时间未操作</h3><p>已自动唤起保护机制</p></div>').locate()
    expect(found).toMatchObject({ visible: false, hidden: 'covered', blockerKind: 'idleProtection' })
  })

  it('认不出是什么的浮层：没盖住正中间就点露着的那块，带上它的形状；盖住了正中间就算被挡住，露着再多也不点', () => {
    const found = covered('<div>提示</div>').locate()
    expect(found).toMatchObject({ visible: true, blocker: 'div 192×650，2 个字' })
    expect(found.blockerKind).toBeUndefined()
    page!.close()
    // 右边还露着 116 像素宽
    const middle = covered('<div>提示</div>', { width: 265 }).locate()
    expect(middle).toMatchObject({ visible: false, hidden: 'covered', rect: BOX, blocker: 'div 265×650，2 个字' })
    expect(middle.blockerKind).toBeUndefined()
    page!.close()
    // 换成左边的菜单，正中间盖住了也点露着的
    expect(covered(MENU, { width: 265 }).locate()).toMatchObject({ visible: true, blockerKind: 'sideMenu' })
  })

  it('浮层盖得只剩一条：算被挡住，不说成“不在屏幕内”', () => {
    // 正中间露着，露出来的只有一小条
    const thin = covered('<div>提示</div>', { x: 0, width: 1000, y: 486, height: 63 }).locate()
    expect(thin).toMatchObject({ visible: false, hidden: 'covered' })
  })

  it('“讲解”按钮不放宽：盖住一角就不可见，说清是菜单；别的东西盖住一角和以前一样', () => {
    const corner: Box = { x: 180, y: 100, width: 60, height: 30 }
    expect(covered(MENU, {}, corner).explain()).toMatchObject({ found: true, visible: false, hidden: 'covered', blockerKind: 'sideMenu', rect: corner })
    page!.close()
    const other = covered('<div>提示</div>', {}, corner).explain()
    expect(other).toMatchObject({ found: true, visible: false, hidden: 'offscreen' })
    expect(other.blockerKind).toBeUndefined()
  })

  it('铺满屏幕的抽屉、右边的下拉菜单：不当成左边的菜单', () => {
    const full = covered(MENU, { x: 0, y: 0, width: 1000, height: 700 }).locate()
    expect(full).toMatchObject({ visible: false, hidden: 'covered' })
    expect(full.blockerKind).toBeUndefined()
    page!.close()
    const right = covered(MENU, { x: 250 }).locate()
    expect(right.visible).toBe(true)
    expect(right.blockerKind).toBeUndefined()
    expect(right.rect!.x + right.rect!.width).toBeLessThanOrEqual(250)
  })
})

describe('假页面：左边的悬停菜单', () => {
  it('鼠标进来展开，离开后收起；menustuck 收不起来', async () => {
    const move = (p: MockPage, type: string): void => {
      const Mouse = (p.window as unknown as { MouseEvent: typeof MouseEvent }).MouseEvent
      p.document.querySelector('.sm_T4')!.dispatchEvent(new Mouse(type))
    }
    for (const stuck of [false, true]) {
      const p = open(`variant=real&live=1&menu=1${stuck ? '&fault=menustuck' : ''}`, REAL_RULES_ON_MOCK).page
      expect(p.mock.menuOpen()).toBe(false)
      move(p, 'mouseenter')
      expect(p.mock.menuOpen()).toBe(true)
      move(p, 'mouseleave')
      await new Promise((done) => setTimeout(done, 260))
      expect(p.mock.menuOpen()).toBe(stuck)
      expect(p.mock.state).toMatchObject({ menuLeaves: 1, menuClicks: 0 })
      p.close()
    }
  })
})

describe('RD-0058：隐藏工作页 trackScroll 与 restoreScroll 保护首次滚动位置', () => {
  it('多次滚入后 restoreScroll 只还原回首次滚动前的横纵向位置，未传 trackScroll 不记录', () => {
    const { page, reader } = open()
    const container = page.document.body
    let left = 45
    let top = 120
    let restoredCalls = 0
    page.geometry.captureScroll = () => [{ node: container, left, top }]
    page.geometry.restoreScroll = (saved) => {
      restoredCalls++
      left = saved[0]!.left
      top = saved[0]!.top
      return saved.length
    }
    const realRect = page.geometry.rect.bind(page.geometry)
    const realTop = page.geometry.topElementAt.bind(page.geometry)
    const btn3 = page.buttons('讲解')[2]!
    page.geometry.rect = (el) => (el === btn3 ? { x: 1305 - left, y: 200, width: 68, height: 32 } : realRect(el))
    page.geometry.topElementAt = (x, y) => {
      const r = page.geometry.rect(btn3)
      if (x >= r.x && x < r.x + r.width && y >= r.y && y < r.y + r.height) return btn3
      return realTop(x, y)
    }
    page.geometry.scrollIntoView = () => {
      left = 420
      top = 310
    }
    // 未开 trackScroll 时不记录，restoreScroll 无操作
    expect(reader.locate({ type: 'explainButton', cartIndex: 3 }, false)).toMatchObject({ found: true, visible: true })
    expect(reader.restoreScroll()).toBe(0)
    // 复位到初始状态，开启 trackScroll 滚入后再模拟二次变化，restoreScroll 必须回到 (45, 120)
    left = 45
    top = 120
    expect(reader.locate({ type: 'explainButton', cartIndex: 3 }, false, { trackScroll: true })).toMatchObject({ found: true, visible: true })
    expect(left).toBe(420)
    left = 600
    top = 500
    expect(reader.restoreScroll()).toBe(1)
    expect(restoredCalls).toBe(1)
    expect([left, top]).toEqual([45, 120])
    expect(reader.restoreScroll()).toBe(0)
  })
})

describe('RD-0066：百应“长时间未操作”保护弹窗只读识别与脱敏标识', () => {
  it('?fault=idleModal：snapshot 报 idleProtectionModal=true，locate 与 cartView 报 blockerKind=idleProtection 且 blocker 保持脱敏形状不含原文', () => {
    const { page, reader } = open('variant=real&live=1&count=30&listHeight=420&fault=idleModal', REAL_RULES_ON_MOCK)
    const snap = reader.snapshot()
    expect(snap.page).toBe('liveConsole')
    expect(snap.loggedIn).toBe(true)
    expect(snap.idleProtectionModal).toBe(true)

    const located = reader.locate({ type: 'explainButton', cartIndex: 2 })
    expect(located).toMatchObject({ found: true, visible: false, hidden: 'covered', blockerKind: 'idleProtection' })
    expect(located.blocker).toMatch(/^div\[role=dialog\]\.auxo-modal-wrap \d+×\d+，\d+ 个字$/)
    expect(located.blocker).not.toMatch(/长时间未操作|保护机制|恢复|账号安全/)
    expect(located.diag).not.toMatch(/长时间未操作|保护机制|恢复|账号安全/)

    const view = reader.cartView(true)
    expect(view.wheelPoint).toBeUndefined()
    expect(view.diag).toMatchObject({ blockerKind: 'idleProtection' })
    expect(view.diag?.blocker).toMatch(/^div\[role=dialog\]\.auxo-modal-wrap \d+×\d+，\d+ 个字，不是商品列表里的东西$/)
    expect(view.diag?.blocker).not.toMatch(/长时间未操作|保护机制|恢复|账号安全/)

    // 人工点击弹窗里的“恢复”按钮后弹窗消失：snapshot 自动清除 idleProtectionModal，locate / cartView 恢复正常
    const recoverBtn = page.buttons('恢复')[0]
    expect(recoverBtn).toBeDefined()
    userClick(page, recoverBtn!)
    expect(page.mock.state.idleModal).toBe(false)
    expect(reader.snapshot().idleProtectionModal).toBeUndefined()
    expect(reader.locate({ type: 'explainButton', cartIndex: 2 })).toMatchObject({ found: true, visible: true })
    expect(reader.cartView(true).wheelPoint).toBeDefined()
  })

  it('setIdleModal(true/false) 切换及隐藏态（display:none / hidden / 0×0）不会误判', () => {
    const { page, reader } = open('variant=real&live=1', REAL_RULES_ON_MOCK)
    expect(reader.snapshot().idleProtectionModal).toBeUndefined()

    page.mock.setIdleModal(true)
    expect(reader.snapshot().idleProtectionModal).toBe(true)
    const modal = page.document.querySelector('.auxo-modal-wrap') as HTMLElement
    expect(isIdleProtectionOverlay(modal, page.geometry)).toBe(true)
    expect(detectIdleProtectionModal(page.document, page.geometry)).toBe(true)

    // display: none 时不可见 -> 不应识别为激活弹窗
    modal.style.display = 'none'
    expect(isIdleProtectionOverlay(modal, page.geometry)).toBe(false)
    expect(reader.snapshot().idleProtectionModal).toBeUndefined()

    // 恢复可见但尺寸为 0×0 -> 不应识别
    modal.style.display = ''
    const zeroRectGeom = { ...page.geometry, rect: () => ({ x: 0, y: 0, width: 0, height: 0 }) }
    expect(isIdleProtectionOverlay(modal, zeroRectGeom)).toBe(false)
    expect(detectIdleProtectionModal(page.document, zeroRectGeom)).toBe(false)

    // hidden 属性 -> 不应识别
    modal.setAttribute('hidden', '')
    expect(reader.snapshot().idleProtectionModal).toBeUndefined()
    modal.removeAttribute('hidden')
    expect(reader.snapshot().idleProtectionModal).toBe(true)

    page.mock.setIdleModal(false)
    expect(reader.snapshot().idleProtectionModal).toBeUndefined()
  })

  it('普通弹窗（?fault=covered、改价弹窗、仅含“恢复”的弹窗）绝不误判为 idleProtection；登录页不报 idleProtectionModal', () => {
    const covered = open('variant=real&live=1&fault=covered', REAL_RULES_ON_MOCK)
    expect(covered.reader.snapshot().idleProtectionModal).toBeUndefined()
    const loc = covered.reader.locate({ type: 'explainButton', cartIndex: 2 })
    expect(loc).toMatchObject({ found: true, visible: false, hidden: 'covered' })
    expect(loc.blockerKind).toBeUndefined()
    expect(covered.reader.cartView(true).diag?.blockerKind).toBeUndefined()
    covered.page.close()

    // 仅含“恢复”不含“检测到您长时间未操作”的普通 dialog 不误判
    const normal = open('variant=real&live=1', REAL_RULES_ON_MOCK)
    const fakeDlg = normal.page.document.createElement('div')
    fakeDlg.setAttribute('role', 'dialog')
    fakeDlg.className = 'auxo-modal'
    fakeDlg.textContent = '系统提示：是否恢复默认设置？恢复'
    normal.page.document.body.appendChild(fakeDlg)
    expect(isIdleProtectionOverlay(fakeDlg, normal.page.geometry)).toBe(false)
    expect(normal.reader.snapshot().idleProtectionModal).toBeUndefined()
    normal.page.close()

    // 登录页即使带 fault=idleModal 也不报 idleProtectionModal
    const login = open('fault=login,idleModal')
    expect(login.reader.snapshot()).toMatchObject({ page: 'login', loggedIn: false })
    expect(login.reader.snapshot().idleProtectionModal).toBeUndefined()
  })

  it('RD-0072：idleProtectionResume 仅定位闲置保护弹窗内唯一可见“恢复”按钮，拒绝验证码/多按钮/普通弹窗', () => {
    const { page, reader } = open('variant=real&live=1&fault=idleModal', REAL_RULES_ON_MOCK)
    const loc = reader.locate({ type: 'idleProtectionResume' }, true)
    expect(loc).toMatchObject({ found: true, visible: true, text: '恢复' })
    expect(loc.rect).toBeDefined()
    expect(loc.disabled).toBeUndefined()

    // 按钮内部嵌套 span 时仍按 1 个按钮识别
    const btn = page.document.querySelector('.auxo-modal-wrap button') as HTMLButtonElement
    btn.innerHTML = '<span>恢复</span>'
    expect(findIdleProtectionResumeButton(page.document, page.geometry)).toBe(btn)
    expect(reader.locate({ type: 'idleProtectionResume' }, true)).toMatchObject({ found: true, visible: true, text: '恢复' })

    // 禁用态如实标记 disabled=true
    btn.disabled = true
    expect(reader.locate({ type: 'idleProtectionResume' }, true)).toMatchObject({ found: true, visible: true, disabled: true, text: '恢复' })
    btn.disabled = false

    // 多个“恢复”按钮存在歧义 -> 拒找
    const extraBtn = page.document.createElement('button')
    extraBtn.textContent = '恢复'
    page.document.querySelector('.auxo-modal')!.appendChild(extraBtn)
    expect(reader.locate({ type: 'idleProtectionResume' }, true)).toEqual({ found: false })
    extraBtn.remove()

    // 出现验证码/滑块/重新登录关键词 -> 绝不定位
    const hint = page.document.createElement('p')
    hint.textContent = '请拖动滑块完成图形验证后恢复'
    page.document.querySelector('.auxo-modal')!.appendChild(hint)
    expect(reader.locate({ type: 'idleProtectionResume' }, true)).toEqual({ found: false })
    hint.remove()
    expect(reader.locate({ type: 'idleProtectionResume' }, true)).toMatchObject({ found: true, visible: true, text: '恢复' })

    // 普通遮罩或不含“检测到您长时间未操作”的弹窗 -> 绝不定位
    page.mock.setIdleModal(false)
    expect(reader.locate({ type: 'idleProtectionResume' }, true)).toEqual({ found: false })
    const fakeDlg = page.document.createElement('div')
    fakeDlg.setAttribute('role', 'dialog')
    fakeDlg.className = 'auxo-modal'
    fakeDlg.innerHTML = '<p>是否恢复默认配置？</p><button type="button">恢复</button>'
    page.document.body.appendChild(fakeDlg)
    expect(reader.locate({ type: 'idleProtectionResume' }, true)).toEqual({ found: false })
  })
})
