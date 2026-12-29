/**
 * 号码口令解析（纯函数，不碰时间、不碰网络）。
 *
 * 严格模式（looseExplain: false）只认“动作词 + N 号链接”，例如“讲解 3 号链接”“弹一下三号链接”“带大家看一下 12 号链接”。
 * 不按商品名识别，不用大模型。
 *
 * 规则概要：
 * 1. 先把语音识别常见的错字改回来（“连接 / 链节”→“链接”，“3 好链接”→“3 号链接”），去掉标点和空格。
 * 2. 停止口令（模板里的 stopWords）优先于讲解口令；只有短句里说才算高把握，免得聊天里带一句“停一下”就全停。
 * 3. 找所有“数字 + 号”：数字后面必须是“链接 / 链 / 宝贝 / 商品 / 款”，或者句子结束、语气词；
 *    “三号楼”“3 号发货”“12 月 3 号”这类一律不算。没有“号”的（“有三个颜色”“九十九元”“第三个问题”）根本不会进来。
 * 4. 数字前面（最多隔几个字）或紧跟后面要有动作词；单字动作词（“上”）只允许隔“一下 / 咱们 / 给”这种虚词。
 *    动作词前面有“不 / 别 / 没”，或后面跟“完 / 过”（“讲解完 3 号”）不算。
 * 5. 一句话里有多个号码时取最后一个：主播改口（“3 号，不对，5 号链接”）和
 *    “讲完 3 号，我们来看 5 号”两种情况，后说的都是真正要切的那个。
 *
 * 宽松模式（模板 looseExplain 不为 false，2026-12-12 用户定）：
 * 6. 说到“N 号链接 / N 号链”就算讲解，不要求动作词（“我现在给大家介绍一下三号链接”“来 5 号链接”）。
 *    这种命中 verb 固定为 LOOSE_EXPLAIN_VERB（“提到链接”），loose 为 true，把握分比有动作词的低一档。
 *    只说“3 号”不带“链接”的，仍然要有动作词。动作词表另外补上常见说法（LOOSE_EXTRA_VERBS）。
 * 7. 号码前后有反话的不算（有没有动作词都一样，宁可漏报）：
 *    否定（不是 / 不要 / 别 / 没有 / 不讲 / 先不）、已经结束（讲完 / 讲过 / 刚才 / 之前那个）、
 *    库存和下架（卖完 / 没货 / 抢完 / 下架 / 拍完了 / 没有了）、已经拍过（拍了 / 买了）。
 * 8. 回应观众的话（2026-12-14 用户直播时发现，宽松模式下生效）。判断时看整句里这个号码自己的那一段
 *    （从前一个号码到后一个号码，不受逗号和 8 个字窗口的限制；别的号码的话不算到它头上）：
 *    - 感谢、播报订单：感谢 / 谢谢 / 多谢 / 恭喜 … N 号链接，欢迎 … 下单 / 拍 …，又一单 N 号链接，
 *      N 号链接又出单了 / 又拍了一单 / 被拍了，拍下 / 抢到 / 入手了 / 带走了 / 付款了 N 号链接。
 *    - 确认、复述观众的问题：你问的是 / 你说的是 / 你是说 / 是不是 / 是问 / 想问 / 想要的是 / 有宝宝问 / 有人说 /
 *      有人要 / 哪个 … N 号链接；N 号链接 吗 / 么 / 嘛 / 呢 / 是吧 / 对吧 / 对吗 / 是吗 / 对不对 / 多少钱 / 怎么样 …；
 *      号码后面有问号。“好吗 / 好不好 / 行吗”是主播征求意见，不算提问。
 *    处理：没有动作词的不算。有动作词时——
 *    - 动作词在感谢、提问之后，而且是另起的话（中间有标点，或者前面是“我们 / 咱们 / 接下来 / 现在 …”）：
 *      “感谢下单，我们来看 8 号链接”照算；
 *    - 动作词的主语是观众（前面紧挨着“你 / 您”，“谢谢你来看 8 号链接”“你是想看看 8 号链接吗”）：不算；
 *    - 其余拿不准：照样出，但标 uncertain、把握分压到 0.65，语音那层（index.ts）据此不自动执行。
 *      只有 uncertain 降档；没有动作词的普通宽松命中照常按档位走。
 * 9. 被挡掉的号码写进 analyzeVoiceCommand 的 blocked（号码 + 原因），给日志和话术记录用。
 *    一句话被识别切成两句（“你问的是”｜“8 号链接吗”）的情况由 stream.ts 用 isRespondLeadIn 处理。
 * 10. “讲完这个再讲 N 号”是预告，包括紧接着的同号说明。前文只能排除候选，不拼出口令。
 */
import type { VoiceCommand, VoiceCommandTemplate } from '@shared/types'
import { CN_NUMBER_CHARS, parseCnNumber, toHalfWidthDigits } from './cnNumber'

/** 动作词和号码之间最多夹几个字 */
const MAX_GAP_BEFORE = 6
/** 号码后面跟动作词（“3 号链接上一下”）时，中间最多夹几个字 */
const MAX_GAP_AFTER = 4
/** 超过这个长度的句子里出现停止词，把握分降到默认门槛以下 */
const STOP_SHORT_LEN = 10

/** 识别常见错字 → 正确写法。顺序有关：先改长的 */
const TYPO_FIXES: Array<[RegExp, string]> = [
  [/(连接|链节|链界|联接|恋接|莲接|链结|连结|帘接|链街|连街)/g, '链接'],
  // “3 好链接”“三浩链接”：数字后面紧跟一个“号”的同音字、再跟“链”
  [new RegExp(`([0-9${CN_NUMBER_CHARS}])(好|浩|耗|毫|豪)(?=链)`, 'g'), '$1号'],
  // “3 号连”“3 号联”
  [/号(连|联|莲)/g, '号链']
]

const PUNCT = /[\s,，.。!！?？、~～…:：;；"“”'‘’()（）[\]【】<>《》·\-—]/g

/** 号码后面紧跟这些 = 明确指商品链接 */
const LINK_STRONG = /^(的)?(链接|链子|链)/
/** 常见鞋服/直播商品指代词，用于识别“5 号这双鞋 / 5 号这个 / 5 号短靴”等自然口语（仍按号码识别，不按商品名匹配） */
const ITEM_NOUN =
  /(?:短|长|马丁|雪地|切尔西|过膝|中筒|高筒|低筒|棉|单|女|男)?靴(?:子)?|(?:休闲|运动|板|皮|拖|凉|老爹|小白|帆布|乐福|豆豆|单|棉|布|网|男|女|童)?鞋(?:子|面|底)?|衣服|外套|上衣|裤子|裙子|包包|卫衣|毛衣|针织衫|羽绒服|棉服|大衣|夹克|衬衫|衬衣|t恤/
const LINK_WEAK = new RegExp(
  `^(?:的)?(?:宝贝(?!们)|商品|产品|小黄车|购物车|(?:加绒|加厚|薄|厚|单里|绒里|棉|新|老|爆|主推|福利|经典|升级)?款|(?:这|那)(?:一)?(?:双|个|款|件|条|只|套|瓶|盒|袋|支|张|把|顶|副|组)(?:${ITEM_NOUN.source})?|${ITEM_NOUN.source})`
)
/** 号码后面紧跟这些（且没有分句标点隔开）= 明确的非商品量词/日期/编号（三号楼、5 号线、3 号发货、5 号电池、5 号色等） */
const BAD_AFTER_HAO =
  /^(?:楼|线|门|仓|库|厅|口(?!红)|桌|窗|路|站|院|室|栋|座|排|台|机|房|馆|区|床|车|位|段|道|字|球|电池|色号?|发|到|寄|晚上|晚间|早上|早晨|上午|下午|中午|凌晨|零点|开抢|开售|预售|截单)/
/** 动作词和号码之间允许夹的虚词（单字动作词只允许夹这些） */
const FILLER = /^(一下|下|咱们|我们|大家|我|给|把|到|这个|那个|咱|的|再|先|来|去|赶紧|马上)*$/
/** 动作词前面出现这些 = 否定 */
const NEGATION = /(不|别|没|甭|不要|不用)$/
/** 数字前面紧挨着这些 = 日期、序数、色号，不算号码 */
const DATE_PREFIX = /(月|年|期|第|色号)$/
/** “上”这个单字动作词前后的组合词（“晚上”“上次”“上架”“上脚”），不算动作 */
const SHANG_BAD_PREV = new Set('晚早马身楼线路桌网'.split(''))
/** 改口：“3 号，不对，5 号链接”。前一个号码的动作词顺延给后一个 */
const CORRECTION = /(不对|不是|错了|说错|口误|搞错)/
const MAX_CORRECTION_GAP = 8
const SHANG_BAD_NEXT = new Set('架次面个边午周线回期班车楼去来脚身'.split(''))
/** 单字动作词“看 / 讲 / 切”的防误触搭配，仅允许出现在号码之前 */
const KAN_BAD_PREV = new Set('好难耐查观偷你您谁'.split(''))
const KAN_BAD_NEXT = new Set('不到见清完过着起似的了'.split(''))
const JIANG_BAD_PREV = new Set('听主演宣你您谁'.split(''))
const JIANG_BAD_NEXT = new Set('完过解究理话的了着'.split(''))
const QIE_BAD_PREV = new Set('一亲密急迫关恳确贴真刀你您'.split(''))
const QIE_BAD_NEXT = new Set('完过实片割忌记勿莫不没的了'.split(''))
const BEFORE_ONLY_VERBS = new Set(['看', '讲', '切'])

/** 宽松模式下没有动作词时 verb 填这个；界面显示它，自动档据此不自动执行 */
export const LOOSE_EXPLAIN_VERB = '提到链接'
/** 宽松模式额外认的动作词（用户配置里已有的不动，只是多认这些） */
export const LOOSE_EXTRA_VERBS = [
  '介绍',
  '看一下',
  '看下',
  '看看',
  '说一下',
  '说下',
  '讲一下',
  '讲下',
  '聊一下',
  '来到',
  '现在讲',
  '切到',
  '切换',
  '切回',
  '展示',
  '试穿',
  '过一下',
  '看',
  '讲',
  '切'
]
/** 宽松模式下没有动作词的把握分（有动作词通常 0.85 以上），扣分项照扣 */
const LOOSE_BASE_CONFIDENCE = 0.75
/** 看号码前后多少个字找反话 */
const CONTEXT_WINDOW = 8
/** 号码前面出现 = 不算 */
const BAD_BEFORE =
  /(不是|不要|不用|不讲|不说|不看|不介绍|不上|先不|暂时不|别|没|讲解完|讲完|说完|介绍完|看完|讲解过|讲过|说过|介绍过|看过|刚才|刚刚|之前|前面那|已经讲|已经说|已经介绍|卖完|抢完|拍完|下架|售罄|断货|补货|拍了|买了|下单了|拍过|买过|明天|下次|下一场|改天|晚上|待会|等会|一会)/
/** 号码后面出现 = 不算 */
const BAD_AFTER =
  /(不讲|不说|不看|不介绍|不上|先不|不要|不用|别|讲解完|讲完|说完|介绍完|看完|讲解过|讲过|说过|介绍过|已经讲|已经说|补货|卖完|没货|抢完|抢光|卖光|拍完|下架|没有了|没了|售罄|断货|空了|已经拍)/
/** 反话分类：[原因, 号码前（窗口内）, 号码后（窗口内）] */
const CONTEXT_RULES: Array<[BlockReason, RegExp | null, RegExp | null]> = [
  // “是不是 8 号链接”是在确认，不算否定（下面按提问处理）；“特别 / 区别 / 别的”里的“别”不是否定
  [
    'negation',
    /((?<!是)不是|不要|不用|不讲|不说|不看|不介绍|不上|先不|暂时不|(?<!特|区|差|分|级|类|性|个|识|辨)别(?!人|的)|没)/,
    /(不讲|不说|不看|不介绍|不上|先不|不要|不用|(?<!特|区|差|分|级|类|性|个|识|辨)别(?!人|的))/
  ],
  [
    'finished',
    /(讲解完|讲完|说完|介绍完|看完|讲解过|讲过|说过|介绍过|看过|刚才|刚刚|之前|前面那|已经讲|已经说|已经介绍)/,
    /(讲解完|讲完|说完|介绍完|看完|讲解过|讲过|说过|介绍过|已经讲|已经说)/
  ],
  ['stock', /(卖完|抢完|拍完|下架|售罄|断货|补货)/, /(补货|卖完|没货|抢完|抢光|卖光|拍完|下架|没有了|没了|售罄|断货|空了|已经拍)/],
  ['bought', /(拍了|买了|下单了|拍过|买过)/, null],
  ['later', /(明天|下次|下一场|改天|晚上|待会|等会|一会)/, null]
]

/** 感谢、恭喜（号码前面整段里有就算） */
const THANKS = /(感谢|谢谢|多谢|恭喜)/g
/** “欢迎 … 下单”这类：单说“欢迎”是打招呼，不算 */
const WELCOME_ORDER = /欢迎.{0,8}?(下单|拍下|拍|购买|入手|带走|抢到|付款|支持)/g
/** 号码前面的订单播报 */
const ORDER_BEFORE = /(又一单|又出单|又拍|又下单|拍下|抢到|入手了|带走了|付款了)/g
/** 号码后面的订单播报 */
const ORDER_AFTER = /(又出单|出单了|又拍|又一单|拍了一单|下了一单|下单了|被拍|有人拍|又卖)/
/** 确认、复述观众的问题（号码前面整段里有就算） */
const CONFIRM_BEFORE =
  /(你问的是|你说的是|你是说|你要的是|你想要的是|想要的是|你是要|你是想|你想看|你要看|你问|是不是|是问|想问|问的是|说的是|有宝宝问|有人问|宝宝问|姐妹问|家人问|有人说|有宝宝说|有人要|有宝宝要|请问|问一下|哪个|哪一个)/g
/** 纯确认反问（“是吧 / 对吧 / 对吗 / 是吗 / 对不对”）：即使后面还有话，也是在跟观众核对号码 */
const CONFIRM_TAG_AFTER = /(?:是吧|对吧|对吗|是吗|对不对)/
/** 号码后面的提问语气、问价（先去掉“好吗 / 好不好”这类征求意见） */
const QUESTION_AFTER =
  /(吗|么|嘛|呢|是吧|对吧|对吗|是吗|对不对|是不是|有没有|多少钱|什么价|什么价格|啥价格|价格多少|价格是多少|多少|怎么样|怎么卖|几码|什么码|什么颜色|能不能|可不可以|是什么|是啥|啥)/
const POLITE_PROPOSAL = /(好吗|好不好|行吗|行不行|可以吗|好吧|好嘛)/g
/** 动作词前面是这些：另起的话，是主播自己要讲 */
const TURN_MARKER = /(我们|咱们|接下来|下面|现在|今天|那么|然后|那|好|来)$/
/** 动作词前面紧挨着这些：主语是观众 */
const VIEWER_SUBJECT = /(你|您|你们)(是|也|就|再|先|去|来|想|要|还)?(想|要)?$/
/** 拿不准的把握分：刚过默认门槛 0.6（降档靠 uncertain 标记，不靠这个分数） */
export const UNCERTAIN_CONFIDENCE = 0.65

/** 号码被挡掉 / 拿不准的原因 */
export type BlockReason =
  | 'negation'
  | 'finished'
  | 'stock'
  | 'bought'
  | 'later'
  /** 感谢、播报订单 */
  | 'thanks'
  /** 确认、复述观众的问题，问价 */
  | 'question'
  /** 动作词的主语是观众（谢谢你来看 8 号链接） */
  | 'viewer'
  /** 前一句是没说完的感谢、提问引子（stream.ts 判断） */
  | 'leadIn'
  | 'background'
  /** 正在讲解的就是这个号（index.ts 判断） */
  | 'current'

export const BLOCK_REASON_TEXT: Record<BlockReason, string> = {
  negation: '前后有否定（不是 / 不要 / 先不 …）',
  finished: '说的是已经讲过的',
  stock: '说的是卖完、下架、补货',
  bought: '说的是已经拍了、买了',
  later: '预告稍后讲解',
  thanks: '在感谢、播报订单',
  question: '在确认、复述观众的问题',
  viewer: '说的是观众要看、观众要买',
  leadIn: '前一句是没说完的感谢、提问',
  background: '重说时后台还没就绪',
  current: '正在讲解的就是这个商品'
}

/** 解析结果：比共用的 VoiceCommand 多一个 loose（没有动作词、靠宽松模式命中的）和 uncertain（拿不准的原因） */
export interface ParsedVoiceCommand extends VoiceCommand {
  loose?: boolean
  uncertain?: BlockReason
  /** 口令复核模型确认过（见 intentJudge.ts）：不再按“拿不准”降档 */
  modelConfirmed?: boolean
}

export interface BlockedMention {
  cartIndex: number
  reason: BlockReason
}

export interface VoiceAnalysis {
  command: ParsedVoiceCommand | null
  /** 只提到号码时用来撤销旧复核，不能单凭这个发起讲解。 */
  mentioned?: number
  /** 本句自身明确发出“稍后讲解 N 号”的预告（不含沿用上一句的预告拦截，避免连续提到该号时无限续期）。 */
  announcedLater?: number
  /** 提到了、但没算口令的号码（只记宽松模式下有“链接”说法、或者有动作词的） */
  blocked: BlockedMention[]
  /** 这句话里“N 号 + 链接说法”（链接 / 链 / 宝贝 / 商品 / 款）的号码，按出现顺序、不重复。给口令复核模型当候选 */
  candidates: number[]
  /** command 用的是原文哪个位置的号码 */
  commandAt?: number
}

/** 分句的标点（不含空格：识别结果常在数字两边加空格，那不是分句） */
const CLAUSE_BREAK = /[,，.。!！?？;；:：、…]/
const PUNCT_CHAR = new RegExp(PUNCT.source)

export interface NormalizeResult {
  text: string
  /** 改过错字没有；改过的把握分略降 */
  corrected: boolean
  /** 去掉标点后，原来分句标点所在的位置（在 text 里的下标）。错字替换都是等长的，位置不会变 */
  breaks: number[]
  /** 问号所在的位置（同上） */
  questions: number[]
}

export function normalizeText(raw: string): NormalizeResult {
  const { index: _index, ...rest } = normalizeWithIndex(raw)
  return rest
}

/** 多给一个 index：text 里每个字在原文里的下标 */
function normalizeWithIndex(raw: string): NormalizeResult & { index: number[] } {
  const half = toHalfWidthDigits(raw).toLowerCase()
  const breaks: number[] = []
  const questions: number[] = []
  const index: number[] = []
  let text = ''
  let next = 0
  for (const ch of half) {
    const at = next
    next += ch.length
    if (PUNCT_CHAR.test(ch)) {
      if (CLAUSE_BREAK.test(ch) && breaks[breaks.length - 1] !== text.length) breaks.push(text.length)
      if ((ch === '?' || ch === '？') && questions[questions.length - 1] !== text.length) questions.push(text.length)
      continue
    }
    for (let k = 0; k < ch.length; k++) index.push(at + k)
    text += ch
  }
  let corrected = false
  for (const [re, to] of TYPO_FIXES) {
    const fixed = text.replace(re, to)
    if (fixed !== text) corrected = true
    text = fixed
  }
  return { text, corrected, breaks, questions, index }
}

interface NumberHit {
  start: number
  /** “号”后面一个字的位置 */
  afterHao: number
  /** 链接说法结束的位置 */
  end: number
  cartIndex: number
  link: 'strong' | 'weak' | 'none'
  /** 号码后面跟的不是链接说法（“三号楼”）：本身不算，只用来接改口 */
  bad: boolean
}

function findNumberHits(text: string, breaks: number[] = []): NumberHit[] {
  const re = new RegExp(`([0-9]{1,3}|[${CN_NUMBER_CHARS}]{1,4})号`, 'g')
  const hits: NumberHit[] = []
  for (const m of text.matchAll(re)) {
    const start = m.index ?? 0
    const cartIndex = parseCnNumber(m[1] ?? '')
    if (cartIndex === null) continue
    if (DATE_PREFIX.test(text.slice(0, start))) continue
    const afterHao = start + m[0].length
    const hasBreakAfter = breaks.includes(afterHao)
    const rest = text.slice(afterHao)
    const strong = LINK_STRONG.exec(rest)
    const weak = strong || hasBreakAfter ? null : LINK_WEAK.exec(rest)
    let link: NumberHit['link'] = 'none'
    let end = afterHao
    let bad = false
    if (strong) {
      link = 'strong'
      end += strong[0].length
    } else if (weak) {
      link = 'weak'
      end += weak[0].length
    } else if (!hasBreakAfter && rest.length > 0 && BAD_AFTER_HAO.test(rest)) {
      // “三号楼”“3 号发货”“5 号线”“5 号电池”“5 号色”
      bad = true
    }
    hits.push({ start, afterHao, end, cartIndex, link, bad })
  }
  return hits
}

interface VerbHit {
  verb: string
  position: 'before' | 'after'
  gap: number
  /** 动作词在 text 里的起点 */
  at: number
}

function allIndexes(text: string, word: string): number[] {
  const out: number[] = []
  if (!word) return out
  let i = text.indexOf(word)
  while (i !== -1) {
    out.push(i)
    i = text.indexOf(word, i + 1)
  }
  return out
}

function verbUsable(text: string, verb: string, at: number): boolean {
  if (NEGATION.test(text.slice(Math.max(0, at - 2), at))) return false
  const next = text[at + verb.length]
  if (next === '完' || next === '过') return false
  const prev = at > 0 ? text[at - 1] : undefined
  if (verb === '上') {
    if (prev && SHANG_BAD_PREV.has(prev)) return false
    if (next && SHANG_BAD_NEXT.has(next)) return false
  } else if (verb === '看') {
    if (prev && KAN_BAD_PREV.has(prev)) return false
    if (next && KAN_BAD_NEXT.has(next)) return false
  } else if (verb === '讲') {
    if (prev && JIANG_BAD_PREV.has(prev)) return false
    if (next && JIANG_BAD_NEXT.has(next)) return false
  } else if (verb === '切') {
    if (prev && QIE_BAD_PREV.has(prev)) return false
    if (next && QIE_BAD_NEXT.has(next)) return false
  }
  return true
}

function findVerb(text: string, hit: NumberHit, verbs: string[]): VerbHit | null {
  let best: VerbHit | null = null
  for (const verb of verbs) {
    for (const at of allIndexes(text, verb)) {
      if (!verbUsable(text, verb, at)) continue
      const verbEnd = at + verb.length
      let candidate: VerbHit | null = null
      if (verbEnd <= hit.start) {
        const gapText = text.slice(verbEnd, hit.start)
        if (gapText.length > MAX_GAP_BEFORE) continue
        // 中间又出现了“号”，说明动作词属于前一个号码
        if (gapText.includes('号')) continue
        if (verb.length === 1 && !FILLER.test(gapText)) continue
        candidate = { verb, position: 'before', gap: gapText.length, at }
      } else if (at >= hit.end && !BEFORE_ONLY_VERBS.has(verb)) {
        const gapText = text.slice(hit.end, at)
        if (gapText.length > MAX_GAP_AFTER || !FILLER.test(gapText)) continue
        candidate = { verb, position: 'after', gap: gapText.length, at }
      }
      if (!candidate) continue
      if (
        !best ||
        (candidate.position === 'before' && best.position === 'after') ||
        (candidate.position === best.position && candidate.gap < best.gap) ||
        (candidate.position === best.position && candidate.gap === best.gap && candidate.verb.length > best.verb.length)
      ) {
        best = candidate
      }
    }
  }
  return best
}

const round2 = (n: number): number => Math.round(Math.min(1, Math.max(0, n)) * 100) / 100

/** 前一个号码后面紧跟的完结/否决谓语（无逗号连说“4号讲完了我们来看5号链接”时，只属于前一个号码，不算到后一个号码头上） */
const PREV_CLOSED =
  /^(?:已经|刚才|刚刚)?(?:(?:讲解?|介绍|过|说|看|卖|抢|拍)(?:完|过)|(?:先|暂时)?(?:不讲|不说|不看|不上|不要|不用)|(?:下架|售罄|断货|没货|没))了/

/** 号码前后的上下文：只看到相邻号码为止，免得别的号码的反话算到这个头上 */
function contextOf(text: string, hits: NumberHit[], i: number, breaks: number[]): { before: string; after: string } {
  const hit = hits[i]!
  // 也只看到同一分句为止：“讲完了，来看 5 号链接”里的“讲完”不算到 5 号头上
  const clauseStart = Math.max(0, ...breaks.filter((b) => b <= hit.start))
  const clauseEnd = Math.min(text.length, ...breaks.filter((b) => b >= hit.end))
  let prevEnd = Math.max(clauseStart, i > 0 ? hits[i - 1]!.end : 0)
  if (i > 0 && clauseStart <= hits[i - 1]!.end) {
    const closed = PREV_CLOSED.exec(text.slice(hits[i - 1]!.end, hit.start))
    if (closed) prevEnd = Math.max(prevEnd, hits[i - 1]!.end + closed[0].length)
  }
  const nextStart = Math.min(clauseEnd, i + 1 < hits.length ? hits[i + 1]!.start : text.length)
  return {
    before: text.slice(Math.max(prevEnd, hit.start - CONTEXT_WINDOW), hit.start),
    after: text.slice(hit.end, Math.min(nextStart, hit.end + CONTEXT_WINDOW))
  }
}

/** 正则在字符串里最后一次出现的结束位置；没有返回 -1 */
function lastMatchEnd(re: RegExp, text: string): number {
  let end = -1
  for (const m of text.matchAll(re)) end = (m.index ?? 0) + m[0].length
  return end
}

interface Respond {
  kind: 'thanks' | 'question'
  /** 引子在 text 里结束的位置；引子在号码后面时为 -1 */
  triggerEnd: number
}

/** 问句后紧跟完整陈述介绍/回答（自问自答式讲品，如“5 号链接多少钱？今天直播间拍只要 199”） */
function hasSelfAnswer(text: string, from: number, segEnd: number, questions: number[]): boolean {
  const tail = text.slice(from, segEnd)
  if (tail.length < 4) return false
  if (questions.some((q) => q > from && q <= segEnd)) return false
  if (QUESTION_AFTER.test(tail.replace(POLITE_PROPOSAL, ''))) return false
  if (ORDER_AFTER.test(tail)) return false
  if (lastMatchEnd(CONFIRM_BEFORE, tail) >= 0) return false
  if (lastMatchEnd(THANKS, tail) >= 0 || lastMatchEnd(WELCOME_ORDER, tail) >= 0 || lastMatchEnd(ORDER_BEFORE, tail) >= 0) return false
  return true
}

/** 这个号码是不是在回应观众（感谢、播报订单、确认问题）。看它自己那一段：前一个号码之后到后一个号码之前 */
function respondOf(text: string, hits: NumberHit[], i: number, breaks: number[], questions: number[]): Respond | null {
  const hit = hits[i]!
  const segStart = i > 0 ? hits[i - 1]!.end : 0
  const segEnd = i + 1 < hits.length ? hits[i + 1]!.start : text.length
  const pre = text.slice(segStart, hit.start)
  const thanksEnd = Math.max(lastMatchEnd(THANKS, pre), lastMatchEnd(WELCOME_ORDER, pre), lastMatchEnd(ORDER_BEFORE, pre))
  const confirmEnd = lastMatchEnd(CONFIRM_BEFORE, pre)
  // 两种都有时，取离号码近的那个
  if (thanksEnd >= 0 || confirmEnd >= 0) {
    return thanksEnd > confirmEnd ? { kind: 'thanks', triggerEnd: segStart + thanksEnd } : { kind: 'question', triggerEnd: segStart + confirmEnd }
  }
  // 号码自身紧跟问号（“8 号链接？”“哪个？8 号链接？”）
  if (questions.includes(hit.end)) return { kind: 'question', triggerEnd: -1 }
  // post 仅扫描号码后的当前分句（到下一个分句标点为止），避免后半句的商品介绍或语气词误伤开场口令
  const nextBreak = breaks.find((b) => b > hit.end && b < segEnd)
  const clauseEnd = nextBreak ?? segEnd
  const post = text.slice(hit.end, clauseEnd)
  if (ORDER_AFTER.test(post)) return { kind: 'thanks', triggerEnd: -1 }
  const postClean = post.replace(POLITE_PROPOSAL, '')
  const hasQuestion = QUESTION_AFTER.test(postClean) || questions.some((q) => q > hit.end && q <= clauseEnd)
  if (hasQuestion) {
    // 主播自问自答式介绍（如“5 号链接多少钱？今天直播间拍只要 199”“来 5 号链接，有加绒的吗？有的，皮里绒里都有”），
    // 且不是单纯向观众核对号码的确认反问（“是吧 / 对吧”），不算复述观众问题
    if (nextBreak !== undefined && !CONFIRM_TAG_AFTER.test(postClean) && hasSelfAnswer(text, nextBreak, segEnd, questions)) {
      return null
    }
    return { kind: 'question', triggerEnd: -1 }
  }
  return null
}

// “讲完了，我们来看”已经讲完；“马上讲解”“过一下”本身也不是预告。
const FINISH_THEN = /(?:讲解?|介绍|过|说)完(?!了).{0,18}(?:再|然后|马上)(?:给.{0,6})?(?:讲解?|过|介绍|看|切到)(?:一下)?(?:我们的?|咱们的?|这个)?$/
const ANNOUNCE = /(?:马上过(?:一下)?(?:我们的?|咱们的?|这个)?|(?:稍后|待会儿?|等会儿?|一会儿?).{0,8}(?:讲解?|过|介绍|看))$/
const IMMEDIATE = /(?:现在|直接|立刻)(?:给大家)?(?:讲解?|看|过|切到|上)(?:一下)?(?:我们的?|这个)?$/

/** 解析一句话；紧邻的前文只用于辨别被分句的预告。 */
export function analyzeVoiceCommand(raw: string, template: VoiceCommandTemplate, previous?: { tail: string; announced?: number }): VoiceAnalysis {
  const { text, corrected, breaks, questions, index } = normalizeWithIndex(raw)
  const blocked: BlockedMention[] = []
  if (!text) return { command: null, blocked, candidates: [] }

  // 停止口令优先：说了“停一下”就不管后面有没有号码
  for (const word of template.stopWords) {
    const w = normalizeText(word).text
    if (!w || !text.includes(w)) continue
    const at = text.indexOf(w)
    if (NEGATION.test(text.slice(Math.max(0, at - 2), at))) continue
    const short = text.length <= Math.max(STOP_SHORT_LEN, w.length + 4)
    return { command: { type: 'stop', text: raw, verb: word, confidence: short ? 0.95 : 0.55 }, blocked, candidates: [] }
  }

  const loose = template.looseExplain !== false
  const verbList = loose ? [...template.explainVerbs, ...LOOSE_EXTRA_VERBS] : template.explainVerbs
  const verbs = verbList.map((v) => normalizeText(v).text).filter(Boolean)
  const verbOriginal = new Map(verbList.map((v) => [normalizeText(v).text, v]))
  const hits = findNumberHits(text, breaks)
  let announced = previous?.announced
  let announcedLater: number | undefined
  const matched: Array<{ hit: NumberHit; verb: VerbHit | null; inherited: boolean; uncertain?: BlockReason }> = []
  let prev: { hit: NumberHit; verb: VerbHit | null } | null = null
  hits.forEach((hit, i) => {
    let verb = findVerb(text, hit, verbs)
    // 宽松模式：号码后面的动作词不跨标点（“感谢下单 3 号链接，我们来看 5 号链接”里的“来看”是 5 号的）
    if (loose && verb?.position === 'after' && breaks.some((b) => b >= hit.end && b <= verb!.at)) verb = null
    let inherited = false
    if (!verb && prev?.verb) {
      const between = text.slice(prev.hit.afterHao, hit.start)
      if (between.length <= MAX_CORRECTION_GAP && CORRECTION.test(between)) {
        verb = prev.verb
        inherited = true
      }
    }
    prev = { hit, verb }
    if (hit.bad) return
    const before = text.slice(0, hit.start)
    const lead = (previous?.tail ?? '') + before
    const after = text.slice(hit.end, hits[i + 1]?.start)
    const direct = verb?.position === 'before' && verb.gap === 0
    const freshLater = ANNOUNCE.test(lead) || FINISH_THEN.test(lead)
    if (!IMMEDIATE.test(before) && (freshLater || (announced === hit.cartIndex && !direct))) {
      announced = hit.cartIndex
      if (freshLater) announcedLater = hit.cartIndex
      blocked.push({ cartIndex: hit.cartIndex, reason: 'later' })
      return
    }
    // 句尾撤回或改口可能隔着逗号，不能只看句内窗口；流式中间结果刚出“，不对 / ，不”时也先拦下，避免抢跑旧号。
    if (
      /^(?:先)?(?:不|别|不要|不用)(?:讲|切|上)/.test(after) ||
      /^(?:不对|说错了?|错了|搞错了?|口误|不$|不是$)/.test(after) ||
      (hits[i + 1] && /^不是/.test(after))
    ) {
      blocked.push({ cartIndex: hit.cartIndex, reason: 'negation' })
      return
    }
    if (/(?:讲解?|过|介绍)完(?!了)/.test(after) || /(?:讲解?|过|介绍)完$/.test(before)) {
      blocked.push({ cartIndex: hit.cartIndex, reason: 'finished' })
      return
    }
    const relevant = Boolean(verb) || hit.link !== 'none'
    const block = (reason: BlockReason): void => {
      if (relevant) blocked.push({ cartIndex: hit.cartIndex, reason })
    }
    const ctx = contextOf(text, hits, i, breaks)
    for (const [reason, before, after] of CONTEXT_RULES) {
      if (!loose && reason !== 'negation' && reason !== 'later') continue
      if ((before && before.test(ctx.before)) || (after && after.test(ctx.after))) {
        if (reason === 'later') announcedLater = hit.cartIndex
        return block(reason)
      }
    }
    if (!loose) {
      if (verb) matched.push({ hit, verb, inherited })
      return
    }
    const respond = respondOf(text, hits, i, breaks, questions)
    if (!respond) {
      if (verb) matched.push({ hit, verb, inherited })
      else if (hit.link === 'strong') matched.push({ hit, verb: null, inherited: false })
      return
    }
    if (!verb) return block(respond.kind)
    // 有动作词：看是不是主播另起一句要讲
    const beforeVerb = text.slice(0, verb.at)
    if (VIEWER_SUBJECT.test(beforeVerb)) return block('viewer')
    if (verb.position === 'before' && respond.triggerEnd >= 0 && verb.at >= respond.triggerEnd) {
      const between = text.slice(respond.triggerEnd, verb.at)
      const newClause = breaks.some((b) => b >= respond.triggerEnd && b <= verb.at) || TURN_MARKER.test(between)
      if (newClause) {
        matched.push({ hit, verb, inherited })
        return
      }
    }
    matched.push({ hit, verb, inherited, uncertain: respond.kind })
  })
  const last = matched[matched.length - 1]
  // 模型能纠正一般的误判，但不能把明确的预告、否定或已讲完的商品重新放行。
  const excluded = new Set(blocked.filter((b) => ['later', 'negation', 'finished'].includes(b.reason)).map((b) => b.cartIndex))
  if (last) excluded.delete(last.hit.cartIndex)
  const candidates = [...new Set(hits.filter((h) => !h.bad && h.link !== 'none' && !excluded.has(h.cartIndex)).map((h) => h.cartIndex))]
  if (!last) return { command: null, blocked, candidates, mentioned: hits.filter((h) => !h.bad).at(-1)?.cartIndex, ...(announcedLater !== undefined ? { announcedLater } : {}) }

  const { hit, verb, inherited, uncertain } = last
  let confidence: number
  if (!verb) {
    confidence = LOOSE_BASE_CONFIDENCE
  } else {
    confidence = inherited ? 0.5 : 0.55
    if (hit.link === 'strong') confidence += 0.3
    else if (hit.link === 'weak') confidence += 0.15
    if (verb.position === 'before') confidence += verb.gap === 0 ? 0.15 : verb.gap <= 2 ? 0.1 : 0
    if (verb.verb.length >= 2) confidence += 0.05
  }
  // 先封顶再扣分，扣分项才看得出来
  confidence = Math.min(1, confidence)
  if (corrected) confidence -= 0.05
  if (new Set(hits.map((h) => h.cartIndex)).size > 1) confidence -= 0.1
  if (text.length > 30) confidence -= 0.05
  if (uncertain) confidence = Math.min(confidence, UNCERTAIN_CONFIDENCE)
  // 后面又有号码被挡掉的，不算（只留比命中晚说的那些，前面的照记）
  const blockedRest = blocked.filter((b) => b.cartIndex !== hit.cartIndex)

  const command: ParsedVoiceCommand = !verb
    ? { type: 'explain', text: raw, verb: LOOSE_EXPLAIN_VERB, cartIndex: hit.cartIndex, confidence: round2(confidence), loose: true }
    : { type: 'explain', text: raw, verb: verbOriginal.get(verb.verb) ?? verb.verb, cartIndex: hit.cartIndex, confidence: round2(confidence) }
  if (uncertain) command.uncertain = uncertain
  return { command, blocked: blockedRest, candidates, commandAt: index[hit.start] }
}

/** 一句话里的一个号码。位置都是原文下标 */
export interface NumberMention {
  cartIndex: number
  /** 第几个号码，从 0 数 */
  ordinal: number
  /** 去掉标点以后在第几个字：识别后来才补上标点时，这个位置不会变 */
  pos: number
  start: number
  /** 链接说法结束的位置 */
  end: number
  /** 带“链接”这类说法 */
  link: boolean
  /** 带“链接”这类说法，或者有动作词：可能是口令。只是顺口带到的数字为 false */
  relevant: boolean
  /** 号码后面又说了几个字（不算标点） */
  after: number
  /** 号码后面说完了的小句一共几个字：标点紧跟着号码是 0，后面还没有标点是 -1 */
  closed: number
}

/** 按出现顺序找出这句话里的号码（“三号楼”“12 月 3 号”这类不算）。只管位置，不判断是不是要讲 */
export function locateNumbers(raw: string, template: VoiceCommandTemplate): NumberMention[] {
  const { text, breaks, index } = normalizeWithIndex(raw)
  const verbs = (template.looseExplain !== false ? [...template.explainVerbs, ...LOOSE_EXTRA_VERBS] : template.explainVerbs).map((v) => normalizeText(v).text).filter(Boolean)
  return findNumberHits(text, breaks)
    .filter((h) => !h.bad)
    .map((h, ordinal) => ({
      cartIndex: h.cartIndex,
      ordinal,
      pos: h.start,
      start: index[h.start]!,
      end: index[h.end - 1]! + 1,
      link: h.link !== 'none',
      relevant: h.link !== 'none' || findVerb(text, h, verbs) !== null,
      after: text.length - h.end,
      closed: Math.max(-1, ...breaks.map((b) => b - h.end))
    }))
}

/**
 * 单独成一小句的停止口令（“……鞋底特别软，停一下，”）。
 * 主播一口气说几十秒不断句时，整句太长，上面按整句长短给的把握分永远不够，喊了停也听不到，所以按小句再找一遍。
 * 小句里除了停止词最多多两个字：“我们先停一下给大家讲讲”这种聊天不算。closed：小句后面已经有标点。
 */
export function findStopClauses(raw: string, template: VoiceCommandTemplate): Array<{ word: string; clause: string; closed: boolean }> {
  const { text, breaks } = normalizeText(raw)
  const words = template.stopWords.map((word) => ({ word, w: normalizeText(word).text })).filter((x) => x.w)
  const cuts = [0, ...breaks.filter((b) => b > 0 && b < text.length), text.length]
  return cuts.slice(1).flatMap((end, i) => {
    const clause = text.slice(cuts[i], end)
    const hit = words.find(({ w }) => {
      const at = clause.indexOf(w)
      return at >= 0 && clause.length <= w.length + 2 && !NEGATION.test(clause.slice(0, at))
    })
    return hit ? [{ word: hit.word, clause, closed: breaks.includes(end) }] : []
  })
}

export function parseVoiceCommand(raw: string, template: VoiceCommandTemplate): ParsedVoiceCommand | null {
  return analyzeVoiceCommand(raw, template).command
}

/** 一句话说到一半就被识别切开的引子（“你问的是”“感谢张姐下单”）：没有号码，最后一段是感谢、播报订单或确认问题 */
const LEAD_IN_ORDER_END = /(下单|拍下|拍|买|入手|带走|抢到|付款|支持)了?$/
const LEAD_IN_MAX_LEN = 10

export function isRespondLeadIn(raw: string): boolean {
  const { text, breaks } = normalizeText(raw)
  if (!text) return false
  if (findNumberHits(text, breaks).some((h) => !h.bad)) return false
  const lastBreak = breaks.filter((b) => b < text.length).pop() ?? 0
  const tail = text.slice(lastBreak)
  if (tail.length > LEAD_IN_MAX_LEN) return false
  if (CONFIRM_BEFORE.test(tail)) {
    CONFIRM_BEFORE.lastIndex = 0
    return true
  }
  CONFIRM_BEFORE.lastIndex = 0
  if (/(感谢|谢谢|多谢|恭喜)/.test(tail)) return true
  return LEAD_IN_ORDER_END.test(tail) && /(欢迎|又)/.test(tail)
}
