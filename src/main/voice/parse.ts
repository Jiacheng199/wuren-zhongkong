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
 * 8. 观众问答式的复述（“3 号链接多少钱”“有宝宝问 3 号链接”）：没有动作词的不算，有动作词的照算。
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
const LINK_WEAK = /^(的)?(宝贝|商品|产品|款|小黄车)/
/** 号码后面紧跟这些也可以（句子到头、语气词、或者紧接着动作词） */
const AFTER_OK_CHARS = new Set('吧啊呀哈了哦嘛呢来给上讲看弹切置'.split(''))
/** 动作词和号码之间允许夹的虚词（单字动作词只允许夹这些） */
const FILLER = /^(一下|下|咱们|我们|大家|给|把|到|这个|那个|咱|的|再|先|来|去|赶紧|马上)*$/
/** 动作词前面出现这些 = 否定 */
const NEGATION = /(不|别|没|甭|不要|不用)$/
/** 数字前面紧挨着这些 = 日期、序数，不算号码 */
const DATE_PREFIX = /(月|年|期|第)$/
/** “上”这个单字动作词前后的组合词（“晚上”“上次”“上架”），不算动作 */
const SHANG_BAD_PREV = new Set('晚早马身楼线路桌网'.split(''))
/** 改口：“3 号，不对，5 号链接”。前一个号码的动作词顺延给后一个 */
const CORRECTION = /(不对|不是|错了|说错|口误|搞错)/
const MAX_CORRECTION_GAP = 8
const SHANG_BAD_NEXT = new Set('架次面个边午周线回期班车楼去来'.split(''))

/** 宽松模式下没有动作词时 verb 填这个；界面显示它，自动档据此不自动执行 */
export const LOOSE_EXPLAIN_VERB = '提到链接'
/** 宽松模式额外认的动作词（用户配置里已有的不动，只是多认这些） */
export const LOOSE_EXTRA_VERBS = ['介绍', '看一下', '看看', '说一下', '讲一下', '聊一下', '来到']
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
/** 问答式复述：没有动作词时不算 */
const QUESTION_BEFORE = /(问|请问)/
const QUESTION_AFTER = /(多少钱|什么价|价格|多少|吗|呢|有没有|怎么样|怎么卖|几码|什么码|什么颜色|能不能|可不可以|是什么|是啥|啥)/

/** 解析结果：比共用的 VoiceCommand 多一个 loose（没有动作词、靠宽松模式命中的） */
export interface ParsedVoiceCommand extends VoiceCommand {
  loose?: boolean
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
}

export function normalizeText(raw: string): NormalizeResult {
  const half = toHalfWidthDigits(raw).toLowerCase()
  const breaks: number[] = []
  let text = ''
  for (const ch of half) {
    if (PUNCT_CHAR.test(ch)) {
      if (CLAUSE_BREAK.test(ch) && breaks[breaks.length - 1] !== text.length) breaks.push(text.length)
      continue
    }
    text += ch
  }
  let corrected = false
  for (const [re, to] of TYPO_FIXES) {
    const next = text.replace(re, to)
    if (next !== text) corrected = true
    text = next
  }
  return { text, corrected, breaks }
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

function findNumberHits(text: string): NumberHit[] {
  const re = new RegExp(`([0-9]{1,3}|[${CN_NUMBER_CHARS}]{1,4})号`, 'g')
  const hits: NumberHit[] = []
  for (const m of text.matchAll(re)) {
    const start = m.index ?? 0
    const cartIndex = parseCnNumber(m[1] ?? '')
    if (cartIndex === null) continue
    if (DATE_PREFIX.test(text.slice(0, start))) continue
    const afterHao = start + m[0].length
    const rest = text.slice(afterHao)
    const strong = LINK_STRONG.exec(rest)
    const weak = strong ? null : LINK_WEAK.exec(rest)
    let link: NumberHit['link'] = 'none'
    let end = afterHao
    let bad = false
    if (strong) {
      link = 'strong'
      end += strong[0].length
    } else if (weak) {
      link = 'weak'
      end += weak[0].length
    } else if (rest.length > 0 && !AFTER_OK_CHARS.has(rest[0]!)) {
      // “三号楼”“3 号发货”“5 号线”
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
  if (verb === '上') {
    const prev = at > 0 ? text[at - 1] : undefined
    if (prev && SHANG_BAD_PREV.has(prev)) return false
    if (next && SHANG_BAD_NEXT.has(next)) return false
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
        candidate = { verb, position: 'before', gap: gapText.length }
      } else if (at >= hit.end) {
        const gapText = text.slice(hit.end, at)
        if (gapText.length > MAX_GAP_AFTER || !FILLER.test(gapText)) continue
        candidate = { verb, position: 'after', gap: gapText.length }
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

/** 号码前后的上下文：只看到相邻号码为止，免得别的号码的反话算到这个头上 */
function contextOf(text: string, hits: NumberHit[], i: number, breaks: number[]): { before: string; after: string } {
  const hit = hits[i]!
  // 也只看到同一分句为止：“讲完了，来看 5 号链接”里的“讲完”不算到 5 号头上
  const clauseStart = Math.max(0, ...breaks.filter((b) => b <= hit.start))
  const clauseEnd = Math.min(text.length, ...breaks.filter((b) => b >= hit.end))
  const prevEnd = Math.max(clauseStart, i > 0 ? hits[i - 1]!.end : 0)
  const nextStart = Math.min(clauseEnd, i + 1 < hits.length ? hits[i + 1]!.start : text.length)
  return {
    before: text.slice(Math.max(prevEnd, hit.start - CONTEXT_WINDOW), hit.start),
    after: text.slice(hit.end, Math.min(nextStart, hit.end + CONTEXT_WINDOW))
  }
}

export function parseVoiceCommand(raw: string, template: VoiceCommandTemplate): ParsedVoiceCommand | null {
  const { text, corrected, breaks } = normalizeText(raw)
  if (!text) return null

  // 停止口令优先：说了“停一下”就不管后面有没有号码
  for (const word of template.stopWords) {
    const w = normalizeText(word).text
    if (!w || !text.includes(w)) continue
    const at = text.indexOf(w)
    if (NEGATION.test(text.slice(Math.max(0, at - 2), at))) continue
    const short = text.length <= Math.max(STOP_SHORT_LEN, w.length + 4)
    return { type: 'stop', text: raw, verb: word, confidence: short ? 0.95 : 0.55 }
  }

  const loose = template.looseExplain !== false
  const verbList = loose ? [...template.explainVerbs, ...LOOSE_EXTRA_VERBS] : template.explainVerbs
  const verbs = verbList.map((v) => normalizeText(v).text).filter(Boolean)
  const verbOriginal = new Map(verbList.map((v) => [normalizeText(v).text, v]))
  const hits = findNumberHits(text)
  const matched: Array<{ hit: NumberHit; verb: VerbHit | null; inherited: boolean }> = []
  let prev: { hit: NumberHit; verb: VerbHit | null } | null = null
  hits.forEach((hit, i) => {
    let verb = findVerb(text, hit, verbs)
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
    if (!loose) {
      if (verb) matched.push({ hit, verb, inherited })
      return
    }
    const ctx = contextOf(text, hits, i, breaks)
    if (BAD_BEFORE.test(ctx.before) || BAD_AFTER.test(ctx.after)) return
    if (verb) {
      matched.push({ hit, verb, inherited })
    } else if (hit.link === 'strong' && !QUESTION_BEFORE.test(ctx.before) && !QUESTION_AFTER.test(ctx.after)) {
      matched.push({ hit, verb: null, inherited: false })
    }
  })
  const last = matched[matched.length - 1]
  if (!last) return null

  const { hit, verb, inherited } = last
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

  if (!verb) return { type: 'explain', text: raw, verb: LOOSE_EXPLAIN_VERB, cartIndex: hit.cartIndex, confidence: round2(confidence), loose: true }
  return {
    type: 'explain',
    text: raw,
    verb: verbOriginal.get(verb.verb) ?? verb.verb,
    cartIndex: hit.cartIndex,
    confidence: round2(confidence)
  }
}
