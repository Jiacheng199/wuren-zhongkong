import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ExecResult } from '@shared/engine'
import type { ActionKind, ActionRecord } from '@shared/types'
import { createExecutor, type ExecutorOptions } from './executor'
import { createFakeBridge, type FakeBridge } from './fakeBridge'
import { buttonMoved } from './pageNotReady'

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
  // 默认关掉“按号码估位置直接滚过去”，这样下面的用例测的是一屏一屏滚的逻辑；估位置的单独测
  const executor = createExecutor({ bridge, ...options, seek: { jump: false, ...options.seek } })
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

  it('RD-0026：页面停止刷新，等了几秒还是没有新的一帧：不点、不去滚列表，写明原因；中途又刷新了就照常点', async () => {
    for (const recoverMs of [Infinity, 3000]) {
      const { bridge, run } = setup()
      const from = Date.now()
      const locate = bridge.locate.bind(bridge)
      bridge.locate = async (t) => {
        const found = await locate(t)
        return Date.now() - from < recoverMs ? { ...found, visible: false, hidden: 'blocked', undrawn: true, diag: '页面一直没有刷新，看到的位置可能是旧的' } as never : found
      }
      const result = await run(record('explain', { cartIndex: 3 }))
      if (recoverMs === Infinity) {
        expect(result).toMatchObject({ ok: false, pageBusy: true, detail: expect.stringContaining('页面一直没有刷新') })
      } else expect(result).toMatchObject({ ok: true, verified: true })
      expect(bridge.clicks).toHaveLength(recoverMs === Infinity ? 0 : 1)
      expect(bridge.scrolls).toEqual([])
    }
  })

  describe('RD-0086：点之前核对发现按钮挪了位置', () => {
    const moved = buttonMoved({ x: 1, y: 2, width: 3, height: 4 }, { rect: { x: 5, y: 6, width: 3, height: 4 } })!

    it('重新找的时候页面已经在讲这个商品了：不点（再点会变成取消讲解）', async () => {
      const { bridge, run } = setup()
      bridge.clickAt = async () => {
        bridge.state.cart[2]!.explaining = true
        throw moved
      }
      const result = await run(record('explain', { cartIndex: 3 }))
      expect(result).toMatchObject({ ok: true, detail: '3 号已经在讲解中，没有重复点击' })
      expect(bridge.clicks).toHaveLength(0)
    })

    it('已经点过一次的不走重新找：如实报没能确认，不再点', async () => {
      const { bridge, run } = setup({ explainRetries: 1 })
      bridge.faults.noop = true
      const click = bridge.clickAt
      let tries = 0
      bridge.clickAt = async (rect, signal) => {
        if (++tries > 1) throw moved
        await click(rect, signal)
      }
      const result = await run(record('explain', { cartIndex: 3 }))
      expect(result).toMatchObject({ ok: false, verified: false, detail: expect.stringContaining('已经点了3 号商品的“讲解”按钮，但没能确认结果') })
      expect(result).not.toHaveProperty('pageBusy')
      expect(tries).toBe(2)
      expect(bridge.clicks).toHaveLength(1)
    })

    it('已经花了 10 秒以上：不再重新找，这次不点', async () => {
      const { bridge, run } = setup()
      let tries = 0
      bridge.clickAt = async () => {
        tries++
        await new Promise((r) => setTimeout(r, 6000))
        throw moved
      }
      expect(await run(record('explain', { cartIndex: 3 }))).toMatchObject({ ok: false, pageBusy: true, detail: expect.stringContaining('位置有变化') })
      expect(tries).toBe(2)
    })

    it('续弹每一轮都这样：前 6 次跳过，之后算失败；真的点出去一次就重新数', async () => {
      const { bridge, run } = setup()
      bridge.state.cart[2]!.explaining = true
      const click = bridge.clickAt
      bridge.clickAt = async () => { throw moved }
      const pop = (): ActionRecord => record('explainPop', { cartIndex: 3, reason: { type: 'keepExplain', cartIndex: 3, round: 1 } })
      for (let n = 0; n < 6; n++) expect(await run(pop())).toMatchObject({ ok: false, skipped: true })
      expect(await run(pop())).not.toHaveProperty('skipped')
      bridge.clickAt = click
      expect(await run(pop())).toMatchObject({ ok: true, verified: true })
      bridge.clickAt = async () => { throw moved }
      expect(await run(pop())).toMatchObject({ ok: false, skipped: true })
      expect(bridge.hits).toEqual(['pop:3'])
    })

    it('运营自己要求的“再弹一次讲解卡”不跳过：引擎要告警，也不占续弹的次数', async () => {
      const { bridge, run } = setup()
      bridge.state.cart[2]!.explaining = true
      bridge.clickAt = async () => { throw moved }
      for (let n = 0; n < 7; n++) {
        const result = await run(record('explainPop', { cartIndex: 3 }))
        expect(result).toMatchObject({ ok: false, detail: expect.stringContaining('位置有变化') })
        expect(result).not.toHaveProperty('skipped')
      }
      expect(await run(record('explainPop', { cartIndex: 3, reason: { type: 'keepExplain', cartIndex: 3, round: 1 } }))).toMatchObject({ skipped: true })
    })
  })

  it('页面反应慢（1.5 秒）：等到了就算成功，不多点', async () => {
    const { bridge, run } = setup()
    bridge.faults.delayMs = 1500
    const result = await run(record('explain', { cartIndex: 3 }))
    expect(result).toMatchObject({ ok: true, verified: true })
    expect(bridge.clicks).toHaveLength(1)
  })

  it('RD-0084：点完新旧两行短暂都亮，等到只剩新的一行才算成功，不多点', async () => {
    let verifiedAt = 0
    const { bridge, run } = setup({ onStep: (s) => void (s.step === 'verify' && (verifiedAt = Date.now())) })
    bridge.state.cart[4]!.explaining = true
    bridge.faults.overlapMs = 800
    expect(await run(record('explain', { cartIndex: 1 }))).toEqual({ ok: true, verified: true, detail: '已点击 1 号“讲解”，页面显示讲解中' })
    expect(bridge.clicks).toHaveLength(1)
    expect(verifiedAt - bridge.clicks[0]!.at).toBeGreaterThanOrEqual(800)
  })

  it.each([0, 1])('RD-0084：点完一直两行都亮，超时报失败并写明是哪两号，只点一次（重试 %i 次）', async (explainRetries) => {
    const { bridge, run } = setup({ explainRetries })
    bridge.state.cart[4]!.explaining = true
    bridge.faults.overlapMs = Infinity
    const result = await run(record('explain', { cartIndex: 1 }))
    expect(result).toEqual({ ok: false, verified: false, detail: '点了 1 号的“讲解”，但等了 3 秒页面还是同时显示 1、5 号在讲解' })
    expect(bridge.clicks).toHaveLength(1)
  })

  it('RD-0084：点了没反应、还是原来的商品在讲：写明是几号', async () => {
    const { bridge, run } = setup()
    bridge.state.cart[4]!.explaining = true
    bridge.faults.noop = true
    expect(await run(record('explain', { cartIndex: 1 }))).toEqual({ ok: false, verified: false, detail: '点了 1 号的“讲解”，但等了 3 秒页面显示在讲解的是 5 号' })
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

/** 没法滚动 / 超限的失败说明：原因后面带着诊断数字（滚了几步、画出几行……） */
function expectBlocked(result: ExecResult, reason: string, cartIndex = 20): void {
  expect(result).toMatchObject({ ok: false, verified: false })
  const head = `没找到 ${cartIndex} 号商品：${reason}（已滚 `
  expect(result.detail!.startsWith(head), result.detail).toBe(true)
  expect(result.detail).toMatch(/（已滚 \d+ 步；画出 \d+ 行（\d+～\d+ 号）.*），没有点$/)
}

describe('执行器：虚拟列表（只画出屏幕附近的行）', () => {
  /** 30 个商品，一次只画出 6 行；一行 60 像素，所以一步滚 300 像素（5 行，和上一屏重叠 1 行） */
  function virtual(options: Partial<ExecutorOptions> = {}, top = 0): ReturnType<typeof setup> {
    const s = setup(options)
    s.bridge.state.cart = Array.from({ length: 30 }, (_, i) => ({ cartIndex: i + 1, productId: `p${i + 1}`, title: `商品 ${i + 1}`, price: 99, stock: 10, explaining: false }))
    s.bridge.state.window = { top, size: 6 }
    return s
  }

  it('目标离得远：按号码估出位置，一步滚到，再定位、点击、回读', async () => {
    const steps: string[] = []
    const { bridge, run } = virtual({ seek: { jump: true }, onStep: (s) => void (s.step === 'scroll' && steps.push(s.detail)) })
    const result = await run(record('explain', { cartIndex: 20, productId: 'p20' }))
    expect(result).toEqual({ ok: true, verified: true, detail: '已点击 20 号“讲解”，页面显示讲解中' })
    expect(bridge.scrolls).toHaveLength(1)
    expect(steps[0]).toContain('按号码估的位置')
    expect(bridge.hits).toEqual(['explain:20'])
  })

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
    expectBlocked(result, '滚了 2 步还没找到 20 号，停下了')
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
    expect(bridge.scrolls).toEqual([300, 300]) // 滚轮没反应先补发一次，再改用页面内滚动
    expect(bridge.scriptScrolls).toEqual([300, 300, 300])
    expect(steps).toContain('滚轮没有反应（软件窗口可能被挡住或最小化了），改用页面内滚动')
    expect(bridge.hits).toEqual(['explain:20'])
  })

  it('打开了后备，但滚轮和页面内滚动都没反应：如实报告，不点，不说“没有这个号”', async () => {
    const { bridge, run } = virtual({ seek: { scriptFallback: true } })
    bridge.faults.scrollNoop = true
    bridge.faults.scriptScrollNoop = true
    const result = await run(record('explain', { cartIndex: 20 }))
    expectBlocked(result, '商品列表滚不动（滚轮和页面内滚动都没有反应）')
    expect(bridge.scrolls).toHaveLength(2) // 补发过一次
    expect(bridge.scriptScrolls).toHaveLength(1)
    expect(bridge.clicks).toHaveLength(0)
  })

  it('滚轮没反应（软件窗口最小化或被挡住）：如实失败，不点，不说“没有这个号”；默认不用页面内滚动', async () => {
    const { bridge, run } = virtual()
    bridge.faults.scrollNoop = true
    const result = await run(record('explain', { cartIndex: 20 }))
    expectBlocked(result, '滚轮没有反应，商品列表没有动（软件窗口最小化或被挡住的时候滚不了，把窗口露出来再试）')
    expect(bridge.scriptScrolls).toEqual([])
    expect(bridge.clicks).toHaveLength(0)
  })

  it('位置变了但新的行画不出来（页面没有在刷新）：滚两步就停，不点', async () => {
    const { bridge, run } = virtual()
    bridge.faults.rowsFrozen = true
    const result = await run(record('explain', { cartIndex: 20 }))
    expectBlocked(result, '列表的位置变了，但新的行没有画出来（软件窗口可能最小化或被挡住了，页面没有在刷新）')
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

  it('列表被弹窗遮住：不滚也不点，等一会儿还挡着就报被遮住', async () => {
    const { bridge, run } = virtual({ blockedWaitMs: 300 })
    bridge.faults.listCovered = true
    const result = await run(record('explain', { cartIndex: 20 }))
    expect(result).toMatchObject({ ok: false, verified: false, pageBusy: true })
    expect(result.detail!.startsWith('没找到 20 号商品：商品列表被遮住了，没法滚动（已滚 0 步')).toBe(true)
    expect(result.detail).toContain('要是页面上有弹窗，请先关掉')
    expect(bridge.scrolls).toEqual([])
    expect(bridge.clicks).toHaveLength(0)
  })

  it('RD-0085：前台可见页面上行都不在可视区、没有东西挡着：和以前一样不滚也不点、直接失败，默认不用页面内滚动', async () => {
    const { bridge, run } = virtual()
    bridge.faults.listOffscreen = true
    const result = await run(record('explain', { cartIndex: 20 }))
    expectBlocked(result, '商品列表不在屏幕内，没法滚动')
    expect(result).not.toHaveProperty('pageBusy')
    expect(result.detail).not.toContain('遮住')
    expect(bridge.scrolls).toEqual([])
    expect(bridge.scriptScrolls).toEqual([])
    expect(bridge.clicks).toHaveLength(0)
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

describe('执行器：续弹（持续讲解，点“弹出讲解卡”）', () => {
  const pop = (cartIndex: number, extra: Partial<ActionRecord> = {}): ActionRecord => record('explainPop', { cartIndex, reason: { type: 'keepExplain', cartIndex, round: 1 }, ...extra })

  it('那一行正在讲解：点“弹出讲解卡”，读两次都还在讲解中才算成功', async () => {
    const { bridge, run } = setup()
    bridge.state.cart[2]!.explaining = true
    const result = await run(pop(3, { productId: 'p3' }))
    expect(result).toEqual({ ok: true, verified: true, detail: '已点击 3 号“弹出讲解卡”，页面仍显示讲解中' })
    expect(bridge.hits).toEqual(['pop:3'])
    // 点的是“弹出讲解卡”的位置（x 900～990），不是“取消讲解”（800～880）
    expect(bridge.clicks).toEqual([{ x: 945, y: 235, at: expect.any(Number) }])
    expect(bridge.state.cart[2]!.explaining).toBe(true)
    // 点完读了两次
    expect(bridge.calls.slice(bridge.calls.indexOf('click') + 1).filter((c) => c === 'snapshot')).toHaveLength(2)
  })

  it('那一行不在讲解中：不点，返回失败并说明原因', async () => {
    const { bridge, run } = setup()
    const result = await run(pop(3))
    expect(result).toEqual({ ok: false, verified: false, detail: '3 号现在不在讲解中，没有点“弹出讲解卡”' })
    expect(bridge.clicks).toHaveLength(0)
    expect(bridge.calls).not.toContain('locate')
  })

  it('讲解的是别的商品：不点', async () => {
    const { bridge, run } = setup()
    bridge.state.cart[4]!.explaining = true
    const result = await run(pop(3))
    expect(result.ok).toBe(false)
    expect(result.detail).toContain('不在讲解中')
    expect(bridge.clicks).toHaveLength(0)
  })

  it('没有这个号、商品编号对不上：不点', async () => {
    const { bridge, run } = setup()
    bridge.state.cart[2]!.explaining = true
    expect((await run(pop(9))).detail).toContain('没有 9 号商品')
    expect((await run(pop(3, { productId: 'other' }))).detail).toContain('另一个商品')
    expect(bridge.clicks).toHaveLength(0)
  })

  it('续弹时连续两轮读不到列表：跳过，恢复后仍核对原商品再点', async () => {
    const { bridge, run } = setup()
    const snapshot = await bridge.getSnapshot()
    const read = vi.spyOn(bridge, 'getSnapshot')
      .mockResolvedValueOnce({ ...snapshot, cart: [], missing: ['cart'] })
      .mockResolvedValueOnce({ ...snapshot, missing: ['cart.index'] })
    for (const round of [38, 39]) {
      const result = await run(pop(9, { reason: { type: 'keepExplain', cartIndex: 9, round } }))
      expect(result).toMatchObject({ ok: false, skipped: true, detail: expect.stringContaining('读不到商品列表') })
    }
    expect(bridge.calls).not.toContain('locate')
    read.mockRestore()
    bridge.state.cart = [{ ...snapshot.cart[0]!, cartIndex: 9, productId: 'new', explaining: true }]
    expect((await run(pop(9, { productId: 'p9' }))).detail).toContain('另一个商品')
    expect(bridge.clicks).toHaveLength(0)
    bridge.state.cart[0]!.productId = 'p9'
    expect((await run(pop(9, { productId: 'p9' }))).verified).toBe(true)
    expect(bridge.hits).toEqual(['pop:9'])
  })

  it('按钮上的字不是“弹出讲解卡”（比如定位到了“取消讲解”“下架”）：不点', async () => {
    for (const text of ['取消讲解', '下架', '弹出讲解卡片']) {
      const { bridge, run } = setup()
      bridge.state.cart[2]!.explaining = true
      bridge.faults.textOverride = text
      const result = await run(pop(3))
      expect(result.ok).toBe(false)
      expect(result.detail).toContain(`文字是“${text}”`)
      expect(bridge.clicks).toHaveLength(0)
      expect(bridge.state.cart[2]!.explaining).toBe(true)
    }
  })

  it('按钮被遮住：不点', async () => {
    const { bridge, run } = setup()
    bridge.state.cart[2]!.explaining = true
    bridge.faults.covered = true
    const result = await run(pop(3))
    expect(result.ok).toBe(false)
    expect(result.detail).toContain('被遮住')
    expect(bridge.clicks).toHaveLength(0)
  })

  it('点完讲解被关掉了：回读对不上，返回失败；不再点第二次', async () => {
    const { bridge, run } = setup({ explainRetries: 2 })
    bridge.state.cart[2]!.explaining = true
    bridge.faults.popCancels = true
    const result = await run(pop(3))
    expect(result).toEqual({ ok: false, verified: false, detail: '点了 3 号的“弹出讲解卡”，但回读时 3 号不在讲解中了' })
    expect(bridge.clicks).toHaveLength(1)
  })

  it('第一次读还在讲解、第二次读已经不在了：不算成功', async () => {
    const { bridge, run } = setup()
    bridge.state.cart[2]!.explaining = true
    let afterClick = 0
    bridge.hooks.afterHit = () => void (afterClick = 1)
    bridge.hooks.beforeSnapshot = () => {
      // 点完后的第 2 次读之前，讲解被关掉
      if (afterClick > 0 && ++afterClick === 3) bridge.state.cart[2]!.explaining = false
    }
    const result = await run(pop(3))
    expect(result.ok).toBe(false)
    expect(result.detail).toContain('不在讲解中了')
  })

  it('一键接管：不点；点完再接管：不再有任何操作', async () => {
    const { bridge, run } = setup()
    bridge.state.cart[2]!.explaining = true
    const before = new AbortController()
    before.abort()
    expect((await run(pop(3), before.signal)).detail).toBe('已中止（一键接管），没有点击')
    expect(bridge.clicks).toHaveLength(0)
    const during = new AbortController()
    bridge.hooks.afterHit = () => during.abort()
    const result = await run(pop(3), during.signal)
    expect(result.ok).toBe(false)
    expect(bridge.clicks).toHaveLength(1)
    const calls = bridge.calls.length
    await vi.advanceTimersByTimeAsync(60_000)
    expect(bridge.calls).toHaveLength(calls)
  })

  it('和上一次点击至少隔 1 秒', async () => {
    const { bridge, run } = setup()
    await run(record('explain', { cartIndex: 3 }))
    await run(pop(3))
    expect(bridge.hits).toEqual(['explain:3', 'pop:3'])
    expect(bridge.clicks[1]!.at - bridge.clicks[0]!.at).toBeGreaterThanOrEqual(1000)
  })

  describe('讲解中的那一行不在屏幕上（虚拟列表）', () => {
    /** 30 个商品，一次画 6 行；20 号在讲解；运营把列表停在了第 top 行 */
    function away(top = 0, options: Partial<ExecutorOptions> = {}): ReturnType<typeof setup> {
      const s = setup(options)
      s.bridge.state.cart = Array.from({ length: 30 }, (_, i) => ({ cartIndex: i + 1, productId: `p${i + 1}`, title: `商品 ${i + 1}`, price: 99, stock: 10, explaining: i + 1 === 20 }))
      s.bridge.state.window = { top, size: 6 }
      return s
    }

    it('滚动途中列表消失：不拿原来的位置点击，下一轮重新找', async () => {
      const { bridge, run } = away()
      const cart = bridge.state.cart
      bridge.hooks.beforeScroll = () => { bridge.state.cart = [] }
      expect(await run(pop(20))).toMatchObject({ ok: false, skipped: true, detail: expect.stringContaining('读不到商品列表') })
      expect(bridge.clicks).toHaveLength(0)
      delete bridge.hooks.beforeScroll
      bridge.state.cart = cart
      expect((await run(pop(20))).verified).toBe(true)
      expect(bridge.hits).toEqual(['pop:20'])
    })

    it('RD-0085：行都不在可视区、没有东西挡着：前 6 次跳过，之后才算失败；找到过一次就重新数', async () => {
      const { bridge, run } = away()
      bridge.faults.listOffscreen = true
      for (let n = 0; n < 6; n++) {
        const skipped = await run(pop(20))
        expect(skipped).toMatchObject({ ok: false, verified: false, skipped: true })
        expect(skipped.detail).toContain('没找到 20 号商品：商品列表不在屏幕内，没法滚动')
      }
      const failed = await run(pop(20))
      expect(failed.ok).toBe(false)
      expect(failed).not.toHaveProperty('skipped')
      expect(bridge.clicks).toHaveLength(0)
      bridge.faults.listOffscreen = false
      expect((await run(pop(20))).verified).toBe(true)
      bridge.faults.listOffscreen = true
      expect(await run(pop(20))).toMatchObject({ ok: false, skipped: true })
    })

    it('滚过去、点“弹出讲解卡”、回读，再滚回原来的位置', async () => {
      const steps: string[] = []
      const { bridge, run } = away(2, { onStep: (s) => void (s.step === 'scroll' && steps.push(s.detail)) })
      const result = await run(pop(20))
      expect(result).toEqual({ ok: true, verified: true, detail: '已点击 20 号“弹出讲解卡”，页面仍显示讲解中' })
      expect(bridge.hits).toEqual(['pop:20'])
      // 回到了原来的位置
      expect(bridge.state.window!.top).toBe(2)
      expect(steps.at(-1)).toBe('列表已经滚回原来的位置')
      // 滚回去是在点击和回读之后
      expect(bridge.calls.lastIndexOf('scroll')).toBeGreaterThan(bridge.calls.indexOf('click'))
      expect(bridge.state.cart[19]!.explaining).toBe(true)
    })

    it('滚过去发现不在讲解了：不点，也滚回原来的位置', async () => {
      const { bridge, run } = away(2)
      bridge.state.cart[19]!.explaining = false
      const result = await run(pop(20))
      expect(result).toEqual({ ok: false, verified: false, detail: '20 号现在不在讲解中，没有点“弹出讲解卡”' })
      expect(bridge.clicks).toHaveLength(0)
      expect(bridge.state.window!.top).toBe(2)
    })

    it('那一行就在屏幕上：不滚，也不用等运营停手', async () => {
      const { bridge, run } = away(16)
      bridge.state.operatorInputAt = Date.now()
      const result = await run(pop(20))
      expect(result.ok).toBe(true)
      expect(bridge.scrolls).toEqual([])
      expect(bridge.state.window!.top).toBe(16)
    })

    it('运营 2 秒前刚动过页面：等到满 5 秒再滚', async () => {
      const { bridge, run } = away(2)
      bridge.state.operatorInputAt = Date.now() - 2000
      const startedAt = Date.now()
      let firstScrollAt = 0
      bridge.hooks.beforeScroll = (n) => void (n === 1 && (firstScrollAt = Date.now()))
      const result = await run(pop(20))
      expect(result.ok).toBe(true)
      expect(firstScrollAt - startedAt).toBeGreaterThanOrEqual(3000)
      expect(firstScrollAt - startedAt).toBeLessThan(3600)
      expect(bridge.state.window!.top).toBe(2)
    })

    it('运营一直在动页面：等 3 秒还不停手，这次不滚也不点，标成“让着运营没做”', async () => {
      const { bridge, run } = away(2)
      bridge.state.operatorInputAt = Date.now()
      const timer = setInterval(() => void (bridge.state.operatorInputAt = Date.now()), 400)
      const result = await run(pop(20))
      clearInterval(timer)
      expect(result).toMatchObject({ ok: false, verified: false, detail: '运营刚动过页面，这次没有滚动列表去点 20 号的“弹出讲解卡”', skipped: true })
      expect(bridge.scrolls).toEqual([])
      expect(bridge.clicks).toHaveLength(0)
      expect(bridge.state.window!.top).toBe(2)
    })

    it('RD-0081：overrideManualWhileRunning=true 时，即使运营刚动过页面也不阻塞持续讲解续弹滚动', async () => {
      const { bridge, run } = away(2, { overrideManualWhileRunning: () => true })
      bridge.state.operatorInputAt = Date.now()
      const timer = setInterval(() => void (bridge.state.operatorInputAt = Date.now()), 400)
      const result = await run(pop(20))
      clearInterval(timer)
      expect(result).toMatchObject({ ok: true, verified: true })
      expect(bridge.hits).toEqual(['pop:20'])
    })

    it('滚过去之后运营自己动了页面：不滚回去（位置听运营的）', async () => {
      const { bridge, run } = away(2)
      bridge.hooks.afterHit = () => void (bridge.state.operatorInputAt = Date.now())
      const result = await run(pop(20))
      expect(result.ok).toBe(true)
      expect(bridge.state.window!.top).not.toBe(2)
    })

    it('点完被接管：不滚回去，不再有任何操作', async () => {
      const { bridge, run } = away(2)
      const controller = new AbortController()
      bridge.hooks.afterHit = () => controller.abort()
      const result = await run(pop(20), controller.signal)
      expect(result.ok).toBe(false)
      expect(bridge.clicks).toHaveLength(1)
      const scrolls = bridge.scrolls.length
      const calls = bridge.calls.length
      await vi.advanceTimersByTimeAsync(60_000)
      expect(bridge.scrolls).toHaveLength(scrolls)
      expect(bridge.calls).toHaveLength(calls)
      expect(bridge.state.window!.top).not.toBe(2)
    })

    it('普通的讲解（运营确认过的）滚过去之后不滚回来，也不等运营停手', async () => {
      const { bridge, run } = away(2)
      bridge.state.cart[19]!.explaining = false
      bridge.state.operatorInputAt = Date.now()
      const result = await run(record('explain', { cartIndex: 20 }))
      expect(result.ok).toBe(true)
      // 2 → 7 → 12 → 17，停在那里
      expect(bridge.state.window!.top).toBe(17)
    })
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

  it('RD-0066：按钮或列表被百应“长时间未操作”保护弹窗遮挡时，输出清晰人话提示并将 blockerKind=idleProtection 透传给 onCovered', async () => {
    const covered: Array<{ label: string; blocker?: string; blockerKind?: string; cartIndex?: number }> = []
    const { bridge, run } = setup({ blockedWaitMs: 300, onCovered: (info) => covered.push(info) })
    const origLocate = bridge.locate.bind(bridge)
    bridge.locate = async (t) => ({
      ...(await origLocate(t)),
      visible: false,
      hidden: 'covered',
      blocker: 'div[role=dialog].auxo-modal-wrap 1000×700，32 个字',
      blockerKind: 'idleProtection'
    }) as never

    const res = await run(record('explain', { cartIndex: 3 }))
    expect(res).toMatchObject({ ok: false, verified: false, pageBusy: true })
    expect(res.detail).toMatch(/^百应弹出“检测到您长时间未操作”保护弹窗，挡住了3 号商品的“讲解”按钮，等了 [\d.]+ 秒还在，没有点。请先在百应原页点弹窗里的“恢复”，再点控制台“恢复”$/)
    expect(bridge.clicks).toEqual([])
    expect(covered).toEqual([
      {
        recordId: expect.any(String),
        label: '3 号商品的“讲解”按钮',
        cartIndex: 3,
        blocker: 'div[role=dialog].auxo-modal-wrap 1000×700，32 个字',
        blockerKind: 'idleProtection'
      }
    ])
  })
})
