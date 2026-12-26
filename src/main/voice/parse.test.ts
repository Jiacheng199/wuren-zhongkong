import { describe, expect, it } from 'vitest'
import { DEFAULT_VOICE } from '@shared/types'
import { parseCnNumber } from './cnNumber'
import { analyzeVoiceCommand, isRespondLeadIn, LOOSE_EXPLAIN_VERB, normalizeText, parseVoiceCommand, type BlockReason } from './parse'

/** 默认模板：looseExplain 没写，按宽松模式 */
const T = DEFAULT_VOICE
/** 严格模式：只认“动作词 + N 号链接”，和放宽之前完全一样 */
const STRICT = { ...DEFAULT_VOICE, looseExplain: false }
/** createVoice 默认的触发门槛 */
const THRESHOLD = 0.6

describe('先后顺序与立即讲解', () => {
  it.each(['讲完1号再讲7号', '过完1号，再过7号链接', '马上过我们的七号链接', '讲完这个再讲解七号链接'])('%s 不交给模型放行', (text) => {
    for (const template of [T, STRICT]) {
      const result = analyzeVoiceCommand(text, template)
      expect(result.command).toBeNull()
      expect(result.candidates).not.toContain(7)
      expect(result.blocked).toContainEqual({ cartIndex: 7, reason: 'later' })
    }
  })

  it.each(['现在讲7号', '现在讲解七号链接', '马上讲解7号链接', '马上给大家弹一下7号链接', '我们过一下7号链接', '过完了，现在讲解7号链接'])('%s 立即生效', (text) => {
    const cmd = parseVoiceCommand(text, T)
    expect(cmd?.cartIndex).toBe(7)
    expect(cmd!.confidence).toBeGreaterThanOrEqual(THRESHOLD)
  })
})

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
    expect(normalizeText('讲解3号连接')).toEqual({ text: '讲解3号链接', corrected: true, breaks: [], questions: [] })
    expect(normalizeText('讲完了，来看 5 号').breaks).toEqual([3])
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

describe('parseVoiceCommand 正例（严格模式）', () => {
  it.each(POSITIVE)('“%s” → %i 号', (text, cartIndex, verb) => {
    const cmd = parseVoiceCommand(text, STRICT)
    expect(cmd).not.toBeNull()
    expect(cmd!.type).toBe('explain')
    expect(cmd!.cartIndex).toBe(cartIndex)
    expect(cmd!.verb).toBe(verb)
    expect(cmd!.text).toBe(text)
    expect(cmd!.confidence).toBeGreaterThanOrEqual(THRESHOLD)
    expect(cmd!.confidence).toBeLessThanOrEqual(1)
  })
})

describe('parseVoiceCommand 反例（严格模式）', () => {
  it.each(NEGATIVE)('“%s” 不触发', (text) => {
    const cmd = parseVoiceCommand(text, STRICT)
    // 要么认不出，要么把握分低于默认门槛
    if (cmd) expect(cmd.confidence).toBeLessThan(THRESHOLD)
    else expect(cmd).toBeNull()
  })
})

/** 严格模式不认、宽松模式按用户的意思应该提示的 */
const LOOSE_NOW_OK = new Set(['3号链接', '三号链接的宝贝很好看', '3号链接上架了'])
/** 宽松模式下结果变了的正例：后面那个号码没有动作词，宽松模式也算，取最后一个 */
const LOOSE_CHANGED: Record<string, number> = { '讲解3号链接，然后5号链接': 5 }

describe('宽松模式：严格模式的正例照样认，反例照样不认', () => {
  it.each(POSITIVE)('“%s” → %i 号', (text, cartIndex, verb) => {
    const cmd = parseVoiceCommand(text, T)
    expect(cmd?.type).toBe('explain')
    expect(cmd!.confidence).toBeGreaterThanOrEqual(THRESHOLD)
    if (text in LOOSE_CHANGED) {
      expect(cmd!.cartIndex).toBe(LOOSE_CHANGED[text])
      return
    }
    expect(cmd!.cartIndex).toBe(cartIndex)
    expect(cmd!.verb).toBe(verb)
  })
  it.each(NEGATIVE.filter((t) => !LOOSE_NOW_OK.has(t)))('“%s” 不触发', (text) => {
    const cmd = parseVoiceCommand(text, T)
    if (cmd) expect(cmd.confidence).toBeLessThan(THRESHOLD)
  })
})

/** 宽松正例：[句子, 号码, verb]。没有动作词的 verb 是 LOOSE_EXPLAIN_VERB */
const L = LOOSE_EXPLAIN_VERB
const LOOSE_POSITIVE: Array<[string, number, string]> = [
  ['我现在给大家介绍一下三号链接', 3, '介绍'],
  ['接下来咱们看一下12号链接', 12, '看一下'],
  ['来5号链接', 5, L],
  ['3号链接给大家说一下', 3, '说一下'],
  ['想要的宝宝去拍8号链接', 8, L],
  ['好，3号链接', 3, L],
  ['3号链接', 3, L],
  ['姐妹们三号链接', 3, L],
  ['咱们这个七号链接是纯棉的', 7, L],
  ['十五号链接，今天的福利款', 15, L],
  ['8号链给大家拉一下', 8, L],
  ['宝宝们来到我们的6号链接', 6, '来到'],
  ['给大家聊一下九号链接', 9, '聊一下'],
  ['看看11号链接', 11, '看看'],
  ['讲一下20号链接', 20, '讲一下'],
  ['3号连接这个颜色很显白', 3, L],
  ['讲完了，来看5号链接', 5, '来看'],
  ['刚才那个卖完了，我们现在来4号链接', 4, L],
  ['不是3号链接，是5号链接', 5, L],
  ['3号链接已经讲完了，接下来是6号链接', 6, L],
  ['3号链接多少钱，讲解一下3号链接', 3, '讲解']
]

/** 宽松反例：有“N 号链接”但明显不是要讲它 */
const LOOSE_NEGATIVE: string[] = [
  // 否定
  '不是3号链接',
  '不要拍3号链接',
  '别拍3号链接',
  '没有3号链接',
  '不讲3号链接了',
  '先不说3号链接',
  '3号链接先不讲',
  '3号链接不上了',
  // 已经结束
  '3号链接讲完了',
  '3号链接刚才说过了',
  '刚才讲的3号链接',
  '刚刚3号链接',
  '之前那个3号链接',
  '已经介绍过3号链接了',
  '介绍完3号链接了',
  '讲解完3号链接',
  // 库存、下架
  '3号链接卖完了',
  '三号链接没货了',
  '3号链接已经抢完了',
  '3号链接下架了',
  '3号链接拍完了',
  '3号链接没有了',
  '3号链接没了宝宝们',
  '卖完的3号链接不要拍了',
  '3号链接售罄了',
  // 已经拍过、以后再说
  '拍了3号链接的宝宝记得备注',
  '买了3号链接的姐妹',
  '明天3号链接补货',
  '待会再讲3号链接',
  // 观众问答式的复述（没有动作词不算）
  '3号链接多少钱',
  '3号链接还有吗',
  '有宝宝问3号链接',
  '3号链接什么颜色',
  '3号链接怎么样',
  '3号链接有没有大码',
  // 有动作词也不算的反话
  '讲解3号链接卖完了',
  '弹一下3号链接已经讲完了',
  // 只说号码不带“链接”，仍然要动作词
  '3号',
  '三号宝贝',
  '3号很好看'
]

describe('宽松模式正例', () => {
  it.each(LOOSE_POSITIVE)('“%s” → %i 号（%s）', (text, cartIndex, verb) => {
    const cmd = parseVoiceCommand(text, T)
    expect(cmd).toMatchObject({ type: 'explain', cartIndex, verb, text })
    expect(cmd!.confidence).toBeGreaterThanOrEqual(THRESHOLD)
    expect(cmd!.loose === true).toBe(verb === L)
  })
})

describe('宽松模式反例', () => {
  it.each(LOOSE_NEGATIVE)('“%s” 不触发', (text) => {
    const cmd = parseVoiceCommand(text, T)
    if (cmd) expect(cmd.confidence).toBeLessThan(THRESHOLD)
  })
})

describe('宽松模式其他', () => {
  it('没有动作词的把握分比有动作词的低一档，但过默认门槛', () => {
    const loose = parseVoiceCommand('来5号链接', T)!.confidence
    const withVerb = parseVoiceCommand('讲解5号链接', T)!.confidence
    expect(loose).toBeGreaterThanOrEqual(THRESHOLD)
    expect(loose).toBeLessThan(withVerb)
  })
  it('补的常见动作词只在宽松模式认', () => {
    expect(parseVoiceCommand('介绍一下3号', T)).toMatchObject({ cartIndex: 3, verb: '介绍' })
    expect(parseVoiceCommand('介绍一下3号', STRICT)).toBeNull()
  })
  it('有动作词的命中没有 loose 标记', () => {
    expect(parseVoiceCommand('讲解3号链接', T)?.loose).toBeUndefined()
  })
  it('looseExplain: false 时没有动作词不认', () => {
    expect(parseVoiceCommand('我现在给大家来5号链接', STRICT)).toBeNull()
    expect(parseVoiceCommand('想要的宝宝去拍8号链接', STRICT)).toBeNull()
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
    expect(parseVoiceCommand('讲解4号链接', { ...custom, looseExplain: false })).toBeNull()
    // 宽松模式：说到“4 号链接”就算，动作词不在表里也一样
    expect(parseVoiceCommand('讲解4号链接', custom)).toMatchObject({ cartIndex: 4, verb: LOOSE_EXPLAIN_VERB, loose: true })
  })
})

/**
 * 回应观众的话（2026-12-14，用户直播时发现“感谢下单 N 号链接”“你问的是 8 号链接么”也会切品）。
 * 每一条：[该挡的说法, 原因, 相近的正常说法, 正常说法命中的号码]
 */
const RESPOND_PAIRS: Array<[string, BlockReason, string, number]> = [
  // 感谢、播报订单
  ['感谢下单8号链接', 'thanks', '大家赶紧下单8号链接', 8],
  ['谢谢张姐拍下8号链接', 'thanks', '想要的宝宝去拍8号链接', 8],
  ['恭喜小王抢到8号链接', 'thanks', '赶紧去抢8号链接', 8],
  ['多谢姐妹支持，8号链接', 'thanks', '姐妹们，8号链接', 8],
  ['欢迎小李下单8号链接', 'thanks', '欢迎新来的宝宝，今天主推8号链接', 8],
  ['又一单8号链接', 'thanks', '再来一个8号链接', 8],
  ['8号链接又出单了', 'thanks', '8号链接今天特价', 8],
  ['8号链接又拍了一单', 'thanks', '8号链接拍一件送一件', 8],
  ['入手了8号链接的宝宝', 'thanks', '入手8号链接的宝宝今天有赠品', 8],
  ['谢谢大家的支持，8号链接', 'thanks', '谢谢大家的支持，接下来我们讲解8号链接', 8],
  // 确认、复述观众的问题
  ['你问的是8号链接吗', 'question', '我们来看8号链接', 8],
  ['你问的是，8号链接吗', 'question', '好，8号链接', 8],
  ['你说的是8号链接么', 'question', '我说的就是这个，来8号链接', 8],
  ['你是说8号链接', 'question', '我是说8号链接今天最划算', 8],
  ['是不是8号链接', 'question', '是8号链接', 8],
  ['8号链接是吧', 'question', '8号链接是纯棉的', 8],
  ['8号链接对吧', 'question', '8号链接对标大牌', 8],
  ['8号链接对不对', 'question', '8号链接给大家拉一下', 8],
  ['8号链接嘛', 'question', '8号链接嘞', 8],
  ['哪个？8号链接？', 'question', '好的，8号链接！', 8],
  ['有宝宝问8号链接', 'question', '宝宝们看8号链接', 8],
  ['有人说8号链接', 'question', '有8号链接', 8],
  ['有人要8号链接', 'question', '人手一件8号链接', 8],
  ['想问一下8号链接', 'question', '想要的宝宝看8号链接', 8],
  ['想要的是8号链接吗', 'question', '想要的宝宝拍8号链接', 8],
  ['8号链接多少钱', 'question', '8号链接只要九十九', 8],
  ['你是想看看8号链接吗', 'viewer', '我们一起来看看8号链接好不好', 8],
  ['谢谢你来看8号链接', 'viewer', '感谢下单，我们来看8号链接', 8]
]

describe('回应观众的话不触发（成对：该挡的挡住、相近的正常说法不挡）', () => {
  it.each(RESPOND_PAIRS)('挡“%s”（%s），不挡“%s”', (bad, reason, good, cartIndex) => {
    const a = analyzeVoiceCommand(bad, T)
    expect(a.command).toBeNull()
    expect(a.blocked).toContainEqual({ cartIndex: 8, reason })
    const g = parseVoiceCommand(good, T)
    expect(g).toMatchObject({ type: 'explain', cartIndex })
    expect(g!.confidence).toBeGreaterThanOrEqual(THRESHOLD)
    expect(g!.uncertain).toBeUndefined()
  })

  it('不受逗号和 8 个字窗口限制：引子离号码很远也看得到', () => {
    expect(parseVoiceCommand('感谢刚刚进来的这位宝宝下单支持，8号链接', T)).toBeNull()
    expect(parseVoiceCommand('你刚才在评论里问的那个是不是，那个，8号链接呀', T)).toBeNull()
  })

  it('别的号码的话不算到这个号码头上', () => {
    const a = analyzeVoiceCommand('感谢下单3号链接，我们来看5号链接', T)
    expect(a.command).toMatchObject({ cartIndex: 5 })
    expect(a.command!.uncertain).toBeUndefined()
    expect(a.blocked).toEqual([{ cartIndex: 3, reason: 'thanks' }])
    expect(parseVoiceCommand('讲解5号链接，你问的是3号链接吗', T)).toMatchObject({ cartIndex: 5 })
    expect(parseVoiceCommand('你问的是8号链接吗，那我们来看8号链接', T)).toMatchObject({ cartIndex: 8 })
  })

  it('带动作词但拿不准：照样出，标 uncertain', () => {
    for (const text of ['感谢下单讲解8号链接', '讲解8号链接是吧', '谢谢姐妹弹一下8号链接']) {
      const c = parseVoiceCommand(text, T)
      expect(c, text).toMatchObject({ type: 'explain', cartIndex: 8 })
      expect(c!.uncertain, text).toBeDefined()
      expect(c!.confidence).toBeGreaterThanOrEqual(THRESHOLD)
      expect(c!.confidence).toBe(0.65)
    }
  })

  it('原有正常口令全过，而且不是拿不准', () => {
    for (const [text, n] of [
      ['讲解3号链接', 3],
      ['我现在给大家介绍一下3号链接', 3],
      ['来5号链接', 5],
      ['3号，不对，5号链接', 5],
      ['讲完3号，我们来看5号', 5]
    ] as Array<[string, number]>) {
      const c = parseVoiceCommand(text, T)
      expect(c, text).toMatchObject({ cartIndex: n })
      expect(c!.uncertain, text).toBeUndefined()
    }
  })

  it('原有的反话照样挡，并且写明原因', () => {
    expect(analyzeVoiceCommand('3号链接卖完了', T).blocked).toEqual([{ cartIndex: 3, reason: 'stock' }])
    expect(analyzeVoiceCommand('不是3号链接', T).blocked).toEqual([{ cartIndex: 3, reason: 'negation' }])
    expect(analyzeVoiceCommand('刚才讲的3号链接', T).blocked).toEqual([{ cartIndex: 3, reason: 'finished' }])
    // 没提到链接、也没有动作词的号码不记（“三号楼”这类本来就不相干）
    expect(analyzeVoiceCommand('我家住三号楼', T).blocked).toEqual([])
  })

  it('严格模式（looseExplain: false）不受影响', () => {
    expect(parseVoiceCommand('感谢下单，讲解8号链接', STRICT)).toMatchObject({ cartIndex: 8 })
    expect(parseVoiceCommand('感谢下单，讲解8号链接', STRICT)!.uncertain).toBeUndefined()
  })
})

describe('isRespondLeadIn：被识别切开的引子', () => {
  it.each(['你问的是', '你说的是', '感谢张姐下单', '谢谢宝宝', '恭喜小王', '有宝宝问', '是不是', '好的，你是说'])('“%s”是引子', (t) => {
    expect(isRespondLeadIn(t)).toBe(true)
  })
  it.each(['大家好', '欢迎来到直播间', '讲解3号链接', '感谢下单8号链接', '今天给大家带来一款羊毛大衣，特别保暖，感谢大家一直以来的支持和喜欢'])('“%s”不是', (t) => {
    expect(isRespondLeadIn(t)).toBe(false)
  })
})

describe('RD-0079：鞋服自然口语指代词、防非商品误触与自问自答分句', () => {
  it.each([
    ['给大家讲一下5号这双', 5],
    ['来看5号这个', 5],
    ['看5号这个', 5],
    ['切5号鞋', 5],
    ['切到5号这双靴子', 5],
    ['介绍下5号这双鞋', 5],
    ['讲解5号，牛反绒材质特别软', 5],
    ['来看5号，我给大家上脚看一下', 5],
    ['5号这双靴子给大家介绍一下', 5],
    ['5号我给大家展示一下', 5],
    ['5号咱们试穿一下', 5],
    ['讲解5号小黄车', 5]
  ])('带动作词的自然口语“%s”不再被 hit.bad 静默丢弃 → %i 号', (text, cartIndex) => {
    const a = analyzeVoiceCommand(text, T)
    expect(a.command, text).toMatchObject({ type: 'explain', cartIndex })
    expect(a.command!.confidence, text).toBeGreaterThanOrEqual(THRESHOLD)
    expect(a.command!.uncertain, text).toBeUndefined()
  })

  it.each(['5号这双靴子', '5号鞋面是牛反绒的', '5号这个颜色特别显白', '5号加绒款很暖和'])('不带“链接”且无动作词的指代句“%s”：规则不乱触发，但进入模型候选', (text) => {
    const a = analyzeVoiceCommand(text, T)
    expect(a.command).toBeNull()
    expect(a.candidates).toEqual([5])
  })

  it.each(['5号牛反绒', '5号加绒', '5号咱们穿一下', '5号是牛反绒的', '5号可以拍正常码', '5号上脚很好看', '5号看着不错', '你看5号这个'])(
    '只说“5 号”不带“链接”且无有效动作词的“%s”绝不误触发',
    (text) => {
      expect(parseVoiceCommand(text, T)).toBeNull()
    }
  )

  it.each([
    '讲解3号楼',
    '讲解5号线',
    '讲解3号门',
    '讲解3号仓',
    '讲解3号库',
    '讲解3号厅',
    '讲解3号口',
    '讲解3号桌',
    '讲解3号窗',
    '讲解3号路',
    '讲解3号站',
    '讲解3号院',
    '讲解3号室',
    '讲解3号栋',
    '讲解3号座',
    '讲解3号排',
    '讲解3号台',
    '讲解3号机',
    '讲解5号电池',
    '讲解3号发货',
    '讲解3号到货',
    '讲解3号寄出',
    '讲解5号色',
    '讲解5号色号',
    '讲解色号5号',
    '讲解5号字',
    '讲解5号球',
    '讲解5号位',
    '讲解5号段',
    '讲解5号房',
    '讲解5号车',
    '讲解12月3号',
    '讲解2026年5号',
    '讲解第5号'
  ])('明确非商品词/日期前缀“%s”仍保持过滤，不触发也不进候选', (text) => {
    const a = analyzeVoiceCommand(text, T)
    expect(a.command, text).toBeNull()
    expect(a.candidates, text).toEqual([])
    expect(a.blocked, text).toEqual([])
  })

  it('带指代词但明确否定/预告/已讲完的句子：不触发且不漏进模型候选', () => {
    for (const [text, reason] of [
      ['不要5号这双', 'negation'],
      ['5号这双讲完了', 'finished'],
      ['讲完1号再讲5号这双', 'later']
    ] as Array<[string, BlockReason]>) {
      const a = analyzeVoiceCommand(text, T)
      expect(a.command, text).toBeNull()
      expect(a.candidates, text).toEqual([])
      expect(a.blocked, text).toContainEqual({ cartIndex: 5, reason })
    }
    const thanks = analyzeVoiceCommand('感谢下单5号这双', T)
    expect(thanks.command).toBeNull()
    expect(thanks.blocked).toContainEqual({ cartIndex: 5, reason: 'thanks' })
  })

  it.each([
    '来，我们看5号链接，这双鞋是什么皮的呢？它是牛反绒的',
    '5号链接多少钱？今天直播间拍只要199',
    '来5号链接，有加绒的吗？有的，皮里绒里都有',
    '5号链接呢，是牛反绒的，鞋底非常软',
    '5号链接，今天穿着特别舒服，一点不累脚呢',
    '5号链接价格只要199，今天拍还送袜子',
    '5号链接特别软特别舒服',
    '特别保暖的5号链接'
  ])('自问自答/跨分句商品介绍与含“特别”的句式“%s”不再被误判拦截', (text) => {
    const a = analyzeVoiceCommand(text, T)
    expect(a.command, text).toMatchObject({ type: 'explain', cartIndex: 5 })
    expect(a.command!.uncertain, text).toBeUndefined()
    expect(a.blocked, text).toEqual([])
  })

  it.each([
    '5号链接多少钱',
    '5号链接多少钱？',
    '5号链接，多少钱？',
    '5号链接，有加绒的吗？',
    '5号链接是吧，我看看有没有货',
    '5号链接多少钱？有宝宝问吗？',
    '8号链接？'
  ])('纯粹复述或核对观众问题的“%s”仍然拦截为 question', (text) => {
    const a = analyzeVoiceCommand(text, T)
    expect(a.command, text).toBeNull()
    expect(a.blocked.some((b) => b.reason === 'question'), text).toBe(true)
  })
})
