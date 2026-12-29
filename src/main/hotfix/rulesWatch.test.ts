/** 换上热更规则后读不到就退回：判断口径、宽限、不误退、不来回换 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { PageRules } from '@shared/adapter'
import type { ExecResult } from '@shared/engine'
import { DEFAULT_LIMITS, DEFAULT_VOICE, type ActionRecord } from '@shared/types'
import type { RuleVitals } from '../../preload/page/protocol'
import { createEngine } from '../engine'
import { createRulesWatch, lostItems, RULES_WATCH_MS, RULES_WATCH_STRIKES, type RulesTrial } from './rulesWatch'

const GOOD: RuleVitals = { page: 'liveConsole', live: 1, cart: 11, ids: 11, explain: 11, explaining: 1, pop: 1, comments: 5, replyInput: 1 }
const NOTHING: RuleVitals = { page: 'liveConsole', live: 0, cart: 0, ids: 0, explain: 0, explaining: 0, pop: 0, comments: 0, replyInput: 0 }
/** 没开播的中控台：商品有，别的本来就没有 */
const OFF_AIR: RuleVitals = { ...NOTHING, cart: 11, ids: 11 }

describe('比较两套规则', () => {
  it('旧规则读得到、现在读不到的，一样样报出来', () => {
    expect(lostItems(GOOD, GOOD)).toEqual([])
    expect(lostItems(NOTHING, GOOD)).toEqual(['直播状态', '商品列表', '评论', '评论回复框'])
    expect(lostItems({ ...GOOD, explain: 0 }, GOOD)).toEqual(['讲解按钮'])
    expect(lostItems({ ...GOOD, ids: 0 }, GOOD)).toEqual(['商品编号'])
    // 只认得“取消讲解”，不认得“讲解”
    expect(lostItems({ ...GOOD, explain: 1 }, GOOD)).toEqual(['讲解按钮'])
    expect(lostItems({ ...GOOD, page: 'other' }, GOOD)).toEqual(['直播中控台页面'])
    // “讲解中”写错：一行都认不出，或者每行都当成讲解中
    for (const explaining of [0, 11]) expect(lostItems({ ...GOOD, explaining }, GOOD)).toEqual(['讲解中的商品'])
    expect(lostItems({ ...GOOD, pop: 0 }, GOOD)).toEqual(['“弹出讲解卡”按钮'])
    expect(lostItems({ ...GOOD, comments: 1 }, GOOD)).toEqual(['大部分评论'])
  })

  it('评论、回复框开播才有：没开播时旧规则读到的是别处的字，不比', () => {
    expect(lostItems(OFF_AIR, { ...OFF_AIR, comments: 1, replyInput: 1 })).toEqual([])
    expect(lostItems({ ...GOOD, comments: 3 }, GOOD)).toEqual([])
  })

  it('换商品时新旧两行都亮着：两份规则读到的一样，不算差', () => {
    const both: RuleVitals = { ...GOOD, explaining: 2, pop: 2 }
    expect(lostItems(both, both)).toEqual([])
    expect(lostItems(GOOD, both)).toEqual([])
  })

  it('旧规则认出要登录、新规则当成中控台：什么都没读到才算认不出登录失效', () => {
    const login: RuleVitals = { ...NOTHING, page: 'login' }
    expect(lostItems(NOTHING, login)).toEqual(['登录状态'])
    expect(lostItems(NOTHING, login, true)).toEqual(['登录状态'])
    // 新规则读得到商品：是旧规则认错了
    expect(lostItems(OFF_AIR, login)).toEqual([])
    expect(lostItems(login, login)).toEqual([])
    expect(lostItems({ ...NOTHING, page: 'other' }, login)).toEqual([])
  })

  it('旧规则也读不到的不算：百应真改版、页面没画完、没开播', () => {
    expect(lostItems(NOTHING, NOTHING)).toEqual([])
    expect(lostItems(GOOD, NOTHING)).toEqual([])
    expect(lostItems(OFF_AIR, OFF_AIR)).toEqual([])
    expect(lostItems({ ...NOTHING, page: 'other' }, { ...NOTHING, page: 'other' })).toEqual([])
    // 个别行读法不一样
    expect(lostItems({ ...GOOD, cart: 10, ids: 10, explain: 10 }, GOOD)).toEqual([])
  })

  it('没有讲解按钮时，旧规则说的“直播中”可能是别处的字，不当真', () => {
    expect(lostItems(OFF_AIR, { ...OFF_AIR, live: 1 })).toEqual([])
  })

  it('说要登录：以前读到过中控台的，信它；从来没读到过、旧规则却读得到商品，才算规则写错', () => {
    const login: RuleVitals = { ...NOTHING, page: 'login' }
    expect(lostItems(login, GOOD, true)).toEqual([])
    expect(lostItems(login, GOOD, false)).toEqual(['登录状态'])
    expect(lostItems(login, NOTHING, false)).toEqual([])
  })
})

describe('盯着热更规则', () => {
  const rules = (version: string): PageRules => ({ version, urlPatterns: { liveConsole: [], shopAdmin: [], login: [] }, rules: {} })
  const [HOT, PREV, BUILTIN] = [rules('hot'), rules('prev'), rules('builtin')]
  let trial: RulesTrial | undefined
  let reads: Map<PageRules, RuleVitals | Error>
  let busy: boolean
  let broken: [string, string[]][]
  let warned: [string[], string[]][]
  let watch: ReturnType<typeof createRulesWatch>
  const wait = (ticks: number): Promise<unknown> => vi.advanceTimersByTimeAsync(ticks * RULES_WATCH_MS)

  beforeEach(() => {
    vi.useFakeTimers()
    trial = { rules: HOT, fallbacks: [{ to: 'previous', rules: PREV }, { to: 'builtin', rules: BUILTIN }] }
    reads = new Map([[HOT, GOOD], [PREV, GOOD], [BUILTIN, GOOD]])
    busy = false
    broken = []
    warned = []
    watch = createRulesWatch({
      getTrial: () => trial,
      tryRules: async (list) =>
        list.map((r) => {
          const v = reads.get(r)!
          if (v instanceof Error) throw v
          return v
        }),
      isBusy: () => busy,
      onBroken: (to, lost) => {
        broken.push([to, lost])
        trial = undefined
      },
      onWarn: (lost, gained) => warned.push([lost, gained])
    })
    watch.start()
  })
  afterEach(() => {
    watch.stop()
    vi.useRealTimers()
  })

  it('一直读不到、旧规则读得到：满 15 秒才退回换之前那份，只退一次', async () => {
    reads.set(HOT, NOTHING)
    await wait(RULES_WATCH_STRIKES - 1)
    expect(broken).toEqual([])
    await wait(1)
    expect(broken).toEqual([['previous', ['直播状态', '商品列表', '评论', '评论回复框']]])
    await wait(20)
    expect(broken).toHaveLength(1)
  })

  it('换之前那份也读不到、内置的读得到：退回内置', async () => {
    reads.set(HOT, NOTHING)
    reads.set(PREV, NOTHING)
    await wait(RULES_WATCH_STRIKES)
    expect(broken.map(([to]) => to)).toEqual(['builtin'])
  })

  it('哪份都读不到（百应真改版）、只有新规则读得到：一直不退', async () => {
    for (const r of [HOT, PREV, BUILTIN]) reads.set(r, NOTHING)
    await wait(50)
    reads.set(HOT, GOOD)
    await wait(50)
    expect(broken).toEqual([])
    expect(warned).toEqual([])
  })

  it('页面刚加载、列表正在画：中间好过一次、页面没回答过一次，都重新数', async () => {
    reads.set(HOT, NOTHING)
    await wait(RULES_WATCH_STRIKES - 1)
    reads.set(HOT, GOOD)
    await wait(1)
    reads.set(HOT, NOTHING)
    await wait(RULES_WATCH_STRIKES - 1)
    reads.set(HOT, new Error('页面 3000 毫秒内没有回答'))
    await wait(1)
    reads.set(HOT, NOTHING)
    await wait(RULES_WATCH_STRIKES - 1)
    expect(broken).toEqual([])
    await wait(1)
    expect(broken).toHaveLength(1)
  })

  it('登录真的失效：以前读到过中控台，不退', async () => {
    await wait(1)
    reads.set(HOT, { ...NOTHING, page: 'login' })
    await wait(50)
    expect(broken).toEqual([])
  })

  it('有动作正在执行：做完再退', async () => {
    reads.set(HOT, { ...GOOD, explain: 0 })
    busy = true
    await wait(RULES_WATCH_STRIKES + 3)
    expect(broken).toEqual([])
    busy = false
    await wait(1)
    expect(broken).toEqual([['previous', ['讲解按钮']]])
  })

  it('有的读不到、有的多读到：不退，只告警一次', async () => {
    trial!.fallbacks = [{ to: 'builtin', rules: BUILTIN }]
    reads.set(HOT, { ...GOOD, comments: 0 })
    reads.set(BUILTIN, { ...GOOD, cart: 0, ids: 0, explain: 0 })
    await wait(50)
    expect(broken).toEqual([])
    expect(warned).toEqual([[['评论'], ['商品列表']]])
  })

  it('只差评论、回复框：没人说话时本来就是 0 条，不退，只告警一次', async () => {
    reads.set(HOT, { ...GOOD, comments: 0, replyInput: 0 })
    await wait(50)
    expect(broken).toEqual([])
    expect(warned).toEqual([[['评论', '评论回复框'], []]])
  })

  it('讲解按钮坏了，只多读到评论：照样退回', async () => {
    reads.set(HOT, { ...GOOD, explain: 0 })
    for (const r of [PREV, BUILTIN]) reads.set(r, { ...GOOD, comments: 0 })
    await wait(RULES_WATCH_STRIKES)
    expect(broken).toEqual([['previous', ['讲解按钮']]])
  })

  it('和换之前那份比只差评论、和内置的比还差商品：退回内置', async () => {
    reads.set(HOT, { ...GOOD, cart: 0, ids: 0, explain: 0, explaining: 0, pop: 0, comments: 0 })
    reads.set(PREV, { ...GOOD, cart: 0, ids: 0, explain: 0, explaining: 0, pop: 0 })
    await wait(RULES_WATCH_STRIKES)
    expect(broken.map(([to]) => to)).toEqual(['builtin'])
    expect(warned).toEqual([])
  })

  it('登录失效认不出来：以前读到过中控台也退', async () => {
    await wait(1)
    reads.set(HOT, NOTHING)
    for (const r of [PREV, BUILTIN]) reads.set(r, { ...NOTHING, page: 'login' })
    await wait(RULES_WATCH_STRIKES)
    expect(broken).toEqual([['previous', ['登录状态']]])
  })

  /** 忙不忙问真的引擎：执行中的动作不在 state.pending 里，自动续弹连 state.recent 里也没有 */
  describe('接真的引擎：执行器正在页面上干活时不退，做完再退', () => {
    function withEngine() {
      const running: { record: ActionRecord; done(r: ExecResult): void }[] = []
      const engine = createEngine({ execTimeoutMs: 600_000 })
      engine.setExecutor({ execute: (record) => new Promise((done) => running.push({ record, done })) })
      engine.setConfig({
        products: [{ id: 'p3', cartIndex: 3, title: '防晒衣', aliases: [] }], voice: DEFAULT_VOICE, timeline: [],
        levels: { F1: 'confirm', F2: 'confirm', F3: 'confirm' }, limits: DEFAULT_LIMITS, keepExplain: { enabled: true, intervalSec: 60 }
      })
      engine.reportPage({ liveStartedAt: Date.now() })
      engine.resume()
      watch.stop()
      watch = createRulesWatch({
        getTrial: () => trial,
        tryRules: async (list) => list.map((r) => reads.get(r) as RuleVitals),
        isBusy: () => engine.isExecuting(),
        onBroken: (to, lost) => {
          broken.push([to, lost])
          trial = undefined
        },
        onWarn: () => undefined
      })
      watch.start()
      return { engine, running }
    }

    it('操作台点的讲解', async () => {
      const { engine, running } = withEngine()
      reads.set(HOT, { ...GOOD, pop: 0 })
      expect(engine.explainByOperator(3)).toEqual({ ok: true })
      expect(engine.getState().pending).toEqual([])
      await wait(RULES_WATCH_STRIKES + 3)
      expect(broken).toEqual([])
      running[0]!.done({ ok: true, verified: true })
      await wait(1)
      expect(broken).toEqual([['previous', ['“弹出讲解卡”按钮']]])
    })

    it('自动续弹', async () => {
      const { engine, running } = withEngine()
      engine.explainByOperator(3)
      running[0]!.done({ ok: true, verified: true })
      await vi.advanceTimersByTimeAsync(60_000)
      expect(running.map((r) => r.record.kind)).toEqual(['explain', 'explainPop'])
      const { pending, recent } = engine.getState()
      expect([...pending, ...recent].some((r) => r.kind === 'explainPop')).toBe(false)
      reads.set(HOT, { ...GOOD, explain: 0 })
      await wait(RULES_WATCH_STRIKES + 3)
      expect(broken).toEqual([])
      running[1]!.done({ ok: true, verified: true })
      await wait(1)
      expect(broken).toEqual([['previous', ['讲解按钮']]])
      expect(engine.isExecuting()).toBe(false)
    })

    it('离上一次点击不到 1 秒、还在排队的也算；一键接管叫停以后不算', async () => {
      const { engine, running } = withEngine()
      engine.explainByOperator(3)
      expect(engine.isExecuting()).toBe(true)
      running[0]!.done({ ok: false, verified: false, detail: '没点成' })
      await vi.advanceTimersByTimeAsync(0)
      expect(engine.isExecuting()).toBe(false)
      engine.explainByOperator(3)
      expect(running).toHaveLength(1)
      expect(engine.isExecuting()).toBe(true)
      engine.takeover('button')
      expect(engine.isExecuting()).toBe(false)
    })
  })

  it('用着内置规则：不问页面', async () => {
    trial = undefined
    const spy = vi.fn(async () => [])
    const idle = createRulesWatch({ getTrial: () => undefined, tryRules: spy, isBusy: () => false, onBroken: () => undefined, onWarn: () => undefined })
    idle.start()
    await wait(10)
    idle.stop()
    expect(spy).not.toHaveBeenCalled()
  })
})
