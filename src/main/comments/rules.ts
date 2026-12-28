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
/** “3 号链接”“3 号的链接” */
const LINK_AFTER = /^号的?(?:链|连接|商品|宝贝)/
/** “链接 5”“链接：5”。“3 号链接 42”“3 链接 42”“这个链接 42”后面那个数字是鞋码，不算 */
const LINK_BEFORE = /(?<![号个条的这那]|(?:^|[^接\d])\d+)(?:链接|连接):?$/
/** “链接 5”后面跟着这些的是数量、日期、价格、鞋码，不是号码 */
const UNIT_AFTER = /^(?:[双个件天元块折斤岁次种位倍周年月日楼盒条点分百千万%.:]|秒(?!杀)|款(?!式)|米(?![色白])|码(?!数)|只(?!有|剩)|包(?!邮)|小时|[公厘毫][分斤里米]|cm|mm|kg|g)/
/** 中文数字还可能是别的词：一样、一共、一直、一下…… */
const WORD_AFTER = /^[样共直下起些会半定般边旦切看]/
/** 数字自己没带“号”时，后面是句末、标点或者这些问法，才当它是号码：“链接一有货吗”“3 号和 5 哪个高”；“链接一打开”“3 号，四季都能穿”不是 */
const ASK_AFTER = /^(?:$|[^\p{L}\p{N}]|号|[的有是都也还能好多哪谁什怎啥咋吗呢嘛么在卖更真比那穿]|一样|区别|可以|没[有货码]|加[绒厚]|包邮|发[货什哪]|现[在货]|尺码|码数|价格|材[质料]|颜色|内里|鞋[底面]|跟高)/u
/** 几个号连着说：“1、2 号”“1 和 2 号”“3 号和 5” */
const JOINER = /^号?(?:[、,/]|和|跟|与|或者?|还是|还有|以及)$/
/** 数字前面是这些的，是身高、体重、脚长、日期，或者“统一”“万一”，不和后面的号连成一串：“脚长 25，3 号拍多大” */
const NOT_LIST_BEFORE = /(?:[高重长宽围厚穿脚码][是有:]?|\d米|\d{3}[/,]|[统万之唯单周期])$/
/** “大一号”“小两号”“差一号”“大一到两号”：说的是码数差多少。“穿多大 3 号链接”不是 */
const STEP_BEFORE = /(?:(?<!多)大|小|往[大小][拍买选])[了个出约]?(?:[一1][-~到至])?$/
const STEP_BEFORE_CN = /(?:差|升|降|(?<!号)加)[了个]?$/
/** “第二双半价吗”“第二件多少钱”：问的是买第二双的优惠，不是第几个商品 */
const SECOND_DEAL = /^第(?:.{1,2}[双件个].{0,4}(?:半价|折|优惠|免|减|送|便宜|活动)|[二两2][双件].{0,4}(?:多少|价|怎么[算卖]))/
/** 数字前面这样说的，是脚的大小：“平时穿 42 号”“这个链接 42 号有吗” */
const SIZE_BEFORE = /穿|脚|码|平时|尺寸|偏[大小]|我是?$|[这那个的该此]链接$/
/** 鞋码的范围（欧码、毫米）。只说“42 号”、没带“链接”时，多半是在说脚的大小 */
const isShoeSize = (n: number): boolean => (n >= 34 && n <= 48) || (n >= 215 && n <= 295)

/** 只写数字、没带“号”：在句子开头，或紧跟在这些话后面，多半是在说链接号：“3和29区别是啥”“23什么材质”“看看3” */
const BARE_BEFORE = /^(?:主播)?(?:麻烦|请|再|想)?(?:看看|看一?下|讲讲|讲一?下|介绍一?下|试试|试一?下|小黄车|购物车)?第?$/
/** “25穿多大码”：二十几后面紧跟着问穿几码的，是脚长（厘米），不是链接号 */
const FOOT_CM_ASK = /^的?穿(?:多大|(?:几|什么|多少|哪个?)码)/

const toNumber = (raw: string): number | undefined => {
  const n = /^\d/.test(raw) ? (raw.length <= 3 ? Number(raw) : 0) : (parseCnNumber(raw) ?? 0)
  return n > 0 ? n : undefined
}

export interface AskedIndexes {
  indexes: number[]
  /** 提到了某个商品，但认不准是几号 */
  unsure: boolean
}

/**
 * 评论里提到的链接号，按出现顺序，去重。认不准的不猜，记成 unsure（调用的人就一个商品都不给）：
 * 读不成号码的“三三号”“1.2 号”，“第三双”，“上一号”，还有只说“42 号”、没带“链接”也没说穿和脚的。
 * known 是本场读到了哪些序号，不知道就不传；complete 是商品列表读全了：真实百应一屏只画几行，
 * 没读全时“没有 42 号”不作数，读全了才能断定“42 号”说的是鞋码。
 */
export function extractCartIndexes(text: string, known?: ReadonlySet<number>, complete = false): AskedIndexes {
  // 两个数字中间的空格要留着：“身高 178 3 号链接”不能连成 1783 号。带圈、带框的表情数字也当普通数字
  const norm = text.normalize('NFKC').replace(/[\uFE0F\u20E3]/g, '').replace(SPACE, '')
  const tokens = [...norm.matchAll(NUM)].map((m) => {
    const raw = m[0]
    const end = m.index + raw.length
    const before = norm.slice(0, m.index)
    const after = norm.slice(end)
    const arabic = /^\d/.test(raw)
    const nth = before.endsWith('第')
    const counts = !UNIT_AFTER.test(after) && (arabic || !WORD_AFTER.test(after))
    // 带“链接”的一定是链接号，不会是鞋码
    const sure =
      LINK_AFTER.test(after) ||
      (nth && /^[个条款双件]?(?:链|连接|商品|宝贝)/.test(after)) ||
      (arabic && /^(?:链接|连接)/.test(after)) ||
      (LINK_BEFORE.test(before) && counts && (arabic || raw.length > 1 || ASK_AFTER.test(after)))
    return { raw, n: toNumber(raw), start: m.index, end, before, after, arabic, nth, counts, sure, hit: false }
  })
  type Token = (typeof tokens)[number]
  const hasSure = tokens.some((t) => t.sure && t.n !== undefined)
  let unsure = false
  for (const t of tokens) {
    const { raw, n, before, after, nth, sure } = t
    if (nth && !sure && /^[个款双件]/.test(after)) {
      if (!SECOND_DEAL.test(norm.slice(t.start - 1))) unsure = true
      continue
    }
    // “12 月 3 号”是日期，“几十号人”是人数，“这一号”“哪一号”没说是几号
    if ((!sure && !after.startsWith('号')) || /[月几]$/.test(before) || (raw === '一' && /[这哪每]$/.test(before))) continue
    if ((!sure || after.startsWith('号的')) && (n === undefined ? raw === '一两' : n <= 3) && (STEP_BEFORE.test(before) || (/^[一两]/.test(raw) && STEP_BEFORE_CN.test(before)))) continue
    const whole = /(\d+)\.$/.exec(before)
    // “42.5 号”是鞋码；“1.2 号”分不清是 1 号和 2 号还是别的
    if (whole && isShoeSize(Number(whole[1]))) continue
    if (whole || n === undefined || /[百千万]$/.test(before) || (raw === '一' && /[上下]$/.test(before))) {
      unsure = true
      continue
    }
    if (!sure && !nth && isShoeSize(n)) {
      if (hasSure || SIZE_BEFORE.test(before) || /^号(?:的?[脚码]|半)/.test(after) || (known && !known.has(n) && (complete || n > 99))) continue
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
    for (let i = tokens.length - 2; i >= 0; i--) if (!NOT_LIST_BEFORE.test(tokens[i]!.before)) join(tokens[i]!, tokens[i + 1]!, tokens[i]!, tokens[i + 1]!)
    for (let i = 1; i < tokens.length; i++) if (tokens[i]!.counts && ASK_AFTER.test(tokens[i]!.after)) join(tokens[i]!, tokens[i - 1]!, tokens[i - 1]!, tokens[i]!)
  }
  // 没带“号”的数字又像是在点商品：不当成号码去答，也不能当成没点号、拿正在讲解的顶替
  if (known && !tokens.some((t) => t.hit)) {
    unsure ||= tokens.some((t, i) => {
      const next = tokens[i + 1]
      return (
        t.arabic && t.counts && t.n !== undefined && !isShoeSize(t.n) && (known.has(t.n) || (!complete && t.n <= 99)) &&
        BARE_BEFORE.test(t.before) && !/^的?[脚码]/.test(t.after) &&
        // “30多岁”“20多天”是数量；“25穿多大码”是脚长
        !UNIT_AFTER.test(t.after.replace(/^多/, '')) && !(t.n >= 20 && t.n <= 30 && FOOT_CM_ASK.test(t.after)) &&
        (ASK_AFTER.test(t.after) || (next !== undefined && JOINER.test(norm.slice(t.end, next.start))))
      )
    })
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
