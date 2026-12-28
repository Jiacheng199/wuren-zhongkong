import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { PAGE_CHANNELS, PAGE_EVENTS, type PageComment } from '@shared/adapter'
import { LIVE_COMMENTS_KEEP, type LiveCommentsState } from '@shared/prompterScreen'
import { createPageAgent } from '../../preload/page/agent'
import { BAIYING_RULES, MOCK_RULES } from '../../preload/page/defaultRules'
import type { PageCommentEx } from '../../preload/page/protocol'
import { loadMock } from '../../preload/page/testkit'
import { createLiveCommentFeed, type LiveCommentFeed } from './liveComments'

const START = new Date(2026, 11, 28, 20, 0, 0).getTime()
const MIN = 60_000

let pushed: LiveCommentsState[]
let feed: LiveCommentFeed
let pageSeq: number

beforeEach(() => {
  vi.useFakeTimers()
  vi.setSystemTime(START)
  pushed = []
  pageSeq = 0
  feed = createLiveCommentFeed({ onChange: (s) => pushed.push(s) })
})

afterEach(() => {
  feed.dispose()
  vi.useRealTimers()
})

const say = (user: string, text: string, extra: Partial<PageCommentEx> = {}): void => feed.ingest({ id: `p${pageSeq++}`, at: Date.now(), user, text, ...extra })
/** 整屏重读：页面把看得见的行从头再报一遍，页面的 id 也从头编 */
const reread = (rows: [string, string, string?][]): void => {
  pageSeq = 0
  rows.forEach(([user, text, messageId], snapshotIndex) => say(user, text, { snapshotIndex, ...(messageId ? { messageId } : {}) }))
}
const shown = (state = feed.getState()): string[] => state.comments.map((c) => `${c.user ?? ''}:${c.text}`)

describe('推送节奏', () => {
  it('第一条立刻推，之后最多每 250 毫秒一次，末尾那次不丢', () => {
    feed.setLive(START)
    vi.advanceTimersByTime(1000)
    pushed = []
    say('甲', '一')
    expect(pushed.map((s) => shown(s))).toEqual([['甲:一']])
    say('乙', '二')
    say('丙', '三')
    vi.advanceTimersByTime(249)
    expect(pushed).toHaveLength(1)
    vi.advanceTimersByTime(1)
    expect(pushed).toHaveLength(2)
    expect(shown(pushed[1])).toEqual(['甲:一', '乙:二', '丙:三'])
    // 刚推完又来一条，照样要再等 250 毫秒
    say('丁', '四')
    expect(pushed).toHaveLength(2)
    vi.advanceTimersByTime(250)
    expect(shown(pushed[2])).toEqual(['甲:一', '乙:二', '丙:三', '丁:四'])
    vi.advanceTimersByTime(5000)
    expect(pushed).toHaveLength(3)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('一直不停地来评论，没有一条要等超过 250 毫秒', () => {
    feed.setLive(START)
    vi.advanceTimersByTime(1000)
    pushed = []
    for (let i = 0; i < 100; i++) {
      say('甲', `第${i}条`)
      vi.advanceTimersByTime(30)
      const sent = new Set(pushed.at(-1)!.comments.map((c) => c.id))
      for (const c of feed.getState().comments) if (!sent.has(c.id)) expect(Date.now() - c.at).toBeLessThan(250)
    }
    expect(pushed.length).toBeLessThanOrEqual(3000 / 250 + 1)
  })

  it('状态没变不推', () => {
    feed.setConfig({ enabled: true, showUser: true })
    feed.setLive(undefined)
    expect(pushed).toEqual([])
    feed.setLive(START)
    feed.setLive(START)
    say('甲', '一', { messageId: 'm1' })
    vi.advanceTimersByTime(1000)
    pushed = []
    say('甲', '一', { messageId: 'm1' })
    feed.setLive(START + 1000)
    feed.setConfig({ enabled: true, showUser: true })
    vi.advanceTimersByTime(1000)
    expect(pushed).toEqual([])
  })

  it('dispose 后不再推，不留定时器', () => {
    feed.setLive(START)
    say('甲', '一')
    say('乙', '二')
    pushed = []
    feed.dispose()
    expect(vi.getTimerCount()).toBe(0)
    say('丙', '三')
    feed.setLive(undefined)
    feed.setConfig({ enabled: false, showUser: false })
    vi.advanceTimersByTime(5000)
    expect(pushed).toEqual([])
    expect(feed.getState().comments).toEqual([])
  })

  it('onChange 出错不往外抛、不打印，后面照常推', () => {
    const print = (['log', 'warn', 'error'] as const).map((k) => vi.spyOn(console, k).mockImplementation(() => undefined))
    let calls = 0
    const f = createLiveCommentFeed({
      onChange: () => {
        calls++
        throw new Error('窗口没了')
      }
    })
    f.setLive(START)
    f.ingest({ id: '1', at: START, user: '甲', text: '一' })
    expect(() => vi.advanceTimersByTime(1000)).not.toThrow()
    expect(calls).toBe(2)
    for (const p of print) expect(p).not.toHaveBeenCalled()
    f.dispose()
    vi.restoreAllMocks()
  })

  it('定时器可以换成注入的', () => {
    const fns: (() => void)[] = []
    const cleared: unknown[] = []
    const states: LiveCommentsState[] = []
    const f = createLiveCommentFeed({
      onChange: (s) => states.push(s),
      now: () => START,
      timers: { setTimeout: (fn) => fns.push(fn), clearTimeout: (h) => cleared.push(h) }
    })
    f.setLive(START)
    f.ingest({ id: '1', at: START, user: '甲', text: '一' })
    expect(states).toHaveLength(1)
    fns[0]!()
    expect(shown(states[1])).toEqual(['甲:一'])
    f.dispose()
    expect(cleared).toEqual([2])
    expect(vi.getTimerCount()).toBe(0)
  })

  it('推出去的每个状态都是新对象，界面拿着旧状态不会被改动', () => {
    feed.setLive(START)
    vi.advanceTimersByTime(1000)
    say('甲', '一')
    vi.advanceTimersByTime(1000)
    const old = pushed.at(-1)!
    const copy = structuredClone(old)
    say('乙', '二')
    feed.setConfig({ enabled: true, showUser: false })
    vi.advanceTimersByTime(1000)
    expect(old).toEqual(copy)
    expect(new Set(pushed).size).toBe(pushed.length)
    expect(new Set(pushed.map((s) => s.comments)).size).toBe(pushed.length)
    // 反过来，拿到的人改了它也不影响这边
    pushed.at(-1)!.comments.length = 0
    feed.getState().comments[0]!.text = '改了'
    expect(shown()).toEqual([':一', ':二'])
  })
})

describe('保留和去重', () => {
  beforeEach(() => feed.setLive(START))

  it('只留最近这些条，旧的在前、新的在后；id 唯一，同一条的 id 不变', () => {
    for (let i = 0; i < LIVE_COMMENTS_KEEP; i++) say('甲', `第${i}条`)
    const before = feed.getState().comments
    say('乙', '最新')
    const after = feed.getState().comments
    expect(after).toHaveLength(LIVE_COMMENTS_KEEP)
    expect(after[0]!.text).toBe('第1条')
    expect(after.at(-1)).toMatchObject({ user: '乙', text: '最新' })
    expect(after.slice(0, -1).map((c) => c.id)).toEqual(before.slice(1).map((c) => c.id))
    expect(new Set([...before, ...after].map((c) => c.id)).size).toBe(LIVE_COMMENTS_KEEP + 1)
  })

  it('页面刷新后编号从头来，提词屏上的 id 不撞', () => {
    say('甲', '一', { id: 'same-0' })
    say('乙', '二', { id: 'same-0', snapshotIndex: 0 })
    expect(shown()).toEqual(['甲:一', '乙:二'])
    expect(new Set(feed.getState().comments.map((c) => c.id)).size).toBe(2)
  })

  it('同一个消息编号只留一次，编号不同的同样的字都留', () => {
    say('甲', '好', { messageId: 'm1' })
    say('甲', '好', { messageId: 'm1' })
    say('甲', '好', { messageId: 'm2' })
    reread([['甲', '好', 'm1'], ['甲', '好', 'm2'], ['甲', '好', 'm3']])
    expect(shown()).toEqual(['甲:好', '甲:好', '甲:好'])
  })

  it('不同观众发同样的字、同一个人隔一会儿再发，都显示', () => {
    say('甲', '有货吗')
    say('乙', '有货吗')
    vi.advanceTimersByTime(20_000)
    say('甲', '有货吗')
    expect(shown()).toEqual(['甲:有货吗', '乙:有货吗', '甲:有货吗'])
  })

  it('整屏重读不重复，只补上新出现的；重读完同一个人再发同样的字照样显示', () => {
    reread([['甲', '1'], ['乙', '2'], ['甲', '1']])
    for (let i = 0; i < 5; i++) reread([['乙', '2'], ['甲', '1'], ['甲', '1']])
    expect(shown()).toEqual(['甲:1', '乙:2', '甲:1', '甲:1'])
    reread([['乙', '2'], ['丙', '3'], ['甲', '1']])
    expect(shown()).toEqual(['甲:1', '乙:2', '甲:1', '甲:1', '丙:3'])
    say('甲', '1', { appended: true })
    expect(shown()).toEqual(['甲:1', '乙:2', '甲:1', '甲:1', '丙:3', '甲:1'])
  })

  it('刷新后首屏分几批画出来，后几批的旧评论也不重复；之后的新评论照常显示', () => {
    for (const [u, t] of [['甲', '一'], ['乙', '二'], ['丙', '三'], ['丁', '四']] as const) say(u, t, { appended: true })
    reread([['甲', '一'], ['乙', '二']])
    reread([['甲', '一'], ['乙', '二'], ['丙', '三'], ['丁', '四']])
    expect(shown()).toEqual(['甲:一', '乙:二', '丙:三', '丁:四'])
    say('丙', '三', { appended: true })
    expect(shown()).toEqual(['甲:一', '乙:二', '丙:三', '丁:四', '丙:三'])
  })

  it('刷新后列表里没有重读前的最后一条：过几秒追加的同样的字算新的', () => {
    say('甲', '一')
    say('乙', '二')
    reread([['甲', '一']])
    vi.advanceTimersByTime(3000)
    say('乙', '二', { appended: true })
    expect(shown()).toEqual(['甲:一', '乙:二', '乙:二'])
  })

  it('整屏重读过了 3 秒，页面分不清是不是追加的重复发言也照常显示', () => {
    for (const user of ['甲', '乙', '丙']) say(user, '1')
    reread([['丙', '1']])
    vi.advanceTimersByTime(3000)
    for (const user of ['甲', '乙', '丙']) say(user, '1')
    expect(shown()).toEqual(['甲:1', '乙:1', '丙:1', '甲:1', '乙:1', '丙:1'])
  })

  it('运营翻出来的旧评论不显示，之后重读到也不当成新的', () => {
    say('甲', '一')
    say('乙', '很早的一条', { snapshotIndex: 0, history: true })
    say('甲', '一', { snapshotIndex: 1 })
    expect(shown()).toEqual(['甲:一'])
    reread([['乙', '很早的一条'], ['甲', '一']])
    expect(shown()).toEqual(['甲:一'])
    say('乙', '很早的一条', { appended: true })
    expect(shown()).toEqual(['甲:一', '乙:很早的一条'])
  })

  it('滚出最近这些条的旧评论被重读，也不当成新的', () => {
    say('甲', '很早的一条')
    for (let i = 0; i < LIVE_COMMENTS_KEEP; i++) say('乙', `第${i}条`)
    const before = shown()
    reread([['甲', '很早的一条'], ['乙', '第0条']])
    expect(shown()).toEqual(before)
  })

  it('重读时消息编号消失或补上，不重复', () => {
    reread([['甲', '好', 'a'], ['甲', '好']])
    reread([['甲', '好'], ['甲', '好']])
    reread([['甲', '好', 'a'], ['甲', '好', 'b']])
    expect(shown()).toHaveLength(2)
    reread([['甲', '好', 'b'], ['甲', '好', 'a'], ['甲', '好', 'c']])
    expect(shown()).toHaveLength(3)
  })
})

describe('只在直播中显示', () => {
  it('没开播时不显示也不推', () => {
    say('甲', '一')
    expect(feed.getState()).toEqual({ enabled: true, live: false, comments: [] })
    vi.advanceTimersByTime(1000)
    expect(pushed).toEqual([])
  })

  it('软件启动时首屏评论先到、随后才知道已开播：首屏留下，之后重读不重复', () => {
    reread([['甲', '一'], ['乙', '二']])
    // 引擎接上之前会先报一两次“没开播”
    feed.setLive(undefined)
    vi.advanceTimersByTime(2000)
    feed.setLive(START + 2000)
    expect(shown()).toEqual(['甲:一', '乙:二'])
    expect(pushed).toHaveLength(1)
    expect(shown(pushed[0])).toEqual(['甲:一', '乙:二'])
    reread([['甲', '一'], ['乙', '二']])
    expect(shown()).toEqual(['甲:一', '乙:二'])
  })

  it('下播清空；再开播是新的一场，上一场说过的话重新算', () => {
    feed.setLive(START)
    say('甲', '一', { messageId: 'm1' })
    feed.setLive(undefined)
    expect(feed.getState()).toEqual({ enabled: true, live: false, comments: [] })
    vi.advanceTimersByTime(1000)
    expect(pushed.at(-1)).toEqual({ enabled: true, live: false, comments: [] })
    // 下播后迟到的一条，不带进一小时后的下一场
    say('乙', '迟到的')
    vi.advanceTimersByTime(60 * MIN)
    feed.setLive(Date.now())
    expect(shown()).toEqual([])
    reread([['甲', '一', 'm1'], ['乙', '迟到的']])
    expect(shown()).toEqual(['甲:一', '乙:迟到的'])
  })

  it('开播时间抖几秒、往前校正都不清空；往后挪超过 3 分钟是新的一场', () => {
    feed.setLive(START)
    say('甲', '一')
    for (const at of [START - 2000, START + 1500, START, START + 3 * MIN, START - 90 * MIN]) feed.setLive(at)
    expect(shown()).toEqual(['甲:一'])
    feed.setLive(START - 90 * MIN + 3 * MIN + 1)
    expect(shown()).toEqual([])
    expect(feed.getState().live).toBe(true)
  })

  it('开播时间不是数字当没开播', () => {
    feed.setLive(NaN)
    expect(feed.getState().live).toBe(false)
  })
})

describe('开关', () => {
  beforeEach(() => feed.setLive(START))

  it('关着时不给提词屏，再打开能接上：页面只报新出现的行，不会补报', () => {
    say('甲', '一')
    feed.setConfig({ enabled: false, showUser: true })
    vi.advanceTimersByTime(1000)
    expect(pushed.at(-1)).toEqual({ enabled: false, live: true, comments: [] })
    const count = pushed.length
    say('乙', '二')
    vi.advanceTimersByTime(1000)
    expect(feed.getState().comments).toEqual([])
    expect(pushed).toHaveLength(count)
    feed.setConfig({ enabled: true, showUser: true })
    expect(shown()).toEqual(['甲:一', '乙:二'])
  })

  it('不显示昵称时推出去的数据里就没有昵称，再打开能带回来', () => {
    say('昵称甲', '一')
    feed.setConfig({ enabled: true, showUser: false })
    say('昵称乙', '二')
    vi.advanceTimersByTime(1000)
    expect(JSON.stringify(pushed.at(-1))).not.toContain('昵称')
    expect(JSON.stringify(feed.getState())).not.toContain('昵称')
    expect(pushed.at(-1)!.comments.every((c) => !('user' in c))).toBe(true)
    feed.setConfig({ enabled: true, showUser: true })
    vi.advanceTimersByTime(1000)
    expect(shown(pushed.at(-1))).toEqual(['昵称甲:一', '昵称乙:二'])
  })
})

describe('不可信输入', () => {
  beforeEach(() => feed.setLive(START))
  const raw = (comment: unknown): void => feed.ingest(comment as PageComment)

  it('文字不是字符串或是空的就丢；昵称不是字符串就不带昵称', () => {
    for (const bad of [undefined, null, 'x', {}, { text: 1, user: '甲' }, { text: ['a'], user: '甲' }, { text: ' \n\u0000\u202e ', user: '甲' }]) raw(bad)
    expect(shown()).toEqual([])
    raw({ text: '你好', user: { toString: () => '甲' } })
    raw({ text: '在吗', user: '  ' })
    raw({ text: '几号', messageId: 5 })
    expect(feed.getState().comments.map((c) => 'user' in c)).toEqual([false, false, false])
  })

  it('去掉控制字符和首尾空白，换行变空格', () => {
    say(' 甲\u0000\u202e乙 ', '\u0007 你\u001b好\r\n在\u009f吗\t')
    expect(shown()).toEqual(['甲乙:你好 在吗'])
  })

  it('文字最长 200 字、昵称最长 30 字，不把表情切成两半', () => {
    say('名'.repeat(50), '😀'.repeat(150) + '字'.repeat(100))
    const c = feed.getState().comments[0]!
    expect(c.user).toBe('名'.repeat(30))
    expect(c.text).toBe('😀'.repeat(150) + '字'.repeat(50))
    say('甲', 'a' + '😀'.repeat(300))
    expect(feed.getState().comments[1]!.text).toBe('a' + '😀'.repeat(199))
  })
})

describe('接上页面的读取脚本（假页面）', () => {
  /** 打开一次页面；再开一次就相当于刷新 */
  const open = () => {
    const page = loadMock('variant=real&live=1')
    const agent = createPageAgent({
      window: page.window,
      document: page.document,
      geometry: page.geometry,
      send: (channel, payload) => {
        if (channel === PAGE_EVENTS.comment) feed.ingest(payload as PageComment)
      },
      timers: { setTimeout: (fn, ms) => setTimeout(fn, ms), clearTimeout: (h) => clearTimeout(h as ReturnType<typeof setTimeout>), now: () => Date.now() }
    })
    agent.start()
    agent.handle(PAGE_CHANNELS.setRules, { ...BAIYING_RULES, urlPatterns: MOCK_RULES.urlPatterns })
    return {
      page,
      close: () => {
        agent.stop()
        page.close()
      }
    }
  }

  it('首屏、追加、刷新后重读：每条只显示一次，同一个人再说同样的话照样显示', async () => {
    let tab = open()
    try {
      await vi.advanceTimersByTimeAsync(500)
      feed.setLive(Date.now())
      const first = shown()
      expect(first).toHaveLength(5)
      tab.page.mock.addComment('甲', '有货吗')
      await vi.advanceTimersByTimeAsync(500)
      tab.page.mock.addComment('乙', '有货吗')
      tab.page.mock.addComment('甲', '有货吗')
      await vi.advanceTimersByTimeAsync(500)
      const all = [...first, '甲:有货吗', '乙:有货吗', '甲:有货吗']
      expect(shown()).toEqual(all)

      tab.close()
      tab = open()
      await vi.advanceTimersByTimeAsync(500)
      // 刷新后先画出原来的 5 条，剩下的随后补上
      for (const [user, text] of [['甲', '有货吗'], ['乙', '有货吗'], ['甲', '有货吗']] as const) tab.page.mock.addComment(user, text)
      await vi.advanceTimersByTimeAsync(500)
      expect(shown()).toEqual(all)

      tab.page.mock.addComment('甲', '有货吗')
      await vi.advanceTimersByTimeAsync(500)
      expect(shown()).toEqual([...all, '甲:有货吗'])
      expect(shown(pushed.at(-1))).toEqual([...all, '甲:有货吗'])
    } finally {
      tab.close()
    }
  })
})
