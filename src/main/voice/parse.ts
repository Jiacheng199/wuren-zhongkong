/**
 * 号码口令解析（纯函数，不碰时间、不碰网络）。
 *
 * 第一版只认“动作词 + N 号链接”，例如“讲解 3 号链接”“弹一下三号链接”“带大家看一下 12 号链接”。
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

export interface NormalizeResult {
  text: string
  /** 改过错字没有；改过的把握分略降 */
  corrected: boolean
}

export function normalizeText(raw: string): NormalizeResult {
  let text = toHalfWidthDigits(raw).toLowerCase().replace(PUNCT, '')
  let corrected = false
  for (const [re, to] of TYPO_FIXES) {
    const next = text.replace(re, to)
    if (next !== text) corrected = true
    text = next
  }
  return { text, corrected }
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

export function parseVoiceCommand(raw: string, template: VoiceCommandTemplate): VoiceCommand | null {
  const { text, corrected } = normalizeText(raw)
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

  const verbs = template.explainVerbs.map((v) => normalizeText(v).text).filter(Boolean)
  const verbOriginal = new Map(template.explainVerbs.map((v) => [normalizeText(v).text, v]))
  const hits = findNumberHits(text)
  const matched: Array<{ hit: NumberHit; verb: VerbHit; inherited: boolean }> = []
  let prev: { hit: NumberHit; verb: VerbHit | null } | null = null
  for (const hit of hits) {
    let verb = findVerb(text, hit, verbs)
    let inherited = false
    if (!verb && prev?.verb) {
      const between = text.slice(prev.hit.afterHao, hit.start)
      if (between.length <= MAX_CORRECTION_GAP && CORRECTION.test(between)) {
        verb = prev.verb
        inherited = true
      }
    }
    if (verb && !hit.bad) matched.push({ hit, verb, inherited })
    prev = { hit, verb }
  }
  const last = matched[matched.length - 1]
  if (!last) return null

  const { hit, verb, inherited } = last
  let confidence = inherited ? 0.5 : 0.55
  if (hit.link === 'strong') confidence += 0.3
  else if (hit.link === 'weak') confidence += 0.15
  if (verb.position === 'before') confidence += verb.gap === 0 ? 0.15 : verb.gap <= 2 ? 0.1 : 0
  if (verb.verb.length >= 2) confidence += 0.05
  // 先封顶再扣分，扣分项才看得出来
  confidence = Math.min(1, confidence)
  if (corrected) confidence -= 0.05
  if (new Set(hits.map((h) => h.cartIndex)).size > 1) confidence -= 0.1
  if (text.length > 30) confidence -= 0.05

  return {
    type: 'explain',
    text: raw,
    verb: verbOriginal.get(verb.verb) ?? verb.verb,
    cartIndex: hit.cartIndex,
    confidence: round2(confidence)
  }
}
