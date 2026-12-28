/** 页面重画、运营翻评论时，整条链路（页面读取 → 评论记录、高频问题、自动回复、提词屏）都不重复、不漏。真实百应的评论没有消息编号，这里也没有。 */
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { PAGE_CHANNELS, PAGE_EVENTS, type PageComment } from '@shared/adapter'
import { DEFAULT_LIMITS, DEFAULT_VOICE, type ActionRecord, type ActionRequest, type EngineState, type SessionConfig } from '@shared/types'
import { createPageAgent } from '../../preload/page/agent'
import { BAIYING_RULES, MOCK_RULES } from '../../preload/page/defaultRules'
import { loadMock } from '../../preload/page/testkit'
import { createEngine } from '../engine'
import { createLiveCommentFeed } from '../prompter/liveComments'
import { createCommentAssistant } from './assistant'
import { parseCsv, recordFileName } from './csv'
import { createCommentRecorder } from './recorder'
import { createReplyProposer } from './replies'

const START = new Date(2026, 11, 28, 20, 0, 0).getTime()
const ASK = '什么时候发货？'
const ANSWERS = [{ id: 'ship', keywords: ['发货'], answer: '今天拍，48 小时内发货' }]
let dir: string

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'wzk-reread-'))
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] })
  vi.setSystemTime(START)
})
afterEach(async () => {
  vi.useRealTimers()
  await rm(dir, { recursive: true, force: true })
})

const tick = (ms: number) => vi.advanceTimersByTimeAsync(ms)

/** 打开一次页面；关掉再开就相当于刷新。real = 百应的评论结构 */
function openPage(onComment: (c: PageComment) => void, real = false) {
  const page = loadMock(real ? 'variant=real&live=1' : '')
  const agent = createPageAgent({
    window: page.window, document: page.document, geometry: page.geometry, isRealClick: () => true,
    send: (channel, payload) => { if (channel === PAGE_EVENTS.comment) onComment(payload as PageComment) },
    timers: { setTimeout: (fn, ms) => setTimeout(fn, ms), clearTimeout: (h) => clearTimeout(h as never), now: () => Date.now() }
  })
  agent.start()
  agent.handle(PAGE_CHANNELS.setRules, real ? { ...BAIYING_RULES, urlPatterns: MOCK_RULES.urlPatterns } : MOCK_RULES)
  return { page, close: () => { agent.stop(); page.close() } }
}
type Tab = ReturnType<typeof openPage>

async function setup() {
  const state: Pick<EngineState, 'mode' | 'liveStartedAt' | 'pending' | 'recent'> = { mode: 'running', liveStartedAt: START, pending: [], recent: [] }
  const replies: string[] = []
  const recorder = createCommentRecorder({ dir, heartbeatMs: 0, flushMs: 1e9 })
  recorder.setLive(START, 'seen')
  await recorder.flush()
  const replier = createReplyProposer({
    getConfig: () => ({ enabled: true, level: 'auto', minIntervalSec: 10, maxPerSession: 60, mentionAuthor: true }),
    engine: {
      getState: () => state,
      submit(r: ActionRequest) {
        replies.push(r.replyText ?? '')
        return { ...r, id: 'a' + replies.length, status: 'succeeded', createdAt: Date.now(), statusAt: Date.now() } as ActionRecord
      }
    }
  })
  let say!: (c: PageComment) => void
  const assistant = createCommentAssistant({ onComment: (l) => { say = l; return () => undefined }, getAnswers: () => ANSWERS, recorder, replier, tickMs: 0 })
  const feed = createLiveCommentFeed({ onChange: () => undefined })
  feed.setLive(START)
  const rows = async (): Promise<string[]> => {
    await recorder.flush()
    return parseCsv(await readFile(join(dir, recordFileName(START)), 'utf8')).slice(1).map((r) => `${r[2]}:${r[3]}`)
  }
  const shown = () => feed.getState().comments.map((c) => `${c.user}:${c.text}`)
  return {
    replies, rows, shown,
    open: (real = false): Tab => openPage((c) => { say(c); feed.ingest(c) }, real),
    counts: async () => ({ rows: (await rows()).length, replies: replies.length, hot: assistant.getState().hot.length, recent: assistant.getState().recentCount, shown: shown().length })
  }
}

/** 百应结构的评论区。行节点一直留着，像 React 那样追加 */
function realList(tab: Tab) {
  let box: Element = tab.page.document.querySelector('[data-type=chat]')!.parentElement!
  const sample = box.firstElementChild!.cloneNode(true) as Element
  return {
    get box() { return box },
    set box(next) { box = next },
    row(user: string, text: string): Element {
      const row = sample.cloneNode(true) as Element
      const cells = row.firstElementChild!.children
      cells[0]!.childNodes[1]!.textContent = user
      cells[1]!.textContent = text
      return row
    },
    copy: () => Array.from(box.children, (r) => r.cloneNode(true) as Element)
  }
}

describe('页面重画，首屏分几批，没有编号', { timeout: 30_000 }, () => {
  it('刷新后先画一部分再补上：不多记、不误报高频、不重复回复，提词屏不变', async () => {
    const t = await setup()
    let tab = t.open()
    await tick(10_000)
    const add = (user: string, text: string) => tab.page.mock.addComment(user, text)
    add('甲', ASK)
    await tick(500)
    expect(t.replies).toHaveLength(1)
    for (const user of ['乙', '丙']) {
      await tick(150_000)
      add(user, '发货地在哪')
      await tick(500)
    }
    await tick(150_000)
    const before = await t.counts()
    tab.close()
    tab = t.open()
    await tick(500)
    add('甲', ASK)
    add('乙', '发货地在哪')
    add('丙', '发货地在哪')
    await tick(500)
    expect(await t.counts()).toEqual(before)
    tab.close()
  })

  it('刷新后的历史比软件见过的长：没见过的旧行只记一次，不回复', async () => {
    const t = await setup()
    let tab = t.open()
    await tick(10_000)
    tab.page.mock.addComment('甲', ASK)
    await tick(150_000)
    const before = await t.counts()
    tab.close()
    tab = t.open()
    await tick(500)
    tab.page.mock.addComment('戊', '早先没读到的一条，几天发货')
    tab.page.mock.addComment('甲', ASK)
    await tick(500)
    expect(await t.counts()).toMatchObject({ rows: before.rows + 1, replies: before.replies, shown: before.shown + 1 })
    tab.close()
  })

  it.each([
    ['清空后分两批', 'blank'],
    ['清空后分两批，连着重画两次，第二次重画时来了一条新评论', 'blankTwice'],
    ['没清空就换成只画了前 3 条，再补上其余', 'partial'],
    ['整个评论区换了新容器，中间空白不到 50 毫秒', 'container']
  ])('不刷新，百应结构：%s', async (_name, how) => {
    const t = await setup()
    const tab = t.open(true)
    await tick(10_000)
    const list = realList(tab)
    list.box.append(list.row('甲', ASK))
    await tick(150_000)
    expect(t.replies).toHaveLength(1)
    const before = await t.counts()
    let extra = 0
    for (let i = 0; i < (how === 'blankTwice' ? 2 : 1); i++) {
      const rows = list.copy()
      if (i) {
        rows.push(list.row('新观众', '刚说的'))
        extra++
      }
      if (how === 'container') {
        const next = list.box.cloneNode(false) as Element
        list.box.replaceWith(next)
        list.box = next
        await tick(20)
      } else if (how !== 'partial') {
        list.box.replaceChildren()
        await tick(500)
      }
      list.box.replaceChildren(...rows.slice(0, 3))
      await tick(500)
      list.box.append(...rows.slice(3))
      await tick(20_000)
    }
    expect(await t.counts()).toMatchObject({ rows: before.rows + extra, replies: before.replies, shown: before.shown + extra })
    tab.close()
  })

  it.each(['auto', 'confirm'] as const)('真的引擎，%s 档：刷新后不再回同一个人；过一阵同一个人再问照常回', async (level) => {
    const sent: string[] = []
    const engine = createEngine({ executor: { execute: async (r) => { sent.push(r.replyText ?? ''); return { ok: true, verified: true } } } })
    const config: SessionConfig = {
      products: [], voice: DEFAULT_VOICE, timeline: [], levels: { F1: 'confirm', F2: 'confirm', F3: 'confirm' },
      limits: { ...DEFAULT_LIMITS, autoCountdownSec: 0 },
      commentReply: { enabled: true, level, minIntervalSec: 10, maxPerSession: 60, mentionAuthor: true }
    }
    engine.setConfig(config)
    engine.reportPage({ liveStartedAt: START })
    engine.resume()
    const recorder = createCommentRecorder({ dir, heartbeatMs: 0, flushMs: 1e9 })
    recorder.setLive(START, 'seen')
    await recorder.flush()
    let say!: (c: PageComment) => void
    const assistant = createCommentAssistant({
      onComment: (l) => { say = l; return () => undefined }, getAnswers: () => ANSWERS,
      recorder, replier: createReplyProposer({ engine, getConfig: () => config.commentReply }), tickMs: 0
    })
    const counts = () => ({ sent: sent.length, cards: [...engine.getState().pending, ...engine.getState().recent].filter((r) => r.kind === 'replyComment').length })
    let tab = openPage((c) => say(c))
    await tick(10_000)
    tab.page.mock.addComment('甲', ASK)
    await tick(1000)
    if (level === 'confirm') engine.confirm(engine.getState().pending[0]!.id)
    await tick(200_000)
    const before = counts()
    expect(before.cards).toBe(1)
    tab.close()
    tab = openPage((c) => say(c))
    await tick(500)
    tab.page.mock.addComment('甲', ASK)
    await tick(3000)
    expect(counts()).toEqual(before)
    await tick(150_000)
    tab.page.mock.addComment('甲', ASK)
    await tick(1000)
    expect(counts().cards).toBe(2)
    tab.close()
    assistant.stop()
    await recorder.stop()
  })

  it('刷新后 3 秒内一口气来 100 条、同一个人连发同样的字，一条不丢；期间只记录不回复，过了 3 秒照常回', async () => {
    const t = await setup()
    let tab = t.open()
    await tick(10_000)
    const before = (await t.rows()).length
    tab.close()
    tab = t.open()
    await tick(500)
    const said: string[] = []
    const add = (user: string, text: string) => {
      tab.page.mock.addComment(user, text)
      said.push(`${user}:${text}`)
    }
    for (let i = 0; i < 100; i++) {
      add('路人', `第${i}条`)
      if (i % 20 === 19) await tick(100)
    }
    for (let i = 0; i < 3; i++) {
      add('连发', '1')
      await tick(50)
    }
    add('新问', ASK)
    await tick(100)
    expect((await t.rows()).slice(before)).toEqual(said)
    expect(t.replies).toHaveLength(0)
    await tick(3000)
    add('又问', ASK)
    await tick(500)
    expect(t.replies).toHaveLength(1)
    tab.close()
  })
})

describe('刷新、重画后的 3 秒里，老观众又说了这场说过的话，百应结构', { timeout: 60_000 }, () => {
  type Said = [user: string, text: string]
  /** 真实百应刷新后只带回最近 7 条左右 */
  const SCREEN = 7
  async function live() {
    const t = await setup()
    const all: Said[] = []
    let tab = t.open(true)
    let list = realList(tab)
    list.box.replaceChildren()
    const row = (s: Said): Element => list.row(...s)
    const say = (user: string, text: string): void => {
      all.push([user, text])
      list.box.append(row([user, text]))
      while (list.box.children.length > 42) list.box.firstElementChild!.remove()
    }
    return {
      ...t,
      say,
      /** refresh = 刷新页面；redraw = 断网重连，列表清空再画 */
      async again(how: 'refresh' | 'redraw', batches = 1) {
        if (how === 'refresh') {
          tab.close()
          tab = t.open(true)
          list = realList(tab)
        } else {
          list.box.replaceChildren()
          await tick(500)
        }
        const last = all.slice(-SCREEN)
        for (let b = 1; b <= batches; b++) {
          if (b > 1) await tick(500)
          list.box.replaceChildren(...last.slice(0, Math.ceil((last.length * b) / batches)).map(row))
        }
      },
      truth: () => all.map(([u, x]) => `${u}:${x}`),
      close: () => tab.close()
    }
  }

  it.each(['refresh', 'redraw'] as const)('%s 后 1.5 秒又问一遍十分钟前问过的：照记、照显示，这几秒里不自动回复', async (how) => {
    const t = await live()
    await tick(5_000)
    t.say('甲', ASK)
    await tick(1_000)
    for (let i = 0; i < 10; i++) {
      t.say(`观众${i}`, `话${i}`)
      await tick(60_000)
    }
    const replies = t.replies.length
    await t.again(how)
    await tick(1_500)
    t.say('甲', ASK)
    await tick(5_000)
    expect(await t.rows()).toEqual(t.truth())
    expect(t.shown().at(-1)).toBe(`甲:${ASK}`)
    expect(t.replies).toHaveLength(replies)
    t.close()
  })

  it.each([
    ['refresh', 1],
    ['refresh', 2],
    ['redraw', 1]
  ] as const)('一半的人都在扣 1，每秒 2 条，%s 分 %i 批画出来，反复 6 次：不漏、不重，先后也对', async (how, batches) => {
    const t = await live()
    let seed = 7
    const random = (): number => (seed = (seed * 16807) % 2147483647) / 2147483647
    let n = 0
    const chat = async (count: number): Promise<void> => {
      for (let i = 0; i < count; i++) {
        t.say(`观众${Math.floor(random() * 25)}`, random() < 0.5 ? '1' : random() < 0.4 ? '[玫瑰]' : `话${++n}`)
        await tick(500)
      }
    }
    await tick(5_000)
    await chat(60)
    for (let i = 0; i < 6; i++) {
      await t.again(how, batches)
      await tick(300)
      await chat(20)
    }
    await tick(4_000)
    expect(await t.rows()).toEqual(t.truth())
    t.close()
  })
})

describe('运营翻评论，百应结构', { timeout: 30_000 }, () => {
  const SIZE = 20
  /** 只画看得见的 20 行。kept = 还看得见的行保留原节点；rebuilt = 每次整个重建 */
  function virtualList(tab: Tab, how: 'kept' | 'rebuilt', all: [string, string][]) {
    const list = realList(tab)
    let nodes = new Map<[string, string], Element>()
    let first = 0
    const draw = () => {
      list.box.scrollTop = first * 30
      const old = nodes
      nodes = new Map(all.slice(first, first + SIZE).map((c) => [c, (how === 'kept' && old.get(c)) || list.row(...c)]))
      list.box.replaceChildren(...nodes.values())
    }
    const toEnd = () => {
      first = Math.max(0, all.length - SIZE)
      draw()
    }
    toEnd()
    return {
      /** 来了几条；follow = 列表停在底部，跟着往下走 */
      async add(rows: [string, string][], follow = true) {
        all.push(...rows)
        if (follow) toEnd()
        await tick(200)
      },
      async scroll(by: number, ms = 200) {
        list.box.firstElementChild!.dispatchEvent(new (tab.page.window as Window & typeof globalThis).WheelEvent('wheel', { bubbles: true, deltaY: by * 30 }))
        first = Math.min(Math.max(0, first + by), all.length - SIZE)
        draw()
        await tick(ms)
      },
      /** 列表没变，页面上别处变了（计时每秒都在走） */
      async idle(ms: number) {
        for (let t = 0; t < ms; t += 1000) {
          tab.page.document.body.toggleAttribute('hidden')
          tab.page.document.body.toggleAttribute('hidden')
          await tick(1000)
        }
      },
      get first() { return first }
    }
  }
  /** 每 15 条有一条提问。40 条以后有一字不差的重复发言 */
  const line = (i: number): [string, string] => (i % 15 === 5 ? [`观众${i}`, ASK] : [`观众${i % 7}`, i % 4 || i < 40 ? `第 ${i} 条` : '扣 1'])
  const text = (rows: [string, string][]) => rows.map((r) => r.join(':'))

  /** 打开时一共 40 条、只画出后 20 条；再来 20 条。前 20 条软件从没读到过 */
  async function opened(how: 'kept' | 'rebuilt', batch = 3) {
    const t = await setup()
    const tab = t.open(true)
    const all = Array.from({ length: 40 }, (_, i) => line(i))
    const list = virtualList(tab, how, all)
    await tick(10_000)
    for (let i = 40; i < 60; i += batch) await list.add(Array.from({ length: Math.min(batch, 60 - i) }, (_, n) => line(i + n)))
    await tick(200_000)
    expect(await t.rows()).toEqual(text(all.slice(20)))
    expect(t.shown()).toEqual(text(all.slice(20)))
    expect(t.replies.length).toBeGreaterThan(0)
    return { t, tab, all, list }
  }

  it.each([['kept', 3, 1], ['kept', 4, 3], ['kept', 3, 8], ['kept', 4, 25], ['rebuilt', 4, 2], ['rebuilt', 3, 5], ['rebuilt', 3, 15]] as const)(
    '%s，每批 %i 条，每格 %i 行：在读过的地方翻上去再翻回来，什么都不变；接着来的新评论照常',
    async (how, batch, step) => {
      const { t, tab, all, list } = await opened(how, batch)
      const before = await t.counts()
      // 拖着滚动条慢慢翻，每格隔 4 秒，也认得出
      for (const ms of [200, 4000]) {
        while (list.first > 20) await list.scroll(-Math.min(step, list.first - 20), ms)
        while (list.first < 40) await list.scroll(step, ms)
      }
      expect(await t.counts()).toMatchObject({ rows: before.rows, replies: before.replies, shown: before.shown })
      // 和之前说过的一字不差，也是新的
      await tick(150_000)
      const next: [string, string][] = [line(59), line(56), ['新来的', ASK]]
      for (const row of next) await list.add([row])
      expect(await t.rows()).toEqual(text(all.slice(20)))
      expect(t.shown()).toEqual(text(all.slice(20)))
      expect(t.replies).toHaveLength(before.replies + 1)
      tab.close()
    }
  )

  it.each([['kept', 3], ['kept', 8], ['rebuilt', 3], ['rebuilt', 8]] as const)('%s，每格 %i 行：翻到软件没读过的旧评论，只记一次，不回复，不排到提词屏最下面', async (how, step) => {
    const { t, tab, all, list } = await opened(how)
    const before = await t.counts()
    const shown = t.shown()
    for (let i = 0; i < 2; i++) {
      while (list.first > 0) await list.scroll(-step)
      while (list.first < 40) await list.scroll(step)
    }
    expect((await t.rows()).sort()).toEqual(text(all).sort())
    expect(t.replies).toHaveLength(before.replies)
    expect(t.shown()).toEqual(shown)
    tab.close()
  })

  it.each(['kept', 'rebuilt'] as const)('%s：翻上去的时候来了新评论，翻回底部照记、照显示、照回复', async (how) => {
    const { t, tab, all, list } = await opened(how)
    const before = await t.counts()
    for (let i = 0; i < 3; i++) await list.scroll(-3)
    await list.add([line(56), ['新来的', ASK], line(59)], false)
    while (list.first < 43) await list.scroll(3)
    expect(await t.rows()).toEqual(text(all.slice(20)))
    expect(t.shown()).toEqual(text(all.slice(20)))
    // 整个重建的列表里，软件分不清末尾的同文是不是新说的，这里问的是新的人，照回
    expect(t.replies).toHaveLength(before.replies + 1)
    tab.close()
  })

  it('一下跳到很早以前没读过的地方，停一会儿，再慢慢往下翻：每条只记一次，不回复，提词屏不重排', async () => {
    const t = await setup()
    const tab = t.open(true)
    const all = Array.from({ length: 120 }, (_, i): [string, string] => (i % 15 === 5 ? [`观众${i}`, ASK] : ['观众', `第 ${i} 条`]))
    const list = virtualList(tab, 'kept', all)
    await tick(200_000)
    const shown = t.shown()
    await list.scroll(-100)
    await list.idle(8000)
    while (list.first < 100) await list.scroll(3)
    expect((await t.rows()).sort()).toEqual(text(all).sort())
    expect(t.replies).toHaveLength(0)
    expect(t.shown()).toEqual(shown)
    await tick(4000)
    await list.add([['新来的', ASK]])
    expect(t.replies).toHaveLength(1)
    expect(t.shown().at(-1)).toBe(`新来的:${ASK}`)
    tab.close()
  })

  it('跳上去的时候来了不止一屏新评论，再一下跳回底部：新评论照记、照显示', async () => {
    const { t, tab, all, list } = await opened('kept')
    await list.scroll(-40)
    const added = Array.from({ length: 30 }, (_, i): [string, string] => ['观众', `刚说的 ${i}`])
    await list.add(added, false)
    await list.scroll(1000)
    expect((await t.rows()).slice(-20)).toEqual(text(all.slice(-20)))
    expect(t.shown().slice(-20)).toEqual(text(all.slice(-20)))
    tab.close()
  })

  it('刷新后往上翻到刷新前记过的：不多记，提词屏不变', async () => {
    const { t, tab, all } = await opened('kept')
    const before = await t.counts()
    tab.close()
    const again = t.open(true)
    const list = virtualList(again, 'kept', all)
    await tick(10_000)
    while (list.first > 20) await list.scroll(-4)
    while (list.first < 40) await list.scroll(4)
    expect(await t.counts()).toMatchObject({ rows: before.rows, replies: before.replies, shown: before.shown })
    again.close()
  })

  it.each([
    ['滚轮滚到顶', 'wheel', 1000],
    ['拖着滚动条，过了 8 秒才到顶', 'mousedown', 8000]
  ] as const)('所有行都留在页面上，%s，加载出更早的：历史不显示、不回复，同时来的新评论照常', async (_name, how, wait) => {
    const t = await setup()
    const tab = t.open(true)
    const list = realList(tab)
    await tick(10_000)
    for (const text of ['好看', '多少钱']) {
      list.box.append(list.row('甲', text))
      await tick(1000)
    }
    const before = await t.counts()
    const { WheelEvent, MouseEvent } = tab.page.window as Window & typeof globalThis
    list.box.dispatchEvent(how === 'wheel' ? new WheelEvent('wheel', { bubbles: true, deltaY: -300 }) : new MouseEvent('mousedown', { bubbles: true }))
    await tick(wait)
    list.box.prepend(...Array.from({ length: 20 }, (_, i) => list.row(...line(i))))
    await tick(200)
    expect(await t.counts()).toMatchObject({ rows: before.rows + 20, replies: 0, shown: before.shown })
    list.box.append(list.row('新来的', ASK))
    await tick(200)
    expect(await t.counts()).toMatchObject({ rows: before.rows + 21, replies: 1, shown: before.shown + 1 })
    tab.close()
  })

  it.each([
    ['按住滚动条不放，刷新后还没来过新评论', 0, 'mousedown', 2000],
    ['按住滚动条不放', 2, 'mousedown', 2000],
    ['每滚一下滚轮，3.2 秒后才加载出来', 2, 'wheel', 3200]
  ] as const)('一批接一批加载出更早的，%s：都认得出是旧的；之后的新评论一条不漏', async (_name, came, how, wait) => {
    const t = await setup()
    const tab = t.open(true)
    const list = realList(tab)
    const { WheelEvent, MouseEvent } = tab.page.window as Window & typeof globalThis
    const touch = () => list.box.dispatchEvent(how === 'wheel' ? new WheelEvent('wheel', { bubbles: true, deltaY: -300 }) : new MouseEvent('mousedown', { bubbles: true }))
    await tick(10_000)
    for (let i = 0; i < came; i++) {
      list.box.append(list.row('甲', `先来的 ${i}`))
      await tick(5000)
    }
    const before = await t.counts()
    touch()
    await tick(4000)
    for (let k = 4; k >= 0; k--) {
      if (how === 'wheel') touch()
      await tick(wait)
      list.box.prepend(...Array.from({ length: 10 }, (_, i) => list.row(`老观众${k * 10 + i}`, i === 3 ? ASK : `旧的 ${k * 10 + i}`)))
      await tick(200)
    }
    expect(await t.counts()).toMatchObject({ rows: before.rows + 50, replies: 0, shown: before.shown })
    for (let i = 1; i <= 4; i++) {
      await tick(130_000)
      list.box.append(list.row(`新观众${i}`, ASK))
      await tick(200)
      expect(t.replies).toHaveLength(i)
      expect(t.shown().at(-1)).toBe(`新观众${i}:${ASK}`)
    }
    tab.close()
  })

  it('翻出来的旧提问不算刚刚有人问：高频问题和近期条数不变', async () => {
    const t = await setup()
    const tab = t.open(true)
    const list = realList(tab)
    await tick(10_000)
    const before = await t.counts()
    list.box.dispatchEvent(new (tab.page.window as Window & typeof globalThis).WheelEvent('wheel', { bubbles: true, deltaY: -300 }))
    list.box.prepend(...['丁', '戊', '己', '庚'].map((user) => list.row(user, ASK)))
    await tick(200)
    expect(await t.counts()).toEqual({ ...before, rows: before.rows + 4 })
    tab.close()
  })

  it('翻出来的旧评论里有和屏上读过的一字不差的：多记一条，提词屏不变', async () => {
    const t = await setup()
    const tab = t.open(true)
    const list = realList(tab)
    await tick(10_000)
    for (const [user, text] of [['甲', '1'], ['乙', '好看']] as const) {
      list.box.append(list.row(user, text))
      await tick(2000)
    }
    const [rows, shown] = [await t.rows(), t.shown()]
    list.box.dispatchEvent(new (tab.page.window as Window & typeof globalThis).WheelEvent('wheel', { bubbles: true, deltaY: -300 }))
    list.box.prepend(list.row('丁', '早的'), list.row('甲', '1'))
    await tick(200)
    expect(await t.rows()).toEqual([...rows, '丁:早的', '甲:1'])
    expect(t.shown()).toEqual(shown)
    tab.close()
  })

  it.each([
    ['平台删的', false],
    ['运营在列表上点着删的', true]
  ] as const)('最后一条被删掉（%s），过一阵同一个人又说一遍：照记、照显示、照回复', async (_name, click) => {
    const t = await setup()
    const tab = t.open(true)
    const list = realList(tab)
    await tick(10_000)
    list.box.append(list.row('甲', ASK))
    await tick(200_000)
    const before = await t.counts()
    expect(before.replies).toBe(1)
    const last = list.box.lastElementChild!
    const { MouseEvent } = tab.page.window as Window & typeof globalThis
    if (click) for (const type of ['mousedown', 'mouseup']) last.dispatchEvent(new MouseEvent(type, { bubbles: true }))
    last.remove()
    await tick(200_000)
    list.box.append(list.row('甲', ASK), list.row('丙', '新的'))
    await tick(200)
    expect(await t.counts()).toMatchObject({ rows: before.rows + 2, replies: 2, shown: before.shown + 2 })
    tab.close()
  })

  it('往上翻了一点，只有最后一行出了屏幕，停一会儿再翻回来：不当成新说的', async () => {
    const t = await setup()
    const tab = t.open(true)
    const list = realList(tab)
    const wheel = () => list.box.dispatchEvent(new (tab.page.window as Window & typeof globalThis).WheelEvent('wheel', { bubbles: true, deltaY: 30 }))
    await tick(10_000)
    list.box.append(list.row('甲', ASK))
    await tick(200_000)
    const before = await t.counts()
    wheel()
    list.box.lastElementChild!.remove()
    await tick(200_000)
    wheel()
    list.box.append(list.row('甲', ASK))
    await tick(200)
    expect(await t.counts()).toMatchObject({ rows: before.rows, replies: before.replies, shown: before.shown })
    tab.close()
  })

  it('新评论从顶上来的列表：正在翻的时候来的新评论也不漏，底下翻出来的旧评论不显示、不回复', async () => {
    const t = await setup()
    const tab = t.open(true)
    const list = realList(tab)
    const wheel = () => list.box.firstElementChild!.dispatchEvent(new (tab.page.window as Window & typeof globalThis).WheelEvent('wheel', { bubbles: true, deltaY: 300 }))
    await tick(10_000)
    for (const text of ['好看', '多少钱']) {
      list.box.prepend(list.row('甲', text))
      await tick(5000)
    }
    const before = await t.counts()
    wheel()
    list.box.append(...Array.from({ length: 20 }, (_, i) => list.row(...line(i))))
    await tick(200)
    expect(await t.counts()).toMatchObject({ rows: before.rows + 20, replies: 0, shown: before.shown })
    wheel()
    list.box.prepend(list.row('新来的', ASK))
    await tick(200)
    expect(await t.counts()).toMatchObject({ rows: before.rows + 21, replies: 1, shown: before.shown + 1 })
    tab.close()
  })
})
