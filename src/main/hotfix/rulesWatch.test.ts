/** 换上热更规则后读不到就退回：判断口径、宽限、不误退、不来回换 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { PageRules } from '@shared/adapter'
import type { RuleVitals } from '../../preload/page/protocol'
import { createRulesWatch, lostItems, RULES_WATCH_MS, RULES_WATCH_STRIKES, type RulesTrial } from './rulesWatch'

const GOOD: RuleVitals = { page: 'liveConsole', live: 1, cart: 11, ids: 11, explain: 11, comments: 5, replyInput: 1 }
const NOTHING: RuleVitals = { page: 'liveConsole', live: 0, cart: 0, ids: 0, explain: 0, comments: 0, replyInput: 0 }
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
  })

  it('旧规则也读不到的不算：百应真改版、页面没画完、没开播', () => {
    expect(lostItems(NOTHING, NOTHING)).toEqual([])
    expect(lostItems(GOOD, NOTHING)).toEqual([])
    expect(lostItems(OFF_AIR, OFF_AIR)).toEqual([])
    expect(lostItems(NOTHING, { ...NOTHING, page: 'login' })).toEqual([])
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
  let mixed: [string[], string[]][]
  let watch: ReturnType<typeof createRulesWatch>
  const wait = (ticks: number): Promise<unknown> => vi.advanceTimersByTimeAsync(ticks * RULES_WATCH_MS)

  beforeEach(() => {
    vi.useFakeTimers()
    trial = { rules: HOT, fallbacks: [{ to: 'previous', rules: PREV }, { to: 'builtin', rules: BUILTIN }] }
    reads = new Map([[HOT, GOOD], [PREV, GOOD], [BUILTIN, GOOD]])
    busy = false
    broken = []
    mixed = []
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
      onMixed: (lost, gained) => mixed.push([lost, gained])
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
    expect(mixed).toEqual([])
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
    expect(mixed).toEqual([[['评论'], ['商品列表']]])
  })

  it('用着内置规则：不问页面', async () => {
    trial = undefined
    const spy = vi.fn(async () => [])
    const idle = createRulesWatch({ getTrial: () => undefined, tryRules: spy, isBusy: () => false, onBroken: () => undefined, onMixed: () => undefined })
    idle.start()
    await wait(10)
    idle.stop()
    expect(spy).not.toHaveBeenCalled()
  })
})
