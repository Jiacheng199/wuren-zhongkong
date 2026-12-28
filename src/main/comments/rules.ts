/** 评论归类、链接号提取、敏感词标红。只用关键词规则，不依赖大模型。 */
import { CN_NUMBER_CHARS, parseCnNumber } from '../voice/cnNumber'
import type { CommentCategory, CommentRules } from './types'

export const DEFAULT_COMMENT_RULES: CommentRules = {
  reply: { answerCooldownSec: 120 },
  categories: [
    {
      category: 'afterSale',
      keywords: ['退货', '退款', '换货', '退换', '无理由', '运费险', '售后', '质量问题', '坏了', '破损', '保修', '质保', '怎么退', '能退', '可以退']
    },
    {
      category: 'size',
      keywords: ['尺码', '码数', '几码', '多大码', '什么码', '哪个码', '偏码', '偏大', '偏小', '大码', '小码', '身高', '体重', '多少斤', '穿多大', '合身', '腰围', '胸围', '肩宽', 'xl', 's码', 'm码', 'l码', '尺寸']
    },
    {
      category: 'shipping',
      keywords: ['发货', '快递', '物流', '几天到', '多久到', '什么时候到', '包邮', '顺丰', '运费', '到货', '发出', '发什么']
    },
    {
      category: 'discount',
      keywords: ['优惠', '券', '福袋', '满减', '折扣', '打折', '秒杀', '赠品', '送什么', '活动', '红包', '抽奖', '返现', '便宜点', '能便宜', '少点', '再便宜']
    },
    {
      category: 'price',
      keywords: ['多少钱', '价格', '什么价', '几块', '多少米', '原价', '到手价', '怎么卖', '价位', '多钱', '贵', '便宜']
    }
  ],
  flags: [
    {
      label: '敏感词',
      words: ['骗子', '骗人', '假货', '投诉', '举报', '315', '工商', '智商税', '割韭菜', '维权', '曝光', '退钱', '差评']
    },
    { label: '辱骂', words: ['傻逼', '傻b', '垃圾', '滚蛋', '滚吧', '去死', '恶心'], patterns: ['(^|[^a-z])sb($|[^a-z])'] },
    // 引流：加微信、留手机号
    { label: '引流', patterns: ['加\\s*(微信|威信|vx|v信|wx|qq|扣扣)', '(微信|vx|wx)\\s*号?\\s*[:：]?\\s*[a-z0-9_-]{5,}', '1[3-9]\\d{9}'] }
  ]
}

/** 统一大小写、全角转半角、去掉空白，方便按关键词匹配 */
export function normalizeText(text: string): string {
  return text
    .replace(/[！-～]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) - 0xfee0))
    .replace(/　/g, ' ')
    .toLowerCase()
    .replace(/\s+/g, '')
}

const NUM = new RegExp(`\\d+|[${CN_NUMBER_CHARS}]+`, 'g')
const SPACE = new RegExp(`(?<![\\d${CN_NUMBER_CHARS}])\\s+|\\s+(?![\\d${CN_NUMBER_CHARS}\\s])`, 'g')
/** “3 号链接”“3 号的链接”：带“链接”的一定是链接号 */
const LINK_AFTER = /^号的?(?:链|连接|商品|宝贝)/
/** “链接 5”后面跟着这些的是数量、日期、价格、鞋码，不是号码 */
const UNIT_AFTER = /^(?:[双个件天元块折斤岁次种位倍周年月日楼盒条点分期百千万%.:]|款(?!式)|米(?![色白])|码(?!数)|只(?!有|剩)|包(?!邮)|小时|公[分斤里]|cm|kg|g)/
/** 中文数字还可能是别的词：一样、一共、一直、一下…… */
const WORD_AFTER = /^[样共直下起些会半定般边旦切看]/
/** 几个号连着说：“1、2 号”“1 和 2 号”“3 号和 5” */
const JOINER = /^号?(?:[、,/]|和|跟|与|或者?|还是|还有|以及)$/
/** 数字前面这样说的，是脚的大小：“平时穿 42 号”“这个链接 42 号有吗” */
const SIZE_BEFORE = /穿|脚|码|平时|尺寸|偏[大小]|我是?$|[这那个的该此]链接$/
/** 鞋码的范围（欧码、毫米）。只说“42 号”、没带“链接”时，多半是在说脚的大小 */
const isShoeSize = (n: number): boolean => (n >= 34 && n <= 48) || (n >= 215 && n <= 295)

const toNumber = (raw: string): number | undefined => {
  const n = /^\d/.test(raw) ? (raw.length <= 3 ? Number(raw) : 0) : (parseCnNumber(raw) ?? 0)
  return n > 0 ? n : undefined
}

/**
 * 评论里提到的链接号，按出现顺序，去重。认不准的不猜，记成 unsure（调用的人就一个商品都不给）：
 * 读不成号码的“三三号”“1.2 号”，“第三双”，还有只说“42 号”、没带“链接”也没说穿和脚、而本场真有 42 号的。
 * known 是本场有哪些序号，不知道就不传。
 */
export function extractCartIndexes(text: string, known?: ReadonlySet<number>): { indexes: number[]; unsure: boolean } {
  // 两个数字中间的空格要留着：“身高 178 3 号链接”不能连成 1783 号。带圈、带框的表情数字也当普通数字
  const norm = text.normalize('NFKC').replace(/[\uFE0F\u20E3]/g, '').replace(SPACE, '')
  const tokens = [...norm.matchAll(NUM)].map((m) => {
    const end = m.index + m[0].length
    const after = norm.slice(end)
    return { n: toNumber(m[0]), arabic: /^\d/.test(m[0]), start: m.index, end, before: norm.slice(0, m.index), after, sure: LINK_AFTER.test(after), hit: false }
  })
  type Token = (typeof tokens)[number]
  const counts = (t: Token): boolean => !UNIT_AFTER.test(t.after) && (t.arabic || !WORD_AFTER.test(t.after))
  const hasSure = tokens.some((t) => t.sure && t.n !== undefined)
  let unsure = false
  for (const t of tokens) {
    const { n, before, after } = t
    const nth = before.endsWith('第')
    const nthLink = nth && /^[个条款双件]?(?:链|连接|商品|宝贝)/.test(after)
    if (nth && !nthLink && /^[个款双件]/.test(after)) {
      unsure = true
      continue
    }
    const linked =
      nthLink ||
      after.startsWith('号') ||
      (t.arabic && /^(?:链接|连接)/.test(after)) ||
      (/(?<![号个条的这那])(?:链接|连接):?$/.test(before) && counts(t))
    // “12 月 3 号”是日期，“几十号人”是人数
    if (!linked || /[月几]$/.test(before)) continue
    const whole = /(\d+)\.$/.exec(before)
    // “42.5 号”是鞋码；“1.2 号”分不清是 1 号和 2 号还是别的
    if (whole && isShoeSize(Number(whole[1]))) continue
    if (whole || n === undefined || /[百千万]$/.test(before)) {
      unsure = true
      continue
    }
    if (!t.sure && !nth && isShoeSize(n)) {
      if (hasSure || SIZE_BEFORE.test(before) || /^号(?:的?[脚码]|半)/.test(after) || (known && !known.has(n))) continue
      if (known) {
        unsure = true
        continue
      }
    }
    t.hit = true
  }
  if (known) {
    // 挨着号码、自己没带“号”的数字：本场真有这个号才算。先往前找（1、2 号），再往后找（3 号和 5）
    const join = (t: Token, next: Token, left: Token, right: Token): void => {
      if (!t.hit && next.hit && t.n !== undefined && known.has(t.n) && !isShoeSize(t.n) && JOINER.test(norm.slice(left.end, right.start))) t.hit = true
    }
    for (let i = tokens.length - 2; i >= 0; i--) join(tokens[i]!, tokens[i + 1]!, tokens[i]!, tokens[i + 1]!)
    for (let i = 1; i < tokens.length; i++) if (counts(tokens[i]!)) join(tokens[i]!, tokens[i - 1]!, tokens[i - 1]!, tokens[i]!)
  }
  return { indexes: [...new Set(tokens.filter((t) => t.hit).map((t) => t.n!))], unsure }
}

/** 从评论里取“N 号”（链接号）。认阿拉伯数字和中文数字；“我穿 42 号”是鞋码，不算。取不到返回 undefined */
export function extractCartIndex(text: string): number | undefined {
  return extractCartIndexes(text).indexes[0]
}

export function classifyComment(text: string, rules: CommentRules = DEFAULT_COMMENT_RULES): CommentCategory {
  const norm = normalizeText(text)
  for (const rule of rules.categories) {
    if (rule.keywords.some((k) => k && norm.includes(normalizeText(k)))) return rule.category
  }
  return 'other'
}

interface CompiledFlag {
  label: string
  words: string[]
  patterns: RegExp[]
}

export type FlagMatcher = (text: string) => string[]

/** 把标红规则编译成匹配函数。写错的正则直接跳过，不让一条坏规则拖垮整个助手 */
export function compileFlags(flags: CommentRules['flags']): FlagMatcher {
  const compiled: CompiledFlag[] = flags.map((f) => ({
    label: f.label,
    words: (f.words ?? []).map(normalizeText).filter(Boolean),
    patterns: (f.patterns ?? []).flatMap((p) => {
      try {
        return [new RegExp(p, 'i')]
      } catch {
        return []
      }
    })
  }))
  return (text) => {
    const norm = normalizeText(text)
    const reasons: string[] = []
    for (const f of compiled) {
      const word = f.words.find((w) => norm.includes(w))
      if (word) {
        reasons.push(`${f.label}：${word}`)
        continue
      }
      if (f.patterns.some((p) => p.test(norm))) reasons.push(f.label)
    }
    return reasons
  }
}

/** 配置里只写了一部分时，没写的用默认值 */
export function mergeRules(partial?: Partial<CommentRules> | null): CommentRules {
  return {
    categories: partial?.categories ?? DEFAULT_COMMENT_RULES.categories,
    flags: partial?.flags ?? DEFAULT_COMMENT_RULES.flags,
    reply: partial?.reply ?? DEFAULT_COMMENT_RULES.reply
  }
}
