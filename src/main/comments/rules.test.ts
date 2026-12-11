import { describe, expect, it } from 'vitest'
import { findStandardAnswer, matchAnswerByKeyword, notConfiguredSuggester } from './answers'
import { classifyComment, compileFlags, DEFAULT_COMMENT_RULES, extractCartIndex, mergeRules, normalizeText } from './rules'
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
