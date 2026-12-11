import { describe, expect, it } from 'vitest'
import { DEFAULT_VOICE } from '@shared/types'
import { parseCnNumber } from './cnNumber'
import { normalizeText, parseVoiceCommand } from './parse'

const T = DEFAULT_VOICE
/** createVoice 默认的触发门槛 */
const THRESHOLD = 0.6

describe('parseCnNumber', () => {
  const cases: Array<[string, number | null]> = [
    ['1', 1],
    ['12', 12],
    ['03', 3],
    ['３', 3],
    ['99', 99],
    ['0', null],
    ['100', null],
    ['一', 1],
    ['两', 2],
    ['十', 10],
    ['十二', 12],
    ['二十', 20],
    ['二十三', 23],
    ['九十九', 99],
    ['零', null],
    ['三三', null],
    ['两十', null],
    ['一百', null],
    ['十十', null]
  ]
  it.each(cases)('%s → %s', (raw, expected) => {
    expect(parseCnNumber(raw)).toBe(expected)
  })
})

describe('normalizeText', () => {
  it('去标点、空格，全角转半角', () => {
    expect(normalizeText('讲解 ３ 号，链接！').text).toBe('讲解3号链接')
  })
  it('改常见错字并标记', () => {
    expect(normalizeText('讲解3号连接')).toEqual({ text: '讲解3号链接', corrected: true })
    expect(normalizeText('讲解3好链接').text).toBe('讲解3号链接')
    expect(normalizeText('讲解三号链节').text).toBe('讲解三号链接')
  })
})

/** 正例：[说的话, 期望的号码, 期望的动作词] */
const POSITIVE: Array<[string, number, string]> = [
  ['讲解3号链接', 3, '讲解'],
  ['讲解 3 号链接', 3, '讲解'],
  ['讲解三号链接', 3, '讲解'],
  ['弹一下三号链接', 3, '弹一下'],
  ['带大家看一下12号链接', 12, '带大家看一下'],
  ['带大家看一下十二号链接', 12, '带大家看一下'],
  ['切一下5号链接', 5, '切一下'],
  ['上3号链接', 3, '上'],
  ['置顶7号链接', 7, '置顶'],
  ['一起看二十号链接', 20, '一起看'],
  ['来看9号链接', 9, '来看'],
  ['讲解两号链接', 2, '讲解'],
  ['讲解九十九号链接', 99, '讲解'],
  ['讲解二十三号链接', 23, '讲解'],
  ['讲解3号链', 3, '讲解'],
  ['讲解3号', 3, '讲解'],
  ['讲解3号的链接', 3, '讲解'],
  ['讲解3号宝贝', 3, '讲解'],
  ['讲解3号连接', 3, '讲解'],
  ['讲解3号链节', 3, '讲解'],
  ['讲解3好链接', 3, '讲解'],
  ['讲解三号连', 3, '讲解'],
  ['好，我们讲解一下3号链接', 3, '讲解'],
  ['来来来，弹一下咱们三号链接', 3, '弹一下'],
  ['宝宝们，带大家看一下我们的12号链接啊', 12, '带大家看一下'],
  ['上一下3号链接', 3, '上'],
  ['给大家上3号链接', 3, '上'],
  ['3号链接上一下', 3, '上'],
  ['3号链接给大家讲解一下', 3, '讲解'],
  ['讲解3号吧', 3, '讲解'],
  ['讲解３号链接', 3, '讲解'],
  ['讲解 03 号链接', 3, '讲解'],
  ['切一下十号链接', 10, '切一下'],
  ['讲解3号链接，然后5号链接', 3, '讲解'],
  ['讲解3号，不对，5号链接', 5, '讲解'],
  ['讲完了，来看5号链接', 5, '来看'],
  ['讲解3号链接 讲解5号链接', 5, '讲解'],
  ['马上给大家弹一下8号链接', 8, '弹一下'],
  ['姐妹们置顶一下6号链接', 6, '置顶'],
  ['讲解十一号链接', 11, '讲解']
]

/** 反例：这些都不能触发 */
const NEGATIVE: string[] = [
  '三号楼',
  '我家住三号楼',
  '有三个颜色',
  '九十九元',
  '只要九十九元',
  '第三个问题',
  '回答一下第三个问题',
  '12月3号发货',
  '讲解一下12月3号的活动',
  '3号发货',
  '3号链接',
  '三号链接的宝贝很好看',
  '上次3号链接卖完了',
  '晚上3号链接补货',
  '3号链接上架了',
  '不要讲解3号链接',
  '先别上3号链接',
  '讲解完3号链接了',
  '讲解一下这个面料',
  '上一个',
  '讲解一百号链接',
  '讲解0号链接',
  '讲解三三号链接',
  '地铁5号线',
  '',
  '，，，',
  '这款有两个颜色',
  '一号二号三号都卖完了'
]

describe('parseVoiceCommand 正例', () => {
  it.each(POSITIVE)('“%s” → %i 号', (text, cartIndex, verb) => {
    const cmd = parseVoiceCommand(text, T)
    expect(cmd).not.toBeNull()
    expect(cmd!.type).toBe('explain')
    expect(cmd!.cartIndex).toBe(cartIndex)
    expect(cmd!.verb).toBe(verb)
    expect(cmd!.text).toBe(text)
    expect(cmd!.confidence).toBeGreaterThanOrEqual(THRESHOLD)
    expect(cmd!.confidence).toBeLessThanOrEqual(1)
  })
})

describe('parseVoiceCommand 反例', () => {
  it.each(NEGATIVE)('“%s” 不触发', (text) => {
    const cmd = parseVoiceCommand(text, T)
    // 要么认不出，要么把握分低于默认门槛
    if (cmd) expect(cmd.confidence).toBeLessThan(THRESHOLD)
    else expect(cmd).toBeNull()
  })
})

describe('把握分', () => {
  const conf = (t: string): number => parseVoiceCommand(t, T)?.confidence ?? 0
  it('完整说法比省略说法高', () => {
    expect(conf('讲解3号链接')).toBeGreaterThan(conf('讲解3号'))
  })
  it('紧挨着比隔着字高', () => {
    expect(conf('讲解3号链接')).toBeGreaterThan(conf('讲解一下咱们的3号链接'))
  })
  it('改过错字的略低', () => {
    expect(conf('讲解3号连接')).toBeLessThan(conf('讲解3号链接'))
  })
  it('改口的略低', () => {
    expect(conf('讲解3号不对5号链接')).toBeLessThan(conf('讲解5号链接'))
  })
  it('标准说法满分', () => {
    expect(conf('讲解3号链接')).toBe(1)
  })
})

describe('停止口令', () => {
  it('“停一下”是停止', () => {
    const cmd = parseVoiceCommand('停一下', T)
    expect(cmd).toMatchObject({ type: 'stop', verb: '停一下' })
    expect(cmd!.confidence).toBeGreaterThanOrEqual(0.9)
  })
  it('短句里带停止词也算', () => {
    expect(parseVoiceCommand('先停一下！', T)?.type).toBe('stop')
  })
  it('停止优先于讲解', () => {
    expect(parseVoiceCommand('停一下 别讲解3号了', T)?.type).toBe('stop')
  })
  it('长句聊天里顺口说的“停一下”把握分低于门槛', () => {
    const cmd = parseVoiceCommand('我们稍微停一下给大家讲讲这个面料的成分哈', T)
    expect(cmd?.type).toBe('stop')
    expect(cmd!.confidence).toBeLessThan(THRESHOLD)
  })
  it('“不用停一下”不算', () => {
    expect(parseVoiceCommand('不用停一下', T)).toBeNull()
  })
  it('自定义模板', () => {
    const custom = { explainVerbs: ['看看'], stopWords: ['暂停'] }
    expect(parseVoiceCommand('暂停', custom)?.type).toBe('stop')
    expect(parseVoiceCommand('看看4号链接', custom)).toMatchObject({ type: 'explain', cartIndex: 4, verb: '看看' })
    expect(parseVoiceCommand('讲解4号链接', custom)).toBeNull()
  })
})
