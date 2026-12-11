import { afterEach, describe, expect, it } from 'vitest'
import { maskText, probePage } from './probe'
import { loadMock, type MockPage } from './testkit'

let page: MockPage | undefined
afterEach(() => {
  page?.close()
  page = undefined
})

function probe(search = ''): { page: MockPage; inventory: ReturnType<typeof probePage> } {
  page = loadMock(search)
  return { page, inventory: probePage(page.document, page.window.location, page.geometry) }
}

describe('页面探查', () => {
  it.each([['原版', ''], ['改版', 'variant=v2']])('%s：列出按钮（文字、数量、层级、角色）和标题', (_n, search) => {
    const { inventory } = probe(search)
    const byText = new Map(inventory.buttons.map((b) => [b.text, b]))
    expect(byText.get('讲解')).toMatchObject({ count: 12, disabledCount: 0 })
    expect(byText.get('发放')).toMatchObject({ count: 5, disabledCount: 1 })
    expect(byText.get('已发放')).toMatchObject({ count: 1, disabledCount: 1 })
    expect(byText.get('讲解')!.nearestHeading).toBe('直播商品')
    expect(byText.get('讲解')!.path).toMatch(/(button|div\[role=button\])/)
    expect(byText.get('讲解')!.rowSamples).toHaveLength(2)
    expect(inventory.headings).toEqual(expect.arrayContaining(['直播商品', '福袋', '优惠券', '实时评论']))
    // 行的结构里能看到界面文字（库存、讲解），商品名只剩形状
    const row = JSON.stringify(byText.get('讲解')!.rowSamples[0]).replace(/ /g, '')
    expect(row).toContain('库存')
    expect(row).toContain('讲解')
    expect(row).toContain('汉汉')
  })

  it('不导出商品名、用户名、评论、数字、网址参数、输入框的值', () => {
    page = loadMock('variant=v2')
    page.mock.addComment('王小明', '我的手机号 13800001111 加我')
    const inventory = probePage(page.document, page.window.location, page.geometry)
    const text = JSON.stringify({ ...inventory, at: '' })
    for (const secret of ['小白鞋', '连衣裙', '小鹿', '王小明', '13800001111', '手机号', '10001', '1,234', 'static=1', 'variant']) expect(text).not.toContain(secret)
    expect(inventory.url).not.toContain('?')
    expect(inventory.inputs.length).toBe(12)
    expect(inventory.inputs[0]).toEqual({ type: 'input', label: '序号', path: expect.any(String) })
    expect(JSON.stringify(inventory.inputs)).not.toContain('value')
  })

  it('探查不改页面', () => {
    page = loadMock()
    const before = page.document.documentElement.outerHTML
    probePage(page.document, page.window.location, page.geometry)
    expect(page.document.documentElement.outerHTML).toBe(before)
    expect(page.mock.state.clicks).toBe(0)
  })

  it('脱敏：只留形状', () => {
    expect(maskText('小白鞋 A12 ¥99.00')).toBe('汉汉汉 a99 ¥99.99')
    expect(maskText('字'.repeat(30))).toBe(`${'汉'.repeat(24)}…（共 30 字）`)
  })
})
