/** 几套规则各读一遍当前页面（规则热更新退回用）：数得对、只读、不改页面正在用的规则 */
import { describe, expect, it } from 'vitest'
import { PAGE_CHANNELS, type PageRules } from '@shared/adapter'
import { createPageAgent } from './agent'
import { BAIYING_RULES, MOCK_RULES } from './defaultRules'
import { PAGE_CHANNELS_EX, type PageSnapshotEx, type RuleVitals } from './protocol'
import { loadMock } from './testkit'

const REAL: PageRules = { ...BAIYING_RULES, urlPatterns: MOCK_RULES.urlPatterns }
/** 假页面改字以后能用的规则 */
const REWORDED: PageRules = JSON.parse(JSON.stringify(MOCK_RULES).replace('直播商品', '本场商品').replace('直播中', '开播中')) as PageRules

function open(search: string, rules: PageRules, browseOnly = false) {
  const page = loadMock(search)
  const agent = createPageAgent({ window: page.window, document: page.document, geometry: page.geometry, send: () => undefined, animationFrame: null, browseOnly })
  agent.handle(PAGE_CHANNELS.setRules, rules)
  return {
    page,
    try: (...list: PageRules[]) => agent.handle(PAGE_CHANNELS_EX.tryRules, list) as RuleVitals[],
    snapshot: () => agent.handle(PAGE_CHANNELS.snapshot, null) as PageSnapshotEx
  }
}

describe('用几套规则各读一遍页面', () => {
  it('改字以后：自带规则读不到直播状态和商品，新规则都读得到；页面正在用的规则不变', () => {
    const t = open('fault=reworded', MOCK_RULES)
    const [builtin, next] = t.try(MOCK_RULES, REWORDED)
    expect(builtin).toMatchObject({ page: 'liveConsole', live: 0, cart: 0, ids: 0, explain: 0, replyInput: 1 })
    expect(next).toEqual({ page: 'liveConsole', live: 1, cart: 12, ids: 12, explain: 12, comments: 5, replyInput: 1 })
    expect(t.snapshot().cart).toEqual([])
    t.page.close()
  })

  it('v2 加改字也一样', () => {
    const t = open('variant=v2&fault=reworded', MOCK_RULES)
    expect(t.try(MOCK_RULES, REWORDED).map((v) => v.cart)).toEqual([0, 12])
    t.page.close()
  })

  it('没开播：商品读得到，讲解按钮、直播状态、评论本来就没有', () => {
    const t = open('variant=real&rowKeys=1', REAL)
    expect(t.try(REAL)).toEqual([{ page: 'liveConsole', live: 0, cart: 11, ids: 11, explain: 0, comments: 0, replyInput: 0 }])
    t.page.close()
  })

  it('不滚动页面；浏览副本不接受', () => {
    const t = open('variant=real&live=1&count=30&listHeight=420&rowKeys=1', REAL)
    expect(t.try(REAL)[0]!.explain).toBeGreaterThan(0)
    expect(t.page.scrollY()).toBe(0)
    expect(t.page.mock.listScrollTop()).toBe(0)
    t.page.close()
    const copy = open('', MOCK_RULES, true)
    expect(() => copy.try(MOCK_RULES)).toThrow('不接受')
    copy.page.close()
  })
})
