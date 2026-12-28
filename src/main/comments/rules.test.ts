import { describe, expect, it } from 'vitest'
import { findStandardAnswer, matchAnswerByKeyword, notConfiguredSuggester } from './answers'
import { classifyComment, compileFlags, DEFAULT_COMMENT_RULES, extractCartIndex, extractCartIndexes, mergeRules, normalizeText } from './rules'
import type { StandardAnswer } from './types'

describe('归类', () => {
  it.each([
    ['小白鞋偏码吗？', 'size'],
    ['160 100斤穿多大', 'size'],
    ['我穿ＸＬ可以吗', 'size'],
    ['什么时候发货', 'shipping'],
    ['发什么快递', 'shipping'],
    ['包邮吗', 'shipping'],
    ['3 号链接多少钱', 'price'],
    ['到手价是多少', 'price'],
    ['还有优惠券吗', 'discount'],
    ['有福袋吗', 'discount'],
    ['可以便宜点吗', 'discount'],
    ['支持七天无理由吗', 'afterSale'],
    ['有运费险吗', 'afterSale'],
    ['坏了怎么退', 'afterSale'],
    ['好看', 'other'],
    ['已拍', 'other'],
    ['主播讲一下 5 号', 'other']
  ])('%s → %s', (text, category) => {
    expect(classifyComment(text)).toBe(category)
  })

  it('关键词规则可以配置', () => {
    const rules = mergeRules({ categories: [{ category: 'price', keywords: ['几米'] }] })
    expect(classifyComment('这个几米', rules)).toBe('price')
    expect(classifyComment('多少钱', rules)).toBe('other')
    // 没写的部分用默认值
    expect(rules.flags).toBe(DEFAULT_COMMENT_RULES.flags)
  })
})

describe('链接号', () => {
  it('认阿拉伯数字、全角数字和一到十', () => {
    expect(extractCartIndex('3 号链接多少钱')).toBe(3)
    expect(extractCartIndex('１２号有吗')).toBe(12)
    expect(extractCartIndex('五号什么价')).toBe(5)
    expect(extractCartIndex('多少钱')).toBeUndefined()
    expect(extractCartIndex('0号')).toBeUndefined()
  })

  it('normalizeText 统一大小写、全角、空白', () => {
    expect(normalizeText(' Ａ b　C ')).toBe('abc')
  })

  // 本场有 1–50 号
  const known = new Set(Array.from({ length: 50 }, (_, i) => i + 1))

  it.each<[string, number[]]>([
    ['3 号 链 接 多少钱', [3]],
    ['３号链接', [3]],
    ['二十号链接加绒吗', [20]],
    ['十二号多高', [12]],
    ['二十一号的鞋底是什么', [21]],
    ['两号链接', [2]],
    ['①号链接', [1]],
    ['1️⃣2️⃣号', [12]],
    ['三十八号链接有没有', [38]],
    ['38号的链接多高', [38]],
    ['链接 5 有加绒的吗', [5]],
    ['链接：5', [5]],
    ['链接5包邮吗', [5]],
    ['链接五多少钱', [5]],
    ['5链接多高', [5]],
    ['第3个链接什么皮', [3]],
    ['第三个链接', [3]],
    ['第5号', [5]],
    ['八号内里是皮的吗', [8]],
    ['主播讲一下 5 号', [5]]
  ])('认得出：%s', (text, indexes) => {
    expect(extractCartIndexes(text, known)).toEqual({ indexes, unsure: false })
    expect(extractCartIndex(text)).toBe(indexes[0])
  })

  it.each<[string, number[]]>([
    ['5 号和 8 号哪个高', [5, 8]],
    ['8号和5号链接哪个高', [8, 5]],
    ['5和8号哪个高', [5, 8]],
    ['5号和8哪个高', [5, 8]],
    ['1、2、3号哪个舒服', [1, 2, 3]],
    ['一号二号有区别吗', [1, 2]],
    ['3号还是5号是真皮', [3, 5]],
    ['5号5号5号', [5]]
  ])('一句话几个号，按说的顺序：%s', (text, indexes) => {
    expect(extractCartIndexes(text, known)).toEqual({ indexes, unsure: false })
  })

  it.each<[string, number[]]>([
    ['我平时穿 42 号', []],
    ['我平时穿42号穿多大', []],
    ['平时四十二号', []],
    ['42.5号有吗', []],
    ['我穿260号', []],
    ['38号的脚穿多大', []],
    ['我是42号拍多大', []],
    ['39号半有吗', []],
    ['40号脚能穿3号吗', [3]],
    ['3 号链接 42 码', [3]],
    ['5号链接42号有吗', [5]],
    ['3号链接的42号有吗', [3]],
    ['这个链接42号有吗', []],
    ['我42，5号拍多大', [5]],
    ['我要3号42的', [3]]
  ])('鞋码不当成链接号：%s', (text, indexes) => {
    expect(extractCartIndexes(text, known)).toEqual({ indexes, unsure: false })
    expect(extractCartIndex(text)).toBe(indexes[0])
  })

  it('只说“42 号”：本场有 42 号就分不清，一个都不认；本场没有就是鞋码；带“链接”的一定是链接号', () => {
    const few = new Set([1, 2, 3])
    for (const text of ['42号有吗', '三十八号有没有', '38号穿多大', '女款36号有吗']) {
      expect(extractCartIndexes(text, known)).toEqual({ indexes: [], unsure: true })
      expect(extractCartIndexes(text, few)).toEqual({ indexes: [], unsure: false })
    }
    expect(extractCartIndexes('40号链接有吗', few)).toEqual({ indexes: [40], unsure: false })
    // 不知道本场有哪些号（标准答案、高频问题分组）时和以前一样，算 42 号
    expect(extractCartIndex('42号有吗')).toBe(42)
  })

  it.each<[string, number[]]>([
    ['身高178 3号链接穿多大', [3]],
    ['体重65 5号多大', [5]],
    ['42 3号有吗', [3]],
    ['1 2号哪个好', [2]]
  ])('空格隔开的两个数字不连成一个号：%s', (text, indexes) => {
    expect(extractCartIndexes(text, known)).toEqual({ indexes, unsure: false })
  })

  it.each(['12 月 3 号能到吗', '十二月三号发货吗', '几号发货', '几十号人在看', '这个链接一样吗', '链接一直打不开', '链接3双多少钱', '链接2个颜色吗', '中号有吗', '尾号1234'])('日期、数量、别的词不算号：%s', (text) => {
    expect(extractCartIndexes(text, known)).toEqual({ indexes: [], unsure: false })
    expect(extractCartIndex(text)).toBeUndefined()
  })

  it.each(['三三号', '一二号哪个好', '1783号', '0号', '1.2号哪个好', '第三双什么材质', '第五款多高'])('读不准的不猜：%s', (text) => {
    expect(extractCartIndexes(text, known)).toEqual({ indexes: [], unsure: true })
    expect(extractCartIndex(text)).toBeUndefined()
  })

  it('号码后面跟着的数量、日期不算第二个号；本场没有的号不拉进来', () => {
    for (const text of ['3号，2双多少钱', '3号，5天能到吗', '3号,一会儿讲吗', '3号和99哪个好']) expect(extractCartIndexes(text, known)).toEqual({ indexes: [3], unsure: false })
    expect(extractCartIndexes('99号有吗', known)).toEqual({ indexes: [99], unsure: false })
  })
})

describe('敏感词和恶意评论', () => {
  const flag = compileFlags(DEFAULT_COMMENT_RULES.flags)

  it('命中敏感词、辱骂、引流就给出原因', () => {
    expect(flag('你们是骗子吧')).toEqual(['敏感词：骗子'])
    expect(flag('主播 SB')).toEqual(['辱骂'])
    expect(flag('加微信便宜')).toEqual(['引流'])
    expect(flag('打13812345678')).toEqual(['引流'])
  })

  it('正常评论不标红，USB 不算辱骂', () => {
    expect(flag('什么时候发货')).toEqual([])
    expect(flag('有usb接口吗')).toEqual([])
  })

  it('敏感词表可以配置，写错的正则不影响其他规则', () => {
    const custom = compileFlags([{ label: '竞品', words: ['某某家'], patterns: ['(坏的'] }])
    expect(custom('某某家更便宜')).toEqual(['竞品：某某家'])
    expect(custom('正常')).toEqual([])
  })
})

describe('标准答案', () => {
  const answers: StandardAnswer[] = [
    { id: 'size', category: 'size', answer: '按平时码数拍' },
    { id: 'size-160', category: 'size', keywords: ['身高'], answer: '160 以下拍 S' },
    { id: 'p3', category: 'price', cartIndex: 3, answer: '3 号今天 99' },
    { id: 'off', category: 'shipping', answer: '下架了', enabled: false },
    { id: 'empty', category: 'shipping', answer: '  ' },
    { id: 'bag', keywords: ['福袋怎么'], answer: '点左上角福袋，关注就能参与' }
  ]

  it('按类别命中', () => {
    expect(findStandardAnswer({ category: 'size', texts: ['偏码吗'] }, answers)?.id).toBe('size')
  })

  it('关键词命中优先于只按类别', () => {
    expect(findStandardAnswer({ category: 'size', texts: ['身高160穿什么码'] }, answers)?.id).toBe('size-160')
  })

  it('写了链接号的只用于那个号', () => {
    expect(findStandardAnswer({ category: 'price', cartIndex: 3, texts: ['3号多少钱'] }, answers)?.id).toBe('p3')
    expect(findStandardAnswer({ category: 'price', cartIndex: 5, texts: ['5号多少钱'] }, answers)).toBeUndefined()
  })

  it('说鞋码的不当成问某个号：通用的尺码答案照样能用，不会拿别的号的答案顶上', () => {
    const withNo42: StandardAnswer[] = [...answers, { id: 'p42', category: 'size', cartIndex: 42, answer: '42 号链接偏大' }]
    const find = (text: string) => findStandardAnswer({ category: classifyComment(text), cartIndex: extractCartIndex(text), texts: [text] }, withNo42)?.id
    expect(find('我平时穿42号穿多大')).toBe('size')
    expect(find('42号链接穿多大')).toBe('p42')
    // 以前“二十三号”会认成 3 号，拿 3 号的价格去答
    expect(find('二十三号多少钱')).toBeUndefined()
    expect(find('三号多少钱')).toBe('p3')
  })

  it('停用的、答案为空的不算', () => {
    expect(findStandardAnswer({ category: 'shipping', texts: ['发货'] }, answers)).toBeUndefined()
  })

  it('只写关键词的条目也能命中', () => {
    expect(findStandardAnswer({ category: 'discount', texts: ['福袋怎么参与'] }, answers)?.id).toBe('bag')
    expect(matchAnswerByKeyword('福袋怎么抢', answers)?.id).toBe('bag')
    expect(matchAnswerByKeyword('好看', answers)).toBeUndefined()
  })

  it('默认大模型是没有配置的空实现', async () => {
    expect(notConfiguredSuggester.configured).toBe(false)
    await expect(notConfiguredSuggester.suggest({ category: 'size', categoryLabel: '尺码', questions: ['偏码吗'] })).resolves.toBeNull()
  })
})
