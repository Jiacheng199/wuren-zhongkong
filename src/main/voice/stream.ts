/**
 * 流式识别结果 → 口令。
 *
 * 语音识别对同一句话会不断给出“中间结果”，最后给一次“最终结果”。规则：
 * 1. 同一句话（sentenceId 相同）里说的同一个号码最多触发一次，后面的中间结果、最终结果都不再触发它。
 *    主播常常一口气说一分多钟不断句，所以后面又说到别的号码时可以再触发（改口、换品），见 mentions.ts。
 * 2. 最终结果解析出口令（把握分够）就触发。
 * 3. 为了快，中间结果也可以提前触发：同一个口令（同动作、同号码）在连续 stableInterims 次中间结果里
 *    都解析出来，才算“说稳了”。号码后面必须已经出现“号”才会被认出（见 parse.ts），
 *    所以不会把“讲解一……”提前当成 1 号；连续两次一致再防一手识别中途改字。
 * 4. 提前触发后，最终结果如果解析出不同的口令（比如中途“3 号”变成了“13 号”），不再触发第二次，
 *    只回调 onMismatch 让上层告警，由运营看着处理。宁可少做，不要连做两次。
 *    打开模型复核时，改过的数字当成新说的号码再问一次模型（midSentence.ts），模型说要讲才再切。
 * 5. 识别服务有时会把一句话切成两句，所以跨句也去重：同一个讲解口令 crossSentenceDedupeMs 内只触发一次。
 *    停止口令不去重（多停一次没有坏处）。
 * 6. 一句话里说了两个号码时取后一个，规则在 parse.ts。
 * 7. 宽松命中（没有动作词）和拿不准的（uncertain，见 parse.ts 第 8 条）不能刚听到号码就触发，要等一句话说完，
 *    或者号码后面的小句说完了（heardEnough）：“3 号链接……卖完了”“3 号链接，……有没有加绒的”都要等得到后半句。
 * 8. 识别把一句话切成两句（“你问的是”｜“8 号链接吗”，“感谢张姐下单”｜“8 号链接”）：前一句的最终结果是
 *    没说完的感谢、提问引子（parse.ts 的 isRespondLeadIn），而且后一句在 leadInMs（默认 3 秒）内开始，
 *    后一句没有动作词的不算，有动作词的标成拿不准（uncertain: 'leadIn'）。前一句只能用来否决，不能用来凑出口令。
 *    时间用识别结果里的 at（识别那层用注入的时钟打的）。
 * 9. 句子很长时只解析最后一个号码附近的一段（focusWindow）。停止口令按小句另找一遍（findStopClauses）：
 *    按整句长短给把握分的话，说了几十秒以后再喊停就听不到了。小句后面还没有标点时，停住半秒没往下说才算。
 */
import type { VoiceCommand, VoiceCommandTemplate } from '@shared/types'
import { analyzeVoiceCommand, findStopClauses, isRespondLeadIn, locateNumbers, normalizeText, UNCERTAIN_CONFIDENCE, type BlockedMention, type BlockReason, type NumberMention, type ParsedVoiceCommand } from './parse'
import { createMentionTracker, focusWindow, type MentionTracker, type SeenMention } from './mentions'

export interface AsrResult {
  /** 同一句话的中间结果和最终结果用同一个 id */
  sentenceId: string
  text: string
  isFinal: boolean
  /** 毫秒时间戳 */
  at: number
}

export interface CommandStreamOptions {
  getTemplate: () => VoiceCommandTemplate
  /** 把握分低于这个不触发，默认 0.6 */
  minConfidence?: number
  /** 中间结果连续几次一致才提前触发；0 表示只认最终结果。默认 2 */
  stableInterims?: number
  /** 默认 5000 */
  crossSentenceDedupeMs?: number
  /** 前一句是引子时，后一句多久以内开始算接着说的。默认 3000 */
  leadInMs?: number
  onMismatch?: (fired: VoiceCommand, final: VoiceCommand | null, result: AsrResult) => void
}

export interface FiredCommand {
  command: ParsedVoiceCommand
  sentenceId: string
  /** 是不是由中间结果提前触发的 */
  early: boolean
  at: number
  /** 主播说出这个号码的时间（第一次识别出来），算用时从这里起 */
  spokenAt?: number
}

interface SentenceState extends Omit<SentenceVerdict, 'skipped'> {
  lastKey?: string
  stable: number
  /** 这句话第一次出现的时间 */
  firstAt?: number
  /** 同号口令按第一次听到号码时判断，切到后台后补来的终句不算重说 */
  blockedThrough?: Map<number, number>
  tracker: MentionTracker
  /** 触发过的是哪个号码（SeenMention.id）、什么时候触发的 */
  firedId?: number
  firedAt?: number
  /** 每个号码最后一次判断时为什么没算，按编号记：后面的话太长、它已经不在判断的那一段里时还查得到 */
  why: Map<number, BlockedMention & { spokenAt: number }>
  /** 已经触发过几个单独成句的停止口令 */
  stops: number
  lastStop?: string
  /** 从什么时候起听到的一直是 lastStop */
  lastStopAt?: number
}

/** 一句话的结论：触发了什么、哪些号码没算以及原因（给日志、话术记录用） */
export interface SentenceVerdict {
  mentioned?: number
  deduped?: number
  fired?: ParsedVoiceCommand
  blocked: BlockedMention[]
  candidates: number[]
  /** 判断用的那一段（句子不长就是整句） */
  text: string
  /** 整句一共几个字（不算标点） */
  length: number
  /** 这句话里的号码 */
  mentions: SeenMention[]
  /** 最后说到的那个号码：判断围着它 */
  focus?: SeenMention
  /** 整句话里提到了但没算的号码（blocked 只有判断的那一段里的），带说出来的时间 */
  skipped: Array<BlockedMention & { spokenAt: number }>
  /** 按规则现在会怎么做（还没触发也有），和它用的是哪个号码 */
  rule?: ParsedVoiceCommand
  ruleMention?: SeenMention
}

const MAX_TRACKED_SENTENCES = 50
export const DEDUPE_MS = 5000
/** 长句里喊停，后面还没有标点：过这么久都没有往下说，才当成真的在喊停（“停一下给大家讲讲”不算） */
const STOP_SETTLE_MS = 500

const keyOf = (cmd: VoiceCommand): string => `${cmd.type}:${cmd.cartIndex ?? ''}`

/**
 * 号码后面说得够多了：规则要看到号码后面那个小句的末尾（“七号链接，这双加绒的高帮的有加绒的吗”），所以得等它说完。
 * 号码后面紧跟着的逗号不算说完（closed 是 0）。一直没有标点的，说了 25 个字也不再等
 */
export const heardEnough = (m: NumberMention): boolean => (m.after >= 12 && m.closed > 0) || m.after >= 25
/** 拿来对比、并列着说的（“跟 6 号链接一样”“5 号或者 6 号链接”）：没有动作词时不提前触发，等整句说完 */
const COMPARE_BEFORE = /(比|跟|和|像|不如|除了|或者|还是|以及)(?:我们|咱们)?(?:的|这个|那个|这款|那款)*$/
const COMPARE_AFTER = /^.{0,8}(比|同款|一样|区别|相比|差不多)/
export function soundsLikeCompare(raw: string, m: Pick<NumberMention, 'start' | 'end'>): boolean {
  return COMPARE_BEFORE.test(normalizeText(raw.slice(0, m.start)).text) || COMPARE_AFTER.test(normalizeText(raw.slice(m.end)).text)
}

/** 号码后面紧跟着的这些话，规则按小句看不全（“7 号链接，已经卖完了”“7 号链接待会再讲”） */
const TAIL_DOUBTS: Array<[BlockReason, RegExp]> = [
  // “卖完就没有了”“拍完记得截图”“抢完不补货”“上次说过它很暖和”是在催单、在介绍，不算
  ['stock', /卖完(?!就)|没有?货|抢完(?![就不])|抢光|卖光|拍完(?!就|记得|截图)|下架|售罄|断货|(?<!不)补货|(?<!就)没有了/],
  ['finished', /(讲|说|介绍|过|看)完(?!就|尺码)|(?<!上次|之前)(讲|说|介绍)过(?!很多|好多)/],
  ['later', /待会|等会|等一会|一会儿?再|稍后|下次|明天(再|讲|给|上)/],
  ['negation', /先不|不讲(?![究价虚])|不说|不介绍/],
  ['question', /吗|是吧|对吧|对不对|是不是|多少钱|有没有|能不能/],
  ['thanks', /出单|订单|下单了|秒了|出库|那位|[午天刚]拍的(?![今明]天就)|拍好了|付了款|[出拍下卖走]了[0-9一二两三四五六七八九十]+[单双]|被拍|付款|成交|拍了(?![今明就马立以之直])|(?<!没)抢到|备注[好了]|[你您们]备注|留一双|发出去|感谢|谢谢|恭喜/]
]
/** 号码后面十个字里有哪些让人拿不准的话（说到别的号码的那一小句不算）。只用来多听一会儿、再问一次或改成出卡片，不拿它当命中 */
export function tailDoubts(raw: string, m: Pick<NumberMention, 'end'>): BlockReason[] {
  const rest = raw.slice(m.end)
  const next = rest.search(/[0-9一二两三四五六七八九十]{1,4} ?号/)
  const own = next < 0 ? rest : rest.slice(0, next).replace(/[，,。！!？?；;][^，,。！!？?；;]*$/, '')
  const tail = normalizeText(own).text.slice(0, 10).replace(/好吗|好不好|行吗|可以吗/g, '')
  return TAIL_DOUBTS.filter(([, re]) => re.test(tail)).map(([reason]) => reason)
}

export interface PushOptions {
  /** 前台拦下、后台还没就绪的确认卡号码 */
  blockedRepeat?: number
  /** 由模型复核：中间结果只判断不触发（什么时候问模型由 index.ts 定），等真正交给引擎再记去重。 */
  review?: boolean
  /** 页面上正在讲解的（或正要换过去的）序号 */
  current?: number
  /** 只认停止口令：讲解口令当作没听到（不算触发、不占跨句去重的时间） */
  onlyStop?: boolean
}

export interface CommandStream {
  /** 喂一条识别结果；要触发时返回口令，否则 null */
  push(result: AsrResult, opts?: PushOptions): FiredCommand | null
  /** 这句话的结论；最终结果 push 之后再查 */
  verdictOf(sentenceId: string): SentenceVerdict | undefined
  markSubmitted(cartIndex: number, at: number): void
  /** 复核过、已经交给引擎了：这句话后面再说这个号不再触发 */
  markFired(sentenceId: string, command: ParsedVoiceCommand, mentionId: number | undefined, at: number): void
  /** 交给引擎以后又收回来了：当作没触发过 */
  takeBack(sentenceId: string): void
  /** 这个号刚交给引擎过（跨句去重的时间内） */
  isDuplicate(cartIndex: number, at: number): boolean
  /** 清除去重记录（暂停拦截未真正提交，或恢复运行时避免吞掉紧邻的新口令） */
  clearDedupe(cartIndex?: number): void
  reset(): void
}

export function createCommandStream(options: CommandStreamOptions): CommandStream {
  const minConfidence = options.minConfidence ?? 0.6
  const stableInterims = options.stableInterims ?? 2
  const dedupeMs = options.crossSentenceDedupeMs ?? DEDUPE_MS
  const leadInMs = options.leadInMs ?? 3000
  /** 上一句说完的话：是不是引子、什么时候说完的 */
  let lastFinal: { sentenceId: string; at: number; leadIn: boolean; tail: string } | null = null
  let announcement: { cartIndex: number; at: number } | undefined
  const sentences = new Map<string, SentenceState>()
  const lastFiredAt = new Map<string, number>()
  const duplicate = (key: string, at: number): boolean => {
    const prev = lastFiredAt.get(key)
    return prev !== undefined && at - prev < dedupeMs
  }

  const stateOf = (id: string): SentenceState => {
    let s = sentences.get(id)
    if (!s) {
      s = { stable: 0, blocked: [], candidates: [], text: '', length: 0, mentions: [], tracker: createMentionTracker(), why: new Map(), stops: 0 }
      sentences.set(id, s)
      if (sentences.size > MAX_TRACKED_SENTENCES) {
        const oldest = sentences.keys().next().value
        if (oldest !== undefined) sentences.delete(oldest)
      }
    }
    return s
  }

  return {
    markSubmitted(cartIndex, at) {
      // 中间换过别的号，再说回来就不是识别切句造成的重复了
      for (const key of lastFiredAt.keys()) if (key !== `explain:${cartIndex}`) lastFiredAt.delete(key)
      lastFiredAt.set(`explain:${cartIndex}`, at)
    },
    isDuplicate: (cartIndex, at) => duplicate(`explain:${cartIndex}`, at),
    clearDedupe(cartIndex) {
      if (cartIndex === undefined) lastFiredAt.clear()
      else lastFiredAt.delete(`explain:${cartIndex}`)
    },
    markFired(sentenceId, command, mentionId, at) {
      const s = stateOf(sentenceId)
      s.fired = command
      s.firedId = mentionId
      s.firedAt = at
    },
    takeBack(sentenceId) {
      const s = stateOf(sentenceId)
      if (s.fired?.cartIndex !== undefined) lastFiredAt.delete(`explain:${s.fired.cartIndex}`)
      s.fired = undefined
    },
    push(result, opts) {
      const s = stateOf(result.sentenceId)
      const template = options.getTemplate()
      const firstAt = (s.firstAt ??= result.at)
      s.length = normalizeText(result.text).text.length
      s.mentions = s.tracker.update(locateNumbers(result.text, template), result.at)
      s.focus = s.mentions.filter((m) => m.relevant).at(-1)
      const [from, to] = s.focus ? focusWindow(result.text, s.focus, s.mentions) : [0, result.text.length]
      s.text = result.text.slice(from, to)
      const adjacent = (at: number) => firstAt >= at && firstAt - at <= leadInMs
      // 前一句只管紧接着它说的话：这一段不是从句子开头起的，就跟前一句没关系了
      const previous = from === 0 && lastFinal && lastFinal.sentenceId !== result.sentenceId && adjacent(lastFinal.at) ? lastFinal : null
      const analysis = analyzeVoiceCommand(s.text, template, {
        tail: previous?.tail ?? '',
        announced: from === 0 && announcement && adjacent(announcement.at) ? announcement.cartIndex : undefined
      })
      let parsed = analysis.command
      s.mentioned = parsed?.cartIndex ?? analysis.mentioned
      s.blocked = analysis.blocked
      s.candidates = analysis.candidates
      const commandMention = analysis.commandAt !== undefined ? s.mentions.find((m) => m.start === from + analysis.commandAt!) : undefined
      if (opts?.blockedRepeat !== undefined) (s.blockedThrough ??= new Map()).set(opts.blockedRepeat, result.at)
      for (const [cartIndex, at] of s.blockedThrough ?? []) {
        if (commandMention?.cartIndex === cartIndex && commandMention.spokenAt > at) continue
        s.candidates = s.candidates.filter((n) => n !== cartIndex)
        if (parsed?.cartIndex === cartIndex) {
          s.blocked.push({ cartIndex, reason: 'background' })
          parsed = null
        }
      }
      // 前一句是没说完的感谢、提问：这句的讲解口令没有动作词就不算，有动作词标成拿不准
      if (parsed?.type === 'explain' && previous?.leadIn) {
        if (parsed.loose) {
          if (parsed.cartIndex !== undefined) s.blocked = [...s.blocked, { cartIndex: parsed.cartIndex, reason: 'leadIn' }]
          parsed = null
        } else if (!parsed.uncertain) {
          parsed = { ...parsed, uncertain: 'leadIn', confidence: Math.min(parsed.confidence, UNCERTAIN_CONFIDENCE) }
        }
      }
      // 这一段里的号码，按最新的判断记下为什么没算；说远了的保留最后一次的判断
      for (const m of s.mentions) {
        if (m.start < from || m.end > to) continue
        const reason: BlockReason | undefined = s.blocked.filter((b) => b.cartIndex === m.cartIndex).at(-1)?.reason
        if (reason) s.why.set(m.id, { cartIndex: m.cartIndex, reason, spokenAt: m.spokenAt })
        else s.why.delete(m.id)
      }
      if (result.isFinal && !opts?.onlyStop) {
        // “讲完一号”｜“再讲”｜“七号链接”：只留一小段相邻的前文用于否决。
        const tail = ((from === 0 ? previous?.tail ?? '' : '') + normalizeText(result.text).text).slice(-32)
        lastFinal = { sentenceId: result.sentenceId, at: result.at, leadIn: isRespondLeadIn(result.text), tail }
        if (parsed) announcement = undefined
        else if (analysis.announcedLater !== undefined) announcement = { cartIndex: analysis.announcedLater, at: result.at }
      }
      const confident = parsed && parsed.confidence >= minConfidence ? parsed : null
      s.rule = confident?.type === 'explain' ? confident : undefined
      s.ruleMention = s.rule ? commandMention : undefined

      // 停止口令最要紧：整句很长时按小句找，说完（后面有标点、停住了）就触发；同一句里喊几次算几次
      if (confident?.type !== 'stop') {
        const stops = findStopClauses(result.text, template)
        const last = stops.at(-1)
        const key = last && `${stops.length}:${last.clause}`
        if (s.lastStop !== key) s.lastStopAt = result.at
        const settled = stableInterims > 0 && result.at - (s.lastStopAt ?? result.at) >= STOP_SETTLE_MS
        if (last && stops.length > s.stops && (result.isFinal || last.closed || settled)) {
          s.stops = stops.length
          const command: ParsedVoiceCommand = { type: 'stop', text: last.clause, verb: last.word, confidence: 0.95 }
          s.fired = command
          return { command, sentenceId: result.sentenceId, early: !result.isFinal, at: result.at }
        }
        s.lastStop = key
      }

      // 刚触发过讲解、紧接着喊停：停止口令不受“触发过一次”限制
      if (confident?.type === 'stop' && s.fired?.type === 'explain') s.fired = undefined
      if (s.fired) {
        const target = s.ruleMention
        // 由模型复核时，触发过的那个号码后来被识别改成了别的数字（“七号”→“十七号”），也当成新说的
        const corrected = (m: SeenMention): boolean => opts?.review === true && m.id === s.firedId && m.cartIndex !== s.fired?.cartIndex
        const isLater = (m: SeenMention | undefined): m is SeenMention => s.fired?.type === 'explain' && m !== undefined && (m.id > (s.firedId ?? 0) || corrected(m))
        // 没开复核时，切过去以后顺口拿别的号来对比、说它没有货了，不算又要切；整句说完也不算
        const passing =
          !opts?.review && s.rule?.loose === true && target !== undefined && (soundsLikeCompare(result.text, target) || tailDoubts(result.text, target).length > 0)
        // 后面又说到别的号码：改口、换品，可以再触发。同一个号反复说不再触发，除非页面上早就换成别的商品了
        const again =
          isLater(target) &&
          !passing &&
          (target.cartIndex !== s.fired.cartIndex || (opts?.current !== undefined && opts.current !== target.cartIndex && target.spokenAt - (s.firedAt ?? 0) >= dedupeMs))
        if (!again) {
          s.rule = undefined
          s.ruleMention = undefined
          // 触发过的那个号码不用再问；后面说到的别的号码（规则没算的）照样可以问
          if (!isLater(s.focus) || s.focus.cartIndex === s.fired.cartIndex) s.candidates = []
          if (result.isFinal && !opts?.review && !passing && (!confident || keyOf(confident) !== keyOf(s.fired))) options.onMismatch?.(s.fired, confident, result)
          return null
        }
      }
      const cmd = (opts?.onlyStop || (opts?.review && !result.isFinal)) && confident?.type !== 'stop' ? null : confident
      if (result.isFinal || opts?.review) s.candidates = s.candidates.filter((n) => !duplicate(`explain:${n}`, result.at))
      if (!cmd) {
        s.lastKey = undefined
        s.stable = 0
        return null
      }

      const key = keyOf(cmd)
      let early = false
      // 宽松命中（没有动作词）和拿不准的，要等一句话说完，或者后半句听得到了：“3 号链接……卖完了”说到一半时不能先报
      if (!result.isFinal && (cmd.loose || cmd.uncertain) && !(s.ruleMention && heardEnough(s.ruleMention) && !(cmd.loose && (soundsLikeCompare(result.text, s.ruleMention) || tailDoubts(result.text, s.ruleMention).length > 0)))) {
        s.lastKey = undefined
        s.stable = 0
        return null
      }
      if (!result.isFinal) {
        s.stable = s.lastKey === key ? s.stable + 1 : 1
        s.lastKey = key
        if (stableInterims <= 0 || s.stable < stableInterims) return null
        early = true
      }

      if (cmd.type === 'explain') {
        if (duplicate(key, result.at)) {
          s.deduped = cmd.cartIndex
          return null
        }
        if (!opts?.review) lastFiredAt.set(key, result.at)
      } else s.stops = Math.max(1, findStopClauses(result.text, template).length)
      s.fired = cmd
      s.firedId = s.ruleMention?.id
      s.firedAt = result.at
      return { command: cmd, sentenceId: result.sentenceId, early, at: result.at, ...(s.ruleMention ? { spokenAt: s.ruleMention.spokenAt } : {}) }
    },
    verdictOf(sentenceId) {
      const s = sentences.get(sentenceId)
      if (!s) return undefined
      const { fired, mentioned, deduped, candidates, text, length, mentions, focus, rule, ruleMention } = s
      const blocked = fired ? s.blocked.filter((b) => b.cartIndex !== fired.cartIndex) : s.blocked
      // 只写现在还听得到的号码：识别回改掉的不算
      const skipped = mentions.flatMap((m) => s.why.get(m.id) ?? []).filter((b) => b.cartIndex !== fired?.cartIndex)
      return { fired, mentioned, deduped, blocked, skipped, candidates, text, length, mentions, focus, rule, ruleMention }
    },
    reset() {
      sentences.clear()
      lastFiredAt.clear()
      lastFinal = null
      announcement = undefined
    }
  }
}
