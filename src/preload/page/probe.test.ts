import { afterEach, describe, expect, it } from 'vitest'
import { isUiVocabulary, maskText, probePage } from './probe'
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

  it('商品行完整导出：输入框有类型和值的形状，重复的行单独列出来', () => {
    const { inventory } = probe('variant=real')
    expect(inventory.format).toBe(2)
    const rows = inventory.repeats.find((r) => r.child === 'div[role=button]')
    expect(rows).toMatchObject({ count: 11 })
    const text = JSON.stringify(rows!.samples[0])
    expect(text).not.toContain('…（还有')
    for (const ui of ['到手价', '下架', '营销活动', '"type":"text"', '"valueShape":"9"', '"type":"radio"']) expect(text).toContain(ui)
    expect(text).not.toContain('小白鞋')
  })

  it('密码框不导出值的形状；title 属性只留形状', () => {
    page = loadMock()
    const box = page.document.createElement('div')
    box.innerHTML = '<button>确定</button><input type="password" value="abc123"><input type="text" value="张三 138" title="小白鞋经典款">'
    page.document.body.appendChild(box)
    const inventory = probePage(page.document, page.window.location, page.geometry)
    const text = JSON.stringify(inventory.buttons.find((b) => b.text === '确定')!.rowSamples[0])
    expect(text).toContain('"type":"password"')
    expect(text).toContain('"valueShape":"汉汉 999"')
    expect(text).toContain('"hint":"汉汉汉汉汉汉"')
    for (const secret of ['abc123', 'aaa999', '张三', '138', '小白鞋']) expect(text).not.toContain(secret)
  })

  it('不导出商品名、用户名、评论、数字、网址参数、输入框的值', () => {
    page = loadMock('variant=v2')
    page.mock.addComment('王小明', '我的手机号 13800001111 加我')
    const inventory = probePage(page.document, page.window.location, page.geometry)
    const text = JSON.stringify({ ...inventory, at: '' })
    for (const secret of ['小白鞋', '连衣裙', '小鹿', '王小明', '13800001111', '手机号', '10001', '1,234', 'static=1', 'variant']) expect(text).not.toContain(secret)
    expect(inventory.url).not.toContain('?')
    expect(inventory.inputs.length).toBe(14)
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

  it('界面词表：完全由界面常用词拼成的短文字原样保留，带了别的字就只留形状', () => {
    for (const ui of ['在线人数', '已开播 01:02:03', '直播中', '福袋', '优惠券', '发放', '实时在线人数 1,234', '成交金额(元)']) expect(isUiVocabulary(ui)).toBe(true)
    for (const content of ['有福袋吗', '小鹿', '3 号链接多少钱', '透气百搭小白鞋', '主播讲解一下 5 号', '12345', '张三的直播间']) expect(isUiVocabulary(content)).toBe(false)
    page = loadMock('variant=real&live=1')
    const box = page.document.createElement('div')
    box.innerHTML = '<div><p>在线人数</p><p>1,234</p><p>已开播 00:12:34</p><p>李四旗舰店</p><button>测试按钮</button></div>'
    page.document.body.appendChild(box)
    page.mock.addComment('王小明', '有福袋吗')
    const inventory = probePage(page.document, page.window.location, page.geometry)
    const text = JSON.stringify([inventory.repeats, inventory.buttons.find((b) => b.text === '测试按钮')])
    expect(text).toContain('在线人数')
    expect(text).toContain('已开播 99:99:99')
    for (const secret of ['李四', '王小明', '有福袋吗', '1,234']) expect(text).not.toContain(secret)
    // data 属性的值只有形状
    expect(text).toContain('"dataShapes":{"data-type":"aaaa"}')
    // 真实页面上有的标签
    for (const ui of ['直播中', '平均在线人数', '讲解', '到手价', '售出/库存', '潜在新客']) expect(text).toContain(ui)
  })

  it('同一个观众连发几条评论：昵称和重复的评论内容不会因为出现次数多就被原样导出', () => {
    page = loadMock('variant=real&live=1')
    for (let n = 0; n < 4; n++) page.mock.addComment('ying', '好看')
    const text = JSON.stringify(probePage(page.document, page.window.location, page.geometry))
    expect(text).not.toContain('ying')
    expect(text).not.toContain('好看')
    expect(text).toContain('aaaa')
  })

  it('脱敏：只留形状', () => {
    expect(maskText('小白鞋 A12 ¥99.00')).toBe('汉汉汉 a99 ¥99.99')
    expect(maskText('字'.repeat(30))).toBe(`${'汉'.repeat(24)}…（共 30 字）`)
  })
})
