/**
 * 话没说完就复核讲解口令（RD-0106）。
 *
 * 主播常常一口气说一分多钟不停顿，识别服务一直不给“这句说完了”。等说完再问模型，换品就晚了几十秒。
 * 所以中间结果里听到“N 号链接”就盯住这个号码，说稳了就拿目前为止的话去问；怕问早了切错，规则是：
 *
 * 1. 什么时候问：号码听稳（连续两次一样）并且后面又说了 6 个字，或者听到号码 0.9 秒。
 * 2. 话没说完时模型可以答“还看不出来”，再听 10 个字（或 2 秒）问第二次，第二次必须定。
 *    模型说“不讲”的，等后面再说 40 个字、或这句说完，也再问一次：主播先答了观众、接着才开始介绍，是常有的事。
 *    一个号码最多问 2 次，一句话里 20 秒内最多问 6 次（带动作词的明确口令除外）；用完了就先不问，这句说完照老办法来。
 *    后半句像撤回、像在播报订单而没提交的（“不对”“不用讲”也可能说的是别的事），说完时不管次数，拿整句再问一次。
 *    先答了观众、接着又明确说要讲（“有朋友问 7 号链接多少钱，来看 7 号链接”）：算新的一次，马上问，不接着上一次等。
 *    隔一会儿又提到、没有动作词的（“谢谢支持……旁边这双 7 号链接”），规则分不清是不是还在感谢，也当新的一次让模型定。
 * 3. 模型说“要讲”也不马上点：要等这个小句说完、或号码后面说了 8 个字（最晚到听到号码 2.2 秒），
 *    “来看 7 号链接……卖完了”“7 号链接……有吗”这样才来得及拦。交给引擎前再看一眼后面的话：
 *    撤回了、改口了就不点；冒出“卖完了”“有吗”“待会”“又出了一单”这类问的时候还没说到的，就拿新的话再问一次。
 *    只看问过以后新说的：模型听过了还说要讲的，以模型为准。正好停在“不讲”“大家不要”上的，再等一个字才知道是不是撤回。
 * 4. 模型没答上来按规则走，但不拿半句话定：号码后面听到 12 个字而且后面有一个小句说完了（heardEnough）；
 *    像在对比的（“跟 6 号链接一样”）等整句说完；号码后面紧跟着“卖完了”“待会”的，没有动作词的不切、有动作词的只出卡片；
 *    没有动作词、紧跟着“有吗”“多少钱”的只出卡片。
 * 5. 一句里先后说几个号，跟着最后说的那个；同一个号反复说不重复问、不重复切。
 * 6. 交给引擎以后还在倒数、或者卡片还在等确认，主播又改口、撤回了：收回来。已经切过去才发现识别改了字（“七号”→“十七号”），
 *    按改完的再问、再切；整句说完发现根本没说过那个号，提一条告警。没点成的（页面被挡住），主播再说一遍就再来一次。
 * 7. 说的就是正在讲的号：不问、不切，续弹断着就接上。
 *
 * 这里只管什么时候问、答了以后怎么办。档位、去重、点击间隔、人工优先照旧由引擎管。
 */
import type { Timers } from './asr/types'
import type { IntentJudgeInput, IntentJudgeOutcome } from './intentJudge'
import { heardEnough, soundsLikeCompare, tailDoubts, type AsrResult, type CommandStream, type FiredCommand, type SentenceVerdict } from './stream'
import { BLOCK_REASON_TEXT, normalizeText, type BlockedMention, type BlockReason, type ParsedVoiceCommand } from './parse'
import type { SeenMention } from './mentions'

/** 听到号码多久、后面说了几个字就去问 */
const READY_MS = 900
const READY_CHARS = 6
/** 还看不出来：再听几个字、最多再等多久问第二次 */
const RETRY_CHARS = 10
const RETRY_MS = 2000
/** 模型说不讲：后面再说这么多字才值得再问 */
const RETRY_NO_CHARS = 40
/** 模型说要讲、又没有动作词：再听到号码后面说了几个字，最晚等到听到号码以后多久 */
const HOLD_CHARS = 8
const HOLD_MS = 2200
const MAX_ASKS = 2
/** 一句话里最近这么久最多问几次（不按整句算：一句说一分多钟，前面答观众用完了，后面真要讲就听不到了） */
const MAX_RECENT_ASKS = 6
const ASK_WINDOW_MS = 20_000
/** 同一句里模型已经说过不讲的号，过了这么久又说到才算新的一次（规则比上次更有把握的不用等） */
const SAME_NUMBER_MS = 5000
/** 问完以后才听到这些，直接不讲，不用再问 */
const FIRM: ReadonlySet<BlockReason> = new Set(['negation', 'finished', 'stock', 'later'])
/**
 * 撤回、改口的说法。普通的商品话术不算：“尺码不对”“不对称”“不讲究、不讲价”“别切走”“不要上脚”“不要拍大一号”；
 * 紧跟在价格、尺码后面的“不对”“说错”（“三百九，不对，一百九”）说的是报错价，也不算。
 */
const PRICE_CHARS = '0-9零一二两三四五六七八九十百千块钱元码'
/** “不要不要”也是撤回，“要不要”是在问 */
const DONT = '(?<!(?<!不)要)不要'
const WITHDRAW_RE = new RegExp(
  [
    `(?:^|(?<![${PRICE_CHARS}])[，,。！!？?\\s]|号)不对(?!称)`,
    `(?<![${PRICE_CHARS}][，,。]?我?)说错`,
    `(?:(?<![特分])别|${DONT}|不用|不)讲(?![究价虚话])`,
    `(?:(?<![特分])别|${DONT}|先不)切(?![走出近远])`,
    `(?:先别|${DONT})(?:上(?![班脚身当车错])|了?(?=[，,。！!]|$))`,
    '先别(?:弹|置顶)',
    '不要[0-9一二两三四五六七八九十]{1,3}号',
    '取消讲解'
  ].join('|'),
  'g'
)
/**
 * 从 from 起有没有撤回的话。heard：问模型时已经听到第几个字，那之前的它看过了，以它的判断为准。
 * 话没说完、撤回的词正好在最末尾的是 unsure：“不讲”后面可能是“究”，“大家不要”后面可能是“走”，下一次结果就看得出来
 */
export function findWithdraw(raw: string, final: boolean, from = 0, heard = 0): 'yes' | 'unsure' | undefined {
  let unsure = false
  for (const m of raw.slice(from).matchAll(WITHDRAW_RE)) {
    const end = from + m.index + m[0].length
    if (!final && end >= raw.length) unsure = true
    else if (normalizeText(raw.slice(0, end)).text.length > heard) return 'yes'
  }
  return unsure ? 'unsure' : undefined
}

/** 话术记录的备注。at：说的是哪个时刻的号码，离这句说完很久的要写上时间 */
export interface Note {
  text: string
  at?: number
  /** 说的是哪几个号 */
  numbers?: number[]
}

const wasOnPage = (cartIndex: number): string => `提到 ${cartIndex} 号链接时讲的就是它（或正要切过去），没有再切`
/** 模型没答上来，同一句里又说到了号码 */
const LATER_SAID = '后面又说到了号码，按后面说的来'

export type RuleView = IntentJudgeInput['rule']

/** 规则自己的判断，写给模型、日志和话术记录看 */
export function ruleView(command: ParsedVoiceCommand | undefined, verdict: Pick<SentenceVerdict, 'blocked'> | undefined): RuleView {
  if (command) return { explain: true, cartIndex: command.cartIndex, ...(command.uncertain ? { reason: BLOCK_REASON_TEXT[command.uncertain] } : {}) }
  const first = verdict?.blocked[0]
  return { explain: false, ...(first ? { reason: BLOCK_REASON_TEXT[first.reason] } : {}) }
}
export const ruleText = (rule: RuleView): string => (rule.explain ? `规则：要讲 ${rule.cartIndex} 号` : `规则：不讲${rule.reason ? `（${rule.reason}）` : ''}`)

/** 模型说要讲的那个号，做成口令 */
export function modelCommand(text: string, cartIndex: number, rule: ParsedVoiceCommand | undefined): ParsedVoiceCommand {
  const same = rule?.cartIndex === cartIndex ? rule : undefined
  // 模型确认过：把握分给到自动执行门槛以上
  return { type: 'explain', text, verb: same ? same.verb : '模型判断', cartIndex, confidence: Math.max(same?.confidence ?? 0, 0.9), modelConfirmed: true }
}

export interface JudgeAsk {
  sentenceId: string
  /** 送去判断的那一段 */
  text: string
  at: number
  candidates: number[]
  rule: RuleView
  /** 规则拿得准的那个号 */
  cartIndex?: number
  partial: boolean
}
/** 正在等的一次复核；中止它就不提交 */
export interface JudgeJob {
  ctrl: AbortController
  sentenceId: string
  cartIndex?: number
  candidates: number[]
  firstAt: number
  current?: number
}
export interface JudgeAnswer {
  job: JudgeJob
  outcome: IntentJudgeOutcome
  /** 等的时候被取代、接管、下播……：为什么不提交 */
  dropped?: string
}
/** 一次复核的结论（给 VoiceEvent 的 judged） */
export interface JudgedInfo {
  sentenceId: string
  text: string
  candidates: number[]
  rule: RuleView
  ms: number
  spokenAt?: number
  model?: { explain: boolean; cartIndex?: number; why: string }
  error?: string
  decidedBy: 'model' | 'rule' | 'dropped'
  dropReason?: string
}

export interface MidSentenceDeps {
  timers: Timers
  guard(where: string, fn: () => void): () => void
  stream: Pick<CommandStream, 'verdictOf' | 'markFired' | 'takeBack' | 'isDuplicate'>
  /** 现在能不能问、能不能触发：开关开着、在直播、没暂停、识别连着 */
  active(): boolean
  /** 有别的复核在等 */
  busy(): boolean
  ask(ask: JudgeAsk): Promise<JudgeAnswer>
  /** 模型答完了、还要多听两个字：这期间仍然算在等，接管、改口、人工操作照样能中止它 */
  hold(job: JudgeJob): void
  free(job: JudgeJob): void
  /** 页面上正在讲解的序号；刚交给引擎、还在倒数或正在点别的号，就是那个号 */
  currentExplain(): number | undefined
  fire(fired: FiredCommand): void
  /** 这个号还在倒数、或者卡片还在等确认，就收回来；已经在点了返回 undefined */
  takeBack(cartIndex: number, why: string): 'countdown' | 'card' | undefined
  /** 说的就是正在讲的这个号：续弹断着就接上（不点“讲解”）。接上了返回 true */
  keepMentioned(cartIndex: number): boolean
  /** 按这个号切过去了，整句说完却没有这个号；now：同一个位置后来识别成了几号 */
  onMisheard(cartIndex: number, now: number | undefined): void
  onJudged(info: JudgedInfo): void
  onError(err: unknown): void
}

export interface MidSentenceReview {
  /** 又来了一次中间结果（已经喂给 stream 了） */
  push(result: AsrResult): void
  /** 这句说完了。返回 undefined：说到一半时什么都没做过，照一整句的办法判断 */
  finish(result: AsrResult, fired: FiredCommand | undefined): Promise<Note[]> | undefined
  /** 正在等的那次复核是不是被同一句后面的话推翻了：返回原因 */
  overturned(result: AsrResult): string | undefined
  /** 正在跟的是哪一句 */
  sentenceId(): string | undefined
  /** 运营自己动手了（点了讲解、在页面上换了商品）：这之前说的号不再管 */
  operatorActed(at: number): void
  /** 交给引擎的这个号没点成（页面被挡住……）：主播再说一遍，算新的一次 */
  failed(cartIndex: number): void
  /** 不跟了（接管、下播、断开、素材开始播）；返回已经攒下的备注 */
  drop(): Note[]
}

interface Track {
  cartIndex: number
  mentionId: number
  spokenAt: number
  /** 从什么时候起听成这个数字 */
  since: number
  /** 说的时候页面上讲的就是它（或正要换过去）：没有要换的，不问；也不能等换到别的号以后再拿来问 */
  wasCurrent: boolean
  /** 前面按别的数字切过去了，识别后来才改成这个号 */
  corrected: boolean
  /** waiting 还没问；asking 在等；held 要讲、再听两个字；retry 可以再问一次；rule 模型没答上来，等规则定；done 定了 */
  state: 'waiting' | 'asking' | 'held' | 'retry' | 'rule' | 'done'
  asks: number
  /** 上次问的时候规则有多大把握 */
  askedSure: number
  /** 上次答的是明确不讲（不是“还看不出来”） */
  no: boolean
  /** 定下来是要讲，已经交给引擎 */
  fired: boolean
  /** 后半句变了，马上再问 */
  again: boolean
  /** 后半句像是撤回了，这次没提交（或收回来了）：还可以再问，次数用完了说完时也再问一次 */
  recanted: boolean
  askedAt: number
  askedLength: number
  /** 问的时候说到的最后一个号码（SeenMention.id）：模型听过没选的，不能再拿来当改口 */
  askedLast: number
  /** 问的时候就已经听到的反话、问话（askedDoubts 按 SeenMention.id 记），模型是看着它答的 */
  askedBlocked: BlockedMention[]
  askedDoubts: ReadonlyMap<number, BlockReason[]>
  /** 这个号码写进话术记录的那条备注 */
  note?: Note
  failed?: { outcome: Extract<IntentJudgeOutcome, { ok: false }>; drop: (why: string) => void }
  release?: () => void
}

interface Talking {
  id: string
  last: AsrResult
  final: boolean
  /** 每次问的时间 */
  asks: number[]
  acted: boolean
  /** 最近一次交给引擎的；cartIndex 是交出去的那个号 */
  sent?: Track & { from: Track }
  notes: Note[]
  track?: Track
  running: Set<Promise<void>>
}

export function createMidSentenceReview(deps: MidSentenceDeps): MidSentenceReview {
  const { timers, stream } = deps
  let talking: Talking | undefined
  let timer: unknown = null
  /** 运营上一次自己动手是什么时候 */
  let actedAt = Number.NEGATIVE_INFINITY

  const clearTimer = (): void => {
    if (timer) timers.clearTimeout(timer)
    timer = null
  }

  /** 规则对最后说到的这个号有多大把握：2 带动作词的明确口令，1 只是提到链接，0 不讲或拿不准 */
  const sureness = (v: SentenceVerdict): number => (!v.rule || v.rule.uncertain || v.ruleMention?.id !== v.focus?.id ? 0 : v.rule.loose ? 1 : 2)

  const askedOf = (t: Track, b: BlockedMention): boolean => t.askedBlocked.some((x) => x.cartIndex === b.cartIndex && x.reason === b.reason)

  /** 问过以后，同一句后面的话有没有推翻它。sent：已经交给引擎了，顺口带到别的号不算 */
  const changedMind = (v: SentenceVerdict, raw: string, t: Track, final: boolean, sent = false): string | undefined => {
    const m = v.mentions.find((x) => x.id === t.mentionId)
    if (m && m.cartIndex !== t.cartIndex && (!sent || m.count >= 2)) return `识别改成了 ${m.cartIndex} 号`
    const next = v.ruleMention
    // 顺口带到正在讲的那个号、拿别的号来对比，不算改口
    if (next && next.id > Math.max(t.mentionId, t.askedLast) && next.cartIndex !== t.cartIndex && !(v.rule?.loose && (sent || next.cartIndex === deps.currentExplain() || soundsLikeCompare(raw, next)))) return `改口为 ${next.cartIndex} 号`
    const b = v.blocked.find((x) => x.cartIndex === t.cartIndex && FIRM.has(x.reason) && !askedOf(t, x))
    t.recanted = b !== undefined || (m !== undefined && findWithdraw(raw, final, m.end, t.askedLength) === 'yes')
    return b ? `后半句：${BLOCK_REASON_TEXT[b.reason]}` : t.recanted ? '后半句撤回了' : undefined
  }

  /** 交给引擎以后还在倒数，主播又改口、撤回了：收回来 */
  const takeBack = (s: Talking, v: SentenceVerdict): void => {
    const sent = s.sent
    const why = sent && changedMind(v, s.last.text, sent, s.final, true)
    const taken = sent && why && deps.takeBack(sent.cartIndex, why)
    if (!sent || !taken) return
    s.sent = undefined
    stream.takeBack(s.id)
    s.notes.push({ at: sent.spokenAt, numbers: [sent.cartIndex], text: `${sent.cartIndex} 号${taken === 'card' ? '的卡片还在等确认' : '还在倒数'}，收回来了（${why}）` })
    // “不对”“不讲”也可能说的是别的事：后面再说一截、或这句说完时再问一次
    const t = sent.from
    t.fired = false
    t.no = true
    t.recanted = true
    t.state = t.asks < MAX_ASKS ? 'retry' : 'done'
    if (t === s.track) overrule(s)
  }

  /** 运营动手以前说的号不再管 */
  const overrule = (s: Talking): void => {
    const t = s.track
    if (!t || actedAt < t.spokenAt) return
    t.recanted = false
    if (t.state !== 'waiting' && t.state !== 'retry' && t.state !== 'rule') return
    // 这句说完时也不能再拿出来问：那时离运营动手可能已经一分钟了
    s.acted = true
    if (t.state === 'rule' && t.failed) t.failed.drop('已人工操作')
    else s.notes.push({ at: t.spokenAt, numbers: [t.cartIndex], text: t.wasCurrent ? wasOnPage(t.cartIndex) : `提到 ${t.cartIndex} 号链接以后运营自己动手了，没有再切` })
    t.state = 'done'
  }

  /** 运营动手以前说的号：后面说到别的号时，模型、规则又回头选了它，也不管 */
  const outdated = (t: Track, m: SeenMention | undefined): boolean => m !== undefined && m.cartIndex !== t.cartIndex && m.spokenAt <= actedAt

  /** 跟着最后说到的那个号码 */
  const follow = (s: Talking, v: SentenceVerdict): void => {
    const f = v.focus
    if (!f) return
    const t = s.track
    if (t && f.cartIndex === t.cartIndex && f.id !== t.mentionId) {
      const page = deps.currentExplain()
      const movedOn = t.fired && page !== undefined && page !== f.cartIndex
      const sure = sureness(v)
      // 先答了观众、接着明确要讲：是新的一次，马上问。同一个说法反复说的不算
      const restated = t.asks > 0 && !t.fired && t.state !== 'held' && (sure > t.askedSure || (sure === 2 && t.no))
      if (!restated && (t.state !== 'done' || (t.fired && !movedOn))) {
        // 同一个号又说了一遍：接着上一次的进度，不从头问
        t.mentionId = f.id
        t.wasCurrent = page === f.cartIndex
        // 上一次说的没有要切的意思（模型说不讲、那时讲的就是它、没带“链接”）：时间从这一次算
        if ((t.state === 'retry' && t.no) || (t.state === 'waiting' && f.spokenAt - t.spokenAt > READY_MS)) {
          t.spokenAt = f.spokenAt
          t.since = f.since
        }
        return
      }
      // 又提到一次、模型还没听过，规则按“感谢”“提问”挡掉了：引子可能是很前面那句的，让模型定
      const unheard = f.id > t.askedLast && v.blocked.some((b) => b.cartIndex === f.cartIndex && (b.reason === 'thanks' || b.reason === 'question'))
      // 上次说不讲，或者讲过去以后页面又换成别的了：隔了一阵、规则也认为要讲，才算新的一次
      if (!restated && !unheard && (v.rule?.cartIndex !== f.cartIndex || (!s.final && f.spokenAt - t.askedAt < SAME_NUMBER_MS))) return
    } else if (t && f.cartIndex === t.cartIndex) return
    // 前一个号正等着再听两个字：后面说的这个号没推翻它（推翻的已经中止了），不用再等
    if (t?.state === 'held') t.release?.()
    if (t?.state === 'rule') t.failed?.drop(LATER_SAID)
    s.track = {
      cartIndex: f.cartIndex, mentionId: f.id, spokenAt: f.spokenAt, since: f.since, wasCurrent: deps.currentExplain() === f.cartIndex,
      corrected: s.sent !== undefined && s.sent.mentionId === f.id, state: 'waiting', asks: 0, askedSure: 0, no: false, fired: false, again: false, recanted: false, askedAt: 0, askedLength: 0, askedLast: 0, askedBlocked: [], askedDoubts: new Map()
    }
    overrule(s)
  }

  const fire = (s: Talking, t: Track, command: ParsedVoiceCommand, mention: SeenMention | undefined): void => {
    const own = command.cartIndex === t.cartIndex
    deps.fire({ command, sentenceId: s.id, early: !s.final, at: timers.now(), spokenAt: own ? t.spokenAt : (mention?.spokenAt ?? t.spokenAt) })
    const mentionId = mention?.id ?? t.mentionId
    stream.markFired(s.id, command, mentionId, timers.now())
    t.fired = true
    s.sent = { ...t, cartIndex: command.cartIndex ?? t.cartIndex, mentionId, from: t }
    // 问的时候同一个号又说了一遍：已经切了，不用再问
    if (s.track && s.track !== t && s.track.cartIndex === command.cartIndex) Object.assign(s.track, { fired: true, state: 'done' })
  }

  /** 模型没答上来（或者没带“链接”、不归模型管）：按规则定。话没说够就先不定 */
  const byRule = (s: Talking, t: Track): void => {
    const v = stream.verdictOf(s.id)
    if (!v) return
    const { rule, ruleMention } = v
    const m = ruleMention ?? v.focus
    const withdrawn = ruleMention && findWithdraw(s.last.text, s.final, ruleMention.end)
    if (!s.final && (!m || !heardEnough(m) || withdrawn === 'unsure' || (rule?.loose && soundsLikeCompare(s.last.text, m)))) return
    const tail = rule && ruleMention ? tailDoubts(s.last.text, ruleMention)[0] : undefined
    const firm = tail !== undefined && FIRM.has(tail)
    // 带动作词的，规则自己看得出是不是在问；“卖完了”隔着标点它看不到，拿不准就出卡片
    const doubt = rule?.loose || firm ? tail : undefined
    const command = withdrawn === 'yes' || (firm && rule?.loose) ? undefined : rule && doubt ? { ...rule, uncertain: doubt } : rule
    const view = doubt && !command ? { explain: false, reason: BLOCK_REASON_TEXT[doubt] } : ruleView(command, v)
    t.state = 'done'
    if (outdated(t, ruleMention)) {
      s.acted = true
      return t.failed?.drop('已人工操作')
    }
    if (t.failed) {
      const { outcome } = t.failed
      deps.onJudged({ sentenceId: s.id, text: v.text, candidates: v.candidates.length > 0 ? v.candidates : [t.cartIndex], rule: view, ms: outcome.ms, spokenAt: t.spokenAt, error: outcome.error, decidedBy: 'rule' })
      if (t.note) s.notes.splice(s.notes.indexOf(t.note), 1)
      s.notes.push({ at: t.spokenAt, numbers: [t.cartIndex], text: `模型复核没成（${outcome.kind === 'timeout' ? '超时' : '失败'}，共等 ${outcome.ms} 毫秒），按规则走；${ruleText(view)}` })
    }
    if (command?.cartIndex !== undefined && !stream.isDuplicate(command.cartIndex, timers.now())) fire(s, t, command, ruleMention)
    s.acted = true
  }

  const askNow = async (s: Talking, t: Track, v: SentenceVerdict): Promise<void> => {
    t.state = 'asking'
    t.asks++
    t.again = false
    t.askedAt = timers.now()
    t.askedSure = sureness(v)
    s.asks.push(t.askedAt)
    t.askedLength = v.length
    t.askedLast = v.focus?.id ?? 0
    t.askedBlocked = v.blocked
    t.askedDoubts = new Map(v.mentions.map((m) => [m.id, tailDoubts(s.last.text, m)]))
    t.recanted = false
    const { text, candidates } = v
    const rule = ruleView(v.rule, v)
    const { job, outcome, dropped } = await deps.ask({
      sentenceId: s.id, text, at: s.last.at, candidates, rule, partial: !s.final && t.asks < MAX_ASKS,
      ...(v.rule && !v.rule.uncertain ? { cartIndex: v.rule.cartIndex } : {})
    })
    const model = outcome.ok ? { explain: outcome.explain, cartIndex: outcome.cartIndex, why: outcome.why } : undefined
    const base = { sentenceId: s.id, text, candidates, rule, ms: outcome.ms, spokenAt: t.spokenAt, ...(model ? { model } : {}), ...(outcome.ok ? {} : { error: outcome.error }) }
    /** 一个号码问过两次的，只留后一次的结论 */
    const note = (words: string): void => {
      if (t.note) s.notes.splice(s.notes.indexOf(t.note), 1)
      s.notes.push((t.note = { at: t.spokenAt, numbers: candidates, text: words }))
    }
    const drop = (why: string): void => {
      // “不讲”“不对”也可能说的是别的事：先不切，等后面说清楚了、或这句说完再问一次
      t.no = true
      t.state = t.recanted && t.asks < MAX_ASKS ? 'retry' : 'done'
      deps.onJudged({ ...base, decidedBy: 'dropped', dropReason: why })
      note(`模型复核：${t.cartIndex} 号没提交（${why}）`)
    }
    if (dropped) return drop(dropped)
    if (!outcome.ok) {
      if (s.track !== t) return drop(LATER_SAID)
      t.failed = { outcome, drop }
      t.state = 'rule'
      byRule(s, t)
      return
    }
    if (outcome.wait) {
      t.no = false
      t.state = 'retry'
      return
    }
    const said = (): void => {
      deps.onJudged({ ...base, decidedBy: 'model' })
      note(`${outcome.explain ? `模型：要讲 ${outcome.cartIndex} 号` : '模型：不讲'}（${outcome.why}），${ruleText(rule)}，按模型（${outcome.ms} 毫秒）`)
    }
    if (!outcome.explain || outcome.cartIndex === undefined) {
      said()
      t.no = true
      t.state = t.asks < MAX_ASKS ? 'retry' : 'done'
      return
    }
    const n = outcome.cartIndex
    const release = (): void => {
      deps.free(job)
      if (job.ctrl.signal.aborted) return drop(typeof job.ctrl.signal.reason === 'string' ? job.ctrl.signal.reason : '已取消')
      const now = stream.verdictOf(s.id) ?? v
      const why = changedMind(now, s.last.text, t, s.final)
      if (why) return drop(why)
      // 问的时候还没听到、听完后半句才冒出来的反话和问话：拿新的话再问一次
      const mention = now.mentions.filter((m) => m.cartIndex === n).at(-1)
      const known = mention && t.askedDoubts.get(mention.id)
      const late = now.blocked.find((b) => b.cartIndex === n && !askedOf(t, b))?.reason ?? (mention && tailDoubts(s.last.text, mention).find((r) => !known?.includes(r)))
      if (late || !mention) {
        // 次数用完了：这句说完时拿整句再问一次
        t.recanted = late !== undefined
        if (t.asks >= MAX_ASKS) return drop(late ? `后半句：${BLOCK_REASON_TEXT[late]}` : '识别改字，号码没了')
        t.no = false
        t.again = true
        t.state = 'retry'
        return
      }
      if (outdated(t, mention)) return drop('已人工操作')
      said()
      t.state = 'done'
      fire(s, t, modelCommand(now.text, n, now.rule), mention)
    }
    const heard = stream.verdictOf(s.id)?.focus
    if (s.final || s.track !== t || !heard || ripe(s, t, heard)) return release()
    t.release = release
    t.state = 'held'
    deps.hold(job)
  }

  /**
   * 说的就是正在讲的这个：不问、不切，续弹断着就接上。后半句听得到了才算；
   * 像在回应观众、拿来对比、说它卖完了的不接。接上了记一条
   */
  const joinKeep = (s: Talking, t: Track): boolean => {
    const v = stream.verdictOf(s.id)
    const m = v?.ruleMention
    const raw = s.last.text
    if (!v?.rule || v.rule.uncertain || m?.cartIndex !== t.cartIndex || deps.currentExplain() !== t.cartIndex) return false
    if ((!s.final && !heardEnough(m)) || tailDoubts(raw, m).length > 0 || soundsLikeCompare(raw, m) || findWithdraw(raw, s.final, m.end)) return false
    if (!deps.keepMentioned(t.cartIndex)) return false
    s.notes.push({ at: t.spokenAt, numbers: [t.cartIndex], text: `提到 ${t.cartIndex} 号链接，${BLOCK_REASON_TEXT.current}，已接上持续讲解` })
    s.acted = true
    return true
  }

  /** 小句说完了，或者后面又说了一截 */
  const heardTail = (m: SeenMention): boolean => m.after >= HOLD_CHARS || m.closed >= 4
  /** 听够了可以交给引擎。正好停在“不讲”“大家不要”上的，再等一个字 */
  const ripe = (s: Talking, t: Track, m: SeenMention): boolean =>
    (heardTail(m) || timers.now() >= t.spokenAt + HOLD_MS) && findWithdraw(s.last.text, false, m.end) !== 'unsure'

  const start = (s: Talking, t: Track, v: SentenceVerdict): void => {
    const run: Promise<void> = askNow(s, t, v)
      .catch((err: unknown) => {
        t.state = 'done'
        deps.onError(err)
      })
      .finally(() => {
        s.running.delete(run)
        if (s === talking) deps.guard('midSentence', step)()
      })
    s.running.add(run)
  }

  /** 看现在能不能往下走一步；还差时间的定个时间再看 */
  const step = (): void => {
    clearTimer()
    const s = talking
    const t = s?.track
    if (!s || !t || t.state === 'done' || t.state === 'asking' || !deps.active()) return
    const v = stream.verdictOf(s.id)
    const f = v?.focus
    if (!v || !f) return
    const now = timers.now()
    const lookAgain = (ms: number): void => {
      timer = timers.setTimeout(deps.guard('midSentence', step), Math.max(50, ms))
    }
    if (t.state === 'held') {
      if (ripe(s, t, f)) {
        t.release?.()
        step()
      } else if (now < t.spokenAt + HOLD_MS) lookAgain(t.spokenAt + HOLD_MS - now)
      return
    }
    if (t.state === 'rule') return byRule(s, t)
    // 正在讲的就是它：没有要换的，等这句说完照旧处理
    if (t.wasCurrent || deps.currentExplain() === t.cartIndex) return void joinKeep(s, t)
    if (stream.isDuplicate(t.cartIndex, now)) return
    if (!v.candidates.includes(t.cartIndex)) {
      // “讲解 7 号”这种没带“链接”的不归模型管，按规则走
      if (!f.link && v.rule?.cartIndex === t.cartIndex) byRule(s, t)
      return
    }
    if (deps.busy() || t.asks >= MAX_ASKS) return
    // 带动作词的明确口令不受次数限制，不然前面连着答几个观众就把次数用完了
    if (sureness(v) < 2 && s.asks.filter((at) => now - at < ASK_WINDOW_MS).length >= MAX_RECENT_ASKS) return
    if (t.state === 'waiting') {
      // 已经切过去、识别又改了数字的，听够时间再信，免得来回切
      const wait = !t.corrected && f.count >= 2 && f.after >= READY_CHARS ? 0 : t.since + READY_MS - now
      if (wait > 0) return lookAgain(wait)
    } else if (!t.again) {
      const more = v.length - t.askedLength
      if (t.no) {
        if (more < RETRY_NO_CHARS) return
      } else if (more < RETRY_CHARS) {
        const wait = t.askedAt + RETRY_MS - now
        if (wait > 0) return lookAgain(wait)
        if (more <= 0) return
      }
    }
    start(s, t, v)
  }

  /** 这句说完了：等正在问的；还没定下来的再问一次或按规则定 */
  const settle = async (s: Talking, fired: FiredCommand | undefined): Promise<Note[]> => {
    // 每一轮要么等、要么往下走一步，次数有上限
    for (let i = 0; i < 12; i++) {
      if (s.running.size > 0) {
        await Promise.all(s.running)
        continue
      }
      const t = s.track
      // 后半句像撤回、像在播报订单的（“不对”也可能说的是别的事）：次数用完了，也拿整句再问一次
      const more = t?.recanted === true && !t.fired && t.asks === MAX_ASKS
      if (!t || (t.state === 'done' && !more)) break
      if (t.state === 'held') {
        t.release?.()
        continue
      }
      const v = stream.verdictOf(s.id)
      if (!v) break
      if (!deps.active()) {
        // 已经暂停、下播：照旧交给引擎，由它拦下并记日志
        if (fired) deps.fire(fired)
        break
      }
      if (t.state === 'waiting' && t.wasCurrent) {
        const noted = s.notes.some((n) => n.numbers?.includes(t.cartIndex))
        if (!joinKeep(s, t) && !noted) s.notes.push({ at: t.spokenAt, numbers: [t.cartIndex], text: wasOnPage(t.cartIndex) })
        break
      }
      const canAsk = v.candidates.length > 0 && (t.asks < MAX_ASKS || more)
      if (t.state === 'rule' && !(canAsk && timers.now() - t.askedAt > 3000)) {
        byRule(s, t)
        continue
      }
      if (t.state === 'retry' && t.no && !t.recanted && v.length - t.askedLength < READY_CHARS) break
      if (canAsk) {
        start(s, t, v)
        continue
      }
      if (t.state === 'waiting' && v.candidates.length === 0) byRule(s, t)
      break
    }
    const { sent } = s
    const heard = stream.verdictOf(s.id)?.mentions
    if (sent && heard && !heard.some((m) => m.cartIndex === sent.cartIndex)) {
      const now = heard.find((m) => m.id === sent.mentionId)?.cartIndex
      s.notes.push({ at: sent.spokenAt, numbers: [], text: `按 ${sent.cartIndex} 号提交以后，识别改成了${now !== undefined ? ` ${now} 号` : '没有这个号'}` })
      deps.onMisheard(sent.cartIndex, now)
    }
    return s.notes
  }

  return {
    push(result) {
      if (talking?.id !== result.sentenceId) talking = { id: result.sentenceId, last: result, final: false, asks: [], acted: false, notes: [], running: new Set() }
      talking.last = result
      const v = stream.verdictOf(result.sentenceId)
      if (v) {
        takeBack(talking, v)
        follow(talking, v)
      }
      step()
    },
    finish(result, fired) {
      const s = talking?.id === result.sentenceId ? talking : undefined
      talking = undefined
      clearTimer()
      if (!s) return undefined
      if (s.asks.length === 0 && !s.acted) {
        // 说的时候讲的就是这个号，说完时页面已经换成别的了：那是运营换的，不能拿一分钟前的话再切回去
        const page = deps.currentExplain()
        const stale = s.track?.wasCurrent === true && page !== undefined && page !== s.track.cartIndex
        return stale ? Promise.resolve([{ text: wasOnPage(s.track!.cartIndex), at: s.track!.spokenAt }]) : undefined
      }
      s.last = result
      s.final = true
      const v = stream.verdictOf(result.sentenceId)
      if (v) {
        takeBack(s, v)
        follow(s, v)
      }
      return settle(s, fired)
    },
    overturned(result) {
      const s = talking
      const t = s?.id === result.sentenceId ? s.track : undefined
      const v = stream.verdictOf(result.sentenceId)
      return t && v && (t.state === 'asking' || t.state === 'held') ? changedMind(v, result.text, t, result.isFinal) : undefined
    },
    sentenceId: () => talking?.id,
    operatorActed(at) {
      actedAt = Math.max(actedAt, at)
      if (talking) overrule(talking)
    },
    failed(cartIndex) {
      const s = talking
      if (s?.sent?.cartIndex !== cartIndex) return
      Object.assign(s.sent.from, { fired: false, no: true, state: 'done' })
      s.sent = undefined
      stream.takeBack(s.id)
    },
    drop() {
      const notes = talking?.notes ?? []
      talking = undefined
      clearTimer()
      return notes
    }
  }
}
