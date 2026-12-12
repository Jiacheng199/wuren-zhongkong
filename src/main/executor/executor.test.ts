import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ExecResult } from '@shared/engine'
import type { ActionKind, ActionRecord } from '@shared/types'
import { createExecutor, type ExecutorOptions } from './executor'
import { createFakeBridge, type FakeBridge } from './fakeBridge'

beforeEach(() => {
  vi.useFakeTimers()
  vi.setSystemTime(1_000_000)
})
afterEach(() => vi.useRealTimers())

let seq = 0
function record(kind: ActionKind, extra: Partial<ActionRecord> = {}): ActionRecord {
  return {
    id: `act-${++seq}`,
    kind,
    feature: kind === 'explain' ? 'F2' : 'F3',
    level: 'confirm',
    reason: { type: 'manual', by: 'operator' },
    summary: '测试',
    createdAt: Date.now(),
    status: 'executing',
    statusAt: Date.now(),
    ...extra
  }
}

function setup(options: Partial<ExecutorOptions> = {}): { bridge: FakeBridge; run: (r: ActionRecord, signal?: AbortSignal) => Promise<ExecResult> } {
  const bridge = createFakeBridge()
  const executor = createExecutor({ bridge, ...options })
  return {
    bridge,
    async run(r, signal = new AbortController().signal) {
      const p = executor.execute(r, signal)
      await vi.advanceTimersByTimeAsync(20_000)
      return p
    }
  }
}

describe('执行器：讲解', () => {
  it('成功：找到按钮、核对文字、点一次、回读确认', async () => {
    const { bridge, run } = setup()
    const result = await run(record('explain', { cartIndex: 3, productId: 'p3' }))
    expect(result).toEqual({ ok: true, verified: true, detail: '已点击 3 号“讲解”，页面显示讲解中' })
    expect(bridge.clicks).toEqual([{ x: 840, y: 235, at: expect.any(Number) }])
    expect(bridge.state.cart[2]!.explaining).toBe(true)
    // 顺序：读页面 → 看目标行露没露出来 → 找元素 → 点击 → 再读页面
    expect(bridge.calls.slice(0, 5)).toEqual(['snapshot', 'cartView', 'locate', 'click', 'snapshot'])
    expect(bridge.scrolls).toEqual([])
  })

  it('已经在讲解：不点（再点会变成取消讲解）', async () => {
    const { bridge, run } = setup()
    bridge.state.cart[2]!.explaining = true
    const result = await run(record('explain', { cartIndex: 3 }))
    expect(result).toMatchObject({ ok: true, verified: true })
    expect(result.detail).toContain('已经在讲解中')
    expect(bridge.clicks).toHaveLength(0)
  })

  it('点了没反应：如实报失败（verified 为 false），默认不重试', async () => {
    const { bridge, run } = setup()
    bridge.faults.noop = true
    const result = await run(record('explain', { cartIndex: 3 }))
    expect(result).toEqual({ ok: false, verified: false, detail: '点了 3 号商品的“讲解”按钮，但 3 秒内页面没有变成预期状态' })
    expect(bridge.clicks).toHaveLength(1)
  })

  it('打开重试（explainRetries: 1）：隔 1 秒以上再点一次，还是没反应就报失败', async () => {
    const { bridge, run } = setup({ explainRetries: 1 })
    bridge.faults.noop = true
    const result = await run(record('explain', { cartIndex: 3 }))
    expect(result).toMatchObject({ ok: false, verified: false })
    expect(result.detail).toContain('共点了 2 次')
    expect(bridge.clicks).toHaveLength(2)
    expect(bridge.clicks[1]!.at - bridge.clicks[0]!.at).toBeGreaterThanOrEqual(1000)
  })

  it('打开重试：第一次没反应、第二次生效，成功并写明点了 2 次', async () => {
    const { bridge, run } = setup({ explainRetries: 1 })
    bridge.faults.ignoreFirstClicks = 1
    const result = await run(record('explain', { cartIndex: 3 }))
    expect(result).toMatchObject({ ok: true, verified: true })
    expect(result.detail).toContain('点了 2 次')
    expect(bridge.clicks).toHaveLength(2)
    expect(bridge.state.cart[2]!.explaining).toBe(true)
  })

  it('打开重试：重试前重新读页面，发现第一次点击其实已经生效，就不再点', async () => {
    const { bridge, run } = setup({ explainRetries: 1, verifyTimeoutMs: 1000 })
    // 页面在最后一次回读之后、重试之前才变过来
    let flipped = false
    bridge.faults.noop = true
    bridge.hooks.beforeSnapshot = () => {
      if (!flipped && bridge.clicks.length === 1 && Date.now() - bridge.clicks[0]!.at >= 1000) {
        flipped = true
        bridge.state.cart[2]!.explaining = true
      }
    }
    const result = await run(record('explain', { cartIndex: 3 }))
    expect(result).toMatchObject({ ok: true, verified: true })
    expect(bridge.clicks).toHaveLength(1)
  })

  it('页面反应慢（1.5 秒）：等到了就算成功，不多点', async () => {
    const { bridge, run } = setup()
    bridge.faults.delayMs = 1500
    const result = await run(record('explain', { cartIndex: 3 }))
    expect(result).toMatchObject({ ok: true, verified: true })
    expect(bridge.clicks).toHaveLength(1)
  })

  it.each([['取消讲解'], ['弹讲解卡'], ['']])('按钮上的文字是“%s”，和“讲解”对不上：不点', async (text) => {
    const { bridge, run } = setup()
    bridge.faults.textOverride = text
    const result = await run(record('explain', { cartIndex: 3 }))
    expect(result).toMatchObject({ ok: false, verified: false })
    expect(result.detail).toContain('不一致')
    expect(bridge.clicks).toHaveLength(0)
  })

  it('按钮文字中间带空格（“讲 解”）算一致', async () => {
    const { bridge, run } = setup()
    bridge.faults.textOverride = '讲 解'
    expect(await run(record('explain', { cartIndex: 3 }))).toMatchObject({ ok: true, verified: true })
  })

  it('按钮被遮住：不点', async () => {
    const { bridge, run } = setup()
    bridge.faults.covered = true
    const result = await run(record('explain', { cartIndex: 3 }))
    expect(result).toMatchObject({ ok: false, verified: false })
    expect(result.detail).toContain('被遮住')
    expect(bridge.clicks).toHaveLength(0)
  })

  it('购物车里没有这个序号、或者动作没带序号：不点', async () => {
    const { bridge, run } = setup()
    expect((await run(record('explain', { cartIndex: 9 }))).detail).toContain('没有 9 号商品')
    expect((await run(record('explain'))).detail).toContain('没有带商品序号')
    expect(bridge.clicks).toHaveLength(0)
  })

  it('同一个序号有两个商品：不点', async () => {
    const { bridge, run } = setup()
    bridge.state.cart.push({ ...bridge.state.cart[2]! })
    expect((await run(record('explain', { cartIndex: 3 }))).detail).toContain('不知道该点哪个')
    expect(bridge.clicks).toHaveLength(0)
  })

  it('这个序号上现在是另一个商品（排品变了）：不点', async () => {
    const { bridge, run } = setup()
    const result = await run(record('explain', { cartIndex: 3, productId: 'p-other' }))
    expect(result).toMatchObject({ ok: false, verified: false })
    expect(result.detail).toContain('另一个商品')
    expect(bridge.clicks).toHaveLength(0)
  })

  it('登录失效、不在中控台页面：不点', async () => {
    const { bridge, run } = setup()
    bridge.state.loggedIn = false
    bridge.state.page = 'login'
    expect((await run(record('explain', { cartIndex: 3 }))).detail).toContain('登录已失效')
    bridge.state.loggedIn = true
    bridge.state.page = 'other'
    expect((await run(record('explain', { cartIndex: 3 }))).detail).toContain('不在直播中控台')
    expect(bridge.clicks).toHaveLength(0)
  })

  it('页面没回答（桥抛错）：返回失败，不抛异常', async () => {
    const { bridge, run } = setup()
    bridge.faults.locateThrows = true
    const result = await run(record('explain', { cartIndex: 3 }))
    expect(result).toMatchObject({ ok: false, verified: false })
    expect(result.detail).toContain('页面操作出错')
    expect(bridge.clicks).toHaveLength(0)
  })
})

describe('执行器：一键接管（中止）后不再发任何点击', () => {
  it('开始前就已经中止：什么都不做', async () => {
    const { bridge, run } = setup()
    const c = new AbortController()
    c.abort()
    const result = await run(record('explain', { cartIndex: 3 }), c.signal)
    expect(result).toEqual({ ok: false, verified: false, detail: '已中止（一键接管），没有点击' })
    expect(bridge.calls).toEqual([])
  })

  it('读页面时中止：不找元素、不点', async () => {
    const { bridge, run } = setup()
    const c = new AbortController()
    bridge.hooks.beforeSnapshot = () => c.abort()
    const result = await run(record('explain', { cartIndex: 3 }), c.signal)
    expect(result.detail).toBe('已中止（一键接管），没有点击')
    expect(bridge.calls).toEqual(['snapshot'])
  })

  it('找元素时中止：不点', async () => {
    const { bridge, run } = setup()
    const c = new AbortController()
    bridge.hooks.beforeLocate = () => c.abort()
    const result = await run(record('explain', { cartIndex: 3 }), c.signal)
    expect(result).toMatchObject({ ok: false, verified: false })
    expect(bridge.clicks).toHaveLength(0)
    expect(bridge.calls).not.toContain('click')
  })

  it('等点击间隔时中止：不点，并且马上返回', async () => {
    const bridge = createFakeBridge()
    const executor = createExecutor({ bridge })
    const first = executor.execute(record('explain', { cartIndex: 1 }), new AbortController().signal)
    await vi.advanceTimersByTimeAsync(300)
    expect(await first).toMatchObject({ ok: true, verified: true })
    expect(bridge.clicks).toHaveLength(1)

    // 第二个动作要等满 1 秒间隔才能点；等的时候一键接管
    const c = new AbortController()
    let settled = false
    const second = executor.execute(record('explain', { cartIndex: 4 }), c.signal).then((r) => ((settled = true), r))
    await vi.advanceTimersByTimeAsync(100)
    expect(bridge.clicks).toHaveLength(1)
    expect(settled).toBe(false)
    c.abort()
    await vi.advanceTimersByTimeAsync(1)
    expect(settled).toBe(true)
    expect((await second).detail).toBe('已中止（一键接管），没有点击')
    await vi.advanceTimersByTimeAsync(10_000)
    expect(bridge.clicks).toHaveLength(1)
  })

  it('桥在发点击前发现已中止：算没点', async () => {
    const { bridge, run } = setup()
    const c = new AbortController()
    bridge.hooks.beforeClick = () => c.abort()
    const result = await run(record('explain', { cartIndex: 3 }), c.signal)
    expect(result.detail).toBe('已中止（一键接管），没有点击')
    expect(bridge.clicks).toHaveLength(0)
  })

  it('点完之后、回读确认前中止：不再重试点击，结果如实写“未确认”', async () => {
    const bridge = createFakeBridge()
    bridge.faults.noop = true
    const executor = createExecutor({ bridge, explainRetries: 1 })
    const c = new AbortController()
    const p = executor.execute(record('explain', { cartIndex: 3 }), c.signal)
    await vi.advanceTimersByTimeAsync(600)
    expect(bridge.clicks).toHaveLength(1)
    c.abort()
    await vi.advanceTimersByTimeAsync(20_000)
    const result = await p
    expect(result).toEqual({ ok: false, verified: false, detail: '已点击，但回读确认前被中止（一键接管），结果未确认' })
    expect(bridge.clicks).toHaveLength(1)
  })
})

describe('执行器：虚拟列表（只画出屏幕附近的行）', () => {
  /** 30 个商品，一次只画出 6 行；一行 60 像素，所以一步滚 300 像素（5 行，和上一屏重叠 1 行） */
  function virtual(options: Partial<ExecutorOptions> = {}, top = 0): ReturnType<typeof setup> {
    const s = setup(options)
    s.bridge.state.cart = Array.from({ length: 30 }, (_, i) => ({ cartIndex: i + 1, productId: `p${i + 1}`, title: `商品 ${i + 1}`, price: 99, stock: 10, explaining: false }))
    s.bridge.state.window = { top, size: 6 }
    return s
  }

  it('目标在下面：一步一步往下滚，出现了再定位、点击、回读', async () => {
    const steps: string[] = []
    const { bridge, run } = virtual({ onStep: (s) => steps.push(s.step) })
    const result = await run(record('explain', { cartIndex: 20, productId: 'p20' }))
    expect(result).toEqual({ ok: true, verified: true, detail: '已点击 20 号“讲解”，页面显示讲解中' })
    // 1～6 → 6～11 → 11～16 → 16～21
    expect(bridge.scrolls).toEqual([300, 300, 300])
    expect(bridge.state.window!.top).toBe(15)
    expect(bridge.hits).toEqual(['explain:20'])
    expect(bridge.state.cart[19]!.explaining).toBe(true)
    // 滚动都在点击之前；滚完重新读页面再找元素
    expect(bridge.calls.indexOf('click')).toBeGreaterThan(bridge.calls.lastIndexOf('scroll'))
    expect(bridge.calls.slice(bridge.calls.lastIndexOf('scroll') + 1).filter((c) => c === 'snapshot').length).toBeGreaterThanOrEqual(2)
    expect(steps.filter((s) => s === 'scroll')).toHaveLength(4)
    // 点完不滚回去
    expect(bridge.calls.slice(bridge.calls.indexOf('click'))).not.toContain('scroll')
  })

  it('目标在上面：往上滚', async () => {
    const { bridge, run } = virtual({}, 20)
    const result = await run(record('explain', { cartIndex: 2 }))
    expect(result).toMatchObject({ ok: true, verified: true })
    // 21～26 → 16～21 → 11～16 → 6～11 → 1～6
    expect(bridge.scrolls).toEqual([-300, -300, -300, -300])
    expect(bridge.hits).toEqual(['explain:2'])
  })

  it('没有这个号：滚到底还没有才报，不点', async () => {
    const { bridge, run } = virtual()
    const result = await run(record('explain', { cartIndex: 99 }))
    expect(result).toEqual({ ok: false, verified: false, detail: '购物车里没有 99 号商品（列表已经到底，最后是 30 号）' })
    expect(bridge.state.window!.top).toBe(24)
    expect(bridge.clicks).toHaveLength(0)
  })

  it('没有这个号：前后的号都在、中间缺它，不用滚到底', async () => {
    const { bridge, run } = virtual()
    bridge.state.cart = bridge.state.cart.filter((c) => c.cartIndex !== 12)
    const result = await run(record('explain', { cartIndex: 12 }))
    expect(result.ok).toBe(false)
    expect(result.detail).toContain('没有 12 号商品')
    expect(bridge.scrolls).toEqual([300, 300])
    expect(bridge.clicks).toHaveLength(0)
  })

  it('序号比最前面的还小：已经在顶上，不滚', async () => {
    const { bridge, run } = virtual()
    const result = await run(record('explain', { cartIndex: 0 }))
    expect(result.detail).toBe('购物车里没有 0 号商品（列表已经到顶，最前面是 1 号）')
    expect(bridge.scrolls).toEqual([])
  })

  it('目标不在屏幕上但已经在讲解：滚过去看到“讲解中”，不点', async () => {
    const { bridge, run } = virtual()
    bridge.state.cart[19]!.explaining = true
    const result = await run(record('explain', { cartIndex: 20 }))
    expect(result).toMatchObject({ ok: true, verified: true })
    expect(result.detail).toContain('已经在讲解中')
    expect(bridge.scrolls).toHaveLength(3)
    expect(bridge.clicks).toHaveLength(0)
  })

  it('新的行画出来得慢：等画出来再往下走', async () => {
    const { bridge, run } = virtual()
    bridge.faults.renderDelayMs = 350
    const result = await run(record('explain', { cartIndex: 20 }))
    expect(result).toMatchObject({ ok: true, verified: true })
    expect(bridge.scrolls).toEqual([300, 300, 300])
  })

  it('滚动中途一键接管：立刻停，不再滚也不点', async () => {
    const { bridge, run } = virtual()
    const controller = new AbortController()
    // 第 2 次要滚的时候接管
    bridge.hooks.beforeScroll = (n) => void (n === 2 && controller.abort())
    const result = await run(record('explain', { cartIndex: 20 }), controller.signal)
    expect(result).toEqual({ ok: false, verified: false, detail: '已中止（一键接管），列表滚到一半停下了，没有点击' })
    expect(bridge.scrolls).toEqual([300])
    expect(bridge.clicks).toHaveLength(0)
    const calls = bridge.calls.length
    await vi.advanceTimersByTimeAsync(60_000)
    expect(bridge.calls).toHaveLength(calls)
  })

  it('滚完一步、等页面画新行的时候接管：1 秒内停，不再滚也不点', async () => {
    const { bridge, run } = virtual()
    bridge.faults.renderDelayMs = 500
    const controller = new AbortController()
    let abortedAt = 0
    bridge.hooks.beforeScroll = (n) => {
      if (n === 1) setTimeout(() => { abortedAt = Date.now(); controller.abort() }, 120)
    }
    const result = await run(record('explain', { cartIndex: 20 }), controller.signal)
    expect(result.ok).toBe(false)
    expect(result.detail).toContain('已中止')
    expect(bridge.scrolls).toEqual([300])
    expect(bridge.clicks).toHaveLength(0)
    expect(abortedAt).toBeGreaterThan(0)
  })

  it('步数上限：到了就停，不点', async () => {
    const { bridge, run } = virtual({ seek: { maxSteps: 2 } })
    const result = await run(record('explain', { cartIndex: 20 }))
    expect(result).toEqual({ ok: false, verified: false, detail: '没找到 20 号商品：滚了 2 步还没找到 20 号，停下了，没有点' })
    expect(bridge.scrolls).toHaveLength(2)
    expect(bridge.clicks).toHaveLength(0)
  })

  it('总时间上限：到了就停，不点', async () => {
    const { bridge, run } = virtual({ seek: { maxTotalMs: 300 } })
    const result = await run(record('explain', { cartIndex: 20 }))
    expect(result.ok).toBe(false)
    expect(result.detail).toContain('花了超过')
    expect(bridge.scrolls.length).toBeLessThan(3)
    expect(bridge.clicks).toHaveLength(0)
  })

  it('打开了页面内滚动的后备：滚轮没反应就改用它，照样找到、点击、回读', async () => {
    const steps: string[] = []
    const { bridge, run } = virtual({ seek: { scriptFallback: true }, onStep: (s) => void (s.step === 'scroll' && steps.push(s.detail)) })
    bridge.faults.scrollNoop = true
    const result = await run(record('explain', { cartIndex: 20 }))
    expect(result).toEqual({ ok: true, verified: true, detail: '已点击 20 号“讲解”，页面显示讲解中' })
    // 滚轮只试了一次；之后每一步都直接用页面内滚动
    expect(bridge.scrolls).toEqual([300])
    expect(bridge.scriptScrolls).toEqual([300, 300, 300])
    expect(steps).toContain('滚轮没有反应（软件窗口可能被挡住或最小化了），改用页面内滚动')
    expect(bridge.hits).toEqual(['explain:20'])
  })

  it('打开了后备，但滚轮和页面内滚动都没反应：如实报告，不点，不说“没有这个号”', async () => {
    const { bridge, run } = virtual({ seek: { scriptFallback: true } })
    bridge.faults.scrollNoop = true
    bridge.faults.scriptScrollNoop = true
    const result = await run(record('explain', { cartIndex: 20 }))
    expect(result).toEqual({ ok: false, verified: false, detail: '没找到 20 号商品：商品列表滚不动（滚轮和页面内滚动都没有反应），没有点' })
    expect(bridge.scrolls).toHaveLength(1)
    expect(bridge.scriptScrolls).toHaveLength(1)
    expect(bridge.clicks).toHaveLength(0)
  })

  it('滚轮没反应（软件窗口最小化或被挡住）：如实失败，不点，不说“没有这个号”；默认不用页面内滚动', async () => {
    const { bridge, run } = virtual()
    bridge.faults.scrollNoop = true
    const result = await run(record('explain', { cartIndex: 20 }))
    expect(result).toEqual({ ok: false, verified: false, detail: '没找到 20 号商品：滚轮没有反应，商品列表没有动（软件窗口最小化或被挡住的时候滚不了，把窗口露出来再试），没有点' })
    expect(bridge.scriptScrolls).toEqual([])
    expect(bridge.clicks).toHaveLength(0)
  })

  it('位置变了但新的行画不出来（页面没有在刷新）：滚两步就停，不点', async () => {
    const { bridge, run } = virtual()
    bridge.faults.rowsFrozen = true
    const result = await run(record('explain', { cartIndex: 20 }))
    expect(result).toEqual({ ok: false, verified: false, detail: '没找到 20 号商品：列表的位置变了，但新的行没有画出来（软件窗口可能最小化或被挡住了，页面没有在刷新），没有点' })
    expect(bridge.scrolls).toHaveLength(2)
    expect(bridge.clicks).toHaveLength(0)
  })

  it('已经到底时不会去试页面内滚动（没有这个号就是没有）', async () => {
    const { bridge, run } = virtual({ seek: { scriptFallback: true } }, 24)
    const result = await run(record('explain', { cartIndex: 99 }))
    expect(result.detail).toBe('购物车里没有 99 号商品（列表已经到底，最后是 30 号）')
    expect(bridge.scrolls).toEqual([])
    expect(bridge.scriptScrolls).toEqual([])
  })

  it('用页面内滚动的时候被接管：立刻停，不再滚也不点', async () => {
    const { bridge, run } = virtual({ seek: { scriptFallback: true } })
    bridge.faults.scrollNoop = true
    const controller = new AbortController()
    const original = bridge.scrollCartBy.bind(bridge)
    bridge.scrollCartBy = async (delta, signal) => {
      const moved = await original(delta, signal)
      if (bridge.scriptScrolls.length === 2) controller.abort()
      return moved
    }
    const result = await run(record('explain', { cartIndex: 20 }), controller.signal)
    expect(result.ok).toBe(false)
    expect(result.detail).toContain('已中止')
    expect(bridge.scriptScrolls).toHaveLength(2)
    expect(bridge.clicks).toHaveLength(0)
    const calls = bridge.calls.length
    await vi.advanceTimersByTimeAsync(60_000)
    expect(bridge.calls).toHaveLength(calls)
  })

  it('读不到“到头了没有”：滚不动了就当到头', async () => {
    const { bridge, run } = virtual()
    bridge.faults.noEdgeInfo = true
    const result = await run(record('explain', { cartIndex: 99 }))
    expect(result.detail).toBe('购物车里没有 99 号商品（列表滚不动了，最后是 30 号）')
    expect(bridge.state.window!.top).toBe(24)
    expect(bridge.clicks).toHaveLength(0)
  })

  it('列表被弹窗遮住：不滚也不点', async () => {
    const { bridge, run } = virtual()
    bridge.faults.listCovered = true
    const result = await run(record('explain', { cartIndex: 20 }))
    expect(result).toEqual({ ok: false, verified: false, detail: '没找到 20 号商品：商品列表被遮住了或不在屏幕内，没法滚动，没有点' })
    expect(bridge.scrolls).toEqual([])
  })

  it('桥不支持滚动（只有读的一半）：只看已经画出来的行', async () => {
    const { bridge, run } = virtual()
    ;(bridge as unknown as Record<string, unknown>)['scrollAt'] = undefined
    const result = await run(record('explain', { cartIndex: 20 }))
    expect(result).toEqual({ ok: false, verified: false, detail: '购物车里没有 20 号商品' })
  })

  it('滚动找到之后，和上一次点击仍然至少隔 1 秒', async () => {
    const { bridge, run } = virtual()
    await run(record('explain', { cartIndex: 3 }))
    await run(record('explain', { cartIndex: 20 }))
    expect(bridge.clicks).toHaveLength(2)
    expect(bridge.clicks[1]!.at - bridge.clicks[0]!.at).toBeGreaterThanOrEqual(1000)
  })
})

describe('执行器：福袋和券', () => {
  it('发福袋成功并回读', async () => {
    const { bridge, run } = setup()
    const result = await run(record('grantLuckyBag', { targetName: '开场福袋' }))
    expect(result).toEqual({ ok: true, verified: true, detail: '已点击福袋“开场福袋”的“发放”，页面显示已发放' })
    expect(bridge.clicks).toHaveLength(1)
    expect(bridge.state.grants[0]!.available).toBe(false)
  })

  it('发券成功并回读；名称里的空格不影响匹配', async () => {
    const { bridge, run } = setup()
    const result = await run(record('grantCoupon', { targetName: '满99减10券' }))
    expect(result).toMatchObject({ ok: true, verified: true })
    expect(bridge.state.grants[2]!.available).toBe(false)
  })

  it('点了没反应：不重试，只点一次，如实报失败', async () => {
    const { bridge, run } = setup()
    bridge.faults.noop = true
    const result = await run(record('grantLuckyBag', { targetName: '开场福袋' }))
    expect(result).toMatchObject({ ok: false, verified: false })
    expect(result.detail).toContain('页面没有变成预期状态')
    expect(bridge.clicks).toHaveLength(1)
  })

  it('已经发过（不是可发放状态）：不点', async () => {
    const { bridge, run } = setup()
    const result = await run(record('grantLuckyBag', { targetName: '下播福袋' }))
    expect(result).toMatchObject({ ok: false, verified: false })
    expect(result.detail).toContain('不是可发放状态')
    expect(bridge.clicks).toHaveLength(0)
  })

  it('名称找不到、种类不对、没带名称：不点', async () => {
    const { bridge, run } = setup()
    expect((await run(record('grantLuckyBag', { targetName: '不存在的福袋' }))).detail).toContain('没有名叫')
    expect((await run(record('grantCoupon', { targetName: '开场福袋' }))).detail).toContain('没有名叫')
    expect((await run(record('grantCoupon'))).detail).toContain('没有带名称')
    expect(bridge.clicks).toHaveLength(0)
  })

  it('按钮文字不是“发放”：不点', async () => {
    const { bridge, run } = setup()
    bridge.faults.textOverride = '已发放'
    const result = await run(record('grantLuckyBag', { targetName: '开场福袋' }))
    expect(result.detail).toContain('不一致')
    expect(bridge.clicks).toHaveLength(0)
  })
})

describe('执行器：其他', () => {
  it('不是页面动作的（提词屏提醒）：不碰页面', async () => {
    const { bridge, run } = setup()
    expect((await run(record('prompterNotice'))).ok).toBe(false)
    expect(bridge.calls).toEqual([])
  })

  it('连着来两个动作：排队做，两次点击至少隔 1 秒', async () => {
    const bridge = createFakeBridge()
    const executor = createExecutor({ bridge, minClickIntervalMs: 200 })
    const signal = new AbortController().signal
    const a = executor.execute(record('grantLuckyBag', { targetName: '开场福袋' }), signal)
    const b = executor.execute(record('explain', { cartIndex: 2 }), signal)
    await vi.advanceTimersByTimeAsync(20_000)
    expect(await a).toMatchObject({ ok: true, verified: true })
    expect(await b).toMatchObject({ ok: true, verified: true })
    expect(bridge.clicks).toHaveLength(2)
    // 传了 200 也不会低于 1000
    expect(bridge.clicks[1]!.at - bridge.clicks[0]!.at).toBeGreaterThanOrEqual(1000)
  })

  it('桥的任何一步抛错：返回失败，不会留下没人接的 Promise 错误', async () => {
    const unhandled: unknown[] = []
    const onUnhandled = (reason: unknown): void => void unhandled.push(reason)
    process.on('unhandledRejection', onUnhandled)
    try {
      for (const failing of ['getSnapshot', 'locate', 'clickAt'] as const) {
        for (const failAt of [1, 2, 3]) {
          for (const r of [record('explain', { cartIndex: 3 }), record('grantLuckyBag', { targetName: '开场福袋' })]) {
            const { bridge, run } = setup({ onStep: failAt === 3 ? () => { throw new Error('记录步骤时出错') } : undefined })
            const original = (bridge[failing] as (...args: unknown[]) => Promise<unknown>).bind(bridge)
            let n = 0
            ;(bridge as unknown as Record<string, unknown>)[failing] = (...args: unknown[]) => (++n === failAt ? Promise.reject(new Error('页面没有回答')) : original(...args))
            expect(typeof (await run(r)).ok).toBe('boolean')
          }
        }
      }
      vi.useRealTimers()
      await new Promise((resolve) => setTimeout(resolve, 20))
      expect(unhandled).toEqual([])
    } finally {
      process.off('unhandledRejection', onUnhandled)
    }
  })

  it('每一步都有记录', async () => {
    const steps: string[] = []
    const { run } = setup({ onStep: (s) => steps.push(s.step) })
    await run(record('explain', { cartIndex: 3 }))
    expect(steps).toEqual(['snapshot', 'locate', 'click', 'verify', 'done'])
  })
})
