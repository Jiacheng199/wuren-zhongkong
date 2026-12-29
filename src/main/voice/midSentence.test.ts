/**
 * 主播一口气说一分多钟不断句（RD-0106）：中间结果逐字增长、偶尔回改，一直没有“这句说完了”。
 * 按每秒 5 个字喂，每 200 毫秒一次中间结果，断言从说出号码到交给引擎用了多久、该拦的有没有拦住。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Engine } from '@shared/engine'
import { DEFAULT_LIMITS, DEFAULT_VOICE, type ActionRequest, type EngineState, type SessionConfig } from '@shared/types'
import type { AsrListeners, StreamingAsr, Timers } from './asr/types'
import { createVoice, type FinalSentence, type VoiceEvent } from './index'
import { createCommandStream } from './stream'
import { voiceEventToLog } from './log'
import { csvLine } from '../comments/csv'
import { parseTranscript } from '../recap/transcriptFile'

const timers: Timers = {
  now: () => Date.now(),
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (h) => clearTimeout(h as ReturnType<typeof setTimeout>)
}
const STEP_MS = 200
const T0 = new Date(2026, 11, 29, 20, 0, 0).getTime()

beforeEach(() => {
  vi.useFakeTimers()
  vi.setSystemTime(T0)
})
afterEach(() => vi.useRealTimers())

/** 没有号码的闲话，前后各约 170 个字，加起来一分多钟 */
const BEFORE =
  '天气越来越冷了，出门走一走脚底下一定要暖和，这个里面摸上去是软软的，手伸进去就能感觉到那个厚度，颜色我自己也很喜欢，灰的配牛仔裤，黑的配什么都行，' +
  '平时开车也好，接孩子也好，穿起来都很轻，走一天不会累，鞋面沾了灰拿湿毛巾擦一下就干净了，不用专门去打理，底子是防滑的，下雨天踩在瓷砖上面也很稳，' +
  '我自己这双穿了两个冬天，边上还是好好的，没有开胶也没有变形，所以质量这一块你尽管放心，'
const AFTER =
  '，里面整个都是加厚的，脚背高一点的朋友也能穿得进去，后跟这里多垫了一层，久站不会疼，我拿近一点给大家看这个走线，一针一针都很密，边上也没有多余的线头，' +
  '两个颜色都有现货，今天拍了仓库下午就能出，收到以后在家里地板上走两圈，觉得不合适随时退回来，运费我们出，大家放心去试就可以了，家里老人穿也合适，' +
  '过年走亲戚穿出去也体面，尺码拿不准的把平时穿多大告诉我，我帮你看，'

/** 假模型：判断函数收到“这句话”那一行和整段请求，返回要答的内容；答多慢由 ms 定，Infinity 是一直不答 */
type Brain = (said: string, body: string, nth: number) => string
const yes = (n: number): string => JSON.stringify({ explain: true, cartIndex: n, why: '在介绍' })
const no = JSON.stringify({ explain: false, why: '不是要讲' })
const wait = JSON.stringify({ explain: false, wait: true, why: '还没说完' })

function setup(opts: { brain?: Brain; ms?: number; review?: boolean; current?: number } = {}) {
  let listeners: AsrListeners | null = null
  const provider: StreamingAsr = {
    name: 'manual', needsAudio: false,
    start: async (l) => void (listeners = l), sendAudio: () => undefined, stop: async () => undefined
  }
  const state = {
    mode: 'running', levels: { F1: 'hint', F2: 'auto', F3: 'hint' },
    ...(opts.current !== undefined ? { currentExplain: { cartIndex: opts.current } } : {})
  } as EngineState
  const fires: Array<{ cartIndex: number; at: number; request: ActionRequest }> = []
  const takeovers: number[] = []
  const subs: Array<(s: EngineState) => void> = []
  const engine = {
    getState: () => state,
    subscribe: (fn: (s: EngineState) => void) => { subs.push(fn); return () => undefined },
    submit: vi.fn((r: ActionRequest) => {
      fires.push({ cartIndex: r.cartIndex!, at: Date.now() - T0, request: r })
      state.currentExplain = { cartIndex: r.cartIndex! }
      return { ...r, id: 'a', createdAt: Date.now(), status: 'executing', statusAt: Date.now() }
    }),
    takeover: vi.fn(() => { takeovers.push(Date.now() - T0); state.mode = 'paused'; subs.forEach((f) => f(state)) }),
    reportMic: vi.fn(), raiseAlert: vi.fn(), clearAlert: vi.fn()
  } as unknown as Engine
  const asked: Array<{ said: string; body: string; at: number }> = []
  const fetch = vi.fn((_url: string, init: { body: string; signal: AbortSignal }) => new Promise((resolve, reject) => {
    const user = (JSON.parse(init.body) as { messages: { content: string }[] }).messages[1]!.content
    const said = /^这句话(?:（还没说完）)?：(.*)$/m.exec(user)![1]!
    asked.push({ said, body: user, at: Date.now() - T0 })
    const nth = asked.length
    init.signal.addEventListener('abort', () => reject(new Error('aborted')))
    if (Number.isFinite(opts.ms ?? 400)) {
      setTimeout(() => resolve({ ok: true, status: 200, text: async () => JSON.stringify({ choices: [{ message: { content: (opts.brain ?? (() => no))(said, user, nth) } }] }) }), opts.ms ?? 400)
    }
  }))
  const events: VoiceEvent[] = []
  const finals: FinalSentence[] = []
  /** 在不在直播、是不是正在播素材 */
  const now = { live: true, media: false }
  const config = { products: [], voice: DEFAULT_VOICE, timeline: [], levels: { F1: 'hint', F2: 'auto', F3: 'hint' }, limits: { ...DEFAULT_LIMITS } } as SessionConfig
  const voice = createVoice({
    engine, provider, timers, getConfig: () => config, isLive: () => now.live, shouldIgnoreCommands: () => now.media,
    onEvent: (e) => events.push(e), onFinalSentence: (f) => finals.push(f),
    ...(opts.review === false ? {} : { intentJudge: { enabled: () => true, getModelApi: () => ({ url: 'https://llm.example.test/v1', model: 'flash', key: 'k' }), fetch: fetch as never, timeoutMs: 1500 } })
  })
  let seq = 0
  /**
   * 像真的一样一个字一个字地说：标点跟着后一个字出来；每 7 次有一次把最后一个字先认错、下一次改回来。
   * finish 为 false 时一直不给最终结果
   */
  const talk = async (text: string, o: { finish?: boolean; rewrite?: (partial: string, i: number) => string } = {}): Promise<void> => {
    const id = `s${seq++}`
    const chars = [...text]
    let shown = ''
    let i = 0
    for (const ch of chars) {
      shown += ch
      if (/[，。？]/.test(ch)) continue
      i++
      const partial = o.rewrite?.(shown, i) ?? (i % 7 === 0 && /[^\d一二三四五六七八九十号链接]/.test(ch) ? shown.slice(0, -1) + '嗯' : shown)
      listeners!.onResult({ sentenceId: id, text: partial, isFinal: false, at: Date.now() })
      await vi.advanceTimersByTimeAsync(STEP_MS)
    }
    if (o.finish === false) return
    // 停下来 0.8 秒才算说完
    await vi.advanceTimersByTimeAsync(800)
    listeners!.onResult({ sentenceId: id, text, isFinal: true, at: Date.now() })
    await vi.advanceTimersByTimeAsync(0)
  }
  const changed = (): void => subs.forEach((f) => f(state))
  return { voice, engine, state, fires, takeovers, asked, events, finals, talk, now, changed, get l() { return listeners! } }
}

/** 这个词第一次说完整是第几毫秒 */
const saidAt = (text: string, word: string): number => {
  const upTo = text.slice(0, text.indexOf(word) + word.length)
  return ([...upTo].filter((c) => !/[，。？]/.test(c)).length - 1) * STEP_MS
}

describe('一口气说 70 秒不断句：号码说出来 3 秒内就换过去', () => {
  const places: Array<[string, string]> = [
    ['开头', `来看一下小黄车七号链接${AFTER}${AFTER}`],
    ['中间', `${BEFORE}这款就挂在小黄车七号链接${AFTER}`],
    ['结尾', `${BEFORE}${BEFORE}给大家换到右手边的七号链接，这双筒高一点，`],
    ['最后一个词', `${BEFORE}${AFTER}给大家看一下右手边的七号链接`]
  ]
  const models: Array<[string, number]> = [['答得快', 300], ['答得慢', 1300], ['超时', Infinity]]
  it.each(places.flatMap(([place, text]) => models.map(([speed, ms]) => ({ place, speed, text, ms }))))('号码在$place，模型$speed', async ({ text, ms }) => {
    const t = setup({ ms, brain: () => yes(7) })
    await t.voice.start()
    await t.talk(text)
    await vi.advanceTimersByTimeAsync(3000)
    expect(t.fires.map((f) => f.cartIndex)).toEqual([7])
    const spoken = saidAt(text, '七号')
    expect(t.asked[0]!.at - spoken).toBeLessThanOrEqual(1200)
    expect(t.fires[0]!.at - spoken).toBeLessThanOrEqual(3000)
    expect(t.asked).toHaveLength(1)
    // 用时从说出号码算起
    expect(t.fires[0]!.request.reason).toMatchObject({ type: 'voice', spokenAt: T0 + spoken })
    await t.voice.stop()
  })

  it('一直没有最终结果也照样换', async () => {
    const text = `${BEFORE}这款就挂在小黄车七号链接${AFTER}`
    const t = setup({ brain: () => yes(7) })
    await t.voice.start()
    await t.talk(text, { finish: false })
    expect(t.fires.map((f) => f.cartIndex)).toEqual([7])
    expect(t.finals).toEqual([])
    await t.voice.stop()
  })

  it('只送号码附近的一段，不送一分钟的话；前几句太长的也只留最后一截', async () => {
    const t = setup({ brain: (said) => (said.includes('七号链接') ? yes(7) : no) })
    await t.voice.start()
    await t.talk(`${BEFORE}${AFTER}`)
    await t.talk(`${BEFORE}这款就挂在小黄车七号链接${AFTER}`)
    expect(t.asked.length).toBeGreaterThan(0)
    for (const a of t.asked) {
      expect(a.said.length).toBeLessThanOrEqual(110)
      expect(a.said).toContain('七号链接')
      expect(a.body.length).toBeLessThan(260)
    }
    await t.voice.stop()
  })
})

describe('一口气说很久时，该拦的照样拦住', () => {
  /** 问模型时它只看得到前半句，会觉得是要讲：这些要靠后半句拦 */
  const late: Array<[string, string]> = [
    ['卖完', '七号链接今天已经卖完了'],
    ['卖完（隔着标点）', '七号链接，已经卖完了'],
    ['下架', '那个七号链接现在下架了'],
    ['讲完', '七号链接刚才讲完了'],
    ['稍后再讲', '七号链接待会再给大家讲'],
    ['否定', '七号链接先不讲'],
    ['撤回', '来看七号链接，说错了'],
    ['提问', '七号链接有加绒的吗'],
    ['核对', '七号链接是吧']
  ]
  /** 前半句就看得出来，模型会说不讲 */
  const early: Array<[string, string]> = [
    ['感谢下单', '感谢小满拍的七号链接'],
    ['播报订单', '又一单七号链接'],
    ['确认提问', '你问的是七号链接吗'],
    ['复述提问', '有朋友问七号链接多少钱'],
    ['预告', '讲完这个再讲七号链接'],
    ['对比', '帮面跟七号链接一样']
  ]
  const wrap = (part: string): string => `${BEFORE}${part}${AFTER}`
  /** 自己切过去的；拿不准、只出卡片等确认的不算 */
  const switched = (t: ReturnType<typeof setup>): number[] => t.fires.filter((f) => f.request.level === 'auto').map((f) => f.cartIndex)

  it.each(late)('%s：模型听了前半句说要讲，也不切', async (_name, part) => {
    for (const ms of [300, 1300, Infinity]) {
      const t = setup({ ms, current: 3, brain: (said) => (/卖完|下架|讲完|待会|不讲|说错|吗|是吧/.test(said) ? no : yes(7)) })
      await t.voice.start()
      await t.talk(wrap(part), { finish: false })
      await vi.advanceTimersByTimeAsync(3000)
      expect(switched(t), `${part} ${ms}`).toEqual([])
      await t.voice.stop()
      vi.setSystemTime(T0)
    }
  })

  it.each(early)('%s：不切', async (_name, part) => {
    for (const ms of [300, 1300, Infinity]) {
      const t = setup({ ms, current: 3, brain: () => no })
      await t.voice.start()
      await t.talk(wrap(part), { finish: false })
      await vi.advanceTimersByTimeAsync(3000)
      expect(switched(t), `${part} ${ms}`).toEqual([])
      await t.voice.stop()
      vi.setSystemTime(T0)
    }
  })

  // “来看”“给大家看一下”这种带动作词的也一样：模型只听了前半句就说要讲，后半句才说卖完了、有没有
  it.each([
    '给大家看一下七号链接已经卖完了', '来看一下七号链接今天已经卖完了', '给大家看一下我们的七号链接，这个已经卖完了', '看一下七号链接我们待会再讲',
    '给大家介绍七号链接刚才已经讲过了', '我帮你看一下七号链接还有没有四十二码的', '我看一下七号链接现在是多少钱啊', '来看七号链接是吧'
  ])('带动作词的“%s”：不切', async (part) => {
    for (const ms of [300, 600, 1300]) {
      const t = setup({ ms, current: 3, brain: (said) => (/卖完|待会|讲过|有没有|多少钱|是吧/.test(said) ? no : yes(7)) })
      await t.voice.start()
      await t.talk(wrap(part), { finish: false })
      await vi.advanceTimersByTimeAsync(3000)
      expect(switched(t), `${part} ${ms}`).toEqual([])
      await t.voice.stop()
      vi.setSystemTime(T0)
    }
  })

  // 号码后面紧跟着一个逗号，不等于这小句说完了：规则拿半句话定就会切错
  it.each(['这双加绒的高帮的有加绒的吗', '我们直播间里面这款黑色的对不对', '这双加绒的高帮的有朋友下单了'])('“七号链接，%s”：模型超时、没开模型都不切', async (tail) => {
    for (const o of [{ ms: Infinity }, { review: false }]) {
      const t = setup({ ...o, current: 3 })
      await t.voice.start()
      await t.talk(`${BEFORE}手上这双七号链接，${tail}`)
      await vi.advanceTimersByTimeAsync(3000)
      expect(switched(t), JSON.stringify(o)).toEqual([])
      await t.voice.stop()
      vi.setSystemTime(T0)
    }
  })

  it.each([['给大家看一下我们的七号链接，这个已经卖完了，稍等一下', 'confirm'], ['手上这双七号链接，这双加绒的高帮的里面说错了，稍等一下', undefined], ['手上这双七号链接，这双说错了，稍等一下', undefined]])('模型超时、后半句是反话：“%s”带动作词的只出卡片，没有动作词的什么都不做', async (part, level) => {
    const t = setup({ ms: Infinity, current: 3 })
    await t.voice.start()
    await t.talk(wrap(part), { finish: false })
    expect(t.fires.map((f) => f.request.level)).toEqual(level ? [level] : [])
    await t.voice.stop()
  })

  it.each([
    ['先答问价', '有朋友问七号链接多少钱，稍等啊，来我们来看七号链接'],
    ['先核对', '你问的是七号链接对吧，好的好的，来看七号链接'],
    ['先感谢下单', '感谢小满拍的七号链接，谢谢支持，接下来我们来看七号链接'],
    ['两次都用完了', '七号链接是吧，稍等我去拿过来一下，好了来看七号链接']
  ])('%s，接着明确说要讲：从后一次说出号码算起 3 秒内换过去', async (name, part) => {
    const text = `${part}${AFTER}`
    for (const ms of [300, 600, 1300]) {
      const t = setup({ ms, current: 3, brain: (said, body) => (/来看/.test(said) ? yes(7) : name === '两次都用完了' && body.includes('还没说完') ? wait : no) })
      await t.voice.start()
      await t.talk(text, { finish: false })
      expect(t.fires.map((f) => f.cartIndex), `${ms}`).toEqual([7])
      const again = saidAt(text.replace('七号', '某号'), '七号')
      expect(t.fires[0]!.at - again).toBeGreaterThan(0)
      expect(t.fires[0]!.at - again).toBeLessThanOrEqual(3000)
      expect(t.fires[0]!.request.reason).toMatchObject({ spokenAt: T0 + again })
      await t.voice.stop()
      vi.setSystemTime(T0)
    }
  })

  it('模型说还看不出来：再听两句问第二次，第二次说要讲才切，总共只问两次', async () => {
    const text = wrap('旁边这双七号链接')
    const t = setup({ brain: (_s, _b, nth) => (nth === 1 ? wait : yes(7)) })
    await t.voice.start()
    await t.talk(text)
    expect(t.asked).toHaveLength(2)
    expect(t.fires.map((f) => f.cartIndex)).toEqual([7])
    expect(t.fires[0]!.at - saidAt(text, '七号')).toBeLessThanOrEqual(5000)
    await t.voice.stop()
  })

  it('模型先说不讲、主播后来真的开始介绍：再问一次能救回来；一直说不讲也最多问两次', async () => {
    const text = `有朋友问七号链接有没有加绒的，有的，我去拿来${AFTER}`
    const t = setup({ current: 3, brain: (said) => (said.includes('里面整个都是加厚的') ? yes(7) : no) })
    await t.voice.start()
    await t.talk(text)
    expect(t.asked).toHaveLength(2)
    expect(t.fires.map((f) => f.cartIndex)).toEqual([7])
    await t.voice.stop()
    vi.setSystemTime(T0)
    const n = setup({ current: 3, brain: () => no })
    await n.voice.start()
    await n.talk(`${text}${AFTER}`)
    expect(n.asked).toHaveLength(2)
    expect(n.fires).toEqual([])
    await n.voice.stop()
  })
})

describe('一句话里说好几个号', () => {
  it.each([['来看七号链接，不对，是八号链接', [8]], ['来看七号链接，来看八号链接', [8]], ['来看七号链接，这双说错了', []]])('改口、撤回：“%s”旧号不切', async (part, expected) => {
    for (const ms of [300, 800]) {
      const t = setup({ ms, current: 3, brain: (said) => (said.includes('八号') ? yes(8) : said.includes('说错') ? no : yes(7)) })
      await t.voice.start()
      await t.talk(`${BEFORE}${part}${AFTER}`)
      expect(t.fires.map((f) => f.cartIndex), `${ms}`).toEqual(expected)
      await t.voice.stop()
      vi.setSystemTime(T0)
    }
  })

  it('已经切过去了又换一个：再切一次；各自的用时从各自说出来算', async () => {
    const text = `${BEFORE}来看七号链接${AFTER}好了接着看八号链接${AFTER}`
    const t = setup({ brain: (said) => yes(said.includes('八号') ? 8 : 7) })
    await t.voice.start()
    await t.talk(text)
    expect(t.fires.map((f) => f.cartIndex)).toEqual([7, 8])
    expect(t.fires[0]!.at - saidAt(text, '七号')).toBeLessThanOrEqual(3000)
    expect(t.fires[1]!.at - saidAt(text, '八号')).toBeLessThanOrEqual(3000)
    await t.voice.stop()
  })

  it('同一个号反复说：只问一次、只切一次', async () => {
    const again = '就是这个七号链接，'
    const t = setup({ brain: () => yes(7) })
    await t.voice.start()
    await t.talk(`${BEFORE}来看七号链接，七号链接${AFTER}${again}${AFTER}${again}`)
    expect(t.asked).toHaveLength(1)
    expect(t.fires.map((f) => f.cartIndex)).toEqual([7])
    await t.voice.stop()
  })

  it('正在讲的就是这个号：说到一半不问；换到别的号以后，前面说过的旧号不会再切回来', async () => {
    const t = setup({ current: 4, brain: (said) => yes(said.includes('五号') ? 5 : 4) })
    await t.voice.start()
    await t.talk(`四号链接鞋底很软，来看五号链接，比四号链接厚一点${AFTER}`)
    expect(t.fires.map((f) => f.cartIndex)).toEqual([5])
    await t.voice.stop()
  })

  it('说的时候讲的就是它，还没说完运营换成了别的：说完时不拿前面那句话切回去', async () => {
    const t = setup({ current: 4, brain: () => yes(4) })
    await t.voice.start()
    await t.talk(`四号链接鞋底很软${AFTER}`, {
      rewrite: (p, i) => {
        if (i === 50) t.state.currentExplain = { cartIndex: 9 }
        return p
      }
    })
    expect(t.asked).toEqual([])
    expect(t.fires).toEqual([])
    expect(t.finals[0]!.note).toContain('提到 4 号链接时讲的就是它')
    await t.voice.stop()
  })

  const many = (say: (n: string) => string): string => ['二', '三', '四', '五', '六', '七', '八', '九', '十'].map(say).join('')

  it('连着说很多个号：20 秒里最多问 6 次', async () => {
    const t = setup({ current: 1, ms: 100, brain: () => no })
    await t.voice.start()
    await t.talk(many((n) => `有人问${n}号链接多少钱，`), { finish: false })
    expect(t.asked).toHaveLength(6)
    await t.voice.stop()
  })

  it('答了一圈观众、次数用完以后，明确说要讲的照样马上问；没带动作词的过了 20 秒也接着问', async () => {
    const text = `${many((n) => `有人问${n}号链接多少钱，`)}好了来看十一号链接${AFTER}手上这双是十二号链接${AFTER}`
    for (const ms of [300, Infinity]) {
      const t = setup({ current: 1, ms, brain: (said) => (said.includes('十二号') ? yes(12) : said.includes('十一号') ? yes(11) : no) })
      await t.voice.start()
      await t.talk(text, { finish: false })
      expect(t.fires.map((f) => f.cartIndex), `${ms}`).toEqual([11, 12])
      expect(t.fires[0]!.at - saidAt(text, '十一号')).toBeLessThanOrEqual(4000)
      expect(t.fires[1]!.at - saidAt(text, '十二号')).toBeLessThanOrEqual(4000)
      await t.voice.stop()
      vi.setSystemTime(T0)
    }
  })
})

describe('识别回改', () => {
  it('“七号”改成“十七号”：按改完的来；数字写法来回变不影响', async () => {
    const text = `${BEFORE}来看十七号链接${AFTER}`
    const t = setup({ brain: (said) => yes(/十七号|17号/.test(said) ? 17 : 7) })
    await t.voice.start()
    await t.talk(text, { rewrite: (p, i) => (p.length < BEFORE.length + 8 ? p.replace('十七号', '七号') : i % 3 === 0 ? p.replace('十七号', '17号') : p) })
    expect(t.fires.map((f) => f.cartIndex)).toEqual([17])
    await t.voice.stop()
  })

  it('号码只闪了一下就没了：不切', async () => {
    const t = setup({ brain: () => yes(7) })
    await t.voice.start()
    await t.talk(`${BEFORE}这个气候里面${AFTER}`, { rewrite: (p) => (p.endsWith('气候里') ? p.replace('气候里', '七号链接') : p) })
    expect(t.fires).toEqual([])
    await t.voice.stop()
  })
})

describe('停止口令和接管', () => {
  it('说了半分钟以后再喊停：不等这句说完，马上接管；这之后不再切', async () => {
    const text = `${BEFORE}停一下，来看七号链接${AFTER}`
    const t = setup({ brain: () => yes(7) })
    await t.voice.start()
    await t.talk(text)
    expect(t.takeovers).toHaveLength(1)
    expect(t.takeovers[0]! - saidAt(text, '停一下')).toBeLessThanOrEqual(400)
    expect(t.fires).toEqual([])
    await t.voice.stop()
  })

  it('长句里顺口带一句“我们先停一下给大家讲讲”不接管', async () => {
    for (const review of [true, false]) {
      const t = setup({ review })
      await t.voice.start()
      await t.talk(`${BEFORE}我们稍微停一下给大家讲讲面料${AFTER}停一下给大家念念尺码表，`)
      expect(t.takeovers).toEqual([])
      await t.voice.stop()
    }
  })

  it('长句里说“停一下”顿了一下又接着说：识别把同样的字吐两次，也不接管；真的停住了才接管', async () => {
    for (const [rest, count] of [[['，停一下', '，停一下', '，停一下给大家', '，停一下给大家念念尺码'], 0], [['，停一下', '，停一下', '，停一下', '，停一下'], 1]] as const) {
      const t = setup()
      await t.voice.start()
      await t.talk(BEFORE, { finish: false })
      for (const s of rest) {
        t.l.onResult({ sentenceId: 's0', text: BEFORE + '我们' + s, isFinal: false, at: Date.now() })
        await vi.advanceTimersByTimeAsync(STEP_MS)
      }
      expect(t.takeovers).toHaveLength(count)
      await t.voice.stop()
      vi.setSystemTime(T0)
    }
  })

  it('刚说完讲解口令马上喊停：停止口令照样算', async () => {
    const s = createCommandStream({ getTemplate: () => DEFAULT_VOICE })
    const push = (text: string, at: number) => s.push({ sentenceId: 'a', text, isFinal: false, at })
    push('讲解3号', 0)
    expect(push('讲解3号', 200)?.command).toMatchObject({ type: 'explain', cartIndex: 3 })
    push('讲解3号，停一下', 600)
    expect(push('讲解3号，停一下', 800)?.command.type).toBe('stop')
  })

  it('同一句里喊了停、运营恢复以后又喊停：第二次照样接管', async () => {
    const t = setup()
    await t.voice.start()
    await t.talk(`${BEFORE}停一下，这双鞋里面是加厚的，走一天也不会累的，停一下，我们继续`, {
      finish: false,
      rewrite: (p) => {
        if (p.endsWith('走一天') && t.state.mode === 'paused') t.state.mode = 'running'
        return p
      }
    })
    expect(t.takeovers).toHaveLength(2)
    await t.voice.stop()
  })

  it('刚问出去就接管：模型答了也不切', async () => {
    const t = setup({ ms: 800, brain: () => yes(7) })
    await t.voice.start()
    await t.talk(`${BEFORE}来看七号链接，里面加厚`, { finish: false })
    expect(t.asked).toHaveLength(1)
    t.engine.takeover('button')
    await vi.advanceTimersByTimeAsync(5000)
    expect(t.fires).toEqual([])
    await t.voice.stop()
  })
})

describe('话说到一半出了别的事：之前说的号不再管', () => {
  /** 只说到这里就停住，靠定时器往下走：[名字, 说了什么, 模型] */
  const stages: Array<[string, string, Parameters<typeof setup>[0]]> = [
    ['还没问模型', `${BEFORE}手上这双七号链接`, {}],
    ['模型说还看不出来，等第二次问', `${BEFORE}手上这双七号链接，里面加厚的里`, { ms: 100, brain: (_s, _b, nth) => (nth === 1 ? wait : yes(7)) }],
    ['模型说要讲，再多听两个字', `${BEFORE}手上这双七号链接，里面加厚`, { ms: 100, brain: () => yes(7) }],
    ['模型超时，等规则定', `${BEFORE}手上这双七号链接，里面加厚的里面加厚的`, { ms: Infinity }]
  ]
  const happenings: Array<[string, (t: ReturnType<typeof setup>) => void]> = [
    ['接管又恢复', (t) => { t.state.mode = 'paused'; t.changed(); t.state.mode = 'running'; t.changed() }],
    ['下播又开播', (t) => { t.now.live = false; t.changed(); t.now.live = true; t.changed() }],
    ['识别断线重连', (t) => { t.l.onState('reconnecting'); t.l.onState('open') }],
    ['素材开始播', (t) => { t.now.media = true }],
    ['运营在操作台上点了 9 号', (t) => {
      t.state.recent = [{ kind: 'explain', feature: 'F2', cartIndex: 9, reason: { type: 'manual', by: 'operator' }, status: 'executing', createdAt: Date.now() } as never]
      t.changed()
    }]
  ]
  it.each(stages.flatMap(([stage, text, o]) => happenings.map(([what, run]) => ({ stage, what, text, o, run }))))('$stage；$what', async ({ text, o, run }) => {
    const t = setup({ current: 3, ...o })
    await t.voice.start()
    await t.talk(text, { finish: false })
    const asked = t.asked.length
    expect(t.fires).toEqual([])
    run(t)
    // 又来一次一样的中间结果，再等一会儿
    if (t.now.media) t.l.onResult({ sentenceId: 's0', text, isFinal: false, at: Date.now() })
    await vi.advanceTimersByTimeAsync(5000)
    expect(t.asked).toHaveLength(asked)
    expect(t.fires).toEqual([])
    await t.voice.stop()
  })
})

describe('没开模型复核', () => {
  it('没有动作词的也不等一分钟：后半句听得到了就切；长句里换号再切', async () => {
    const text = `${BEFORE}这款就挂在小黄车七号链接，厚的薄的两种都有，${AFTER}到这个八号链接，这一双是低帮的，${AFTER}`
    const t = setup({ review: false })
    await t.voice.start()
    await t.talk(text)
    expect(t.fires.map((f) => f.cartIndex)).toEqual([7, 8])
    expect(t.fires[0]!.at - saidAt(text, '七号')).toBeLessThanOrEqual(3600)
    expect(t.fires[1]!.at - saidAt(text, '八号')).toBeLessThanOrEqual(3600)
    await t.voice.stop()
  })

  it.each(['七号链接今天已经卖完了', '七号链接有加绒的吗', '感谢小满拍的七号链接', '讲完这个再讲七号链接', '七号链接先不讲'])('“%s”不切', async (part) => {
    const t = setup({ review: false })
    await t.voice.start()
    await t.talk(`${BEFORE}${part}${AFTER}`, { finish: false })
    expect(t.fires).toEqual([])
    await t.voice.stop()
  })

  it('“跟七号链接一样”像在对比：不提前切，等整句说完', async () => {
    const s = createCommandStream({ getTemplate: () => DEFAULT_VOICE })
    const text = '帮面跟七号链接一样都是麂皮的，摸上去特别软特别舒服，'
    for (let n = 1; n < text.length; n++) expect(s.push({ sentenceId: 'a', text: text.slice(0, n), isFinal: false, at: n * 200 })).toBeNull()
  })
})

describe('慢了看得出来', () => {
  it('话术记录的备注写上号码是几点说的、用了多久；日志也写', async () => {
    const text = `感谢小满拍的三号链接，${BEFORE}这款就挂在小黄车七号链接${AFTER}`
    const t = setup({ current: 1, brain: (said) => (said.includes('七号') ? yes(7) : no) })
    await t.voice.start()
    await t.talk(text)
    const note = t.finals[0]!.note!
    expect(note).toMatch(/20:00:3\d 触发讲解 7 号链接（模型确认），说出号码后 [12]\.\d 秒/)
    expect(note).toMatch(/20:00:3\d 模型：要讲 7 号（在介绍），规则：要讲 7 号，按模型（400 毫秒）/)
    expect(note).toMatch(/20:00:01 模型：不讲（不是要讲），规则：不讲（在感谢、播报订单），按模型（400 毫秒）/)
    // 复盘读得出来，时间是说出号码的那一刻
    const read = parseTranscript([csvLine(['2026-12-29 20:01:10', '00:01:10', t.finals[0]!.text, note])])
    expect(read.judge).toEqual({ total: 2, vetoed: 0, rescued: 0, failed: 0 })
    expect(read.ignored.map((m) => m.at)).toEqual([T0 + 1000])
    const logs = t.events.map((e) => voiceEventToLog(e, Date.now())).filter((l) => l !== null)
    expect(logs.some((l) => l.detail?.includes('说出号码后'))).toBe(true)
    expect(JSON.stringify(logs)).not.toContain('小满')
    await t.voice.stop()
  })
})
