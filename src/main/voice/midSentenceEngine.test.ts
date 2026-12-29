/**
 * 主播一口气说很久、话没说完就换品（RD-0106）：接上真的引擎，看页面最后停在哪个商品。
 * 一句话里能换好几次以后，改口、识别改字、运营自己动手都可能落在倒数和点击的那几秒里，只看语音模块看不出来。
 * 页面和执行器是假的，每秒 5 个字，每 200 毫秒一次中间结果。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { DEFAULT_LIMITS, DEFAULT_VOICE, type SessionConfig } from '@shared/types'
import type { AsrListeners, Timers } from './asr/types'
import { createEngine } from '../engine'
import { createMemoryLogStore } from '../store'
import { buildRecap } from '../recap/report'
import { parseTranscript } from '../recap/transcriptFile'
import { csvLine, formatLocalTime } from '../comments/csv'
import { createVoice, type FinalSentence } from './index'

const T0 = new Date(2026, 11, 29, 20, 0, 0).getTime()
const timers: Timers = { now: () => Date.now(), setTimeout: (fn, ms) => setTimeout(fn, ms), clearTimeout: (h) => clearTimeout(h as ReturnType<typeof setTimeout>) }
const tick = (ms: number): Promise<unknown> => vi.advanceTimersByTimeAsync(ms)

beforeEach(() => {
  vi.useFakeTimers()
  vi.setSystemTime(T0)
})
afterEach(() => vi.useRealTimers())

/** 约 20 秒没有号码的介绍 */
const A = '里面整个都是加厚的，脚背高一点的朋友也能穿得进去，后跟这里多垫了一层，久站不会疼，我拿近一点给大家看这个走线，一针一针都很密，边上也没有多余的线头，鞋底也是防滑的，下雨天踩在瓷砖上面也很稳，'
const B = '两个颜色都有现货，今天拍了仓库下午就能出，收到以后在家里地板上走两圈，觉得不合适随时退回来，运费我们来出，大家放心去试就可以了，家里老人穿也合适，过年走亲戚穿出去也体面，'

type Brain = (said: string, candidates: number[], nth: number) => { explain: boolean; cartIndex?: number; wait?: boolean }
const last: Brain = (_said, candidates) => ({ explain: true, cartIndex: candidates.at(-1)! })

interface SetupOptions {
  brain?: Brain
  /** 模型答多慢；Infinity 是一直不答 */
  ms?: number
  /** 没开模型复核 */
  review?: false
  /** 页面上正在讲几号；null 是还没读到谁在讲解 */
  page?: number | null
  mode?: 'direct' | 'auto' | 'confirm' | 'off'
  clickMs?: number
  keep?: boolean
  cart?: { rows: number[]; partial?: true }
  /** 第几次点的时候页面被弹窗挡住 */
  busyAt?: number
  backgroundReady?: () => boolean
}

async function setup(o: SetupOptions = {}) {
  let l!: AsrListeners
  const store = createMemoryLogStore()
  const engine = createEngine({ logStore: store, allowAuto: true, backgroundReady: o.backgroundReady })
  const mode = o.mode ?? 'direct'
  const config: SessionConfig = {
    products: Array.from({ length: 20 }, (_, i) => ({ id: `p${i + 1}`, cartIndex: i + 1, title: `商品${i + 1}`, aliases: [], price: 100 })),
    voice: DEFAULT_VOICE, timeline: [], limits: { ...DEFAULT_LIMITS },
    levels: { F1: 'confirm', F2: mode === 'direct' ? 'confirm' : mode, F3: 'confirm' }, voiceDirectExplain: { enabled: mode === 'direct' },
    ...(o.keep ? { keepExplain: { enabled: true, intervalSec: 30 } } : {})
  }
  engine.setConfig(config)
  const show = (cartIndex: number): void => engine.reportPage({ currentExplain: { cartIndex } })
  /** 页面先后切到了几号、几点切的 */
  const shown: number[] = []
  const at: number[] = []
  let clicks = 0
  engine.setExecutor({
    execute: (r) =>
      new Promise((done) =>
        setTimeout(() => {
          if (o.backgroundReady?.() === false) return done({ ok: false, verified: false, skipped: true, guardBlockKey: 'work:visible:missing' })
          if (++clicks === o.busyAt) return done({ ok: false, verified: false, pageBusy: true, detail: '页面被弹窗挡住' })
          if (r.kind === 'explain' && engine.getState().currentExplain?.cartIndex !== r.cartIndex) {
            shown.push(r.cartIndex!)
            at.push(Date.now() - T0)
            show(r.cartIndex!)
          }
          done({ ok: true, verified: true })
        }, o.clickMs ?? 1200)
      )
  })
  engine.reportPage({
    liveStartedAt: T0,
    ...(o.cart ? { cart: o.cart.rows.map((n) => ({ cartIndex: n, title: `商品${n}`, explaining: false })), cartUpdatedAt: T0, cartPartial: o.cart.partial } : {})
  })
  if (o.page !== null) show(o.page ?? 12)
  engine.resume()
  const asked: string[] = []
  const fetch = (_url: string, init: { body: string; signal: AbortSignal }) =>
    new Promise((resolve, reject) => {
      const user = (JSON.parse(init.body) as { messages: { content: string }[] }).messages[1]!.content
      asked.push(/^这句话(?:（还没说完）)?：(.*)$/m.exec(user)![1]!)
      const answer = (o.brain ?? last)(asked.at(-1)!, /^候选号码：(.*)$/m.exec(user)![1]!.split('、').map(Number), asked.length)
      init.signal.addEventListener('abort', () => reject(new Error('aborted')))
      if (Number.isFinite(o.ms ?? 600)) setTimeout(() => resolve({ ok: true, status: 200, text: async () => JSON.stringify({ choices: [{ message: { content: JSON.stringify({ why: '假模型', ...answer }) } }] }) }), o.ms ?? 600)
    })
  const finals: FinalSentence[] = []
  const voice = createVoice({
    engine, timers, getConfig: () => config, isLive: () => engine.getState().liveStartedAt !== undefined,
    provider: { name: 'manual', needsAudio: false, start: async (x) => void (l = x), sendAudio: () => undefined, stop: async () => undefined },
    onFinalSentence: (f) => finals.push(f),
    intentJudge: { enabled: () => o.review !== false, getModelApi: () => ({ url: 'https://llm.example.test/v1', model: 'flash', key: 'k' }), fetch: fetch as never }
  })
  await voice.start()
  let seq = 0
  /** 一个字一个字地说，标点跟着后一个字出来。each：说完第几个字时做什么；final：最终结果的文字，null 是一直没说完 */
  const talk = async (text: string, p: { each?: (n: number) => void; rewrite?: (s: string, n: number) => string; final?: string | null; after?: number } = {}): Promise<void> => {
    const sentenceId = `s${seq++}`
    let heard = ''
    let n = 0
    for (const ch of text) {
      heard += ch
      if (/[，。？]/.test(ch)) continue
      n++
      l.onResult({ sentenceId, text: p.rewrite?.(heard, n) ?? heard, isFinal: false, at: Date.now() })
      await tick(200)
      p.each?.(n)
    }
    if (p.final !== null) {
      await tick(800)
      l.onResult({ sentenceId, text: p.final ?? text, isFinal: true, at: Date.now() })
    }
    await tick(p.after ?? 8000)
  }
  const recap = () => {
    const transcript = parseTranscript(finals.map((f) => csvLine([formatLocalTime(f.at), '', f.text, f.note ?? ''])))
    return buildRecap({ id: 'x', startedAt: T0, endedAt: Date.now(), state: 'ended' }, store.recent(5000).reverse(), transcript)
  }
  return { engine, config, voice, talk, onResult: l.onResult, show, shown, at, asked, finals, recap, logs: () => store.recent(5000).reverse(), page: () => engine.getState().currentExplain?.cartIndex }
}

/** 说到这个词时是第几毫秒 */
const saidAt = (text: string, word: string): number => ([...text.slice(0, text.lastIndexOf(word) + word.length)].filter((c) => !/[，。？]/.test(c)).length - 1) * 200

describe('一句话里来回换品', () => {
  it('7 → 3 → 7 都在 60 秒内：最后停在 7，每次点击间隔不低于 1 秒', async () => {
    const t = await setup()
    await t.talk(`来看七号链接，${A}旁边这双是我们的三号链接，${B}好我们还是来看七号链接，${A}`)
    expect(t.shown).toEqual([7, 3, 7])
    expect(t.at.slice(1).every((x, i) => x - t.at[i]! >= 1000)).toBe(true)
  })

  it('7 → 8 → 7 都在几秒里说完，说完就停：最后停在 7', async () => {
    const t = await setup()
    await t.talk('来看七号链接，加厚的加厚的，来看八号链接，加厚的加厚的不对，还是七号链接')
    expect(t.shown).toEqual([7, 8, 7])
  })

  it.each([['倒数的时候', 'auto', 1200], ['正在点的时候', 'direct', 3000]] as const)('%s改口回正在讲的 7 号：最后停在 7', async (_name, mode, clickMs) => {
    const t = await setup({ mode, clickMs, page: 7 })
    await t.talk(`来看八号链接，这双筒高一点，不对，还是看七号链接，${A}`)
    expect(t.page()).toBe(7)
    // 倒数的直接收回来，8 号一下都没点；已经在点的点完再换回来
    expect(t.shown).toEqual(mode === 'auto' ? [] : [8, 7])
    if (mode === 'direct') return
    expect(t.finals[0]!.note).toContain('8 号还在倒数，收回来了')
    // 是软件自己收回来的，不算运营取消
    expect(t.logs().find((l) => l.cartIndex === 8 && l.status === 'cancelled')?.detail).toMatch(/^倒数时收回（/)
    expect(t.recap()).toMatchObject({ voice: { outcomes: { takenBack: 1 } }, operator: { cancels: 0 }, suspects: { wrong: [] } })
  })

  it('没说“不对”，倒数时直接说回正在讲的 7 号：模型确认以后把 8 号收回来', async () => {
    const t = await setup({ mode: 'auto', page: 7, ms: 300 })
    await t.talk(`来看八号链接，手上这双是七号链接，${A}`)
    expect(t.shown).toEqual([])
    expect(t.page()).toBe(7)
  })

  it('倒数时说错了，收回来；只是顺口带到别的号，不收', async () => {
    const wrong = await setup({ mode: 'auto', brain: (said) => (said.includes('说错') ? { explain: false } : { explain: true, cartIndex: 8 }) })
    await wrong.talk(`来看八号链接，这双筒高一点的，说错了，稍等我去拿一下，${A}`)
    expect(wrong.shown).toEqual([])
    vi.setSystemTime(T0)
    const passing = await setup({ mode: 'auto', page: 7, brain: (_s, c) => (c.includes(8) ? { explain: true, cartIndex: 8 } : { explain: false }) })
    await passing.talk(`来看八号链接，七号链接是高帮的，这双是低帮的，${A}`)
    expect(passing.shown).toEqual([8])
  })

  it('换不同的号，前一个还在倒数：只点最后说的', async () => {
    const t = await setup({ mode: 'auto' })
    await t.talk(`来看八号链接，筒高一点，这双五号链接，${A}`)
    expect(t.shown).toEqual([5])
  })
})

describe('切过去以后识别才改字', () => {
  const text = '来看十七号链接，' + A
  const heard7 = (s: string): string => s.replace('十七号', '七号')

  it('中间结果把“七号”改成“十七号”：按改完的再切', async () => {
    const t = await setup()
    await t.talk(text, { rewrite: (s, n) => (n < 25 ? heard7(s) : s) })
    expect(t.shown).toEqual([7, 17])
    expect(t.engine.getState().alerts).toEqual([])
  })

  it('只有最终结果改了：说完时再切', async () => {
    const t = await setup()
    await t.talk(text, { rewrite: heard7 })
    expect(t.shown).toEqual([7, 17])
  })

  it('改了一下又改回来：不来回切', async () => {
    const t = await setup()
    await t.talk(`来看七号链接，${A}`, { rewrite: (s, n) => (n === 25 || n === 26 ? s.replace('七号', '十七号') : s) })
    expect(t.shown).toEqual([7])
    expect(t.asked).toHaveLength(1)
  })

  it('模型说改完的那个号不是要讲，或者整句里根本没有号码：提一条告警，备注写清楚；页面换了商品就收掉', async () => {
    const no = await setup({ brain: (said) => (said.includes('十七号') ? { explain: false } : { explain: true, cartIndex: 7 }) })
    await no.talk(text, { rewrite: heard7 })
    expect(no.shown).toEqual([7])
    expect(no.engine.getState().alerts[0]?.message).toContain('刚才听成 7 号切过去了，这句话说完识别成 17 号')
    expect(no.finals[0]!.note).toContain('按 7 号提交以后，识别改成了 17 号')
    no.show(17)
    expect(no.engine.getState().alerts).toEqual([])
    vi.setSystemTime(T0)
    const none = await setup()
    await none.talk(`来看七号链接，${A}`, { final: `来看这个气候，${A}` })
    expect(none.engine.getState().alerts[0]?.message).toContain('识别成没有这个号')
  })

  it('中间结果没有标点、说完才补上：不当成又说了一遍，运营换走以后不切回来', async () => {
    const t = await setup()
    await t.talk(`${B}${B}来看八号链接，${A}${A}`, { rewrite: (s) => s.replace(/，/g, ''), each: (n) => n === 250 && t.show(9) })
    expect(t.shown).toEqual([8])
    expect(t.page()).toBe(9)
  })
})

describe('运营自己动手了，之前说的号不再管', () => {
  const wait: Brain = (_s, _c, nth) => (nth === 1 ? { explain: false, wait: true } : { explain: true, cartIndex: 7 })
  /** [名字, 模型, 说到第几个字时动手] */
  const stages: Array<[string, { brain?: Brain; ms?: number }, number]> = [
    ['还没问模型', {}, 6],
    ['模型说还看不出来，等第二次问', { brain: wait, ms: 200 }, 12],
    ['模型超时，等规则定', { ms: Infinity }, 16]
  ]
  const acts: Array<[string, (t: Awaited<ReturnType<typeof setup>>) => void]> = [
    ['在百应页面上换到 9 号', (t) => t.show(9)],
    ['在操作台上点了 9 号', (t) => void t.engine.explainByOperator!(9)]
  ]
  it.each(stages.flatMap(([stage, o, at]) => acts.map(([act, run]) => ({ stage, act, o, at, run }))))('$stage；运营$act：不切回 7 号，说完时也不切', async ({ o, at, run }) => {
    const t = await setup(o)
    await t.talk(`旁边这双七号链接，里面加厚的里面加厚的里面加厚的，${A}`, { each: (n) => n === at && run(t) })
    expect(t.page()).toBe(9)
    expect(t.shown).not.toContain(7)
    expect(t.finals[0]!.note).toBeTruthy()
  })

  it('换到 10 号以后主播顺口带到 9 号，模型（或规则）回头选了换走以前说的 2 号：不切回去；换走以后又说到的才切', async () => {
    for (const [text, ms] of [['它比九号链接要轻一点', 300], ['它比九号链接要轻一点', 600], ['它比九号链接要轻一点', 1300], ['有人问九号链接多少钱', Infinity], ['九号链接已经卖完了', Infinity]] as const) {
      for (const at of [8, 14]) {
        const t = await again({ ms, brain: only(2) })
        await t.talk(`看一下二号链接，牛皮的，${text}，${A}`, { each: (n) => n === at && t.show(10) })
        expect(t.page(), `${ms} ${at}`).toBe(10)
        expect(t.finals[0]!.note, `${ms} ${at}`).toMatch(/没提交|没有再切/)
      }
    }
    const t = await again({ brain: only(2) })
    await t.talk(`看一下二号链接，牛皮的，它比九号链接要轻一点，${A}来看二号链接，${B}`, { each: (n) => n === 8 && t.show(10) })
    expect(t.page()).toBe(2)
  })
})

/** 模型看到这些就答不讲，没看到就答要讲（听了半句会抢着答要讲） */
const unless = (re: RegExp): Brain => (said, candidates) => (re.test(said) ? { explain: false } : { explain: true, cartIndex: candidates.at(-1)! })
const only = (n: number): Brain => (_said, candidates) => (candidates.includes(n) ? { explain: true, cartIndex: n } : { explain: false })
/** 换一种情况重来 */
const again = async (o: SetupOptions): ReturnType<typeof setup> => {
  vi.clearAllTimers()
  vi.setSystemTime(T0)
  return setup(o)
}

describe('卖货常说的话，不当成撤回口令', () => {
  it.each([
    [8, '来看八号链接，这双不讲价啊，已经是底价了'],
    [8, '来看八号链接，这双不讲究搭配，怎么穿都好看'],
    [8, '来看八号链接，大家别切走啊，福利马上来'],
    [8, '来看八号链接，这双三百九，不对，一百九，大家放心拍'],
    [7, '来看七号链接，做工特别讲究，里面是加厚的'],
    [7, '来看七号链接，正码的，不要拍大一号'],
    [7, '来看七号链接，大家不要走'],
    [7, '来看七号链接，大家不要错过'],
    [7, '来看七号链接，大家先别划走'],
    [7, `来看七号链接，这双新款，大家不要错过，${A}`]
  ])('要讲 %i 号：%s', async (n, text) => {
    for (const mode of ['direct', 'auto'] as const) {
      for (const ms of [600, 1300, Infinity]) {
        const t = await again({ mode, ms })
        await t.talk(text)
        expect(t.shown, `${mode} ${ms}`).toEqual([n])
        // 从说出号码到页面换过去，含点击 1.2 秒、倒数 3 秒
        expect(t.at[0]! - saidAt(text, n === 7 ? '七号' : '八号'), `${mode} ${ms}`).toBeLessThanOrEqual(mode === 'auto' ? 8600 : 5600)
      }
    }
  })

  it('像是撤回、其实说的是别的事：说完时拿整句再问一次，模型看过全句说要讲就讲', async () => {
    for (const brain of [last, ((_s, c, nth) => (nth === 1 ? { explain: false, wait: true } : { explain: true, cartIndex: c.at(-1)! })) as Brain]) {
      const t = await again({ brain })
      await t.talk('来看八号链接，这双我不用讲大家都知道')
      expect(t.shown).toEqual([8])
    }
  })

  it('连说两遍“不要不要”也是撤回，“要不要”不是', async () => {
    for (const [said, shown] of [['来看七号链接，不要不要，看手上这双', []], ['来看七号链接，要不要，要的赶紧拍', [7]]] as const) {
      const t = await again({ brain: unless(/不要不要/) })
      await t.talk(said)
      expect(t.shown, said).toEqual(shown)
    }
  })

  it('真的撤回了照样不切：倒数的收回来，模型超时也不切', async () => {
    for (const part of ['说错了，稍等我拿一下', '这个先不讲，看手上这双', '不要了，看手上这双', '不要不要，看手上这双', '先别，等我拿到手', '算了不要讲了']) {
      for (const ms of [600, Infinity]) {
        const t = await again({ mode: 'auto', ms, brain: unless(/说错|不讲|不要|先别/) })
        await t.talk(`来看七号链接，这双筒高一点，${part}，${A}`)
        expect(t.shown, `${part} ${ms}`).toEqual([])
      }
    }
  })
})

describe('感谢、播报订单绝不能切', () => {
  it.each([
    `${A}恭喜小满、小北、大橙子、小米粒、阿月、小鱼儿、老朋友小张、还有从外地过来的小王小李，七号链接都抢到了，${B}`,
    `${A}感谢小满三十八码两双，小北三十九码一双，大橙子四十码一双，阿月三十七码一双，小鱼儿三十六码一双，七号链接都给你们备注好了，${B}`
  ])('一口气念一长串名字，最后才说号码：%s', async (text) => {
    for (const o of [{ ms: 600 }, { ms: Infinity }, { review: false as const }]) {
      const t = await again({ ...o, brain: unless(/感谢|恭喜/) })
      await t.talk(text)
      expect(t.shown, JSON.stringify(o)).toEqual([])
      if (t.asked[0]) expect(t.asked[0]).toMatch(/^(恭喜|感谢)小满/)
    }
  })

  it.each([
    '七号链接又出了一单，好的', '小满姐七号链接已经付款了，仓库下午就发', '七号链接，又有两个姐妹拍了', '七号链接今天已经成交两百多单了', '小雨，七号链接两双是吧，感谢支持',
    '七号链接的订单我这边看到了', '七号链接已经秒了二十单了', '我们家七号链接今天订单特别多', '七号链接上午拍的都已经出库了', '七号链接刚刚付了款的姐姐私信我一下', '七号链接拍好了的扣个一', '七号链接四十码那位姐姐你的尺码我看到了'
  ])(
    '模型听了半句说要讲，点之前听到在播报订单：%s',
    async (text) => {
      for (const ms of [300, 600, 1300, Infinity]) {
        const t = await again({ ms, brain: unless(/一单|付款|拍了|成交|感谢|订单|秒了|出库|付了款|拍好了|午拍的|那位/) })
        await t.talk(text)
        expect(t.shown, `${ms}`).toEqual([])
      }
    }
  )

  it('催单的话、说到别的号码的话不算：照样切，不多问', async () => {
    for (const text of ['来看七号链接，拍了今天就发货', '来看七号链接，今天拍的今天就发货', '来看七号链接，没抢到的赶紧拍', '来看七号链接，卖完就没有了，抓紧', '来看七号链接，拍完记得截图', '来看七号链接，刚才拍了五号链接的也可以看一下']) {
      const t = await again({ brain: only(7) })
      await t.talk(text)
      expect(t.shown, text).toEqual([7])
      expect(t.at[0]! - saidAt(text, '七号'), text).toBeLessThanOrEqual(3600)
    }
    // 模型没答上来也切
    const t = await again({ ms: Infinity })
    await t.talk('来看七号链接，卖完就没有了，抓紧')
    expect(t.shown).toEqual([7])
  })
})

describe('先感谢、答观众时带到 7 号，隔一会儿才开始介绍它', () => {
  const now7: Brain = (said, c) => (/旁边这双七号/.test(said) ? { explain: true, cartIndex: c.at(-1)! } : { explain: false })
  it.each(['感谢小满下单七号链接，谢谢支持，', '有人问七号链接多少钱，有人说想看，', '感谢小满下单七号链接，谢谢你的关注，'])('没有动作词也算新的一次，再问模型：%s', async (lead) => {
    for (const mode of ['direct', 'auto'] as const) {
      for (const gap of [40, 50, 60, 70, 80]) {
        const text = `${lead}${A.slice(0, gap)}，旁边这双七号链接，里面带绒的，${B}`
        const t = await again({ mode, brain: now7 })
        await t.talk(text)
        expect(t.shown, `${mode} ${gap}`).toEqual([7])
        // 含点击 1.2 秒、倒数 3 秒
        expect(t.at[0]! - saidAt(text, '七号'), `${mode} ${gap}`).toBeLessThanOrEqual(mode === 'auto' ? 8600 : 5600)
      }
    }
  })

  it('刚说到就停了：这句说完时补问', async () => {
    const t = await setup({ brain: now7 })
    await t.talk(`感谢小满下单七号链接，谢谢支持，${A.slice(0, 50)}，旁边这双七号链接`)
    expect(t.shown).toEqual([7])
  })

  it('一直在感谢同一个号：不切，模型没答上来也不切', async () => {
    const thanks = ['小满', '小北', '阿月', '小鱼儿', '大橙子', '小米粒'].map((name) => `感谢${name}拍的七号链接，今天下午就给你发出去，收到以后先在家里走两圈，`).join('')
    for (const ms of [300, Infinity]) {
      const t = await again({ ms, brain: now7 })
      await t.talk(thanks)
      expect(t.shown, `${ms}`).toEqual([])
    }
  })
})

describe('切过去以后顺口带到别的号', () => {
  it.each(['来看八号链接，喜欢高帮的去看七号链接，喜欢低帮的看这个', '来看八号链接，没抢到的回头再去看看七号链接，这双更轻'])('倒数时带到 7 号，模型听完仍然选 8 号：只收回一次，最后切到 8 号：%s', async (text) => {
    const t = await setup({ mode: 'auto', brain: only(8) })
    await t.talk(text)
    expect(t.shown).toEqual([8])
    expect(t.logs().filter((l) => l.detail?.startsWith('倒数时收回'))).toHaveLength(1)
  })

  it.each([
    '来看八号链接，它比七号链接高一点，也更暖和', `来看八号链接，${A}这个底跟七号链接用的是一样的，都是防滑的`, '来看八号链接，七号链接待会再讲，先把这双讲明白',
    '来看八号链接，七号链接没有货了，这双是平替'
  ])('没开模型：对比、说它没有货了，整句说完也不切过去：%s', async (text) => {
    const t = await setup({ review: false })
    await t.talk(text)
    expect(t.shown).toEqual([8])
  })

  it('没开模型：真的换到下一双照样切', async () => {
    const t = await setup({ review: false })
    await t.talk(`来看八号链接，${A}旁边这双是我们的七号链接，${B}`)
    expect(t.shown).toEqual([8, 7])
  })
})

describe('60 秒内又说到刚讲过的号', () => {
  const seven = '七号链接这一款是高帮的里面加绒的穿起来很暖和，'
  const three = '三号链接这一款是低帮的里面单层的春秋穿很合适，'

  it('拿两双对比着轮流说，没有动作词：每个号只换回来一次，不会一直来回切', async () => {
    const apart = await setup({ review: false })
    for (let i = 0; i < 5; i++) {
      await apart.talk(seven, { after: 0 })
      await apart.talk(three, { after: 0 })
    }
    await tick(8000)
    expect(apart.shown).toEqual([7, 3, 7, 3])
    for (const text of [(seven + three).repeat(5), '七号链接是高帮的，三号链接是低帮的，七号链接里面带绒，三号链接是单层的，七号链接是高帮的，三号链接是低帮的，']) {
      const t = await again({})
      await t.talk(text)
      expect(t.shown.length).toBeLessThanOrEqual(4)
    }
  })

  it('运营刚手动换走：顺口又提到不换回去，带动作词的才换回去', async () => {
    for (const o of [{}, { review: false as const }]) {
      for (const [said, page] of [['那个七号链接今天确实是好穿的大家可以放心拍一双，', 9], ['我们再来看七号链接，今天确实是好穿的大家可以放心拍一双，', 7]] as const) {
        const t = await again(o)
        await t.talk('来看七号链接，里面加厚的，')
        t.engine.noteManualAction('explain')
        t.show(9)
        await tick(3000)
        await t.talk(said)
        expect(t.page(), said).toBe(page)
      }
    }
  })
})

describe('刚恢复，还没读到谁在讲解', () => {
  const partial = { rows: [1, 2], partial: true as const }

  it('等着切 5 号的时候才第一次读到 3 号在讲：不算换品，5 号照样切', async () => {
    for (const [text, ms] of [['好的来看五号链接', 600], [`好的来看五号链接，${A}`, 600], [`好的来看五号链接，${A}`, Infinity]] as const) {
      for (let at = 400; at <= 4000; at += 400) {
        const t = await again({ page: null, keep: true, cart: partial, ms })
        setTimeout(() => t.show(3), at)
        await t.talk(text)
        expect(t.shown, `${text.slice(0, 12)} ${ms} ${at}`).toEqual([5])
      }
    }
  })

  it('上次讲的是 3 号，恢复后核对到其实在讲 9 号：也不算换品', async () => {
    const t = await setup({ page: 3, keep: true })
    t.engine.takeover('button')
    t.engine.reportPage({ currentExplain: { cartIndex: 3, unverifiedSince: Date.now() } })
    t.engine.resume()
    expect(t.engine.getState().keepWaiting).toBeDefined()
    await t.talk('好的来看五号链接', { each: (n) => n === 7 && t.show(9) })
    expect(t.page()).toBe(5)
  })

  it('本来就没人在讲、运营手动点了 9 号：还是算运营换的，不切回去', async () => {
    for (const cart of [{ rows: [1, 7, 9] }, { rows: [1, 7, 9], partial: true as const }]) {
      for (const n of [6, 9, 11]) {
        const t = await again({ page: null, cart })
        await t.talk('好的来看七号链接，里面加厚的', { each: (i) => i === n && t.show(9) })
        expect(t.page(), `${JSON.stringify(cart)} ${n}`).toBe(9)
      }
    }
  })

  it('运营点了“再弹一次讲解卡”：不算换品，主播刚说的号照样切', async () => {
    const t = await setup()
    await t.talk('来看七号链接，里面加厚的', { each: (n) => n === 6 && void t.engine.explainByOperator!(12) })
    expect(t.page()).toBe(7)
  })
})

describe('说的就是正在讲的号，续弹断着', () => {
  it('开着模型：不用等整句说完就接上，也不多问；前面先答过别的号也接得上', async () => {
    for (const lead of ['', `感谢小满拍的五号链接，${A}`]) {
      const t = await again({ page: 8, brain: () => ({ explain: false }) })
      // 直播中途才打开持续讲解：8 号正在讲，但没有续弹
      t.engine.setConfig({ ...t.config, keepExplain: { enabled: true, intervalSec: 30 } })
      expect(t.engine.getState().keepExplain).toBeUndefined()
      const text = `${lead}我们八号链接是纯棉的，${B}`
      let joinedAt = 0
      await t.talk(text, { each: () => (joinedAt ||= t.engine.getState().keepExplain ? Date.now() - T0 : 0) })
      expect(t.engine.getState().keepExplain?.cartIndex).toBe(8)
      expect(joinedAt - saidAt(text, '八号')).toBeLessThanOrEqual(3500)
      expect(t.asked.some((x) => x.includes('八号'))).toBe(false)
      expect(t.finals[0]!.note).toContain('提到 8 号链接，正在讲解的就是这个商品，已接上持续讲解')
    }
  })

  it('在感谢、说它卖完了，或者运营点过停止：不接', async () => {
    for (const text of [`感谢小满拍的八号链接，${B}`, `我们八号链接已经卖完了，${B}`]) {
      const t = await again({ page: 8, brain: () => ({ explain: false }) })
      t.engine.setConfig({ ...t.config, keepExplain: { enabled: true, intervalSec: 30 } })
      await t.talk(text)
      expect(t.engine.getState().keepExplain, text).toBeUndefined()
    }
    const stopped = await again({ page: 8, keep: true, brain: () => ({ explain: false }) })
    stopped.engine.stopKeepExplain()
    await stopped.talk(`我们八号链接是纯棉的，${B}`)
    expect(stopped.engine.getState().keepExplain).toBeUndefined()
  })
})

describe('没点成、改口、讲解关着', () => {
  it.each([
    ['前台收到终句', 1250, true, true],
    ['跨句去重已过期', 5500, true, true],
    ['前台收到中间结果', 1250, false, true],
    ['没开复核，前台收到中间结果', 5500, false, false]
  ] as const)('RD-0107 %s，切后台后同号旧话不能替代确认', async (_name, gap, isFinal, review) => {
    let ready = false
    const t = await setup({ review: review ? undefined : false, ms: 150, clickMs: 0, backgroundReady: () => ready })
    const text = '讲解三号链接'
    t.onResult({ sentenceId: 's1', text, isFinal: true, at: Date.now() })
    await tick(gap)
    const card = t.engine.getState().pending[0]!
    expect(card).toMatchObject({ cartIndex: 3, status: 'pendingConfirm' })
    t.onResult({ sentenceId: 's2', text, isFinal, at: Date.now() })
    await tick(30)
    ready = true
    if (!isFinal) {
      await tick(1200)
      t.onResult({ sentenceId: 's2', text, isFinal: true, at: Date.now() })
    }
    await tick(300)
    expect(t.shown).toEqual([])
    expect(t.engine.getState().pending).toMatchObject([{ id: card.id, deadlineAt: card.deadlineAt }])
    t.onResult({ sentenceId: 's3', text, isFinal: true, at: Date.now() })
    await tick(300)
    expect(t.shown).toEqual([3])
  })

  it('RD-0107 后台重说但答复时回到前台，保留原卡，临期的前台口令也不补点', async () => {
    let ready = false
    const t = await setup({ ms: 150, clickMs: 0, backgroundReady: () => ready })
    const say = (sentenceId: string) => t.onResult({ sentenceId, text: '讲解三号链接', isFinal: true, at: Date.now() })
    say('s1')
    await tick(1250)
    const card = t.engine.getState().pending[0]!
    ready = true
    say('s2')
    await tick(30)
    ready = false
    await tick(300)
    expect(t.engine.getState().pending).toMatchObject([{ id: card.id, deadlineAt: card.deadlineAt }])
    await tick(card.deadlineAt! - Date.now() - 50)
    say('s3')
    ready = true
    await tick(300)
    expect(t.engine.getState().pending).toEqual([])
    expect(t.shown).toEqual([])
  })

  it.each([false, true])('RD-0107 后台就绪后，5 秒内明确再说一次同号也能切换，模型复核 %s', async (review) => {
    let ready = false
    const t = await setup({ review: review ? undefined : false, ms: 0, clickMs: 0, backgroundReady: () => ready })
    await t.talk('讲解三号链接', { after: 100 })
    const card = t.engine.getState().pending[0]!
    expect(card).toMatchObject({ cartIndex: 3, status: 'pendingConfirm' })
    await t.talk('讲解三号链接', { after: 100 })
    expect(t.engine.getState().pending).toMatchObject([{ id: card.id, deadlineAt: card.deadlineAt }])
    ready = true
    await tick(1000)
    expect(t.shown).toEqual([])
    await t.talk('讲解三号链接', { after: 300 })
    expect(t.shown).toEqual([3])
    expect(t.engine.getState().pending).toEqual([])
    t.engine.confirm(card.id)
    await tick(2000)
    expect(t.logs().filter(l => l.kind === 'explain' && l.status === 'succeeded')).toHaveLength(1)
  })

  it('页面被弹窗挡住没点成：主播照告警说的在同一句里再说一遍，会再点', async () => {
    for (const page of [12, null]) {
      for (const gap of [A.slice(0, 12), A.slice(0, 45)]) {
        const t = await again({ page, busyAt: 1 })
        await t.talk(`来看七号链接，${gap}，来看七号链接，${B}`)
        expect(t.shown, `${page} ${gap.length}`).toEqual([7])
      }
    }
  })

  it('“我确认后再讲”：主播改口以后，前一张卡片收掉，不留着让人点错', async () => {
    const t = await setup({ mode: 'confirm' })
    const cards: string[] = []
    t.engine.subscribe((s) => {
      const now = s.pending.map((p) => p.cartIndex).join('、')
      if (cards.at(-1) !== now) cards.push(now)
    })
    await t.talk(`来看七号链接，这双筒高一点里面加绒的，说错了，来看八号链接，这双是低帮的，${A}`)
    expect(cards.filter(Boolean)).toEqual(['7', '8'])
    expect(t.finals[0]!.note).toContain('7 号的卡片还在等确认，收回来了')
    // 软件自己收的，不算运营取消
    expect(t.recap()).toMatchObject({ voice: { outcomes: { takenBack: 1, expired: 1 } }, operator: { cancels: 0 }, suspects: { wrong: [] } })
  })

  it('“我确认后再讲”、没开模型：只是顺口拿别的号对比，前一张卡片还在', async () => {
    const t = await setup({ mode: 'confirm', review: false })
    await t.talk('来看七号链接，这双筒高一点', { after: 0 })
    await t.talk('它跟八号链接一样暖和', { after: 0 })
    expect(t.engine.getState().pending.map((p) => p.cartIndex)).toContain(7)
    // 明确换到下一双，前面的就都收掉
    await t.talk('来看九号链接，这双低帮的', { after: 0 })
    expect(t.engine.getState().pending.map((p) => p.cartIndex)).toEqual([9])
  })

  it('讲解关着：不问模型', async () => {
    const t = await setup({ mode: 'off' })
    await t.talk(`七号链接这一款是高帮的，八号链接这一款是低帮的，${A}`)
    expect(t.asked).toEqual([])
    expect(t.finals[0]!.note).toContain('讲解功能关着')
  })
})

describe('下播复盘看得到', () => {
  const byHand = (t: Awaited<ReturnType<typeof setup>>, n: number): void => {
    t.engine.noteManualAction('explain')
    t.show(n)
  }

  it('软件慢了、运营等不及自己点：列成疑似漏触发', async () => {
    const cases: Array<[SetupOptions, string]> = [
      [{ ms: 1400 }, '没提交（已换品'],
      [{ ms: 200, brain: (_s, _c, nth) => (nth === 1 ? { explain: false, wait: true } : { explain: true, cartIndex: 7 }) }, '没提交（运营自己动手了）']
    ]
    for (const [o, why] of cases) {
      const t = await again(o)
      await t.talk(`手上这双七号链接，${A}`, { each: (n) => n === 15 && byHand(t, 7) })
      const r = t.recap()
      expect(r.suspects.missed).toEqual([expect.objectContaining({ cartIndex: 7, elapsedMs: 1000, why: expect.stringContaining(why) })])
      expect(r.voice.ignoredMentions).toBe(0)
    }
    const back = await again({ mode: 'auto', brain: unless(/说错/) })
    await back.talk(`来看七号链接，这双筒高一点，说错了，${A}`, { each: (n) => n === 25 && byHand(back, 7) })
    expect(back.recap().suspects.missed).toEqual([expect.objectContaining({ cartIndex: 7, why: expect.stringContaining('倒数时收回') })])
  })

  it('整句说完才切错、运营马上换掉：号码是半分钟前说的，也列成疑似误触发', async () => {
    const t = await setup({ review: false })
    await t.talk(`这双的帮面跟七号链接一样都是麂皮的，${A}${B}`)
    expect(t.shown).toEqual([7])
    byHand(t, 12)
    expect(t.recap().suspects.wrong).toEqual([expect.objectContaining({ cartIndex: 7 })])
  })

  it('说完才问模型的，备注也写号码是几点说的，不冒出假的疑似漏触发', async () => {
    const t = await setup({ page: 8, brain: () => ({ explain: false }) })
    await t.talk(`我们八号链接是纯棉的，${A}${B}`)
    byHand(t, 9)
    expect(t.finals[0]!.note).toMatch(/^20:00:00 模型：不讲/)
    expect(t.recap().suspects.missed).toEqual([])
  })

  it('说到一半接管：同一个号不写两遍', async () => {
    const t = await setup({ ms: 100, brain: () => ({ explain: false }) })
    await t.talk(`感谢小满拍的七号链接，${A}`, { each: (n) => n === 25 && t.engine.takeover('button') })
    expect(t.recap().voice.ignoredMentions).toBe(1)
  })
})
