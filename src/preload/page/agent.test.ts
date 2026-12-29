import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { PAGE_CHANNELS, PAGE_EVENTS, type PageSnapshot } from '@shared/adapter'
import { createPageAgent, firstNewComment, type PageAgent } from './agent'
import { BAIYING_RULES, MOCK_RULES } from './defaultRules'
import { PAGE_CHANNELS_EX, PAGE_EVENTS_EX, type CartView, type FrameBeat, type InputState, type ManualActionPayload, type PageCommentEx } from './protocol'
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

function start(search = '', options: { rules?: boolean; realClick?: boolean; explainOnly?: boolean; browseOnly?: boolean; throttleMs?: number; rereadMs?: number } = {}): { page: MockPage; agent: PageAgent } {
  page = loadMock(search)
  agent = createPageAgent({
    explainOnly: options.explainOnly,
    browseOnly: options.browseOnly,
    window: page.window,
    document: page.document,
    geometry: page.geometry,
    send: (channel, payload) => sent.push({ channel, payload }),
    timers: { setTimeout: (fn, ms) => setTimeout(fn, ms), clearTimeout: (h) => clearTimeout(h as ReturnType<typeof setTimeout>), now: () => Date.now() },
    throttleMs: options.throttleMs ?? 400,
    rereadMs: options.rereadMs ?? 0,
    isRealClick: () => options.realClick ?? true
  })
  agent.start()
  if (options.rules !== false) agent.handle(PAGE_CHANNELS.setRules, MOCK_RULES)
  return { page, agent }
}

const of = <T>(channel: string): T[] => sent.filter((s) => s.channel === channel).map((s) => s.payload as T)
const snapshots = (): PageSnapshot[] => of<PageSnapshot>(PAGE_EVENTS.snapshotChanged)
const comments = (): PageCommentEx[] => of<PageCommentEx>(PAGE_EVENTS.comment)
const manual = (): ManualActionPayload[] => of<ManualActionPayload>(PAGE_EVENTS.manualAction)
const userWheel = (page: MockPage, on: Element): boolean => on.dispatchEvent(new (page.window as Window & typeof globalThis).WheelEvent('wheel', { bubbles: true, deltaY: -100 }))
const mouse = (page: MockPage, on: Element, type: string, buttons = 0): boolean => on.dispatchEvent(new (page.window as Window & typeof globalThis).MouseEvent(type, { bubbles: true, buttons }))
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

  it('浏览副本 2 秒读一次：第一次立即报，之后一直在变也隔 2 秒，最后的变化不漏', async () => {
    const { page } = start('', { browseOnly: true, throttleMs: 2000 })
    const room = page.document.documentElement.dataset
    Object.assign(room, { accountId: 'a', shopId: 's', roomId: 'r' })
    await settle(100)
    expect(snapshots()).toHaveLength(1)

    for (let i = 1; i <= 18; i++) {
      room.roomId = `r${i}`
      await settle(100)
    }
    expect(snapshots()).toHaveLength(1)
    await settle(200)
    expect(snapshots()).toHaveLength(2)
    expect(snapshots()[1]).toMatchObject({ liveIdentity: { room: 'r18' } })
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
    expect(comments().at(-1)).toMatchObject({ user: '晚风', text: '还有券吗', appended: true })

    for (let i = 0; i < 60; i++) {
      page.mock.addComment(`用户${i}`, `第 ${i} 条`)
      if (i % 10 === 9) await settle()
    }
    await settle()
    expect(comments()).toHaveLength(66)
    expect(comments().at(-1)).toMatchObject({ user: '用户59', text: '第 59 条' })
  })

  it('直播状态出现后才读首屏，评论滚出列表前上报，不等整页节流结束', async () => {
    const { page } = start()
    const live = [...page.document.querySelectorAll('*')].find((e) => e.textContent === '直播中')!
    live.textContent = '未开播'
    await settle()
    expect(comments()).toHaveLength(0)
    live.textContent = '直播中'
    await settle()
    expect(comments()[0]?.snapshotIndex).toBe(0)
    for (let i = 0; i < 6; i++) {
      for (let j = 0; j < 10; j++) page.mock.addComment('甲', String(i * 10 + j))
      await settle(10)
    }
    expect(comments().slice(5).map((c) => c.text)).toEqual(Array.from({ length: 60 }, (_, i) => String(i)))
    expect(comments().filter((c) => c.snapshotIndex !== undefined)).toHaveLength(5)
  })

  it('首屏分几批画出来：3 秒内后到的几批从第 0 行起整屏重报，不算追加；过了 3 秒才算', async () => {
    const { page } = start('', { rereadMs: 3000 })
    await settle()
    expect(comments().map((c) => c.snapshotIndex)).toEqual([0, 1, 2, 3, 4])
    page.mock.addComment('甲', '第二批')
    await settle()
    expect(comments().slice(5).map((c) => c.snapshotIndex)).toEqual([0, 1, 2, 3, 4, 5])
    expect(comments().some((c) => 'appended' in c)).toBe(false)
    await settle(3000)
    page.mock.addComment('甲', '新发言')
    await settle()
    expect(comments()).toHaveLength(12)
    expect(comments().at(-1)).toMatchObject({ text: '新发言', appended: true })
    expect(comments().at(-1)).not.toHaveProperty('snapshotIndex')
  })

  it.each(['先清空', '直接换成前 3 条', '换新容器'])('不刷新，列表%s再分两批重画，旧行不算追加', async (how) => {
    const { page, agent } = start('variant=real&live=1', { rules: false, rereadMs: 3000 })
    agent.handle(PAGE_CHANNELS.setRules, { ...BAIYING_RULES, urlPatterns: MOCK_RULES.urlPatterns })
    await settle(4000)
    let box: Element = page.document.querySelector('[data-type=chat]')!.parentElement!
    const rows = Array.from(box.children, (row) => row.cloneNode(true))
    if (how === '换新容器') {
      const next = box.cloneNode(false) as Element
      box.replaceWith(next)
      box = next
      await settle(20)
    } else if (how === '先清空') {
      box.replaceChildren()
      await settle()
    }
    box.replaceChildren(...rows.slice(0, 3))
    await settle()
    box.append(...rows.slice(3))
    await settle()
    expect(comments().some((c) => 'appended' in c)).toBe(false)
    await settle(3000)
    const row = rows[0]!.cloneNode(true) as Element
    row.firstElementChild!.lastElementChild!.textContent = '新发言'
    box.append(row)
    await settle()
    expect(comments().at(-1)).toMatchObject({ text: '新发言', appended: true })
  })

  it('翻回读过的行不上报；往上翻出没读过的，整屏重报并标成旧评论；同时来的新评论仍是追加', async () => {
    const { page } = start()
    const box = page.document.querySelector('.cl_w8')!
    const rows = Array.from({ length: 9 }, (_, i) => {
      const row = box.firstElementChild!.cloneNode(true) as Element
      row.lastElementChild!.textContent = String(i)
      return row
    })
    const show = async (from: number, wheel = true) => {
      if (wheel) userWheel(page, box)
      box.replaceChildren(...rows.slice(from, from + 5))
      await settle(100)
    }
    await show(2, false)
    await settle()
    await show(3, false)
    expect(comments().map((c) => c.text)).toEqual(['2', '3', '4', '5', '6', '7'])
    await show(2)
    await show(3)
    expect(comments()).toHaveLength(6)
    await show(0)
    expect(comments().slice(6).map((c) => [c.text, c.snapshotIndex, c.history])).toEqual([['2', 0, undefined], ['3', 1, undefined], ['4', 2, undefined], ['0', 3, true], ['1', 4, true]])
    await show(3)
    await show(4)
    expect(comments()).toHaveLength(12)
    expect(comments().at(-1)).toMatchObject({ text: '8', appended: true })
  })

  it('滚轮不在评论列表上，不算在翻评论', async () => {
    const { page } = start()
    await settle()
    const box = page.document.querySelector('.cl_w8')!
    userWheel(page, page.buttons('讲解')[0]!)
    const row = box.firstElementChild!.cloneNode(true) as Element
    row.lastElementChild!.textContent = '顶上来的'
    box.prepend(row)
    await settle(100)
    expect(comments().at(-1)).toMatchObject({ text: '顶上来的' })
    expect(comments().at(-1)).not.toHaveProperty('history')
  })

  it.each([
    ['一直按着', () => undefined, true],
    ['按着时鼠标动了', (p: MockPage, box: Element) => mouse(p, box, 'mousemove', 1), true],
    ['松开了', (p: MockPage, box: Element) => mouse(p, box, 'mouseup'), false],
    ['松开时没收到 mouseup，之后鼠标动了', (p: MockPage, box: Element) => mouse(p, box, 'mousemove'), false]
  ] as const)('在评论列表上按下鼠标，%s：过了 31 秒顶上多出来的行算不算翻出来的', async (_name, then, history) => {
    const { page } = start()
    await settle()
    const box = page.document.querySelector('.cl_w8')!
    mouse(page, box, 'mousedown', 1)
    await settle()
    then(page, box)
    await settle(31_000)
    const row = box.firstElementChild!.cloneNode(true) as Element
    row.lastElementChild!.textContent = '顶上来的'
    box.prepend(row)
    await settle(100)
    expect(comments().find((c) => c.text === '顶上来的')!.history ?? false).toBe(history)
  })

  it('运营在评论列表上点着时中间少了一行（删评、拉黑），新评论仍算追加', async () => {
    const { page } = start()
    await settle()
    const box = page.document.querySelector('.cl_w8')!
    const count = comments().length
    box.children[2]!.dispatchEvent(new (page.window as Window & typeof globalThis).MouseEvent('mousedown', { bubbles: true }))
    box.children[2]!.remove()
    await settle(100)
    page.mock.addComment('甲', '新发言')
    await settle()
    expect(comments()).toHaveLength(count + 1)
    expect(comments().at(-1)).toMatchObject({ text: '新发言', appended: true })
  })

  it('百应结构的模拟页整屏重绘时只上报新评论，隐藏行不采集', async () => {
    const { page, agent } = start('variant=real&live=1', { rules: false })
    agent.handle(PAGE_CHANNELS.setRules, { ...BAIYING_RULES, urlPatterns: MOCK_RULES.urlPatterns })
    await settle()
    expect(comments()).toHaveLength(5)
    page.mock.addComment('甲', '可见')
    page.mock.addComment('乙', '隐藏')
    const rows = page.document.querySelectorAll<HTMLElement>('section > div > div > div[data-type]')
    rows[6]!.style.display = 'none'
    await settle()
    expect(comments().slice(5).map((c) => c.text)).toEqual(['可见'])
  })

  it('同一批节点反向排序再恢复，不能把移动的旧行上报成可回复的追加', async () => {
    const { page } = start()
    await settle()
    const box = page.document.querySelector('.cl_w8')!
    for (let i = 0; i < 8; i++) {
      box.replaceChildren(...Array.from(box.children).reverse())
      await settle()
    }
    expect(comments()).toHaveLength(5)
    page.mock.addComment('小鹿', '3 号链接多少钱')
    await settle()
    expect(comments()).toHaveLength(6)
    expect(comments().at(-1)).toMatchObject({ appended: true })
  })

  it('整屏倒序后同步店铺回复，原提问只重读一次，随后同文连发仍是新增', async () => {
    const { page, agent } = start('variant=real&live=1', { rules: false })
    agent.handle(PAGE_CHANNELS.setRules, { ...BAIYING_RULES, urlPatterns: MOCK_RULES.urlPatterns })
    await settle()
    const question = () => comments().filter(c => c.text === '可以开票吗')
    page.mock.addComment('甲', '可以开票吗')
    await settle()
    const box = page.document.querySelector('[data-type=chat]')!.parentElement!
    box.replaceChildren(...Array.from(box.children, row => row.cloneNode(true)).reverse())
    await settle()
    expect(question()).toHaveLength(1)
    page.mock.addComment('我的小店', '可备注抬头')
    await settle()
    expect(question().map(c => c.snapshotIndex)).toEqual([undefined, 5])
    page.mock.addComment('甲', '可以开票吗')
    page.mock.addComment('甲', '可以开票吗')
    await settle()
    expect(question().map(c => c.snapshotIndex)).toEqual([undefined, 5, undefined, undefined])
  })

  it('从顶部插入的评论按先后顺序上报，不重复上报原有行', async () => {
    const { page } = start()
    await settle()
    const box = page.document.querySelector('.cl_w8')!
    for (const text of ['先发', '后发']) {
      const row = box.firstElementChild!.cloneNode(true) as Element
      row.lastElementChild!.textContent = text
      box.prepend(row)
    }
    await settle()
    expect(comments().slice(5).map((c) => c.text)).toEqual(['先发', '后发'])
  })

  it('重新挂载时整屏倒序、编号补齐或整批变动不产生增量，单条新编号和复用节点的新发言保留', async () => {
    const { page } = start()
    await settle()
    const box = page.document.querySelector('.cl_w8')!
    box.replaceChildren(...Array.from(box.children, (e) => e.cloneNode(true)).reverse())
    await settle()
    expect(comments()).toHaveLength(5)
    for (const id of ['a', 'b', '']) {
      Array.from(box.children).forEach((row, i) => row.setAttribute('data-msg-id', id ? id + i : ''))
      await settle()
    }
    expect(comments()).toHaveLength(5)
    const row = box.lastElementChild!
    row.lastElementChild!.textContent = '新发言'
    row.setAttribute('data-msg-id', 'c')
    await settle()
    row.setAttribute('data-msg-id', 'd')
    await settle()
    expect(comments().slice(5).map((c) => c.messageId)).toEqual(['c', 'd'])
  })

  it('滚回旧窗口后往复滚动，旧行不再当成新发言，即使节点重建', async () => {
    const { page } = start()
    await settle()
    const box = page.document.querySelector('.cl_w8')!
    const old = box.innerHTML
    page.mock.addComment('甲', '新问题')
    box.firstElementChild!.remove()
    await settle()
    const next = box.innerHTML
    for (let i = 0; i < 10; i++) {
      box.innerHTML = i % 2 ? next : old
      await settle()
    }
    expect(comments().filter((c) => c.snapshotIndex === undefined).map((c) => c.text)).toEqual(['新问题'])
  })

  it('重建节点后先跨两行再往回滚一行，未见过的窗口也不会把旧行重新算作新增', async () => {
    const { page } = start()
    await settle()
    const box = page.document.querySelector('.cl_w8')!
    page.mock.addComment('甲', '第六条')
    page.mock.addComment('乙', '第七条')
    const rows = Array.from(box.children)
    for (const offset of [2, 1, 0, 2, 1, 2]) {
      box.replaceChildren(...rows.slice(offset, offset + 5).map((row) => row.cloneNode(true)))
      await settle()
    }
    expect(comments().slice(5).map((c) => c.text)).toEqual(['第六条', '第七条'])
  })

  it('同一批评论经历百次重绘、重建与往复滚动仅保留原有条数，随后同人同文连发仍正常上报', async () => {
    const { page } = start()
    await settle()
    const box = page.document.querySelector('.cl_w8')!
    page.mock.addComment('甲', '可以开票吗')
    await settle()
    const baseRows = Array.from(box.children)
    for (let i = 0; i < 100; i++) {
      const slice = i % 3 === 0 ? baseRows : i % 3 === 1 ? [...baseRows].reverse() : baseRows.slice(1)
      box.replaceChildren(...slice.map((row) => row.cloneNode(true)))
      await settle()
    }
    expect(comments().filter((c) => c.text === '可以开票吗' && c.snapshotIndex === undefined)).toHaveLength(1)
    box.replaceChildren(...baseRows.map((row) => row.cloneNode(true)))
    await settle()
    page.mock.addComment('甲', '可以开票吗')
    await settle()
    expect(comments().filter((c) => c.text === '可以开票吗' && c.snapshotIndex === undefined)).toHaveLength(2)
    expect(comments().at(-1)).toMatchObject({ user: '甲', text: '可以开票吗', appended: true })
  }, 60_000)

  it('编号占位值不能让同场不同评论被当成一条', async () => {
    const { page } = start()
    const rows = Array.from(page.document.querySelector('.cl_w8')!.children)
    for (const [i, id] of ['0', 'null', 'undefined', '-', ' '].entries()) rows[i]!.setAttribute('data-message-id', id)
    await settle()
    expect(comments()).toHaveLength(5)
    expect(comments().some((c) => c.messageId)).toBe(false)
  })

  it('满屏同名同文，列表向前滚动后仍能看出新增加的行', async () => {
    const { page } = start()
    await settle()
    for (let i = 0; i < 50; i++) page.mock.addComment('甲', '好')
    await settle()
    page.mock.addComment('甲', '好')
    await settle()
    expect(comments().filter((c) => c.text === '好')).toHaveLength(51)
  })

  it('用页面的消息编号区分同一昵称相同正文，列表重建时标明首行', async () => {
    const { page, agent } = start()
    const box = page.document.querySelector('.cl_w8')!
    box.lastElementChild!.setAttribute('data-msg-id', 'm1')
    await settle()
    expect(comments().at(-1)?.messageId).toBe('m1')
    const row = box.lastElementChild!.cloneNode(true) as Element
    row.setAttribute('data-msg-id', 'm2')
    box.appendChild(row)
    await settle()
    expect(comments().at(-1)?.messageId).toBe('m2')
    expect(comments()).toHaveLength(6)
    agent.handle(PAGE_CHANNELS.setRules, MOCK_RULES)
    await settle()
    expect(comments()[6]?.snapshotIndex).toBe(0)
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
  it('后台只上报商品与场次，评论首屏和新增都不采集', async () => {
    const { page } = start('', { explainOnly: true })
    const root = page.document.documentElement
    Object.assign(root.dataset, { accountId: 'a', shopId: 's', roomId: 'r' })
    await settle()
    expect(snapshots().at(-1)).toMatchObject({ liveIdentity: { account: 'a', shop: 's', room: 'r' } })
    page.mock.addComment('观众', '这条只应由前台读取')
    delete root.dataset.roomId
    await settle()
    expect(snapshots().at(-1)).not.toHaveProperty('liveIdentity')
    expect(comments()).toEqual([])
  })

  it('普通浏览不抢占讲解，按下讲解按钮即中断后台，点击只上报一次', async () => {
    const { page } = start()
    page.document.documentElement.dataset.roomId = 'r'
    await settle()
    const w = page.window as unknown as { MouseEvent: typeof MouseEvent }
    const button = page.buttons('讲解')[2]!
    for (const type of ['wheel', 'mousemove', 'mousedown']) page.document.body.dispatchEvent(new w.MouseEvent(type, { bubbles: true }))
    expect(of(PAGE_EVENTS_EX.explainIntent)).toEqual([])
    button.dispatchEvent(new w.MouseEvent('mousedown', { bubbles: true }))
    expect(of(PAGE_EVENTS_EX.explainIntent)).toHaveLength(1)
    expect(manual()).toEqual([])
    userClick(page, button)
    expect(manual()).toHaveLength(1)
  })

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

describe('页面代理：运营是不是刚动过页面', () => {
  const fire = (page: MockPage, type: string, at: { x: number; y: number }, deltaY = 100): void => {
    const w = page.window as unknown as { MouseEvent: typeof MouseEvent; WheelEvent: typeof WheelEvent }
    const event = type === 'wheel' ? new w.WheelEvent(type, { bubbles: true, clientX: at.x, clientY: at.y, deltaY }) : new w.MouseEvent(type, { bubbles: true, clientX: at.x, clientY: at.y })
    page.document.body.dispatchEvent(event)
  }
  const ago = (agent: PageAgent): number | undefined => (agent.handle(PAGE_CHANNELS_EX.cartView, { passive: true }) as CartView).operatorInputAgoMs

  it('没动过：没有这个字段；滚轮、按下鼠标之后开始计时', async () => {
    const { page, agent } = start()
    expect(ago(agent)).toBeUndefined()
    fire(page, 'wheel', { x: 300, y: 300 })
    await vi.advanceTimersByTimeAsync(1200)
    expect(ago(agent)).toBe(1200)
    fire(page, 'mousedown', { x: 10, y: 10 })
    expect(ago(agent)).toBe(0)
  })

  it('软件登记过的滚轮和点击不算运营动的', async () => {
    const { page, agent } = start()
    agent.handle(PAGE_CHANNELS_EX.expectClick, { x: 300, y: 300, wheel: true, deltaY: 288 })
    // 一次滚轮分成两个事件到，也都算软件的
    fire(page, 'wheel', { x: 300, y: 300 }, 200)
    fire(page, 'wheel', { x: 301, y: 300 }, 88)
    agent.handle(PAGE_CHANNELS_EX.expectClick, { x: 500, y: 200 })
    fire(page, 'mousedown', { x: 500, y: 200 })
    expect(ago(agent)).toBeUndefined()
    // 登记的滚轮不会抵掉点击的登记，反过来也一样
    expect(manual()).toHaveLength(0)
    // 登记的量用完了：同一个位置紧接着再来一下，是运营在滚
    await vi.advanceTimersByTimeAsync(300)
    fire(page, 'wheel', { x: 300, y: 300 }, 96)
    expect(ago(agent)).toBe(0)
  })

  it('位置不对、方向不对、登记过期的滚轮：是运营在滚', async () => {
    const { page, agent } = start()
    agent.handle(PAGE_CHANNELS_EX.expectClick, { x: 300, y: 300, wheel: true, deltaY: 288 })
    fire(page, 'wheel', { x: 600, y: 600 }, 288)
    expect(ago(agent)).toBe(0)
    await vi.advanceTimersByTimeAsync(1000)
    fire(page, 'wheel', { x: 300, y: 300 }, -288)
    expect(ago(agent)).toBe(0)
    await vi.advanceTimersByTimeAsync(3500)
    fire(page, 'wheel', { x: 300, y: 300 }, 288)
    expect(ago(agent)).toBe(0)
  })

  it('脚本触发的事件不算', () => {
    const { page, agent } = start('', { realClick: false })
    fire(page, 'wheel', { x: 300, y: 300 })
    fire(page, 'mousedown', { x: 300, y: 300 })
    expect(ago(agent)).toBeUndefined()
  })

  it('运营点“弹出讲解卡”：上报成续弹的手动操作', () => {
    const { page } = start()
    userClick(page, page.buttons('讲解')[2]!)
    userClick(page, page.buttons('弹出讲解卡')[0]!)
    expect(manual().map((m) => [m.kind, m.cartIndex, m.text])).toEqual([['explain', 3, '讲解'], ['explainPop', 3, '弹出讲解卡']])
  })
})

describe('页面代理：键盘（回复评论用）', () => {
  const key = (page: MockPage, el: Element, k: string, init: KeyboardEventInit = {}): void => {
    const Key = (page.window as unknown as { KeyboardEvent: typeof KeyboardEvent }).KeyboardEvent
    el.dispatchEvent(new Key('keydown', { key: k, bubbles: true, cancelable: true, ...init }))
  }
  const box = (agent: PageAgent): InputState => agent.handle(PAGE_CHANNELS_EX.readInput, 'commentInput') as InputState

  it('读回复框：带上“运营一共动过几次页面”；运营按一下键盘、点一下鼠标都算一次', () => {
    const { page, agent } = start()
    expect(box(agent)).toMatchObject({ found: true, count: 1, value: '', operatorInputCount: 0 })
    key(page, page.mock.replyBox()!, 'a')
    expect(box(agent).operatorInputCount).toBe(1)
    const Mouse = (page.window as unknown as { MouseEvent: typeof MouseEvent }).MouseEvent
    page.document.body.dispatchEvent(new Mouse('mousedown', { bubbles: true, clientX: 5, clientY: 5 }))
    expect(box(agent).operatorInputCount).toBe(2)
    expect((agent.handle(PAGE_CHANNELS_EX.cartView, { passive: true }) as CartView).operatorInputAgoMs).toBe(0)
  })

  it('RD-0104：鼠标离开页面不算运营动过页面，也不上报手动操作', () => {
    const { page, agent } = start()
    const Mouse = (page.window as unknown as { MouseEvent: typeof MouseEvent }).MouseEvent
    for (const type of ['mouseout', 'mouseleave']) page.buttons('讲解')[2]!.dispatchEvent(new Mouse(type, { bubbles: true, clientX: -1, clientY: -1 }))
    expect(box(agent).operatorInputCount).toBe(0)
    expect((agent.handle(PAGE_CHANNELS_EX.cartView, { passive: true }) as CartView).operatorInputAgoMs).toBeUndefined()
    expect(manual()).toEqual([])
  })

  it('软件登记过的按键不算运营动的：登记几下抵几下，过期作废', async () => {
    const { page, agent } = start()
    agent.handle(PAGE_CHANNELS_EX.expectClick, { x: 0, y: 0, keys: 2 })
    key(page, page.mock.replyBox()!, 'Backspace')
    key(page, page.mock.replyBox()!, 'Backspace')
    expect(box(agent).operatorInputCount).toBe(0)
    // 第三下没登记过：是运营按的
    key(page, page.mock.replyBox()!, 'Backspace')
    expect(box(agent).operatorInputCount).toBe(1)
    // 登记了但 2 秒内没来：作废
    agent.handle(PAGE_CHANNELS_EX.expectClick, { x: 0, y: 0, keys: 1 })
    await vi.advanceTimersByTimeAsync(2500)
    key(page, page.mock.replyBox()!, 'a')
    expect(box(agent).operatorInputCount).toBe(2)
    // 按键的登记不会抵掉点击，点击的登记也不会抵掉按键
    agent.handle(PAGE_CHANNELS_EX.expectClick, { x: 10, y: 10 })
    key(page, page.mock.replyBox()!, 'a')
    expect(box(agent).operatorInputCount).toBe(3)
  })

  it('软件发的回车（登记过）：不上报手动操作；评论照常发出去', () => {
    const { page, agent } = start()
    page.mock.replyBox()!.value = '亲，有货的'
    agent.handle(PAGE_CHANNELS_EX.expectClick, { x: 0, y: 0, keys: 1 })
    key(page, page.mock.replyBox()!, 'Enter')
    expect(page.mock.state.replies).toEqual(['亲，有货的'])
    expect(manual()).toEqual([])
    expect(box(agent).operatorInputCount).toBe(0)
  })

  it('运营自己在回复框里按回车发评论：上报成回复评论的手动操作（不带评论内容）', () => {
    const { page } = start()
    const reply = page.mock.replyBox()!
    // 框是空的、按着 Shift、输入法选字中：都不算发评论
    key(page, reply, 'Enter')
    reply.value = '运营自己写的'
    key(page, reply, 'Enter', { shiftKey: true })
    key(page, reply, 'Enter', { isComposing: true })
    expect(manual()).toEqual([])
    key(page, reply, 'Enter')
    expect(manual()).toEqual([{ kind: 'replyComment', text: '回车', at: Date.now() }])
    expect(JSON.stringify(manual())).not.toContain('运营自己写的')
  })

  it('运营在主播消息框里按回车：不算回复评论', () => {
    const { page } = start()
    page.mock.hostBox()!.value = '提醒主播'
    key(page, page.mock.hostBox()!, 'Enter')
    expect(manual()).toEqual([])
  })

  it('readComments：直接读评论列表', () => {
    const { page, agent } = start()
    page.mock.addComment('甲', '好看')
    expect((agent.handle(PAGE_CHANNELS_EX.readComments, null) as { user: string; text: string }[]).at(-1)).toEqual({ user: '甲', text: '好看' })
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

describe('页面代理：帧心跳', () => {
  /** 假的 requestAnimationFrame：手动“画一帧” */
  function startWithFrames(): { frame: (n?: number) => void; beats: () => FrameBeat[] } {
    page = loadMock('')
    let pending: (() => void)[] = []
    agent = createPageAgent({
      window: page.window,
      document: page.document,
      geometry: page.geometry,
      send: (channel, payload) => sent.push({ channel, payload }),
      timers: { setTimeout: (fn, ms) => setTimeout(fn, ms), clearTimeout: (h) => clearTimeout(h as ReturnType<typeof setTimeout>), now: () => Date.now() },
      animationFrame: (cb) => void pending.push(cb),
      frameReportMs: 2000
    })
    agent.start()
    return {
      frame(n = 1) {
        for (let i = 0; i < n; i++) {
          const now = pending
          pending = []
          now.forEach((cb) => cb())
        }
      },
      beats: () => of<FrameBeat>(PAGE_EVENTS_EX.frames)
    }
  }

  it('每 2 秒报一次这段时间画了几帧；不画的时候照样报（报 0）', async () => {
    const { frame, beats } = startWithFrames()
    frame(120)
    await settle(2000)
    expect(beats()).toEqual([{ frames: 120, ms: 2000, visible: true, at: 1_002_000 }])
    // 页面不刷新了：rAF 不来，定时器照跑
    await settle(2000)
    expect(beats()[1]).toMatchObject({ frames: 0, ms: 2000 })
    frame(5)
    await settle(2000)
    expect(beats().map((b) => b.frames)).toEqual([120, 0, 5])
  })

  it('停了以后不再报，也不再约下一帧', async () => {
    const { frame, beats } = startWithFrames()
    frame(10)
    agent!.stop()
    frame(10)
    await settle(10_000)
    expect(beats()).toEqual([])
  })

  it('不给 requestAnimationFrame（null）就不发帧心跳', async () => {
    page = loadMock('')
    agent = createPageAgent({ window: page.window, document: page.document, geometry: page.geometry, send: (channel, payload) => sent.push({ channel, payload }), animationFrame: null })
    agent.start()
    await settle(10_000)
    expect(of(PAGE_EVENTS_EX.frames)).toEqual([])
  })
})

it('搜索和排序变化触发商品视图失效，清除条件后恢复，不上报搜索内容', async () => {
  const { page, agent } = start('variant=real&live=1&rowKeys=1&listHeight=420&count=54')
  agent.handle(PAGE_CHANNELS.setRules, { ...BAIYING_RULES, urlPatterns: MOCK_RULES.urlPatterns })
  await settle()
  const input = page.document.querySelector<HTMLInputElement>('input[placeholder*="商品"]')!
  const Event = page.document.defaultView!.Event
  for (const value of ['仅本地搜索内容', '']) {
    input.value = value
    input.dispatchEvent(new Event('input', { bubbles: true }))
    await settle()
    expect(!!(snapshots().at(-1) as {cartRestricted?: boolean}).cartRestricted).toBe(!!value)
    expect(JSON.stringify(snapshots())).not.toContain('仅本地搜索内容')
  }
  const sort = page.document.createElement('button')
  sort.textContent = '销量排序'
  page.document.body.appendChild(sort)
  sort.setAttribute('aria-sort', 'descending')
  await settle()
  expect(snapshots().at(-1)).toMatchObject({cartRestricted:true})
  sort.setAttribute('aria-sort', 'none')
  await settle()
  expect(snapshots().at(-1)).not.toHaveProperty('cartRestricted')
})

it('RD-0058：过期 locate 请求降级为只读不滚动，browseOnly 拒绝 restoreScroll', async () => {
  const { page, agent } = start('')
  agent.handle(PAGE_CHANNELS.setRules, MOCK_RULES)
  let scrolled = 0
  const btn = page.buttons('讲解')[2]!
  const realRect = page.geometry.rect.bind(page.geometry)
  page.geometry.rect = (el) => (el === btn ? { x: 1305, y: 200, width: 68, height: 32 } : realRect(el))
  page.geometry.scrollIntoView = () => { scrolled++ }
  // 已过期的 before：必须自动退回 passive，不触发 scrollIntoView
  const expired = agent.handle(PAGE_CHANNELS.locate, { type: 'explainButton', cartIndex: 3, before: Date.now() - 1, trackScroll: true }) as { visible?: boolean; hidden?: string }
  expect(expired).toMatchObject({ visible: false, hidden: 'offscreen' })
  expect(scrolled).toBe(0)
  // 过期 restoreScroll 不执行
  expect(agent.handle(PAGE_CHANNELS_EX.restoreScroll, { before: Date.now() - 1 })).toBe(0)
  // 浏览副本拒绝 restoreScroll
  const browse = createPageAgent({ window: page.window, document: page.document, geometry: page.geometry, browseOnly: true, send: () => {}, animationFrame: null })
  expect(() => browse.handle(PAGE_CHANNELS_EX.restoreScroll, null)).toThrow('浏览页不接受执行请求')
})

it('RD-0063：browseOnly 模式在未下发规则时保留 missing=["rules"]，规则生效后仅清空业务 missing', () => {
  const { page } = start('', { rules: false })
  const browse = createPageAgent({
    window: page.window,
    document: page.document,
    geometry: page.geometry,
    browseOnly: true,
    send: () => {},
    animationFrame: null
  })

  // 未下发规则前：保留 ['rules'] 以便主进程主动发现并重推规则，仍不返回 cart/grants
  const beforeRules = browse.handle(PAGE_CHANNELS.snapshot, undefined) as PageSnapshot & { browsing?: boolean }
  expect(beforeRules).toMatchObject({
    browsing: true,
    cart: [],
    grants: [],
    missing: ['rules']
  })

  // 下发规则后（即使包含页面缺失的业务元素规则）：missing 不再包含 'rules' 也不外泄其他业务缺失项
  browse.handle(PAGE_CHANNELS.setRules, {
    ...MOCK_RULES,
    rules: {
      ...MOCK_RULES.rules,
      missingCustomButton: { kind: 'element', text: '不存在的业务按钮', required: true }
    }
  })
  const afterRules = browse.handle(PAGE_CHANNELS.snapshot, undefined) as PageSnapshot & { browsing?: boolean }
  expect(afterRules).toMatchObject({
    page: 'liveConsole',
    loggedIn: true,
    live: true,
    browsing: true,
    cart: [],
    grants: [],
    missing: []
  })
})
