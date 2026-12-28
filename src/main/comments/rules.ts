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

const NUM = `\\d{1,3}|[${CN_NUMBER_CHARS}]{1,3}`
/** 号前面不能还有数字、小数点（42.5 号）、“月”（12 月 3 号） */
const NOT_BEFORE = `(?<![\\d.月${CN_NUMBER_CHARS}])`
/** “3 号链接”“链接 3”：带“链接”的一定是链接号 */
const LINK = new RegExp(`${NOT_BEFORE}(${NUM})号(?:链接?|连接|商品|宝贝)|(?:链接|连接)(${NUM})(?=号|的|$)`, 'g')
const BARE = new RegExp(`${NOT_BEFORE}(${NUM})号`, 'g')
/** 鞋码的范围。只说“42 号”没带“链接”时，多半是在说脚的大小 */
const SIZE_MIN = 34
const SIZE_MAX = 48
const SIZE_HINT = /穿|脚|码|平时|尺寸|偏[大小]/

const toNumber = (raw: string): number | undefined => {
  const n = /^\d+$/.test(raw) ? Number(raw) : (parseCnNumber(raw) ?? 0)
  return n > 0 ? n : undefined
}

/**
 * 评论里提到的链接号，按出现顺序，去重。
 * known 是本场有哪些序号：只说“42 号”、没带“链接”又没说穿和脚时，本场真有 42 号就当成两可，放进 unsure。
 */
export function extractCartIndexes(text: string, known?: ReadonlySet<number>): { indexes: number[]; unsure: boolean } {
  const norm = normalizeText(text)
  const links = [...norm.matchAll(LINK)].map((m) => toNumber(m[1] ?? m[2]!)).filter((n): n is number => n !== undefined)
  const out: number[] = [...links]
  let unsure = false
  for (const m of norm.matchAll(BARE)) {
    const n = toNumber(m[1]!)
    if (n === undefined || out.includes(n)) continue
    if (n >= SIZE_MIN && n <= SIZE_MAX) {
      if (links.length > 0 || SIZE_HINT.test(norm) || (known && !known.has(n))) continue
      if (known) {
        unsure = true
        continue
      }
    }
    out.push(n)
  }
  return { indexes: [...new Set(out)], unsure }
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
