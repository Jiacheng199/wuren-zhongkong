import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { PAGE_CHANNELS, PAGE_EVENTS, type PageComment } from '@shared/adapter'
import type { ActionRecord } from '@shared/types'
import { createPageAgent } from '../../preload/page/agent'
import { BAIYING_RULES, MOCK_RULES } from '../../preload/page/defaultRules'
import { PAGE_CHANNELS_EX, PAGE_REPLY_CHANNEL, type PageReply, type PageRequest, type PageSnapshotEx } from '../../preload/page/protocol'
import { loadMock } from '../../preload/page/testkit'
import { ClickAbortedError, createPageBridge, type PageWebContents } from './bridge'
import { createExecutor } from './executor'
import { createFakeBridge } from './fakeBridge'
import { originalExplain } from './hiddenWorkPage'

type Listener = (event: unknown, ...args: any[]) => void

/** 假的 webContents：记录发给页面的消息和鼠标事件；answer 决定“页面”怎么回答 */
function fakeWebContents(answer: (channel: string, payload: unknown) => unknown = () => null) {
  const listeners = new Map<string, Set<Listener>>()
  const sent: { channel: string; request: PageRequest }[] = []
  const inputs: (Electron.MouseInputEvent | Electron.KeyboardInputEvent)[] = []
  const inserted: string[] = []
  let autoReply = true
  let zoom = 1
  let destroyed = false
  const emit = (channel: string, payload: unknown): void => listeners.get(channel)?.forEach((l) => l({}, payload))
  const wc: PageWebContents = {
    send(channel, ...args) {
      const request = args[0] as PageRequest
      sent.push({ channel, request })
      if (!autoReply) return
      queueMicrotask(() => {
        let reply: PageReply
        try {
          reply = { id: request.id, ok: true, result: answer(channel, request.payload) }
        } catch (e) {
          reply = { id: request.id, ok: false, error: (e as Error).message }
        }
        emit(PAGE_REPLY_CHANNEL, reply)
      })
    },
    ipc: {
      on(channel, listener) {
        if (!listeners.has(channel)) listeners.set(channel, new Set())
        listeners.get(channel)!.add(listener)
      },
      removeListener(channel, listener) {
        listeners.get(channel)?.delete(listener)
      }
    },
    sendInputEvent: (event) => void inputs.push(event as Electron.MouseInputEvent | Electron.KeyboardInputEvent),
    insertText: async (text) => void inserted.push(text),
    getZoomFactor: () => zoom,
    isDestroyed: () => destroyed
  }
  return {
    wc,
    sent,
    inputs,
    inserted,
    emit,
    listenerCount: () => [...listeners.values()].reduce((n, s) => n + s.size, 0),
    setAutoReply: (v: boolean) => (autoReply = v),
    setZoom: (v: number) => (zoom = v),
    destroy: () => (destroyed = true)
  }
}

beforeEach(() => vi.useFakeTimers())
afterEach(() => vi.useRealTimers())

it.each([0, 32 * 208])('RD-0105：“现在接上”找 1 号时，缓冲行里的在讲 17 号只上报一次，滚回 %i 后仍按时上报离屏', async (end) => {
  const page = loadMock('variant=real&live=1&rowKeys=1&listHeight=420&rowHeight=208&count=60')
  const ipc = fakeWebContents((channel, payload) => agent.handle(channel, payload))
  const agent = createPageAgent({ ...page, send: ipc.emit, animationFrame: null })
  const bridge = createPageBridge(ipc.wc)
  const seen: PageSnapshotEx[] = []
  bridge.onSnapshot(s => seen.push(s))
  try {
    agent.start()
    await bridge.setRules({ ...BAIYING_RULES, urlPatterns: MOCK_RULES.urlPatterns })
    const row = { ...(await bridge.getSnapshot()).cart[0]!, seenAt: Date.now() }
    page.mock.scrollListTo(32 * 208)
    agent.flush()
    const start = seen[0]!
    const record: ActionRecord = {
      id: 'join', kind: 'explainPop', feature: 'F2', level: 'confirm', cartIndex: 1,
      reason: { type: 'manual', by: 'operator' }, summary: '现在接上', createdAt: 1, status: 'executing', statusAt: 1
    }
    const workPage = (action: ActionRecord) => originalExplain(bridge, start, action, row, () => {}, async () => {})
    const manual = workPage(record)
    const readComments = vi.spyOn(agent.reader, 'readComments')
    page.mock.state.explaining = 17
    await vi.advanceTimersByTimeAsync(100)
    page.mock.scrollListTo(3656)
    await vi.advanceTimersByTimeAsync(100)
    await workPage({ ...record, kind: 'explain' }).cartView!()
    await workPage({ ...record, reason: { type: 'keepExplain', cartIndex: 1, round: 1 } }).cartView!()
    expect(seen).toHaveLength(1)
    const first = await manual.cartView!()
    expect(first.rows[0]).toMatchObject({ cartIndex: 17, visible: 'none' })
    expect(seen.map(s => s.currentExplainCartIndex)).toEqual([undefined, 17])
    await vi.advanceTimersByTimeAsync(100)
    await manual.cartView!()
    expect(seen).toHaveLength(2)
    expect(readComments).not.toHaveBeenCalled()
    expect(seen[1]!.cart[0]).toMatchObject({ cartIndex: 17, explaining: true, pageRowId: '1800000000000010017', title: page.mock.state.cart[16]!.title })
    page.mock.scrollListTo(656)
    await vi.advanceTimersByTimeAsync(50)
    page.mock.scrollListTo(end)
    await vi.advanceTimersByTimeAsync(50)
    expect(seen.map(s => s.currentExplainCartIndex)).toEqual([undefined, 17, undefined])
    expect(readComments).toHaveBeenCalledOnce()
    expect(seen[2]!.cartPartial).toBe(true)
    if (end === 0) expect(seen[2]!.cart[0]).toMatchObject({ cartIndex: 1, explaining: false })
    else expect(seen[2]!.cart).toEqual(start.cart)
  } finally {
    agent.stop()
    bridge.dispose()
    page.close()
  }
})

describe('RD-0104：告诉页面鼠标已经离开', () => {
  it('只发一个“鼠标离开”，坐标在页面外面；不点、不移动、不问页面；页面关了就不发', () => {
    const page = fakeWebContents()
    const bridge = createPageBridge(page.wc)
    bridge.leaveMouse!()
    expect(page.inputs).toEqual([{ type: 'mouseLeave', x: -1, y: -1 }])
    expect(page.sent).toEqual([])
    page.destroy()
    bridge.leaveMouse!()
    expect(page.inputs).toHaveLength(1)
  })
})

describe('页面桥：一问一答', () => {
  it('getSnapshot / locate：发请求，按 id 对上回答', async () => {
    const page = fakeWebContents((channel, payload) => (channel === PAGE_CHANNELS.snapshot ? { page: 'liveConsole' } : { found: true, echo: payload }))
    const bridge = createPageBridge(page.wc)
    const [snap, found] = await Promise.all([bridge.getSnapshot(), bridge.locate({ type: 'explainButton', cartIndex: 3 })])
    expect(snap).toEqual({ page: 'liveConsole' })
    expect(found).toEqual({ found: true, echo: { type: 'explainButton', cartIndex: 3 } })
    expect(page.sent.map((s) => s.channel)).toEqual([PAGE_CHANNELS.snapshot, PAGE_CHANNELS.locate])
    expect(page.sent[0]!.request.id).not.toBe(page.sent[1]!.request.id)
  })

  it('页面回答出错：请求失败并带上原因', async () => {
    const page = fakeWebContents(() => {
      throw new Error('不认识的通道')
    })
    await expect(createPageBridge(page.wc).getSnapshot()).rejects.toThrow('不认识的通道')
  })

  it('页面一直不回答：超时失败', async () => {
    const page = fakeWebContents()
    page.setAutoReply(false)
    const p = createPageBridge(page.wc, { requestTimeoutMs: 500 }).getSnapshot()
    const caught = p.catch((e: Error) => e.message)
    await vi.advanceTimersByTimeAsync(600)
    expect(await caught).toContain('500 毫秒内没有回答')
  })

  it('页面已经关闭：直接失败，不发消息', async () => {
    const page = fakeWebContents()
    page.destroy()
    await expect(createPageBridge(page.wc).getSnapshot()).rejects.toThrow('页面已经关闭')
    expect(page.sent).toHaveLength(0)
  })
})

describe('页面桥：规则下发', () => {
  it('页面每次上报 ready 都重新下发规则', async () => {
    const page = fakeWebContents(() => ({ ok: true, errors: [] }))
    const ready: string[] = []
    const bridge = createPageBridge(page.wc, { rules: MOCK_RULES })
    bridge.onReady((info) => ready.push(info.url))
    page.emit(PAGE_EVENTS.ready, { url: 'file:///a', title: 't' })
    page.emit(PAGE_EVENTS.ready, { url: 'file:///b', title: 't' })
    await vi.advanceTimersByTimeAsync(0)
    expect(page.sent.filter((s) => s.channel === PAGE_CHANNELS.setRules)).toHaveLength(2)
    expect(page.sent[0]!.request.payload).toEqual(MOCK_RULES)
    expect(ready).toEqual(['file:///a', 'file:///b'])
  })

  it('setRules 换规则后，之后下发的是新规则；规则有错会回调', async () => {
    const errors: string[][] = []
    const page = fakeWebContents(() => ({ ok: false, errors: ['cart：写错了'] }))
    const bridge = createPageBridge(page.wc, { onRuleErrors: (e) => errors.push(e) })
    page.emit(PAGE_EVENTS.ready, { url: 'file:///a', title: 't' })
    await vi.advanceTimersByTimeAsync(0)
    expect(page.sent).toHaveLength(0)
    const next = { ...MOCK_RULES, version: 'v2' }
    expect(await bridge.setRules(next)).toEqual({ ok: false, errors: ['cart：写错了'] })
    page.emit(PAGE_EVENTS.ready, { url: 'file:///a', title: 't' })
    await vi.advanceTimersByTimeAsync(0)
    expect(page.sent.map((s) => (s.request.payload as { version: string }).version)).toEqual(['v2', 'v2'])
    expect(errors).toHaveLength(2)
  })

  it('换规则时通知一声；拿几套规则试读不影响正在用的规则', async () => {
    const page = fakeWebContents((channel) => (channel === PAGE_CHANNELS_EX.tryRules ? ['读数'] : { ok: true, errors: [] }))
    const bridge = createPageBridge(page.wc, { rules: MOCK_RULES })
    const changed: string[] = []
    const off = bridge.onRules!((r) => changed.push(r.version))
    const next = { ...MOCK_RULES, version: 'v2' }
    expect(await bridge.tryRules([MOCK_RULES, next])).toEqual(['读数'])
    expect(page.sent).toEqual([{ channel: PAGE_CHANNELS_EX.tryRules, request: { id: expect.any(Number), payload: [MOCK_RULES, next] } }])
    expect(changed).toEqual([])
    await bridge.setRules(next)
    off()
    await bridge.setRules(MOCK_RULES)
    expect(changed).toEqual(['v2'])
  })
})

describe('页面桥：按坐标点击', () => {
  it('先登记坐标，再依次发 鼠标移动、按下、抬起，坐标是元素中心', async () => {
    const page = fakeWebContents(() => true)
    await createPageBridge(page.wc).clickAt({ x: 100, y: 200, width: 80, height: 30 })
    expect(page.sent).toEqual([{ channel: PAGE_CHANNELS_EX.expectClick, request: { id: expect.any(Number), payload: { x: 140, y: 215 } } }])
    expect(page.inputs).toEqual([
      { type: 'mouseMove', x: 140, y: 215 },
      { type: 'mouseDown', x: 140, y: 215, button: 'left', clickCount: 1 },
      { type: 'mouseUp', x: 140, y: 215, button: 'left', clickCount: 1 }
    ])
  })

  it('页面有缩放时坐标乘上缩放比例（登记给页面的仍是页面内坐标）', async () => {
    const page = fakeWebContents(() => true)
    page.setZoom(1.25)
    await createPageBridge(page.wc).clickAt({ x: 100, y: 200, width: 80, height: 30 })
    expect(page.sent[0]!.request.payload).toEqual({ x: 140, y: 215 })
    expect(page.inputs.map((e) => [(e as Electron.MouseInputEvent).x, (e as Electron.MouseInputEvent).y])).toEqual([[175, 269], [175, 269], [175, 269]])
  })

  it('已经中止：不登记、不发任何鼠标事件', async () => {
    const page = fakeWebContents(() => true)
    const c = new AbortController()
    c.abort()
    await expect(createPageBridge(page.wc).clickAt({ x: 0, y: 0, width: 10, height: 10 }, c.signal)).rejects.toBeInstanceOf(ClickAbortedError)
    expect(page.sent).toHaveLength(0)
    expect(page.inputs).toHaveLength(0)
  })

  it('登记坐标的等待期间被中止：不发任何鼠标事件', async () => {
    const c = new AbortController()
    const page = fakeWebContents(() => {
      c.abort()
      return true
    })
    await expect(createPageBridge(page.wc).clickAt({ x: 0, y: 0, width: 10, height: 10 }, c.signal)).rejects.toBeInstanceOf(ClickAbortedError)
    expect(page.inputs).toHaveLength(0)
  })

  it('页面没回答登记：不点', async () => {
    const page = fakeWebContents()
    page.setAutoReply(false)
    const caught = createPageBridge(page.wc, { requestTimeoutMs: 300 }).clickAt({ x: 0, y: 0, width: 10, height: 10 }).catch((e: Error) => e.message)
    await vi.advanceTimersByTimeAsync(400)
    expect(await caught).toContain('没有回答')
    expect(page.inputs).toHaveLength(0)
  })
})

describe('页面桥：键盘输入和读表单', () => {
  it('打字：每个字符发 按下、字符、抬起', async () => {
    const page = fakeWebContents()
    await createPageBridge(page.wc).typeText('5.9')
    expect(page.inputs).toEqual(
      ['5', '.', '9'].flatMap((keyCode) => [
        { type: 'keyDown', keyCode },
        { type: 'char', keyCode },
        { type: 'keyUp', keyCode }
      ])
    )
    // 发按键之前先告诉页面“马上有 3 下软件按键”（页面据此分清是不是运营在按键盘）
    expect(page.sent.map((s) => [s.channel, s.request.payload])).toEqual([[PAGE_CHANNELS_EX.expectClick, { x: 0, y: 0, keys: 3 }]])
  })

  it('功能键：按下、抬起，按几下发几组', async () => {
    const page = fakeWebContents()
    await createPageBridge(page.wc).pressKey('Backspace', 3)
    expect(page.inputs).toHaveLength(6)
    expect(page.inputs[0]).toEqual({ type: 'keyDown', keyCode: 'Backspace' })
    expect(page.inputs[1]).toEqual({ type: 'keyUp', keyCode: 'Backspace' })
    expect(page.sent[0]!.request.payload).toEqual({ x: 0, y: 0, keys: 3 })
  })

  it('取消过期回复，登记退格键时运营已接手，不发退格', async () => {
    const bridge = createFakeBridge()
    const page = fakeWebContents(() => {
      bridge.state.reply.value = '运营草稿'
      bridge.state.reply.operatorInputCount++
    })
    bridge.pressKey = createPageBridge(page.wc).pressKey
    const sending = createExecutor({ bridge }).execute({
      id: 'reply', kind: 'replyComment', feature: 'F4', level: 'auto', status: 'executing',
      reason: { type: 'comment', text: '何时发货', answerId: 'a1' }, replyText: '当天发',
      summary: '回复评论', createdAt: Date.now(), statusAt: Date.now()
    }, new AbortController().signal, () => bridge.inserts.length ? '回复资料已变，已取消发送' : undefined)
    await vi.advanceTimersByTimeAsync(3000)
    expect(await sending).toMatchObject({ replyBlocked: true })
    expect(bridge.state.reply.value).toBe('运营草稿')
    expect(page.inputs).toEqual([])
  })

  it('输入文字：整段一次送进去，不发按键事件，也不用登记按键', async () => {
    const page = fakeWebContents()
    await createPageBridge(page.wc).insertText('亲，有货的😀')
    expect(page.inserted).toEqual(['亲，有货的😀'])
    expect(page.inputs).toHaveLength(0)
    expect(page.sent).toHaveLength(0)
  })

  it('回车：先登记一下软件按键，再发 按下、字符（\\r）、抬起', async () => {
    const page = fakeWebContents()
    await createPageBridge(page.wc).pressEnter()
    expect(page.sent.map((s) => [s.channel, s.request.payload])).toEqual([[PAGE_CHANNELS_EX.expectClick, { x: 0, y: 0, keys: 1 }]])
    expect(page.inputs).toEqual([
      { type: 'keyDown', keyCode: 'Enter' },
      { type: 'char', keyCode: '\r' },
      { type: 'keyUp', keyCode: 'Enter' }
    ])
  })

  it('输入文字和回车：已经中止、或者登记的时候被中止，都不发', async () => {
    const page = fakeWebContents()
    const bridge = createPageBridge(page.wc)
    const c = new AbortController()
    c.abort()
    await expect(bridge.insertText('字', c.signal)).rejects.toBeInstanceOf(ClickAbortedError)
    await expect(bridge.pressEnter(c.signal)).rejects.toBeInstanceOf(ClickAbortedError)
    const late = new AbortController()
    const pending = bridge.pressEnter(late.signal)
    late.abort()
    await expect(pending).rejects.toBeInstanceOf(ClickAbortedError)
    expect(page.inserted).toEqual([])
    expect(page.inputs).toHaveLength(0)
  })

  it('readInput / readComments：问页面要输入框状态和评论列表', async () => {
    const page = fakeWebContents((channel, payload) => (channel === PAGE_CHANNELS_EX.readInput ? { found: true, count: 1, key: payload } : [{ user: '甲', text: '好' }]))
    const bridge = createPageBridge(page.wc)
    expect(await bridge.readInput('commentInput')).toEqual({ found: true, count: 1, key: 'commentInput' })
    expect(await bridge.readComments()).toEqual([{ user: '甲', text: '好' }])
    expect(page.sent.map((s) => s.channel)).toEqual([PAGE_CHANNELS_EX.readInput, PAGE_CHANNELS_EX.readComments])
  })

  it('watchTips：要求页面留意平台提示，过后再问；又从头留意了，前一次的就读不到，不会拿下一条的当自己的', async () => {
    const page = fakeWebContents((_channel, payload) => (payload ? [] : ['发送太频繁']))
    const bridge = createPageBridge(page.wc)
    const first = await bridge.watchTips(5000)
    expect(await first()).toEqual(['发送太频繁'])
    expect(page.sent.map((s) => s.channel)).toEqual([PAGE_CHANNELS_EX.tips, PAGE_CHANNELS_EX.tips])
    const second = await bridge.watchTips(5000)
    expect(await first()).toBeUndefined()
    expect(await second()).toEqual(['发送太频繁'])
  })

  it('已经中止：一个键都不发', async () => {
    const page = fakeWebContents()
    const c = new AbortController()
    c.abort()
    const bridge = createPageBridge(page.wc)
    await expect(bridge.typeText('99', c.signal)).rejects.toBeInstanceOf(ClickAbortedError)
    await expect(bridge.pressKey('Delete', 2, c.signal)).rejects.toBeInstanceOf(ClickAbortedError)
    expect(page.inputs).toHaveLength(0)
  })

  it('页面已经关闭：不发按键', async () => {
    const page = fakeWebContents()
    page.destroy()
    await expect(createPageBridge(page.wc).typeText('1')).rejects.toThrow('页面已经关闭')
    expect(page.inputs).toHaveLength(0)
  })

  it('readForm：问页面要表单状态', async () => {
    const page = fakeWebContents((_channel, payload) => ({ open: true, key: payload }))
    expect(await createPageBridge(page.wc).readForm('priceForm')).toEqual({ open: true, key: 'priceForm' })
    expect(page.sent[0]!.channel).toBe(PAGE_CHANNELS_EX.readForm)
  })

  it('订阅的人抛错、或者返回失败的 Promise：不影响别的订阅者，也不会变成没人接的错误', async () => {
    const unhandled: unknown[] = []
    const onUnhandled = (reason: unknown): void => void unhandled.push(reason)
    process.on('unhandledRejection', onUnhandled)
    const quiet = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    try {
      const page = fakeWebContents()
      const bridge = createPageBridge(page.wc)
      const got: unknown[] = []
      bridge.onSnapshot(() => {
        throw new Error('订阅者出错')
      })
      bridge.onSnapshot((async () => {
        throw new Error('订阅者的 Promise 出错')
      }) as never)
      bridge.onSnapshot((s) => got.push(s))
      page.emit(PAGE_EVENTS.snapshotChanged, { page: 'liveConsole' })
      vi.useRealTimers()
      await new Promise((r) => setTimeout(r, 20))
      expect(got).toHaveLength(1)
      expect(unhandled).toEqual([])
      expect(quiet).toHaveBeenCalledTimes(2)
    } finally {
      quiet.mockRestore()
      process.off('unhandledRejection', onUnhandled)
    }
  })
})

describe('页面桥：页面上报', () => {
  it('页面状态、评论、手动操作分别转给订阅的人；取消订阅后不再收到', () => {
    const page = fakeWebContents()
    const bridge = createPageBridge(page.wc)
    const snaps: unknown[] = []
    const comments: PageComment[] = []
    const manual: unknown[] = []
    const offSnap = bridge.onSnapshot((s) => snaps.push(s))
    bridge.onComment((c) => comments.push(c))
    bridge.onManualAction((a) => manual.push(a))
    page.emit(PAGE_EVENTS.snapshotChanged, { page: 'liveConsole' })
    page.emit(PAGE_EVENTS.comment, { id: '1', at: 1, user: 'a', text: 'b' })
    page.emit(PAGE_EVENTS.manualAction, { kind: 'explain', cartIndex: 3, text: '讲解', at: 1 })
    offSnap()
    page.emit(PAGE_EVENTS.snapshotChanged, { page: 'login' })
    expect(snaps).toEqual([{ page: 'liveConsole' }])
    expect(comments).toEqual([{ id: '1', at: 1, user: 'a', text: 'b' }])
    expect(manual).toEqual([{ kind: 'explain', cartIndex: 3, text: '讲解', at: 1 }])
  })

  it('dispose：摘掉全部监听，没回答的请求立刻失败', async () => {
    const page = fakeWebContents()
    page.setAutoReply(false)
    const bridge = createPageBridge(page.wc)
    const caught = bridge.getSnapshot().catch((e: Error) => e.message)
    // 回答、ready、快照、评论、手动操作、帧心跳
    expect(page.listenerCount()).toBe(6)
    bridge.dispose()
    expect(page.listenerCount()).toBe(0)
    expect(await caught).toBe('页面桥已经关闭')
    await expect(bridge.getSnapshot()).rejects.toThrow('页面已经关闭')
  })
})
