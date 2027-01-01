import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ExecResult } from '@shared/engine'
import type { ActionRecord } from '@shared/types'
import { createExecutor, type ExecutorOptions } from './executor'
import { createFakeBridge, type FakeBridge } from './fakeBridge'
import { assertDrawn, ButtonMovedError } from './pageNotReady'
import { newComments, replyAppeared, replyTextProblem } from './reply'

let seq = 0
const TEXT = '亲，3 号链接有货的，今天下单明天发😀'
const HOST_HINT = '输入消息，主播可在主播看板上看到，可输入互动提示'

/** replyText 传 null = 动作里没带要发的文字 */
function reply(replyText: string | null = TEXT): ActionRecord {
  return {
    id: `reply-${++seq}`,
    kind: 'replyComment',
    feature: 'F4',
    level: 'confirm',
    reason: { type: 'comment', text: '3 号还有货吗', answerId: 'a1' },
    summary: '回复评论',
    createdAt: Date.now(),
    status: 'executing',
    statusAt: Date.now(),
    ...(replyText !== null ? { replyText } : {})
  }
}

function setup(options: Partial<ExecutorOptions> = {}): { bridge: FakeBridge; steps: string[]; run: (r: ActionRecord, signal?: AbortSignal) => Promise<ExecResult> } {
  const bridge = createFakeBridge()
  const steps: string[] = []
  const executor = createExecutor({ bridge, onStep: (s) => void steps.push(`${s.step}:${s.detail}`), ...options })
  return {
    bridge,
    steps,
    async run(r, signal = new AbortController().signal) {
      const p = executor.execute(r, signal)
      await vi.advanceTimersByTimeAsync(20_000)
      return p
    }
  }
}

/** 什么都没发生：没点、没输入、没按键 */
function expectUntouched(bridge: FakeBridge): void {
  expect(bridge.clicks).toHaveLength(0)
  expect(bridge.inserts).toEqual([])
  expect(bridge.keys).toEqual([])
  expect(bridge.state.reply.sent).toEqual([])
}

beforeEach(() => vi.useFakeTimers())
afterEach(() => vi.useRealTimers())

describe('回复评论：正常发送', () => {
  it('点回复框 → 输入 → 核对 → 回车 → 回读评论列表', async () => {
    const { bridge, run, steps } = setup()
    const result = await run(reply())
    expect(result).toEqual({ ok: true, verified: true, detail: `已发送评论“${TEXT}”，评论列表里已出现` })
    expect(bridge.hits).toEqual(['reply', 'enter'])
    // 点的是回复框（x 50～250、y 3000～3060），不是“给主播发消息”的输入框（y 3100～3160）
    expect(bridge.clicks).toEqual([{ x: 150, y: 3030, at: expect.any(Number) }])
    // 整段文字一次送进去，一字不差；只按了一下回车
    expect(bridge.inserts).toEqual([TEXT])
    expect(bridge.keys).toEqual(['Enter'])
    expect(bridge.state.reply.sent).toEqual([TEXT])
    expect(bridge.state.reply.value).toBe('')
    expect(bridge.state.reply.host).toBe('')
    expect(bridge.state.reply.comments.at(-1)).toEqual({ user: '我的小店', text: TEXT })
    // 顺序：点击在输入之前，输入在回车之前
    expect(bridge.calls.indexOf('click')).toBeLessThan(bridge.calls.indexOf('insert'))
    expect(bridge.calls.indexOf('insert')).toBeLessThan(bridge.calls.indexOf('enter'))
    expect(steps.some((s) => s.startsWith('type:'))).toBe(true)
  })

  it('回车和点回复框至少隔 1 秒；发完之后下一次点击也至少隔 1 秒', async () => {
    const { bridge, run } = setup()
    let enterAt = 0
    bridge.hooks.beforeKey = (key) => void (key === 'Enter' && (enterAt = Date.now()))
    await run(reply())
    expect(enterAt - bridge.clicks[0]!.at).toBeGreaterThanOrEqual(1000)
    await run({ ...reply(), kind: 'explain', feature: 'F2', cartIndex: 3 })
    expect(bridge.clicks[1]!.at - enterAt).toBeGreaterThanOrEqual(1000)
  })

  it('评论过一会儿才出现在列表里：等得到就算成功', async () => {
    const { bridge, run } = setup()
    bridge.faults.commentDelayMs = 3000
    expect(await run(reply('今天下单明天发'))).toMatchObject({ ok: true, verified: true })
  })

  it('连着发两条一样的话：第二条也要读到“新出现”才算', async () => {
    const { bridge, run } = setup()
    expect(await run(reply('亲，有货的'))).toMatchObject({ ok: true, verified: true })
    expect(await run(reply('亲，有货的'))).toMatchObject({ ok: true, verified: true })
    expect(bridge.state.reply.sent).toEqual(['亲，有货的', '亲，有货的'])
  })
})

describe('回复评论：不该发的时候不发', () => {
  it.each([
    [null, '回复评论没有带要发的文字'],
    ['', '回复评论没有带要发的文字'],
    ['   ', '要发的文字全是空白，没有发'],
    ['第一行\n第二行', '要发的文字里有换行或控制字符，没有发'],
    [' 前面有空格', '要发的文字前后有空格，没有发'],
    ['字'.repeat(101), '要发的文字超过 100 个字，没有发']
  ])('要发的文字有问题（%j）：什么都不做', async (text, detail) => {
    const { bridge, run } = setup()
    expect(await run(reply(text))).toEqual({ ok: false, verified: false, detail })
    expectUntouched(bridge)
    expect(bridge.calls).toEqual([])
  })

  it('正好 100 个字（表情符号算一个字）可以发', async () => {
    const { run } = setup()
    expect(await run(reply('😀'.repeat(100)))).toMatchObject({ ok: true, verified: true })
    expect(replyTextProblem('😀'.repeat(101))).toContain('超过 100 个字')
  })

  it('回复框里有运营打了一半的字：不动它，也不发', async () => {
    const { bridge, run } = setup()
    bridge.state.reply.value = '亲 这个'
    const result = await run(reply())
    expect(result).toEqual({ ok: false, verified: false, detail: '回复框里有内容（可能是运营打了一半的字），没有动它，也没有发' })
    expectUntouched(bridge)
    expect(bridge.state.reply.value).toBe('亲 这个')
  })

  it('页面上没有回复框 / 有两个像回复框的输入框：不发', async () => {
    const a = setup()
    a.bridge.faults.replyMissing = true
    expect((await a.run(reply())).detail).toBe('页面上找不到评论回复框（可能还没开播，或者页面改版了），没有发')
    expectUntouched(a.bridge)
    const b = setup()
    b.bridge.faults.replyDuplicated = true
    expect((await b.run(reply())).detail).toBe('页面上有 2 个像评论回复框的输入框，不知道该用哪个，没有发')
    expectUntouched(b.bridge)
  })

  it('回复框不能输入、被遮住、登录失效、不在中控台：不发', async () => {
    const a = setup()
    a.bridge.faults.replyReadonly = true
    expect((await a.run(reply())).detail).toBe('评论回复框现在不能输入，没有发')
    expectUntouched(a.bridge)
    const b = setup()
    b.bridge.faults.covered = true
    expect((await b.run(reply())).detail).toBe('评论回复框被遮住了或不在屏幕内，没有发')
    expectUntouched(b.bridge)
    const c = setup()
    c.bridge.state.page = 'login'
    c.bridge.state.loggedIn = false
    expect((await c.run(reply())).detail).toBe('登录已失效，请重新登录')
    const d = setup()
    d.bridge.state.page = 'other'
    expect((await d.run(reply())).detail).toBe('当前不在直播中控台页面')
    expectUntouched(d.bridge)
  })

  it('回复框被弹窗挡住：不点不填，标明是页面点不了（引擎不算连续失败）', async () => {
    const { bridge, run } = setup()
    const locate = bridge.locate.bind(bridge)
    bridge.locate = async (target) => ({ ...(await locate(target)), visible: false, hidden: 'covered' }) as never
    expect(await run(reply())).toMatchObject({ ok: false, verified: false, pageBusy: true, detail: expect.stringContaining('被页面上的弹窗或浮层挡住了，没有发') })
    expectUntouched(bridge)
  })

  it('RD-0066：回复框被百应“长时间未操作”保护弹窗挡住时给出明确人话提示且不点击不输入', async () => {
    const { bridge, run } = setup()
    const locate = bridge.locate.bind(bridge)
    bridge.locate = async (target) => ({ ...(await locate(target)), visible: false, hidden: 'covered', blockerKind: 'idleProtection' }) as never
    expect(await run(reply())).toEqual({
      ok: false,
      verified: false,
      pageBusy: true,
      detail: '百应弹出“检测到您长时间未操作”保护弹窗，挡住了评论回复框，没有发。请先在百应原页点弹窗里的“恢复”，再点控制台“恢复”'
    })
    expectUntouched(bridge)
  })

  it('RD-0026：页面停止刷新，回复框的位置可能是旧的：不点不输入，不计入连续失败；点之前一刻才停的也一样', async () => {
    const a = setup()
    const locate = a.bridge.locate.bind(a.bridge)
    a.bridge.locate = async (target) => ({ ...(await locate(target)), visible: false, hidden: 'blocked', undrawn: true }) as never
    expect(await a.run(reply())).toMatchObject({ ok: false, pageBusy: true, detail: expect.stringContaining('没有在刷新') })
    expectUntouched(a.bridge)
    const b = setup()
    b.bridge.clickAt = async () => { assertDrawn({ undrawn: true }) }
    // 只卡一两秒：等画出来再点，照常发
    const c = setup()
    const find = c.bridge.locate.bind(c.bridge)
    const at = Date.now()
    c.bridge.locate = async (target) => ({ ...(await find(target)), ...(Date.now() - at < 2000 && { visible: false, hidden: 'blocked', undrawn: true }) }) as never
    expect(await c.run(reply())).toMatchObject({ ok: true, verified: true })
    expect(await b.run(reply())).toEqual({ ok: false, verified: false, pageBusy: true, detail: '百应页面没有在刷新，看到的位置可能是旧的，没有发送' })
    expectUntouched(b.bridge)
  })

  describe('RD-0104：左边展开的菜单盖住回复框', () => {
    const RIGHT = { x: 150, y: 3000, width: 100, height: 60 }
    /** at 说第几次找、有没有说过“鼠标离开”时页面是什么样 */
    function menu(at: (told: boolean, sinceTold: number) => object) {
      const t = setup()
      const locate = t.bridge.locate.bind(t.bridge)
      let toldAt: number | undefined
      const leave = vi.fn(() => { toldAt ??= Date.now() })
      t.bridge.leaveMouse = leave
      t.bridge.locate = async (target) => ({ ...(await locate(target)), ...at(toldAt !== undefined, Date.now() - (toldAt ?? 0)) }) as never
      return { ...t, leave }
    }

    it('告诉页面鼠标离开，菜单过一会儿收起来：照常点回复框正中间发出去，只说一次', async () => {
      const t = menu((told, ms) => (told && ms >= 400 ? {} : { rect: RIGHT, blockerKind: 'sideMenu' }))
      // 写进结果（进操作日志），事后分得清菜单是收起来了还是点了露着的地方
      expect(await t.run(reply())).toEqual({ ok: true, verified: true, detail: `已发送评论“${TEXT}”，评论列表里已出现（百应左边展开的菜单挡着回复框，等了 0.5 秒收起来了才点）` })
      expect(t.leave).toHaveBeenCalledTimes(1)
      expect(t.bridge.clicks).toEqual([{ x: 150, y: 3030, at: expect.any(Number) }])
    })

    it('菜单收不起来、右半截露着：等一会儿就点露着的那一块，照常发出去', async () => {
      const t = menu(() => ({ rect: RIGHT, blockerKind: 'sideMenu' }))
      const from = Date.now()
      expect(await t.run(reply())).toEqual({ ok: true, verified: true, detail: `已发送评论“${TEXT}”，评论列表里已出现（百应左边展开的菜单没收起来，点的是回复框露着的那一块）` })
      expect(t.leave).toHaveBeenCalledTimes(1)
      expect(t.bridge.clicks).toEqual([{ x: 200, y: 3030, at: expect.any(Number) }])
      expect(t.bridge.clicks[0]!.at - from).toBeLessThan(2500)
    })

    it('整个框都盖住、一直收不起来：不点，说清是左边的菜单和怎么办，不计入连续失败', async () => {
      const t = menu(() => ({ visible: false, hidden: 'covered', blockerKind: 'sideMenu' }))
      const result = await t.run(reply())
      expect(result).toEqual({ ok: false, verified: false, pageBusy: true, detail: '评论回复框被百应左边展开的菜单挡住了，没有发。请回到百应原页，把鼠标移开菜单，等它收起来再切走' })
      expect(t.leave).toHaveBeenCalledTimes(1)
      expectUntouched(t.bridge)
    })

    it('认不出是什么的东西盖住一部分：点露着的那一块，结果里写上它的形状；后面没发成也写', async () => {
      const how = '（回复框被盖住一部分，挡着的是 div.tip 60×90，2 个字，点的是露着的那一块）'
      const t = menu(() => ({ rect: RIGHT, blocker: 'div.tip 60×90，2 个字' }))
      expect(await t.run(reply())).toEqual({ ok: true, verified: true, detail: `已发送评论“${TEXT}”，评论列表里已出现${how}` })
      expect(t.leave).not.toHaveBeenCalled()
      const failed = menu(() => ({ rect: RIGHT, blocker: 'div.tip 60×90，2 个字' }))
      failed.bridge.insertText = async () => { throw new Error('页面没有反应') }
      const result = await failed.run(reply())
      expect(result.ok).toBe(false)
      expect(result.detail!.endsWith(how)).toBe(true)
    })

    it('等菜单收起来的时候一键接管：马上停，一下都不点', async () => {
      const t = menu(() => ({ visible: false, hidden: 'covered', blockerKind: 'sideMenu' }))
      const controller = new AbortController()
      t.leave.mockImplementation(() => { setTimeout(() => controller.abort(), 300) })
      const locates = () => t.bridge.calls.filter((c) => c === 'locate').length
      const running = t.run(reply(), controller.signal)
      await vi.advanceTimersByTimeAsync(300)
      const at = locates()
      expect((await running).detail).toBe('已中止（一键接管），没有输入，也没有发送')
      expect(locates()).toBeLessThanOrEqual(at + 1)
      expectUntouched(t.bridge)
    })

    it('被真正的弹窗挡住：不发“鼠标离开”，说法和以前一样，另外写上挡着的东西的形状', async () => {
      const t = menu(() => ({ visible: false, hidden: 'covered', blocker: 'div.notice 265×400，9 个字' }))
      expect(await t.run(reply())).toEqual({ ok: false, verified: false, pageBusy: true, detail: '评论回复框被页面上的弹窗或浮层挡住了，没有发（挡着的是 div.notice 265×400，9 个字）。请先在百应页面上把它关掉' })
      expect(t.leave).not.toHaveBeenCalled()
      expectUntouched(t.bridge)
    })

    it('点之前核对发现框挪了位置：不照旧位置点，重新找一次再点；一直在挪就不点，不计入连续失败', async () => {
      for (const times of [1, 9]) {
        const t = setup()
        const click = t.bridge.clickAt.bind(t.bridge)
        let asked = 0
        t.bridge.clickAt = async (rect, signal) => {
          if (++asked <= times) throw new ButtonMovedError('评论回复框的位置有变化')
          return click(rect, signal)
        }
        const result = await t.run(reply())
        if (times === 1) {
          expect(result).toMatchObject({ ok: true, verified: true })
          expect(t.bridge.clicks).toHaveLength(1)
        } else {
          expect(result).toEqual({ ok: false, verified: false, pageBusy: true, detail: '评论回复框的位置有变化，没有发送' })
          expect(asked).toBe(3)
          expectUntouched(t.bridge)
        }
      }
    })

    it('回复框真的不在屏幕里：说不在屏幕内，不说被遮住', async () => {
      const t = menu(() => ({ visible: false, hidden: 'offscreen' }))
      expect(await t.run(reply())).toEqual({ ok: false, verified: false, detail: '评论回复框不在屏幕内，没有发' })
      expect(t.leave).not.toHaveBeenCalled()
      expectUntouched(t.bridge)
    })
  })

  it('页面桥不支持键盘输入：不发', async () => {
    const bridge = createFakeBridge()
    const executor = createExecutor({ bridge: { getSnapshot: () => bridge.getSnapshot(), locate: (t) => bridge.locate(t), clickAt: (r, s) => bridge.clickAt(r, s) } })
    expect(await executor.execute(reply(), new AbortController().signal)).toEqual({ ok: false, verified: false, detail: '页面桥不支持键盘输入，不能回复评论' })
  })
})

describe('回复评论：绝不填到“给主播发消息”的输入框里', () => {
  it('规则认错了，找到的是提示语带“主播”的输入框：不点、不填', async () => {
    const { bridge, run } = setup()
    bridge.faults.replyPlaceholder = HOST_HINT
    const result = await run(reply())
    expect(result.ok).toBe(false)
    expect(result.detail).toBe(`找到的输入框提示语是“${HOST_HINT}”，不像评论回复框，没有往里填`)
    expectUntouched(bridge)
  })

  it('提示语既不像回复框也没有“主播”（平台改了提示语）：也不填', async () => {
    const { bridge, run } = setup()
    bridge.faults.replyPlaceholder = '请输入内容'
    expect((await run(reply())).detail).toContain('不像评论回复框')
    expectUntouched(bridge)
  })

  it('点了回复框，输入焦点却落在主播消息框上：不输入', async () => {
    const { bridge, run } = setup()
    bridge.faults.focusGoesToHost = true
    const result = await run(reply())
    expect(result).toEqual({ ok: false, verified: false, detail: '点了回复框，但输入焦点没有落在它上面（焦点在“输入消息，主播可在主播看板上看到，可输入…”上），没有输入，没有发送' })
    expect(bridge.clicks).toHaveLength(1)
    expect(bridge.inserts).toEqual([])
    expect(bridge.keys).toEqual([])
    expect(bridge.state.reply.host).toBe('')
  })

  it('文字进了主播消息框：不按回车，也不再按任何键', async () => {
    const { bridge, run } = setup()
    bridge.faults.insertGoesToHost = true
    const result = await run(reply())
    expect(result.ok).toBe(false)
    expect(result.detail).toBe('“给主播发消息”的输入框里的内容变了（文字可能进错了地方），请人工检查并删掉。没有按回车，也没有再动页面')
    expect(bridge.keys).toEqual([])
    expect(bridge.state.reply.sent).toEqual([])
  })

  it('主播消息框里本来就有运营写的字：不受影响，照常发评论，那些字原样不动', async () => {
    const { bridge, run } = setup()
    bridge.state.reply.host = '提醒主播讲 3 号'
    expect(await run(reply())).toMatchObject({ ok: true, verified: true })
    expect(bridge.state.reply.host).toBe('提醒主播讲 3 号')
  })
})

describe('回复评论：内容对不上就不按回车', () => {
  it('输入进去的字被截短了：不按回车，把软件自己输入的字删掉', async () => {
    const { bridge, run } = setup()
    bridge.faults.insertTruncate = 5
    const result = await run(reply())
    expect(result.ok).toBe(false)
    expect(result.detail).toBe(`回复框里的内容和要发的不一样：要发“${TEXT}”（19 个字），框里是“亲，3 号”（5 个字），没有按回车。已把没发出去的字从回复框里删掉`)
    expect(bridge.keys).not.toContain('Enter')
    expect(bridge.keys.every((k) => k === 'Backspace')).toBe(true)
    expect(bridge.state.reply.value).toBe('')
    expect(bridge.state.reply.sent).toEqual([])
  })

  it('50 字第一次全没进去：只补填一次原文，只按一次回车', async () => {
    const { bridge, run } = setup()
    const text = '亲，今天发'.repeat(10)
    bridge.faults.insertTruncate = 0
    bridge.hooks.afterInsert = () => { delete bridge.faults.insertTruncate }
    expect(await run(reply(text))).toMatchObject({ ok: true, verified: true })
    expect(bridge.inserts).toEqual([text, text])
    expect(bridge.clicks).toHaveLength(1)
    expect(bridge.keys).toEqual(['Enter'])
    expect(bridge.state.reply.sent).toEqual([text])
  })

  it('两次都没进去：明确告知补填后仍为空，不按回车', async () => {
    const { bridge, run } = setup()
    bridge.faults.insertTruncate = 0
    const result = await run(reply())
    expect(result.ok).toBe(false)
    expect(result.detail).toContain('补填一次后回复框仍为空')
    expect(bridge.inserts).toEqual([TEXT, TEXT])
    expect(bridge.keys).toEqual([])
  })

  it.each(['部分文字', '失焦', '只读'])('等待时短暂出现%s又恢复为空：不补填', async (fault) => {
    const { bridge, run } = setup()
    bridge.faults.insertTruncate = 0
    const box = bridge.state.reply
    bridge.hooks.afterInsert = () => {
      if (fault === '部分文字') box.value = TEXT.slice(0, 2)
      if (fault === '失焦') box.focus = 'host'
      if (fault === '只读') bridge.faults.replyReadonly = true
      setTimeout(() => { box.value = ''; box.focus = 'reply'; bridge.faults.replyReadonly = false }, 50)
    }
    expect(await run(reply())).toMatchObject({ ok: false })
    expect(bridge.inserts).toEqual([TEXT])
    expect(bridge.keys).toEqual([])
  })

  it.each(['主播消息框', '运营操作记录', '框内文字'])('无法核对%s：不补填', async (fault) => {
    const { bridge, run } = setup()
    bridge.faults.insertTruncate = 0
    const read = bridge.readInput
    bridge.readInput = async key => {
      const box = await read(key)
      if (bridge.inserts.length) {
        if (fault === '主播消息框' && key === 'hostMessageInput') return { found: false, count: 0 }
        if (fault === '运营操作记录') delete box.operatorInputCount
        if (fault === '框内文字' && key === 'commentInput') delete box.value
      }
      return box
    }
    expect(await run(reply())).toMatchObject({ ok: false })
    expect(bridge.inserts).toEqual([TEXT])
    expect(bridge.keys).toEqual([])
  })

  it('补填后主播消息框只在一次核对时失踪：停手，不按回车', async () => {
    const { bridge, run } = setup()
    bridge.faults.insertTruncate = 0
    bridge.hooks.afterInsert = () => { delete bridge.faults.insertTruncate }
    const read = bridge.readInput
    let missed = false
    bridge.readInput = async key => {
      if (!missed && bridge.inserts.length === 2 && key === 'hostMessageInput') {
        missed = true
        return { found: false, count: 0 }
      }
      return read(key)
    }
    expect(await run(reply())).toMatchObject({ ok: false })
    expect(bridge.inserts).toEqual([TEXT, TEXT])
    expect(bridge.keys).toEqual([])
  })

  it('等到第一段原文：核对一致直接发，不补填', async () => {
    const { bridge, run } = setup()
    bridge.faults.insertTruncate = 0
    bridge.hooks.afterInsert = () => void setTimeout(() => { bridge.state.reply.value = TEXT }, 50)
    expect(await run(reply())).toMatchObject({ ok: true, verified: true })
    expect(bridge.inserts).toEqual([TEXT])
    expect(bridge.keys).toEqual(['Enter'])
    expect(bridge.state.reply.sent).toEqual([TEXT])
  })

  it('输入后先读到空框，后来出现与原文开头相同的草稿：不擅自清理', async () => {
    const { bridge, run } = setup()
    bridge.faults.insertTruncate = 0
    bridge.hooks.afterInsert = () => void setTimeout(() => { bridge.state.reply.value = '亲，' }, 50)
    expect(await run(reply())).toMatchObject({ ok: false })
    expect(bridge.inserts).toEqual([TEXT])
    expect(bridge.keys).toEqual([])
    expect(bridge.state.reply.value).toBe('亲，')
  })

  it('输入后出现其他草稿：不补填、不回车、不删稿', async () => {
    const { bridge, run } = setup()
    bridge.hooks.afterInsert = () => { bridge.state.reply.value = '运营草稿' }
    expect(await run(reply())).toMatchObject({ ok: false })
    expect(bridge.inserts).toEqual([TEXT])
    expect(bridge.keys).toEqual([])
    expect(bridge.state.reply.value).toBe('运营草稿')
  })

  it('核对通过之后、按回车之前内容变了：不按回车', async () => {
    const { bridge, run } = setup()
    let reads = 0
    bridge.hooks.afterInsert = () => void (reads = 1)
    bridge.hooks.beforeReadInput = () => {
      // 输入后的第 2 次读（按回车前的最后核对）之前，框里的字变了
      if (reads > 0 && ++reads === 3) bridge.state.reply.value += '？'
    }
    const result = await run(reply('亲，有货的'))
    expect(result.ok).toBe(false)
    expect(result.detail).toContain('要按回车时回复框里的内容变了，现在是“亲，有货的？”')
    expect(bridge.keys).not.toContain('Enter')
    expect(bridge.state.reply.sent).toEqual([])
  })
})

describe('回复评论：中途被打断', () => {
  it('输入之后运营动了页面（点了一下或按了键）：不按回车，也不再碰回复框', async () => {
    const { bridge, run } = setup()
    bridge.hooks.afterInsert = () => void bridge.state.reply.operatorInputCount++
    const result = await run(reply())
    expect(result).toEqual({ ok: false, verified: false, detail: `输入之后运营动了页面，没有按回车。回复框里可能留着没发出去的“${TEXT}”，没有再动它，请运营自己处理` })
    expect(bridge.keys).toEqual([])
    expect(bridge.state.reply.value).toBe(TEXT)
    expect(bridge.state.reply.sent).toEqual([])
  })

  it('等着按回车的那 1 秒里运营动了页面：不按回车', async () => {
    const { bridge, run } = setup()
    bridge.hooks.afterInsert = () => void setTimeout(() => void bridge.state.reply.operatorInputCount++, 600)
    const result = await run(reply())
    expect(result.ok).toBe(false)
    expect(result.detail).toContain('输入之后运营动了页面，没有按回车')
    expect(bridge.keys).toEqual([])
  })

  it('点完回复框、还没输入时运营动了页面：不输入', async () => {
    const { bridge, run } = setup()
    bridge.hooks.afterHit = (hit) => void (hit === 'reply' && bridge.state.reply.operatorInputCount++)
    const result = await run(reply())
    expect(result).toEqual({ ok: false, verified: false, detail: '运营正在操作页面，没有输入，也没有发送' })
    expect(bridge.inserts).toEqual([])
    expect(bridge.keys).toEqual([])
  })

  it('一键接管（还没开始）：什么都不做', async () => {
    const { bridge, run } = setup()
    const c = new AbortController()
    c.abort()
    expect(await run(reply(), c.signal)).toEqual({ ok: false, verified: false, detail: '已中止（一键接管），没有输入，也没有发送' })
    expectUntouched(bridge)
  })

  it('一键接管（点了回复框之后）：不输入', async () => {
    const { bridge, run } = setup()
    const c = new AbortController()
    bridge.hooks.afterHit = (hit) => void (hit === 'reply' && c.abort())
    expect(await run(reply(), c.signal)).toEqual({ ok: false, verified: false, detail: '已中止（一键接管）：只点了一下回复框，没有输入，也没有发送' })
    expect(bridge.inserts).toEqual([])
    expect(bridge.keys).toEqual([])
  })

  it('一键接管（输入之后）：不按回车，也不删字，之后不再有任何操作', async () => {
    const { bridge, run } = setup()
    const c = new AbortController()
    bridge.hooks.afterInsert = () => c.abort()
    const result = await run(reply(), c.signal)
    expect(result).toEqual({ ok: false, verified: false, detail: `已中止（一键接管）：回复框里留着没发出去的“${TEXT}”，没有按回车，请手动删掉或自己发出去` })
    expect(bridge.keys).toEqual([])
    expect(bridge.state.reply.sent).toEqual([])
    const calls = bridge.calls.length
    await vi.advanceTimersByTimeAsync(60_000)
    expect(bridge.calls).toHaveLength(calls)
  })

  it('不是接管叫停的：写叫停的原因，不说成一键接管', async () => {
    const { bridge, run } = setup()
    const c = new AbortController()
    bridge.hooks.afterInsert = () => c.abort('百应页面切到了前面')
    const result = await run(reply(), c.signal)
    expect(result.detail).toBe(`已中止（百应页面切到了前面）：回复框里留着没发出去的“${TEXT}”，没有按回车，请手动删掉或自己发出去`)
    expect(bridge.keys).toEqual([])
  })

  it('一键接管（按了回车之后）：如实说“发了但没确认”，之后不再有任何操作', async () => {
    const { bridge, run } = setup()
    const c = new AbortController()
    bridge.hooks.afterHit = (hit) => void (hit === 'enter' && c.abort())
    const result = await run(reply(), c.signal)
    expect(result).toEqual({ ok: true, verified: false, detail: '已中止（一键接管）：已经按了回车，有没有发出去没有确认，请看一下评论列表' })
    expect(bridge.keys).toEqual(['Enter'])
    const calls = bridge.calls.length
    await vi.advanceTimersByTimeAsync(60_000)
    expect(bridge.calls).toHaveLength(calls)
  })
})

describe('回复评论：回读', () => {
  it('回车没反应（字还在框里）：报失败，把没发出去的字删掉', async () => {
    const { bridge, run } = setup()
    bridge.faults.enterNoop = true
    const result = await run(reply('亲，有货的'))
    expect(result).toEqual({ ok: false, verified: false, pressed: true, later: expect.any(Function), detail: '按了回车，但 5 秒内回复框没有清空，评论可能没有发出去，请到百应评论区看一眼。已把没发出去的字从回复框里删掉' })
    expect(bridge.keys.filter((k) => k === 'Enter')).toHaveLength(1)
    expect(bridge.state.reply.value).toBe('')
    expect(bridge.state.reply.sent).toEqual([])
  })

  it('回复框清空了，但评论列表里没读到：算“做了但没确认”，不重发', async () => {
    const { bridge, run } = setup()
    bridge.faults.replyLost = true
    const result = await run(reply('亲，有货的'))
    expect(result).toEqual({ ok: true, verified: false, later: expect.any(Function), detail: '已按回车、回复框已清空，但 5 秒内评论列表里没有读到“亲，有货的”，不确定有没有发出去，再接着看 15 秒' })
    expect(bridge.keys).toEqual(['Enter'])
  })

  it('评论列表里原来就有一模一样的话：不算数，要新出现的才算', async () => {
    const { bridge, run } = setup()
    bridge.state.reply.comments.push({ user: '别的观众', text: '亲，有货的' })
    bridge.faults.replyLost = true
    expect(await run(reply('亲，有货的'))).toMatchObject({ ok: true, verified: false })
  })

  it('等评论出现最多等多久可以配', async () => {
    const { bridge, run } = setup({ reply: { confirmTimeoutMs: 2000 } })
    bridge.faults.commentDelayMs = 3000
    expect((await run(reply('亲，有货的'))).detail).toContain('2 秒内评论列表里没有读到')
  })
})

describe('回复评论：5 秒没读到以后接着看（RD-0104）', () => {
  /** 发一条，拿到第一次的结果以后接着看完。during：接着看的这段时间对页面做了什么 */
  async function sendAndFollow(
    faults: FakeBridge['faults'], record: ActionRecord = { ...reply('@小鹿 有货的'), replyBody: '有货的' }, midway?: (bridge: FakeBridge) => void, before?: (bridge: FakeBridge) => void
  ) {
    const bridge = createFakeBridge()
    Object.assign(bridge.faults, faults)
    before?.(bridge)
    const executor = createExecutor({ bridge })
    let first: ExecResult | undefined
    let last: ExecResult | undefined
    void executor.execute(record, new AbortController().signal).then((r) => (first = r))
    await vi.advanceTimersByTimeAsync(7000)
    const calls = bridge.calls.length
    void first!.later?.().then((r) => (last = r))
    await vi.advanceTimersByTimeAsync(5000)
    midway?.(bridge)
    await vi.advanceTimersByTimeAsync(11_000)
    return { bridge, first: first!, last, during: [...new Set(bridge.calls.slice(calls))] }
  }

  it('后来出现了：算发出去了，写清过了几秒；接着看的时候只读评论列表', async () => {
    const { bridge, first, last, during } = await sendAndFollow({ commentDelayMs: 8000 })
    expect(first).toMatchObject({ ok: true, verified: false, detail: expect.stringContaining('不确定有没有发出去，再接着看 15 秒') })
    expect(last).toEqual({ ok: true, verified: true, detail: expect.stringMatching(/^已发送评论“@小鹿 有货的”，过了 [89] 秒才在评论列表里看到$/) })
    expect(during).toEqual(['readComments'])
    expect(bridge.keys).toEqual(['Enter'])
    expect(bridge.state.reply.sent).toEqual(['@小鹿 有货的'])
  })

  it('一直没有、也没弹提示：写没发出去、原因不知道，不重发', async () => {
    const { bridge, last } = await sendAndFollow({ replyLost: true })
    expect(last).toEqual({ ok: false, verified: false, pressed: true, detail: '没发出去：按了回车，但 20 秒内评论列表里一直没有“@小鹿 有货的”。没看到平台提示，原因不知道' })
    expect(bridge.keys).toEqual(['Enter'])
  })

  it.each(['评论发送失败，内容包含敏感信息', '发送太频繁，请稍后再试'])('平台弹提示说不让发（%s）：马上写没发出去和平台的原话；过后还是没有，结论不变', async (tip) => {
    const { bridge, first, last } = await sendAndFollow({ replyLost: true, tips: [tip] })
    expect(first).toMatchObject({ ok: false, verified: false, pressed: true, detail: `没发出去：已按回车、回复框已清空，但 5 秒内评论列表里没有读到“@小鹿 有货的”。平台提示：${tip}` })
    expect(last).toMatchObject({ ok: false, detail: first.detail })
    expect(bridge.keys).toEqual(['Enter'])
  })

  it('平台弹了提示，后来评论还是出现了：以看到的为准', async () => {
    expect((await sendAndFollow({ commentDelayMs: 8000, tips: ['网络异常，请稍后重试'] })).last).toMatchObject({ ok: true, verified: true })
  })

  it('平台说在审核、评论列表读不到了：仍然说不确定', async () => {
    const reviewing = await sendAndFollow({ replyLost: true, tips: ['发送成功，审核后展示'] })
    expect(reviewing.first.detail).toContain('不确定有没有发出去')
    expect(reviewing.last).toMatchObject({ ok: true, verified: false, detail: expect.stringMatching(/^不确定有没有发出去.*平台提示：发送成功，审核后展示$/) })
    const down = await sendAndFollow({ replyLost: true }, undefined, (bridge) => (bridge.faults.commentsDown = true))
    expect(down.last).toMatchObject({ ok: true, verified: false, detail: '不确定有没有发出去：按了回车，但后来读不到新评论，请到百应评论区看一眼' })
  })

  it('回复框没清空、平台弹了提示：两样都写，框里的字照样收拾', async () => {
    const { bridge, first, last } = await sendAndFollow({ enterNoop: true, tips: ['内容违规，发送失败'] })
    expect(first.detail).toBe('没发出去：按了回车，但 5 秒内回复框没有清空。已把没发出去的字从回复框里删掉。平台提示：内容违规，发送失败')
    expect(last?.detail).toBe(first.detail)
    expect(bridge.state.reply.value).toBe('')
  })

  it('提示第 6 秒才弹：照样写进结果；说在审核的仍然说不确定', async () => {
    const refused = await sendAndFollow({ replyLost: true, tips: ['评论发送失败，请稍后重试'], tipsDelayMs: 6000 })
    expect(refused.first).toMatchObject({ ok: true, verified: false, detail: expect.not.stringContaining('平台提示') })
    expect(refused.last).toEqual({ ok: false, verified: false, pressed: true, detail: '没发出去：按了回车，但 20 秒内评论列表里一直没有“@小鹿 有货的”。平台提示：评论发送失败，请稍后重试' })
    const reviewing = await sendAndFollow({ replyLost: true, tips: ['评论已提交，审核通过后展示'], tipsDelayMs: 6000 })
    expect(reviewing.last).toMatchObject({ ok: true, verified: false, detail: expect.stringMatching(/^不确定有没有发出去.*平台提示：评论已提交，审核通过后展示$/) })
  })

  it('接着看的时候才弹、又没提到评论的提示，可能是讲解弹的：写出来，不据此下结论', async () => {
    const { last } = await sendAndFollow({ replyLost: true, tips: ['操作成功', '讲解成功'], tipsDelayMs: 6000 })
    expect(last).toEqual({ ok: false, verified: false, pressed: true, detail: '没发出去：按了回车，但 20 秒内评论列表里一直没有“@小鹿 有货的”。后来页面还弹过：操作成功，不知道是不是说这条的' })
  })

  it('接着看的时候又发了下一条：下一条的提示不会写到这条上', async () => {
    const { last } = await sendAndFollow({ replyLost: true }, undefined, (bridge) => {
      bridge.faults.tips = ['评论发送失败，内容包含敏感信息']
      void createExecutor({ bridge }).execute(reply('下一条'), new AbortController().signal)
    })
    expect(last?.detail).toMatch(/没看到平台提示，原因不知道$/)
  })

  it('回读出错、有没有发出去没确认：接着看，后来看到了算发出去了', async () => {
    const { first, last } = await sendAndFollow({ commentDelayMs: 1500 }, undefined, undefined, (bridge) => {
      const read = bridge.readComments
      let failed = false
      bridge.readComments = async () => {
        if (!failed && bridge.keys.includes('Enter')) {
          failed = true
          throw new Error('页面 3000 毫秒内没有回答')
        }
        return read()
      }
    })
    expect(first).toMatchObject({ ok: true, verified: false, detail: expect.stringContaining('回读时出错') })
    expect(last).toMatchObject({ ok: true, verified: true })
  })

  it('列表里还留着以前发过的同一句，中间有一条评论被删：不会认成这次的', async () => {
    const text = '整机保修一年'
    const old = { user: '我的小店', text }
    const run = (lost: boolean) =>
      sendAndFollow({ replyLost: lost, commentDelayMs: 8000 }, reply(text), (bridge) => bridge.state.reply.comments.splice(3, 1), (bridge) => {
        bridge.state.reply.comments = [{ user: '甲', text: '有货吗' }, old, { user: '乙', text: '保修吗' }, { user: '丙', text: '骂人的话' }, { user: '丁', text: '多久发货' }]
      })
    expect((await run(true)).last).toMatchObject({ ok: false, detail: expect.stringMatching(/^没发出去：/) })
    expect((await run(false)).last).toMatchObject({ ok: true, verified: true })
  })

  it('5 秒内就读到了：照旧算成功，不再接着看；平台提示和发评论没关系就不写', async () => {
    const { first, last } = await sendAndFollow({ tips: ['评论成功'] })
    expect(first).toEqual({ ok: true, verified: true, detail: '已发送评论“@小鹿 有货的”，评论列表里已出现' })
    expect(last).toBeUndefined()
  })
})

describe('newComments：评论列表里新出现的', () => {
  const c = (text: string, user = '甲'): { user: string; text: string } => ({ user, text })
  it('后面多出来的就是新的', () => {
    expect(newComments([c('一'), c('二')], [c('一'), c('二'), c('三')])).toEqual([c('三')])
    expect(newComments([], [c('一')])).toEqual([c('一')])
    expect(newComments([c('一')], [c('一')])).toEqual([])
  })
  it('列表有条数上限、旧的被挤掉了：照样找得出新的', () => {
    expect(newComments([c('一'), c('二'), c('三')], [c('二'), c('三'), c('四')])).toEqual([c('四')])
    expect(newComments([c('一'), c('二'), c('三')], [c('三'), c('四'), c('五')])).toEqual([c('四'), c('五')])
  })
  it('一样的话连着出现：只把多出来的那条算新的', () => {
    expect(newComments([c('好'), c('好')], [c('好'), c('好'), c('好')])).toEqual([c('好')])
  })
  it('完全对不上（列表整个换了）：全算新的', () => {
    expect(newComments([c('一')], [c('二'), c('三')])).toEqual([c('二'), c('三')])
  })
  it('replyAppeared：前后对不上时，同一个人的这句话比发之前多了才算', () => {
    const mine = c('有货的', '小店')
    const list = [c('一'), mine, c('二'), c('三')]
    expect(replyAppeared(list, [c('一'), mine, c('三')], '有货的')).toBe(false)
    expect(replyAppeared(list, [c('一'), mine, c('三'), mine], '有货的')).toBe(true)
    // 头尾碰巧一样，只对得上一条
    expect(replyAppeared([mine, c('一'), c('二'), mine], [mine, c('二'), mine], '有货的')).toBe(false)
    // 旧的那句正好被挤掉，前后还对得上
    expect(replyAppeared([mine, c('一'), c('二')], [c('一'), c('二'), mine], '有货的')).toBe(true)
    // 整屏都换了
    expect(replyAppeared([c('一'), c('二')], [c('三'), mine], '有货的')).toBe(true)
    expect(replyAppeared([], [mine], '有货的')).toBe(true)
  })
})
