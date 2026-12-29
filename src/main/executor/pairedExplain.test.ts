import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ActionRecord } from '@shared/types'
import type { LocateResultEx, PageSnapshotEx } from '../../preload/page/protocol'
import { createExecutor } from './executor'
import { createFakeBridge } from './fakeBridge'
import { ButtonMovedError, PageNotReadyError } from './pageNotReady'
import { checkPair, liveKey, pairedBridge } from './pairedExplain'

const row = { cartIndex: 8, productId: 'test8', title: '方巾', explaining: true }
const pop: ActionRecord = {
  id: 'a', kind: 'explainPop', cartIndex: 8, productId: row.productId, feature: 'F2', level: 'auto',
  reason: { type: 'keepExplain', cartIndex: 8, round: 1 }, summary: '', createdAt: 1, statusAt: 1, status: 'executing'
}
const live: PageSnapshotEx = {
  at: 1, url: 'file:///mock', page: 'liveConsole', loggedIn: true, live: true, grants: [], missing: [],
  liveIdentity: { account: 'a', shop: 's', room: 'r' }, cart: [row], currentExplainCartIndex: 8
}
const key = liveKey(live)!
const rect = { x: 24, y: 30, width: 50, height: 20 }
const target = { type: 'cartButton', button: 'explainPop', cartIndex: 8 } as const

describe('双页讲解', () => {
  it.each(['shop', 'account', 'room'])('%s 不一致时不跨页执行', field => {
    const other = { ...live, liveIdentity: { ...live.liveIdentity!, [field]: 'new' } }
    expect(() => checkPair(live, other, key, pop)).toThrow()
    expect(() => checkPair(other, other, key, pop)).toThrow()
  })
  it.each<Partial<PageSnapshotEx>>([
    { loggedIn: false }, { page: 'login' }, { live: false }, { liveIdentity: undefined },
    { cart: [row, row] }, { cart: [{ ...row, title: '项链' }] }, { cart: [{ ...row, productId: undefined }] },
    { cart: [{ ...row, productId: 'new' }] }, { currentExplainCartIndex: 3 },
    { currentExplainCartIndex: undefined, cart: [{ ...row, explaining: false }] }
  ])('任一页的身份或讲解状态失效就拦截 %#', patch => {
    expect(() => checkPair(live, { ...live, ...patch }, key, pop)).toThrow()
    expect(() => checkPair({ ...live, ...patch }, live, key, pop)).toThrow()
  })
  it('两页的行标识相同也不能代替商品 ID', () => {
    const missing = { ...live, cart: [{ ...row, productId: undefined, pageRowId: 'same' }] }
    expect(() => checkPair(missing, missing, key, { ...pop, productId: undefined })).toThrow('8 号缺少稳定商品编号')
  })
  it('前台把商品滚出虚拟列表时，必须能从本场目录核实，后台仍须实际读到目标', () => {
    const away = { ...live, cart: [], cartPartial: true, currentExplainCartIndex: undefined }
    const cached = { ...row, seenAt: 1 }
    expect(() => checkPair(away, live, key, pop, cached)).not.toThrow()
    expect(() => checkPair(away, live, key, pop)).toThrow()
    expect(() => checkPair(live, away, key, pop, cached)).toThrow()
    expect(() => checkPair(away, live, key, pop, { ...cached, productId: 'new' })).toThrow()
  })
  it('开始续弹时 8 号已滚出，随后多次滚回同一商品，最后一次重检仍只点一次', async () => {
    const away = { ...live, cartPartial: true, cart: [], currentExplainCartIndex: undefined }
    const cached = { ...row, seenAt: 1 }
    const clicked = vi.fn()
    let page: PageSnapshotEx = away
    const back: Parameters<typeof pairedBridge>[1] = {
      ...createFakeBridge(), getSnapshot: async () => live,
      locate: async () => ({ found: true, visible: true, text: '弹出讲解卡', rect }),
      async clickAt(_r, _s, guard) { page = live; await guard!(); clicked() }
    }
    const pair = pairedBridge({ getSnapshot: async () => page }, back, key, pop, cached, () => {}, away)
    for (page of [away, live, away, live, away]) await pair.getSnapshot()
    await pair.locate(target)
    await pair.clickAt(rect)
    await expect(pair.clickAt(rect)).rejects.toThrow()
    expect(clicked).toHaveBeenCalledTimes(1)
  })
  it.each<Pick<LocateResultEx, 'visible' | 'hidden'>>([
    { visible: true }, { visible: false, hidden: 'offscreen' }, { visible: false, hidden: 'blocked' }
  ])('RD-0086：独立后台页点之前按钮只是挪了位置（挪出屏幕、挪出列表边也算）：不点，报“位置有变化”，可以重新找 %o', async (seen) => {
    const clicked = vi.fn()
    let at = rect
    let now = seen
    const back: Parameters<typeof pairedBridge>[1] = {
      ...createFakeBridge(), getSnapshot: async () => live,
      locate: async () => ({ found: true, text: '弹出讲解卡', rect: at, ...now }),
      async clickAt(_r, _s, guard) { await guard!(); clicked() }
    }
    const pair = pairedBridge({ getSnapshot: async () => live }, back, key, pop, { ...row, seenAt: 1 }, () => {}, live)
    await pair.locate(target)
    at = { ...rect, y: rect.y + 37 }
    await expect(pair.clickAt(rect)).rejects.toThrow(ButtonMovedError)
    expect(clicked).not.toHaveBeenCalled()
    now = { visible: true }
    await pair.locate(target)
    await pair.clickAt(at)
    expect(clicked).toHaveBeenCalledTimes(1)
  })
  it('RD-0026：独立后台页点之前停止刷新了：不点，只算这一次没成', async () => {
    const clicked = vi.fn()
    let drawing = true
    const back: Parameters<typeof pairedBridge>[1] = {
      ...createFakeBridge(), getSnapshot: async () => live,
      locate: async () => ({ found: true, text: '弹出讲解卡', rect, ...(drawing ? { visible: true } : { visible: false, hidden: 'blocked', undrawn: true }) }),
      async clickAt(_r, _s, guard) { await guard!(); clicked() }
    }
    const pair = pairedBridge({ getSnapshot: async () => live }, back, key, pop, { ...row, seenAt: 1 }, () => {}, live)
    await pair.locate(target)
    drawing = false
    await expect(pair.clickAt(rect)).rejects.toThrow(PageNotReadyError)
    expect(clicked).not.toHaveBeenCalled()
  })
  it.each([
    ['商品没换过，照常成功', '方巾', true],
    ['后台那一行换成了别的商品，仍然失败', '项链', false]
  ] as const)('手里没有存着这一行：点之前两页核对过，点完前台正好滚走，%s', async (_name, title, ok) => {
    const off = { ...row, explaining: false }
    const before: PageSnapshotEx = { ...live, cartPartial: true, cart: [off], currentExplainCartIndex: undefined }
    const away: PageSnapshotEx = { ...before, cart: [] }
    let clicks = 0
    const back: Parameters<typeof pairedBridge>[1] = {
      ...createFakeBridge(),
      getSnapshot: async () => clicks ? { ...live, cart: [{ ...row, title }] } : before,
      locate: async () => ({ found: true, visible: true, text: '讲解', rect }),
      async clickAt(_r, _s, guard) { await guard!(); clicks++ }
    }
    const record: ActionRecord = { ...pop, kind: 'explain' }
    const pair = pairedBridge({ getSnapshot: async () => clicks ? away : before }, back, key, record, undefined, () => {}, before)
    const result = await createExecutor({ bridge: pair, verifyPollMs: 5, verifyTimeoutMs: 40 }).execute(record, new AbortController().signal)
      .catch((e: Error) => ({ ok: false, detail: e.message }))
    expect(result.ok, result.detail).toBe(ok)
    expect(clicks).toBe(1)
  })
  it.each(['前台', '后台'])('%s的商品序号暂时断开：不算换场，这一次不操作；读全以后照常', async which => {
    let broken = true
    const page = (name: string) => ({ ...live, ...(broken && name === which ? { cartRestricted: true } : {}) })
    const back = { ...createFakeBridge(), getSnapshot: async () => page('后台') }
    const pair = pairedBridge({ getSnapshot: async () => page('前台') }, back, key, pop, { ...row, seenAt: 1 }, () => {})
    await expect(pair.getSnapshot()).rejects.toBeInstanceOf(PageNotReadyError)
    broken = false
    await expect(pair.getSnapshot()).resolves.toMatchObject({ currentExplainCartIndex: 8 })
  })
  it.each(['换品', '停止后重开', '完整列表', '身份缺失', '同号换货', '离开直播页', '切换场次', '首次讲解'])('重新出现时仍拦截%s', async reason => {
    const initial: PageSnapshotEx = { ...live, cartPartial: true, cart: [], currentExplainCartIndex: undefined }
    if (reason === '停止后重开') initial.cart = [{ ...row, explaining: false }]
    if (reason === '完整列表') initial.cartPartial = false
    if (reason === '切换场次') initial.liveIdentity = { ...live.liveIdentity!, room: 'other' }
    const n = reason === '换品' ? 4 : 8
    const returned = {
      ...live, currentExplainCartIndex: n,
      cart: [{ ...row, cartIndex: n, productId: reason === '同号换货' ? 'new' : row.productId }]
    }
    const front = { getSnapshot: async () => reason === '离开直播页' ? { ...returned, page: 'other' as const } : returned }
    const back = { ...createFakeBridge(), getSnapshot: async () => returned }
    const cached = reason === '身份缺失' ? undefined : { ...row, seenAt: 1 }
    const record: ActionRecord = { ...pop, kind: reason === '首次讲解' ? 'explain' : 'explainPop', productId: undefined }
    const pair = pairedBridge(front, back, key, record, cached, () => {}, initial, undefined, undefined, () => false)
    await expect(pair.getSnapshot()).rejects.toThrow()
    expect(back.hits).toHaveLength(0)
  })
  it.each(['同品', '人工切品', '同号换货', '身份缺失', '已停止', '另一场', '后台已停止', '后台换货'])('关闭覆盖模式时切往 5 号前，前台滚回旧讲解行：%s', async fault => {
    const next = { cartIndex: 5, productId: 'test5', title: '帽子', explaining: false }
    const initial = { ...live, cartPartial: true, currentExplainCartIndex: undefined,
      cart: fault === '已停止' ? [{ ...row, explaining: false }, next] : [next] }
    const current = { ...row, cartIndex: fault === '人工切品' ? 7 : 8, productId: fault === '同号换货' ? 'new' : row.productId }
    const returned = { ...live, currentExplainCartIndex: current.cartIndex, cart: [current, next] }
    const previous = { ...row, seenAt: 1, productId: fault === '身份缺失' ? undefined : row.productId }
    const back = { ...createFakeBridge(), getSnapshot: async () => {
      if (fault === '后台已停止') return { ...returned, currentExplainCartIndex: undefined, cart: [{ ...row, explaining: false }, next] }
      if (fault === '后台换货') return { ...returned, cart: [{ ...row, productId: 'new' }, next] }
      return returned
    } }
    const pair = pairedBridge({ getSnapshot: async () => returned }, back, key,
      { ...pop, kind: 'explain', cartIndex: 5, productId: next.productId }, undefined, () => {},
      fault === '另一场' ? { ...initial, liveIdentity: undefined } : initial, previous, undefined, () => false)
    if (fault === '同品') expect(await pair.getSnapshot()).toEqual(returned)
    else await expect(pair.getSnapshot()).rejects.toThrow()
  })
  it('RD-0081：默认 overrideManual=true 时切品 explain 允许等待期间前台切换讲解商品或短暂不同步，但仍严核目标商品与 liveKey', async () => {
    const next = { cartIndex: 5, productId: 'test5', title: '帽子', explaining: false }
    const explain5: ActionRecord = { ...pop, kind: 'explain', cartIndex: 5, productId: next.productId }
    const initial = { ...live, currentExplainCartIndex: 8, cart: [row, next] }
    const frontSwitched7 = {
      ...live,
      currentExplainCartIndex: 7,
      cart: [{ cartIndex: 7, productId: 'test7', title: '围巾', explaining: true }, next]
    }
    const backStill8 = { ...live, currentExplainCartIndex: 8, cart: [row, next] }
    const clicked = vi.fn()
    const back: Parameters<typeof pairedBridge>[1] = {
      ...createFakeBridge(),
      getSnapshot: async () => backStill8,
      locate: async () => ({ found: true, visible: true, text: '讲解', rect }),
      async clickAt(_r, _s, guard) { await guard!(); clicked() }
    }
    const pair = pairedBridge({ getSnapshot: async () => frontSwitched7 }, back, key, explain5, undefined, () => {}, initial)
    await expect(pair.getSnapshot()).resolves.toEqual(backStill8)
    await pair.locate({ type: 'explainButton', cartIndex: 5 })
    await pair.clickAt(rect)
    expect(clicked).toHaveBeenCalledTimes(1)

    // 目标 5 号商品标题/编号在两页不一致时仍严格拦截
    const mismatchBack = { ...createFakeBridge(), getSnapshot: async () => ({ ...backStill8, cart: [row, { ...next, title: '别的帽子' }] }) }
    const pairBadTarget = pairedBridge({ getSnapshot: async () => frontSwitched7 }, mismatchBack, key, explain5, undefined, () => {}, initial)
    await expect(pairBadTarget.getSnapshot()).rejects.toThrow('5 号在两页的商品编号或标题不一致')

    // 账号/店铺/场次 liveKey 变化仍严格拦截
    const wrongRoom = { ...frontSwitched7, liveIdentity: { account: 'a', shop: 's', room: 'other' } }
    const pairBadRoom = pairedBridge({ getSnapshot: async () => wrongRoom }, back, key, explain5, undefined, () => {}, initial)
    await expect(pairBadRoom.getSnapshot()).rejects.toThrow('后台讲解的登录状态或直播场次已变化')
  })
  it.each(['移动', '遮挡', '禁用', '文字变化', '下播', '换场', '停止', '无异常'])('等待点击后再检查，%s', async fault => {
    let verified = false
    const clicked = vi.fn()
    const front = { getSnapshot: async () => fault === '下播' ? { ...live, live: false } : live }
    const back: Parameters<typeof pairedBridge>[1] = {
      ...createFakeBridge(),
      getSnapshot: async () => fault === '换场' ? { ...live, liveIdentity: undefined } : live,
      locate: async () => ({
        found: true, visible: !verified || fault !== '遮挡', disabled: verified && fault === '禁用',
        text: verified && fault === '文字变化' ? '取消讲解' : '弹出讲解卡',
        rect: verified && fault === '移动' ? { ...rect, x: 120 } : rect
      }),
      async clickAt(_r, _s, guard) { verified = true; await guard!(); clicked() }
    }
    const paired = pairedBridge(front, back, key, pop, undefined, () => { if (verified && fault === '停止') throw Error('已停止') })
    await paired.locate(target)
    if (fault === '无异常') await paired.clickAt(rect)
    await expect(paired.clickAt(rect)).rejects.toThrow()
    expect(clicked).toHaveBeenCalledTimes(fault === '无异常' ? 1 : 0)
  })

  describe('RD-0084 切换商品时页面短暂同时显示新旧两行在讲', () => {
    beforeEach(() => {
      vi.useFakeTimers()
      vi.setSystemTime(1_000_000)
    })
    afterEach(() => vi.useRealTimers())

    type Lit = (ms: number) => number[]
    /** 正在讲 8 号，要切到 5 号。before / after：离开始、离点击多少毫秒时，前台页和后台页上各有哪几行亮着 */
    function switching(o: { before?: { front?: Lit; back?: Lit }; after?: { front?: Lit; back?: Lit } }) {
      const explain5: ActionRecord = { ...pop, kind: 'explain', cartIndex: 5, productId: 'test5', reason: { type: 'manual', by: 'operator' } }
      const from = Date.now()
      const clicks: number[] = []
      const on = (side: 'front' | 'back'): number[] =>
        clicks.length === 0 ? (o.before?.[side]?.(Date.now() - from) ?? [8]) : (o.after?.[side]?.(Date.now() - clicks[0]!) ?? [5])
      const page = (side: 'front' | 'back'): PageSnapshotEx => {
        const lit = on(side)
        const cart = [5, 7, 8].map((n) => ({ cartIndex: n, productId: `test${n}`, title: `商品 ${n}`, explaining: lit.includes(n) }))
        const first = cart.find((r) => r.explaining)
        return { ...live, cart, currentExplainCartIndex: first?.cartIndex }
      }
      const back: Parameters<typeof pairedBridge>[1] = {
        ...createFakeBridge(),
        getSnapshot: async () => page('back'),
        cartView: async () => ({ rows: [5, 7, 8].map((n) => ({ cartIndex: n, rect: { x: 0, y: n * 60, width: 600, height: 56 }, visible: 'full' as const })), visibleHeight: 360, rowHeight: 60 }),
        locate: async () => ({ found: true, visible: true, text: on('back').includes(5) ? '取消讲解' : '讲解', rect }),
        async clickAt(_r, s, guard) {
          await guard!()
          if (s?.aborted) throw Error('已中止')
          clicks.push(Date.now())
        }
      }
      const bridge = pairedBridge({ getSnapshot: async () => page('front') }, back, key, explain5, undefined, () => {}, page('front'))
      const executor = createExecutor({ bridge })
      return {
        clicks,
        start: (signal: AbortSignal) => executor.execute(explain5, signal),
        async run() {
          const p = executor.execute(explain5, new AbortController().signal)
          await vi.advanceTimersByTimeAsync(10_000)
          return p
        }
      }
    }
    const brief: Lit = (ms) => (ms < 700 ? [5, 8] : [5])

    it.each<[string, { front?: Lit; back?: Lit }]>([
      ['两页都是', { front: brief, back: brief }],
      ['只有后台页', { back: brief }],
      ['只有前台页', { front: brief }],
      ['后台页已经两行都亮，前台页还没变', { front: (ms) => (ms < 700 ? [8] : [5]), back: brief }]
    ])('点完先两行都亮、两页都只剩 5 号才算成功，只点一次：%s', async (_name, after) => {
      const { start, clicks } = switching({ after })
      let done: unknown
      void start(new AbortController().signal).then((r) => (done = r))
      await vi.advanceTimersByTimeAsync(600)
      expect(clicks).toHaveLength(1)
      expect(done).toBeUndefined()
      await vi.advanceTimersByTimeAsync(5000)
      expect(done).toMatchObject({ ok: true, verified: true })
      expect(clicks).toHaveLength(1)
    })

    it.each<[string, { front?: Lit; back?: Lit }, string]>([
      ['后台页一直两行都亮', { back: () => [5, 8] }, '还是同时显示 5、8 号在讲解'],
      ['前台页一直两行都亮', { front: () => [5, 8] }, '还是同时显示 5、8 号在讲解'],
      ['前台页一直没换过去', { front: () => [8] }, '显示在讲解的是 8 号'],
      ['两页都变成 7 号', { front: () => [7], back: () => [7] }, '显示在讲解的是 7 号']
    ])('点完等到超时还没换过去：报失败，只点一次：%s', async (_name, after, detail) => {
      const { run, clicks } = switching({ after })
      expect(await run()).toMatchObject({ ok: false, verified: false, detail: expect.stringContaining(detail) })
      expect(clicks).toHaveLength(1)
    })

    it('点之前短暂两行都亮：等稳定后照常点一次；一直不稳定就不点', async () => {
      const settled = switching({ before: { front: (ms) => (ms < 400 ? [7, 8] : [8]) } })
      expect(await settled.run()).toMatchObject({ ok: true, verified: true })
      expect(settled.clicks).toHaveLength(1)
      const stuck = switching({ before: { back: () => [7, 8] } })
      expect(await stuck.run()).toMatchObject({ ok: false, detail: expect.stringContaining('页面讲解状态不明确') })
      expect(stuck.clicks).toHaveLength(0)
    })

    it('点之前等稳定的时候一键接管：立刻停，不点', async () => {
      const { start, clicks } = switching({ before: { back: () => [7, 8] } })
      const c = new AbortController()
      let done: unknown
      void start(c.signal).then((r) => (done = r))
      await vi.advanceTimersByTimeAsync(250)
      expect(done).toBeUndefined()
      c.abort()
      await vi.advanceTimersByTimeAsync(0)
      expect(done).toMatchObject({ ok: false, detail: '已中止（一键接管），没有点击' })
      await vi.advanceTimersByTimeAsync(10_000)
      expect(clicks).toHaveLength(0)
    })

    it('没点之前 checkPair 照旧拦下两行都亮', () => {
      const two = { ...live, cart: [row, { cartIndex: 9, productId: 'test9', title: '帽子', explaining: true }] }
      expect(() => checkPair(live, two, key, pop)).toThrow('页面讲解状态不明确')
      expect(() => checkPair(two, live, key, pop)).toThrow('页面讲解状态不明确')
    })
  })
})
