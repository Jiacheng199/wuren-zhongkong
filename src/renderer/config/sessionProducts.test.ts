// @vitest-environment jsdom
/** “商品”页的本场商品（自动）和手动商品表；“评论回复”页没有依据的提醒 */
import { act, createElement as h, type ReactNode } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ProductInfoStatus, SessionProductRow, SessionProductsView } from '@shared/productCatalog'
import type { CartReadStatus, Product, SessionConfig } from '@shared/types'
import { defaultConfig } from '../../main/config/sanitize'
import { CommentsPanel } from './CommentsPanel'
import { ProductsPanel } from './ProductsPanel'
import { SESSION_POLL_MS } from './useSessionProducts'

const TITLES = ['小白鞋', '乐福鞋', '短靴', '凉鞋']
const VIEW = {
  rows: [
    { cartIndex: 1, title: '小白鞋', info: 'linked', facts: [{ label: '鞋面材料', value: '牛反绒' }], productId: '3800000000000000001', styleNos: ['T01-黑', 'T01-棕'] },
    { cartIndex: 2, title: '乐福鞋', info: 'linked', productId: '3800000000000000002', styleNos: [] },
    { cartIndex: 3, title: '短靴', info: 'notFound', productId: '3800000000000000003', styleNos: 'notFound' },
    { cartIndex: 4, title: '凉鞋', info: 'ambiguous' },
    // 只写在手动表里，页面上没有
    { cartIndex: 9, title: '手动表里的老商品', info: 'linked' }
  ] as SessionProductRow[],
  linked: 3,
  withId: 4,
  catalog: { count: 12, updatedAt: new Date(2026, 11, 28, 9, 5).getTime(), source: '飞书' }
}
const READ: CartReadStatus = { known: 4, totalConfirmed: true, total: 4, missing: 0, complete: true, state: 'idle', manual: false }
const PRODUCT: Product = { id: 'p1', cartIndex: 1, title: '手动小白鞋', aliases: ['小白'], knowledge: { material: '真皮' } }

const getSessionProducts = vi.fn(async (): Promise<Omit<SessionProductsView, 'withId'>> => VIEW)
const getCartRead = vi.fn(async (): Promise<CartReadStatus | null> => READ)
const pageState = (titles: string[], liveStartedAt?: number) => ({ cart: titles.map((title, i) => ({ cartIndex: i + 1, title, explaining: false })), liveStartedAt })
const getState = vi.fn(async () => pageState(TITLES, 1))
let top: string | null
/** 已经保存的手动商品表，讲解和查产品信息都按它来 */
let saved: Product[]
let onConfig: ((c: SessionConfig) => void) | undefined

let host: HTMLDivElement
let root: Root
beforeEach(() => {
  vi.useFakeTimers()
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  top = 'config'
  saved = []
  vi.stubGlobal('wzk', {
    getSessionProducts, getCartRead, getState,
    getPanels: async () => ({ open: ['config'], top }),
    getConfig: async () => config({ products: saved }),
    onConfig: (f: typeof onConfig) => { onConfig = f; return () => undefined }
  })
  host = document.createElement('div')
  document.body.appendChild(host)
  root = createRoot(host)
})
afterEach(() => {
  act(() => root.unmount())
  host.remove()
  vi.useRealTimers()
  vi.unstubAllGlobals()
  vi.resetAllMocks()
})

const onChange = vi.fn<(products: Product[]) => void>()
const config = (patch: Partial<SessionConfig> = {}): SessionConfig => ({ ...defaultConfig(), ...patch })
/** 和 App 一样：切走的页加 hidden，还挂着 */
const render = (page: ReactNode, hidden = false) => act(async () => root.render(h('div', { hidden }, page)))
const products = (c = config()) => h(ProductsPanel, { config: c, onChange, onImport: vi.fn(), importing: false, onKnowledgeImport: vi.fn() })
const tick = (n = 1) => act(() => vi.advanceTimersByTimeAsync(SESSION_POLL_MS * n))
const button = (text: string) => [...host.querySelectorAll('button')].find((b) => b.textContent?.includes(text))
const click = (el: HTMLElement | undefined) => act(async () => el!.click())
const rows = () => [...host.querySelectorAll('.session-products tbody tr')].map((r) => [...r.querySelectorAll('td')].map((d) => d.textContent))

describe('本场商品（自动）', () => {
  it('第一块就是它：只算页面上读到的，每一行写明货号、商品 ID、挂没挂上，点开看资料', async () => {
    await render(products())
    expect(host.querySelector('h2')!.textContent).toBe('本场商品（自动）')
    expect(host.querySelector('.session-count')!.textContent).toBe('读到 4 个，挂上 2 个')
    expect(host.textContent).toContain('产品信息更新于 12/28 09:05，共 12 款（飞书）')
    expect(host.textContent).not.toContain('还没读全')
    expect(rows()).toEqual([
      ['1', '小白鞋货号 T01-黑、T01-棕ID 3800000000000000001', '已挂上，看资料'],
      ['2', '乐福鞋货号 没读到ID 3800000000000000002', '已挂上，资料是空的'],
      ['3', '短靴货号 表里没有ID 3800000000000000003', '信息表里没有'],
      ['4', '凉鞋商品 ID 没读到', '对上不止一个，没挂']
    ])
    await click(button('看资料'))
    expect(rows()[1]).toEqual(['鞋面材料牛反绒'])
    await tick()
    expect(rows()[1]).toEqual(['鞋面材料牛反绒'])
    await click(button('收起'))
    expect(rows()).toHaveLength(4)
  })

  it('打开取一次，之后每 5 秒取一次；切到别的页、主窗口切走就停，切回来马上取', async () => {
    await render(products())
    expect(getSessionProducts).toHaveBeenCalledTimes(1)
    await tick(2)
    expect(getSessionProducts).toHaveBeenCalledTimes(3)
    await render(products(), true)
    await tick(3)
    expect(getSessionProducts).toHaveBeenCalledTimes(3)
    await render(products())
    expect(getSessionProducts).toHaveBeenCalledTimes(4)
    top = null
    await tick(3)
    expect(getSessionProducts).toHaveBeenCalledTimes(4)
    top = 'config'
    await tick()
    expect(getSessionProducts).toHaveBeenCalledTimes(5)
  })

  it('没读全、信息表是空的、还没读到、取失败、旧版主程序，都说得清楚', async () => {
    getCartRead.mockResolvedValue({ ...READ, complete: false, missing: 3 })
    getSessionProducts.mockResolvedValueOnce({ rows: [{ cartIndex: 1, title: '小白鞋', info: 'empty' }], linked: 0, catalog: { count: 0, error: '缓存读不出来' } })
    await render(products())
    expect(host.textContent).toContain('还缺 3 个。到直播控制的操作台点“读全部商品”')
    expect(host.textContent).toContain('产品信息表还是空的　⚠ 缓存读不出来')
    expect(rows()).toEqual([['1', '小白鞋商品 ID 没读到', '信息表还是空的']])

    getCartRead.mockResolvedValue(null)
    getState.mockResolvedValueOnce(pageState([]))
    await tick()
    expect(host.textContent).toContain('还没读到商品。打开百应中控台')
    expect(host.querySelector('.session-count')).toBeNull()

    await tick()
    getSessionProducts.mockRejectedValueOnce(new Error('x'))
    await tick()
    expect(host.textContent).toContain('暂时读不到本场商品')
    expect(rows()).toHaveLength(4)
    await tick()
    expect(host.textContent).not.toContain('暂时读不到本场商品')

    vi.stubGlobal('wzk', { ...window.wzk, getSessionProducts: undefined })
    await render(null)
    await render(products())
    expect(host.textContent).toContain('升级软件后才有')
  })

  it('没读全、没读到时照主进程说的原因写；没开播点“读全部商品”没用，不叫人去点', async () => {
    const partial = { ...READ, complete: false, missing: 3 }
    getCartRead.mockResolvedValue({ ...partial, reason: { code: 'notAllowed', message: '原直播页当前在前台显示。请点顶部“后台运行”' } })
    await render(products())
    expect(host.textContent).toContain('还没读全，还缺 3 个。原直播页当前在前台显示。请点顶部“后台运行”。')
    expect(host.textContent).not.toContain('读全部商品')

    getState.mockResolvedValue(pageState(TITLES))
    await tick()
    expect(host.textContent).toContain('还缺 3 个。没开播时只读得到百应画出来的几个，开播后软件会接着读。')

    getState.mockResolvedValue(pageState([], 1))
    getCartRead.mockResolvedValue({ ...partial, known: 0, reason: { code: 'notAllowed', message: '请恢复全部商品和默认排序，随后自动补读' } })
    await tick()
    expect(host.textContent).toContain('还没读到商品。请恢复全部商品和默认排序，随后自动补读。')
    expect(host.textContent).not.toContain('打开百应中控台')
  })

  it('“页面标题”是页面上的原文，不是手动表里填的；因为标题不一样没挂上的写真原因', async () => {
    getState.mockResolvedValue(pageState(['【直播专享】小白鞋女款', '乐福鞋']))
    saved = [{ ...PRODUCT, title: '小白鞋女款' }, { ...PRODUCT, id: 'p2', cartIndex: 2, title: '乐福鞋' }]
    getSessionProducts.mockResolvedValue({ rows: saved.map((p) => ({ cartIndex: p.cartIndex, title: p.title, info: 'ambiguous' as ProductInfoStatus })), linked: 0, catalog: { count: 5 } })
    await render(products(config({ products: saved })))
    expect(rows()).toEqual([
      ['1', '【直播专享】小白鞋女款商品 ID 没读到', '标题和手动表的不一样，没挂'],
      ['2', '乐福鞋商品 ID 没读到', '对上不止一个，没挂']
    ])
  })
})

describe('手动商品表', () => {
  const fold = () => host.querySelector('.manual-products .ui-fold-head')!

  it('空的时候收着，有内容时展开，并说明讲解只认表里的序号', async () => {
    await render(products())
    expect(fold().getAttribute('aria-expanded')).toBe('false')
    expect(fold().textContent).toContain('手动商品表（一般不用填）空着，讲解按页面上的商品来')
    await render(null)
    saved = [PRODUCT, { ...PRODUCT, id: 'p2' }]
    await render(products(config({ products: saved })))
    expect(fold().getAttribute('aria-expanded')).toBe('true')
    expect(fold().textContent).toContain('填了 2 个，讲解只认表里的序号　有 1 处要改')
    expect(host.querySelector('.session-products')!.textContent).toContain('手动商品表里存着 2 个商品，讲解现在只认那张表')
    expect(host.querySelector('.manual-products')!.textContent).toContain('填了这张表，讲解只认表里的序号')
  })

  it('打开过这一页以后表里才有内容（从“评论回复”页导入）：也要展开，不然看不到标红的格子', async () => {
    await render(products())
    await render(products(), true)
    await render(products(config({ products: [PRODUCT, { ...PRODUCT, id: 'p2' }] })))
    expect(fold().getAttribute('aria-expanded')).toBe('true')
  })

  it('讲解按已保存的表来：没保存的改动写明还没生效，保存后才改口', async () => {
    const auto = () => host.querySelector('.session-products')!.textContent
    saved = [PRODUCT]
    await render(products(config({ products: saved })))
    await render(products())
    expect(fold().textContent).toContain('清空了，还没保存；保存前讲解还是只认原来那 1 个')
    expect(auto()).toContain('手动商品表清空了，还没保存。点右上角“保存”以后，讲解才改用页面上的商品。')
    await act(async () => onConfig!(config()))
    expect(fold().textContent).toContain('空着，讲解按页面上的商品来')
    expect(auto()).not.toContain('手动商品表')

    await render(products(config({ products: [PRODUCT] })))
    expect(fold().textContent).toContain('填了 1 个，改动还没保存，保存后讲解只认表里的序号')
    expect(auto()).not.toContain('讲解现在只认')
  })

  it('清空要确认，写清别名、商品知识和用到它们的脚本；点取消不动', async () => {
    const ask = vi.fn<(m: string) => boolean>(() => false)
    vi.stubGlobal('confirm', ask)
    const timeline: SessionConfig['timeline'] = [{ id: 'r1', name: '到点讲小白鞋', enabled: true, trigger: { type: 'atMinute', minute: 1 }, action: { kind: 'explain', productId: 'p1' } }]
    await render(products(config({ products: [PRODUCT], timeline })))
    await click(button('清空手动表，改用页面上的商品'))
    expect(ask.mock.calls[0]![0]).toMatch(/别名.*商品知识（1 个商品有）会一起清掉[^]*「到点讲小白鞋」[^]*保存/)
    // 页面上读不到商品编号时，产品信息和货号素材都可能靠这张表对商品
    expect(ask.mock.calls[0]![0]).toMatch(/“按商品找素材”要靠表里的商品 ID、SKU 和标题[^]*挂不上[^]*播不出素材/)
    expect(host.querySelector('.manual-products')!.textContent).toContain('“按商品找素材”')
    expect(onChange).not.toHaveBeenCalled()
    ask.mockReturnValue(true)
    await click(button('清空手动表，改用页面上的商品'))
    expect(onChange).toHaveBeenCalledWith([])
  })
})

describe('评论回复：模型没有依据的提醒', () => {
  const WARN = '模型没有依据，不会有回复'
  const reply = { ...defaultConfig().commentReply!, enabled: true, source: 'model' as const }
  const onComments = vi.fn<(comments: NonNullable<SessionConfig['comments']>) => void>()
  const comments = (patch: Partial<SessionConfig> = {}, savedSource: 'admin' | 'local' = 'admin') =>
    h(CommentsPanel, { config: config({ commentReply: reply, ...patch }), savedSource, onComments, onReply: vi.fn(), onLimits: vi.fn(), onGo: vi.fn() })
  beforeEach(() => {
    Object.assign(window.wzk, { getModelApi: async () => null })
  })

  const cached = { source: 'admin' as const, count: 2, products: 1, hasText: true, updatedAt: 123, paired: true, online: true }

  it('共享库状态跟随本场商品刷新，切来源先保留本机内容，保存后才换库', async () => {
    const local = { answers: [{ id: 'a', answer: '原答案', keywords: ['尺码'] }], knowledge: { text: '本机规则' } }
    getSessionProducts.mockResolvedValue({ ...VIEW, replyBook: cached })
    await render(comments({ comments: local }))
    expect(host.textContent).toContain('共享知识库已生效')
    expect(host.textContent).toContain('2 条问答')
    expect(host.textContent).toContain('1 款商品')
    expect(host.textContent).toContain('本机标准答案库')
    expect(host.querySelector<HTMLTextAreaElement>('[aria-label="知识库"]')!.value).toBe('本机规则')
    const [admin, pc] = host.querySelectorAll<HTMLInputElement>('[name="knowledgeSource"]')
    expect(admin!.checked).toBe(true)
    await click(pc)
    const next = onComments.mock.calls[0]![0]
    expect(next).toEqual({ ...local, knowledgeSource: 'local' })
    await render(comments({ comments: next }))
    expect(host.textContent).toContain('保存后改用本机知识库')
    expect(host.textContent).toContain('共享知识库已生效')
    await render(comments({ comments: next }, 'local'))
    expect(host.textContent).toContain('正在使用本机知识库')
    expect(host.textContent).not.toContain('共享知识库已生效')
    expect(getSessionProducts).toHaveBeenCalledTimes(1)
    await click(admin)
    expect(onComments).toHaveBeenLastCalledWith({ ...local, knowledgeSource: 'admin' })
    await render(comments({ comments: local }))
    getSessionProducts.mockResolvedValue({ ...VIEW, replyBook: { ...cached, online: false } })
    await tick()
    expect(host.textContent).toContain('使用离线缓存')
    getSessionProducts.mockResolvedValue({ ...VIEW, replyBook: { ...cached, error: '保存失败' } })
    await tick()
    expect(host.textContent).toContain('同步失败')
    expect(host.textContent).toContain('保存失败')
    expect(getSessionProducts).toHaveBeenCalledTimes(3)
  })

  it('共享库有问答时不误报无资料。清空后本机旧回答和商品知识不能充当依据，未同步才回到本机', async () => {
    const empty = { rows: [], linked: 0, catalog: { count: 0 } }
    const patch = { commentReply: { ...reply, source: 'answers' as const } }
    const local = { answers: [{ id: 'a', answer: '旧答案', keywords: ['鞋面'] }], knowledge: { text: '旧规则' } }
    getSessionProducts.mockResolvedValue({ ...empty, replyBook: cached })
    await render(comments(patch))
    expect(host.textContent).not.toContain('没有能用的回答')
    const pending = { ...patch, comments: { knowledgeSource: 'local' as const, answers: [] } }
    await render(comments(pending))
    expect(host.textContent).not.toContain('没有能用的回答')
    await render(comments(pending, 'local'))
    expect(host.textContent).toContain('本机标准答案库里还没有能用的回答')
    await render(comments())
    expect(host.textContent).not.toContain(WARN)
    const noAnswers = { ...cached, count: 0, hasText: false }
    getSessionProducts.mockResolvedValue({ ...empty, replyBook: noAnswers })
    await tick()
    await render(comments({ comments: local, products: [PRODUCT] }))
    expect(host.textContent).toContain(WARN)
    await render(comments({ ...patch, comments: local }))
    expect(host.textContent).toContain('没有能用的回答')
    getSessionProducts.mockResolvedValue({ ...empty, replyBook: { ...noAnswers, updatedAt: undefined } })
    await tick()
    expect(host.textContent).toContain('待同步')
    expect(host.textContent).toContain('正在使用本机知识库')
    expect(host.textContent).not.toContain('没有能用的回答')
  })

  it('都没有才提醒；还没读到页面时看信息表里有没有', async () => {
    await render(comments())
    expect(host.textContent).not.toContain(WARN)

    getSessionProducts.mockResolvedValue({ rows: [{ cartIndex: 1, title: '小白鞋', info: 'notFound' }], linked: 0, catalog: { count: 12 } })
    await tick()
    expect(host.textContent).toContain(WARN)

    getSessionProducts.mockResolvedValue({ rows: [], linked: 0, catalog: { count: 12 } })
    await tick()
    expect(host.textContent).not.toContain(WARN)

    getSessionProducts.mockResolvedValue({ rows: [], linked: 0, catalog: { count: 0 } })
    await tick()
    expect(host.textContent).toContain(WARN)

    await render(comments({ comments: { answers: [], knowledge: { text: '48 小时发货' } } }))
    expect(host.textContent).not.toContain(WARN)

    // 手动商品表里的商品知识、价格也是依据；只有标题不算
    const { knowledge: _, ...bare } = PRODUCT
    for (const [p, warn] of [[PRODUCT, false], [{ ...bare, price: 199 }, false], [bare, true]] as const) {
      await render(comments({ products: [p] }))
      await tick()
      expect(host.textContent!.includes(WARN)).toBe(warn)
    }
  })
})
