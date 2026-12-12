import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { PAGE_CHANNELS, PAGE_EVENTS, type PageComment, type PageSnapshot } from '@shared/adapter'
import { createPageAgent, firstNewComment, type PageAgent } from './agent'
import { MOCK_RULES } from './defaultRules'
import { PAGE_CHANNELS_EX, type CartView, type ManualActionPayload } from './protocol'
import { loadMock, userClick, type MockPage } from './testkit'

let page: MockPage | undefined
let agent: PageAgent | undefined
let sent: { channel: string; payload: unknown }[] = []

beforeEach(() => {
  vi.useFakeTimers()
  vi.setSystemTime(1_000_000)
  sent = []
})
afterEach(() => {
  agent?.stop()
  page?.close()
  agent = undefined
  page = undefined
  vi.useRealTimers()
})

function start(search = '', options: { rules?: boolean; realClick?: boolean } = {}): { page: MockPage; agent: PageAgent } {
  page = loadMock(search)
  agent = createPageAgent({
    window: page.window,
    document: page.document,
    geometry: page.geometry,
    send: (channel, payload) => sent.push({ channel, payload }),
    timers: { setTimeout: (fn, ms) => setTimeout(fn, ms), clearTimeout: (h) => clearTimeout(h as ReturnType<typeof setTimeout>), now: () => Date.now() },
    throttleMs: 400,
    isRealClick: () => options.realClick ?? true
  })
  agent.start()
  if (options.rules !== false) agent.handle(PAGE_CHANNELS.setRules, MOCK_RULES)
  return { page, agent }
}

const of = <T>(channel: string): T[] => sent.filter((s) => s.channel === channel).map((s) => s.payload as T)
const snapshots = (): PageSnapshot[] => of<PageSnapshot>(PAGE_EVENTS.snapshotChanged)
const comments = (): PageComment[] => of<PageComment>(PAGE_EVENTS.comment)
const manual = (): ManualActionPayload[] => of<ManualActionPayload>(PAGE_EVENTS.manualAction)
/** 让页面变化的通知（微任务）和节流定时器都跑完 */
const settle = (ms = 500): Promise<unknown> => vi.advanceTimersByTimeAsync(ms)

describe('评论列表的前后对比', () => {
  it('尾部多出来的是新评论', () => {
    expect(firstNewComment(['a', 'b'], ['a', 'b', 'c'])).toBe(2)
    expect(firstNewComment([], ['a', 'b'])).toBe(0)
    expect(firstNewComment(['a', 'b'], ['a', 'b'])).toBe(2)
  })
  it('头部被丢掉旧评论也能对上', () => {
    expect(firstNewComment(['a', 'b', 'c'], ['b', 'c', 'd', 'e'])).toBe(2)
    expect(firstNewComment(['a', 'b', 'c'], ['c', 'd'])).toBe(1)
  })
  it('内容相同的评论连着出现，按位置算', () => {
    expect(firstNewComment(['好看', '好看'], ['好看', '好看', '好看'])).toBe(2)
  })
  it('完全对不上（列表整个换了）：全部算新的', () => {
    expect(firstNewComment(['a', 'b'], ['x', 'y'])).toBe(0)
  })
})

describe('页面代理：上报', () => {
  it('启动就上报 ready；收到规则后上报第一份页面状态和已有的评论', async () => {
    start()
    expect(of<{ url: string; title: string }>(PAGE_EVENTS.ready)).toHaveLength(1)
    expect(of<{ title: string }>(PAGE_EVENTS.ready)[0]!.title).toContain('模拟中控台')
    expect(snapshots()).toHaveLength(0)
    await settle()
    expect(snapshots()).toHaveLength(1)
    expect(snapshots()[0]).toMatchObject({ page: 'liveConsole', onlineCount: 1234, missing: [] })
    expect(comments().map((c) => c.user)).toEqual(['小鹿', '阿泽', '橙子汽水', '路过的风', '七七'])
    expect(new Set(comments().map((c) => c.id)).size).toBe(5)
  })

  it('没收到规则时不上报页面状态', async () => {
    const { page } = start('', { rules: false })
    page.mock.setOnline(99)
    await settle()
    expect(snapshots()).toHaveLength(0)
  })

  it('页面变了才上报；一阵连续变化只上报一次', async () => {
    const { page } = start()
    await settle()
    expect(snapshots()).toHaveLength(1)

    for (let n = 2000; n < 2010; n++) page.mock.setOnline(n)
    await settle()
    expect(snapshots()).toHaveLength(2)
    expect(snapshots()[1]!.onlineCount).toBe(2009)

    // 页面动了但读出来的内容没变：不上报
    page.mock.setOnline(2009)
    page.document.body.appendChild(page.document.createElement('div'))
    await settle()
    expect(snapshots()).toHaveLength(2)
  })

  it('节流：持续变化时两次上报至少隔 400 毫秒', async () => {
    const { page } = start()
    await settle()
    const base = snapshots().length
    for (let i = 0; i < 20; i++) {
      page.mock.setOnline(3000 + i)
      await vi.advanceTimersByTimeAsync(100)
    }
    // 2 秒内最多 5 次
    expect(snapshots().length - base).toBeGreaterThanOrEqual(3)
    expect(snapshots().length - base).toBeLessThanOrEqual(5)
    const times = snapshots().slice(base).map((s) => s.at)
    for (let i = 1; i < times.length; i++) expect(times[i]! - times[i - 1]!).toBeGreaterThanOrEqual(400)
  })

  it('讲解状态变化会上报', async () => {
    const { page } = start()
    await settle()
    userClick(page, page.buttons('讲解')[2]!)
    await settle()
    expect(snapshots().at(-1)!.currentExplainCartIndex).toBe(3)
  })

  it('新评论只上报一次；评论列表滚动丢掉旧的也不会重复上报', async () => {
    const { page } = start()
    await settle()
    expect(comments()).toHaveLength(5)
    page.mock.addComment('晚风', '还有券吗')
    await settle()
    expect(comments()).toHaveLength(6)
    expect(comments().at(-1)).toMatchObject({ user: '晚风', text: '还有券吗' })

    for (let i = 0; i < 60; i++) {
      page.mock.addComment(`用户${i}`, `第 ${i} 条`)
      if (i % 10 === 9) await settle()
    }
    await settle()
    expect(comments()).toHaveLength(66)
    expect(comments().at(-1)).toMatchObject({ user: '用户59', text: '第 59 条' })
  })

  it('登录失效时上报 login，不上报评论', async () => {
    start('fault=login')
    await settle()
    expect(snapshots()).toHaveLength(1)
    expect(snapshots()[0]).toMatchObject({ page: 'login', loggedIn: false })
    expect(comments()).toHaveLength(0)
  })
})

describe('页面代理：分清运营点的和软件点的', () => {
  it('运营点了“讲解”“发放”：上报 manualAction，带上是哪一个', async () => {
    const { page } = start()
    await settle()
    userClick(page, page.buttons('讲解')[2]!)
    userClick(page, page.buttons('发放')[0]!)
    // 上一个福袋发出去后按钮变成“已发放”，剩下的“发放”按钮里第 2 个是第一张券
    userClick(page, page.buttons('发放')[1]!)
    expect(manual()).toEqual([
      { kind: 'explain', cartIndex: 3, text: '讲解', at: Date.now() },
      { kind: 'grantLuckyBag', name: '开场福袋', text: '发放', at: Date.now() },
      { kind: 'grantCoupon', name: '满 99 减 10 券', text: '发放', at: Date.now() }
    ])
  })

  it('运营点“取消讲解”也算手动操作', async () => {
    const { page } = start()
    userClick(page, page.buttons('讲解')[0]!)
    userClick(page, page.buttons('取消讲解')[0]!)
    expect(manual().map((m) => m.text)).toEqual(['讲解', '取消讲解'])
  })

  it('软件登记过坐标的那一下点击不算手动操作，而且只抵一次', () => {
    const { page, agent } = start()
    const button = page.buttons('讲解')[2]!
    const r = page.geometry.rect(button)
    agent.handle(PAGE_CHANNELS_EX.expectClick, { x: r.x + r.width / 2, y: r.y + r.height / 2 })
    userClick(page, button)
    expect(manual()).toHaveLength(0)
    // 同一个位置紧接着又来一下：这次是运营点的
    userClick(page, page.buttons('取消讲解')[0]!)
    expect(manual()).toHaveLength(1)
  })

  it('软件点过之后运营又点：手动操作里带上离软件那次点击多久、多远（排查误记用）', async () => {
    const { page, agent } = start()
    const button = page.buttons('讲解')[2]!
    const r = page.geometry.rect(button)
    agent.handle(PAGE_CHANNELS_EX.expectClick, { x: r.x + r.width / 2, y: r.y + r.height / 2 })
    userClick(page, button)
    await vi.advanceTimersByTimeAsync(1460)
    userClick(page, page.buttons('取消讲解')[0]!)
    expect(manual()).toEqual([{ kind: 'explain', cartIndex: 3, text: '取消讲解', at: Date.now(), sinceSoftwareClickMs: 1460, softwareClickDistancePx: 0 }])
  })

  it('连着发两次软件点击（讲解 A 再讲解 B）：两次都不算手动操作', async () => {
    const { page, agent } = start()
    for (const i of [1, 4]) {
      const button = page.buttons('讲解')[i]!
      const r = page.geometry.rect(button)
      agent.handle(PAGE_CHANNELS_EX.expectClick, { x: r.x + r.width / 2, y: r.y + r.height / 2 })
      userClick(page, button)
      await vi.advanceTimersByTimeAsync(1000)
    }
    expect(manual()).toHaveLength(0)
  })

  it('软件点击落点和登记的坐标差 1 像素以内（缩放取整）：不算手动操作', () => {
    const { page, agent } = start()
    const button = page.buttons('讲解')[2]!
    const r = page.geometry.rect(button)
    const c = { x: r.x + r.width / 2, y: r.y + r.height / 2 }
    agent.handle(PAGE_CHANNELS_EX.expectClick, c)
    userClick(page, button, { x: c.x + 0.6, y: c.y - 0.6 })
    expect(manual()).toHaveLength(0)
  })

  it('登记的坐标和实际点击位置差得远：算手动操作', () => {
    const { page, agent } = start()
    agent.handle(PAGE_CHANNELS_EX.expectClick, { x: 10, y: 10 })
    userClick(page, page.buttons('讲解')[2]!)
    expect(manual()).toHaveLength(1)
  })

  it('登记超过 2 秒就作废', async () => {
    const { page, agent } = start()
    const button = page.buttons('讲解')[2]!
    const r = page.geometry.rect(button)
    agent.handle(PAGE_CHANNELS_EX.expectClick, { x: r.x + r.width / 2, y: r.y + r.height / 2 })
    await vi.advanceTimersByTimeAsync(2500)
    userClick(page, button)
    expect(manual()).toHaveLength(1)
  })

  it('点别的地方、或者不是真实鼠标点击：不上报', () => {
    const { page } = start()
    userClick(page, page.document.body)
    userClick(page, page.document.querySelector('h3')!)
    expect(manual()).toHaveLength(0)
    agent?.stop()
    page.close()
    const second = start('', { realClick: false })
    userClick(second.page, second.page.buttons('讲解')[0]!)
    expect(manual()).toHaveLength(0)
  })

  it('停止后不再上报', async () => {
    const { page, agent } = start()
    await settle()
    const before = sent.length
    agent.stop()
    page.mock.setOnline(1)
    userClick(page, page.buttons('讲解')[0]!)
    await settle()
    expect(sent.length).toBe(before)
  })
})

describe('页面代理：回答主进程的提问', () => {
  it('snapshot、locate、不认识的通道', () => {
    const { agent } = start()
    expect(agent.handle(PAGE_CHANNELS.snapshot, undefined)).toMatchObject({ page: 'liveConsole', onlineCount: 1234 })
    expect(agent.handle(PAGE_CHANNELS.locate, { type: 'explainButton', cartIndex: 1 })).toMatchObject({ found: true, text: '讲解' })
    expect(() => agent.handle('page:unknown', undefined)).toThrow('不认识的通道')
  })

  it('cartView：画出了哪些行、能不能滚', () => {
    const { agent } = start()
    const view = agent.handle(PAGE_CHANNELS_EX.cartView, null) as CartView
    expect(view.rows.length).toBeGreaterThan(0)
    expect(view.rows[0]).toMatchObject({ cartIndex: 1, rect: expect.any(Object), visible: expect.any(String) })
  })

  it('规则有错时 setRules 返回错误列表', () => {
    const { agent } = start('', { rules: false })
    expect(agent.handle(PAGE_CHANNELS.setRules, { ...MOCK_RULES, rules: { cart: { kind: 'list', fields: {} } } })).toEqual({ ok: false, errors: [expect.stringContaining('anchor 和 repeat')] })
  })
})
