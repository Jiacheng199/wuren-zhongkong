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

async function setup(o: { brain?: Brain; ms?: number; page?: number; mode?: 'direct' | 'auto'; clickMs?: number } = {}) {
  let l!: AsrListeners
  const store = createMemoryLogStore()
  const engine = createEngine({ logStore: store, allowAuto: true })
  const auto = o.mode === 'auto'
  const config: SessionConfig = {
    products: Array.from({ length: 20 }, (_, i) => ({ id: `p${i + 1}`, cartIndex: i + 1, title: `商品${i + 1}`, aliases: [], price: 100 })),
    voice: DEFAULT_VOICE, timeline: [], limits: { ...DEFAULT_LIMITS },
    levels: { F1: 'confirm', F2: auto ? 'auto' : 'confirm', F3: 'confirm' }, voiceDirectExplain: { enabled: !auto }
  }
  engine.setConfig(config)
  const show = (cartIndex: number): void => engine.reportPage({ currentExplain: { cartIndex } })
  /** 页面先后切到了几号、几点切的 */
  const shown: number[] = []
  const at: number[] = []
  engine.setExecutor({
    execute: (r) =>
      new Promise((done) =>
        setTimeout(() => {
          if (r.kind === 'explain' && engine.getState().currentExplain?.cartIndex !== r.cartIndex) {
            shown.push(r.cartIndex!)
            at.push(Date.now() - T0)
            show(r.cartIndex!)
          }
          done({ ok: true, verified: true })
        }, o.clickMs ?? 1200)
      )
  })
  engine.reportPage({ liveStartedAt: T0 })
  show(o.page ?? 12)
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
    intentJudge: { enabled: () => true, getModelApi: () => ({ url: 'https://llm.example.test/v1', model: 'flash', key: 'k' }), fetch: fetch as never }
  })
  await voice.start()
  /** 一个字一个字地说，标点跟着后一个字出来。each：说完第几个字时做什么；final：最终结果的文字，null 是一直没说完 */
  const talk = async (text: string, p: { each?: (n: number) => void; rewrite?: (s: string, n: number) => string; final?: string | null } = {}): Promise<void> => {
    let heard = ''
    let n = 0
    for (const ch of text) {
      heard += ch
      if (/[，。？]/.test(ch)) continue
      n++
      l.onResult({ sentenceId: 's', text: p.rewrite?.(heard, n) ?? heard, isFinal: false, at: Date.now() })
      await tick(200)
      p.each?.(n)
    }
    if (p.final !== null) {
      await tick(800)
      l.onResult({ sentenceId: 's', text: p.final ?? text, isFinal: true, at: Date.now() })
    }
    await tick(8000)
  }
  const recap = () => buildRecap({ id: 'x', startedAt: T0, endedAt: Date.now(), state: 'ended' }, store.recent(5000).reverse(), parseTranscript([]))
  return { engine, voice, talk, show, shown, at, asked, finals, recap, logs: () => store.recent(5000).reverse(), page: () => engine.getState().currentExplain?.cartIndex }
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
})
