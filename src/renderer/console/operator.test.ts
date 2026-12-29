import { describe, expect, it } from 'vitest'
import type { StyleNoLookup } from '@shared/productCatalog'
import type { ActionRecord, ActionStatus, CartRow } from '@shared/types'
import { createDemo, createDemoPageWindow } from './demo'
import { cartFreshness, explainButton, filterCart, formatPrice, inflightOutcome, showOperator, stalledText } from './operator'

const T = 1_765_000_000_000
const row = (cartIndex: number, title = `商品${cartIndex}`, explaining = false): CartRow => ({ cartIndex, title, price: 99, explaining })
const cart = Array.from({ length: 56 }, (_, i) => row(i + 1, i + 1 === 37 ? '加绒卫衣' : `商品${i + 1}`)).reverse()

describe('什么时候显示操作台', () => {
  it('拿到页面状态就显示，兼容内嵌和旧版分窗', () => {
    expect(showOperator(null)).toBe(false)
    expect(showOperator({ separate: false, summoned: true })).toBe(true)
    expect(showOperator({ separate: true, summoned: false })).toBe(true)
    expect(showOperator({ separate: true, summoned: true, rendering: 'stalled' })).toBe(true)
  })
})

describe('百应原页停止刷新时的红字（RD-0026）', () => {
  it('藏着：说清楚影响，按钮在旁边；已经在前面：说点哪里；老版本没报藏没藏，按藏着写', () => {
    expect(stalledText({ hidden: true })).toContain('讲解和回复先不点')
    expect(stalledText({})).toBe(stalledText({ hidden: true }))
    expect(stalledText({ hidden: false })).toContain('标签栏左边的重新加载')
  })
})

describe('按序号 / 名称快速找', () => {
  it('空输入按序号从小到大', () => {
    const list = filterCart(cart, '')
    expect(list).toHaveLength(56)
    expect(list[0]?.cartIndex).toBe(1)
    expect(list[55]?.cartIndex).toBe(56)
  })

  it('输入 37：37 号排第一个', () => {
    expect(filterCart(cart, '37').map((r) => r.cartIndex)).toEqual([37])
  })

  it('输入 3：3 号排第一，后面是 30–39', () => {
    expect(filterCart(cart, '3').map((r) => r.cartIndex)).toEqual([3, 30, 31, 32, 33, 34, 35, 36, 37, 38, 39])
  })

  it('带“号”、带空格也认', () => {
    expect(filterCart(cart, ' 37号 ').map((r) => r.cartIndex)).toEqual([37])
  })

  it('输入文字按标题筛', () => {
    expect(filterCart(cart, '卫衣').map((r) => r.cartIndex)).toEqual([37])
    expect(filterCart(cart, '没有这个')).toEqual([])
  })

  it('没有的序号返回空', () => {
    expect(filterCart(cart, '99')).toEqual([])
  })

  describe('按货号和商品 ID 找（RD-0101）', () => {
    const idOf = (n: number): string => String(3_800_000_000_000_000_000n + BigInt(n) * 1_000_003n)
    const rows = cart.map((r) => ({ ...r, pageRowId: idOf(r.cartIndex) }))
    const styleNos = new Map<string, StyleNoLookup>([[idOf(7), ['T01-Black', 'T01-棕']], [idOf(8), ['88012', '801']], [idOf(9), 'notFound'], [idOf(12), ['37']]])
    const find = (q: string) => filterCart(rows, q, styleNos).map((r) => r.cartIndex)

    it('货号不分大小写、全角半角，哪个颜色的都行', () => {
      expect(find('t01-b')).toEqual([7])
      expect(find('Ｔ01-棕')).toEqual([7])
      expect(find('没有')).toEqual([])
    })
    it('纯数字先按序号，有这个序号就不混进别的商品', () => {
      expect(find('37')).toEqual([37])
      expect(find('8')).toEqual([8])
    })
    it('没有这个序号：四位以上按货号找，六位以上也按商品 ID 找，整个贴进来只剩那一个', () => {
      expect(find('8801')).toEqual([8])
      expect(find(idOf(20))).toEqual([20])
      expect(find(idOf(20).slice(-8))).toEqual([20])
      expect(find('3800')).toEqual([])
    })
    it('三位以内、没有这个序号：只有货号正好就是它才算，不拿货号里带这几个数字的顶替', () => {
      expect(find('801')).toEqual([8])
      expect(find('880')).toEqual([])
      expect(find('60')).toEqual([])
    })
    it('货号还没取到，或者这一行只有不像商品 ID 的行标识：照旧按序号、名称、ID 找，不报错', () => {
      expect(filterCart(rows, 't01')).toEqual([])
      expect(filterCart(rows, idOf(20)).map((r) => r.cartIndex)).toEqual([20])
      expect(filterCart([{ ...rows[0]!, pageRowId: 'row-123456' }], '123456', styleNos)).toEqual([])
    })
  })
})

describe('数据新不新', () => {
  it('没读到：明说“还没读到商品列表”', () => {
    expect(cartFreshness(undefined, undefined, T)).toEqual({ text: '还没读到商品列表', stale: true })
    expect(cartFreshness([], T, T)).toEqual({ text: '还没读到商品列表', stale: true })
  })

  it('15 秒内：N 秒前更新', () => {
    expect(cartFreshness(cart, T - 3_400, T)).toEqual({ text: '3 秒前更新', stale: false })
    expect(cartFreshness(cart, T - 15_000, T)).toEqual({ text: '15 秒前更新', stale: false })
  })

  it('超过 15 秒：标“可能不是最新”', () => {
    expect(cartFreshness(cart, T - 16_000, T)).toEqual({ text: '16 秒前更新，可能不是最新', stale: true })
    expect(cartFreshness(cart, T - 125_000, T)).toEqual({ text: '2 分钟前更新，可能不是最新', stale: true })
    expect(cartFreshness(cart, undefined, T).stale).toBe(true)
  })
})

describe('讲解按钮', () => {
  const base = { cartIndex: 5, paused: false, readOnly: false, inflight: null }

  it('可以点', () => {
    expect(explainButton(base)).toEqual({ label: '讲解', disabled: false })
  })

  it('已暂停、只读：置灰并写明原因；暂停优先', () => {
    expect(explainButton({ ...base, paused: true })).toMatchObject({ label: '已暂停', disabled: true })
    expect(explainButton({ ...base, readOnly: true })).toMatchObject({ label: '只读模式', disabled: true })
    expect(explainButton({ ...base, paused: true, readOnly: true }).label).toBe('已暂停')
  })

  it('防连点：这一行在点时“正在点…”，别的行也先不能点', () => {
    expect(explainButton({ ...base, inflight: { cartIndex: 5, startedAt: T } })).toEqual({ label: '正在点…', disabled: true })
    expect(explainButton({ ...base, inflight: { cartIndex: 8, startedAt: T } })).toMatchObject({ label: '讲解', disabled: true, title: '等 8 号点完' })
  })
})

describe('点了讲解之后的结果（来自最近操作）', () => {
  const rec = (cartIndex: number, status: ActionStatus, statusAt: number, detail?: string): ActionRecord => ({
    id: `r${statusAt}`,
    kind: 'explain',
    feature: 'F2',
    level: 'confirm',
    cartIndex,
    summary: `讲解 ${cartIndex} 号`,
    reason: { type: 'manual', by: 'operator' },
    createdAt: statusAt,
    statusAt,
    status,
    detail
  })
  const inflight = { cartIndex: 37, startedAt: T }

  it('还没有结果：继续等', () => {
    expect(inflightOutcome(inflight, [rec(37, 'succeeded', T - 5000), rec(5, 'succeeded', T + 100)], T + 500)).toEqual({ done: false })
  })

  it('成功', () => {
    expect(inflightOutcome(inflight, [rec(37, 'succeeded', T + 800)], T + 900)).toEqual({ done: true, ok: true })
  })

  it('失败：带上原因；被拦下没写原因也给一句', () => {
    expect(inflightOutcome(inflight, [rec(37, 'failed', T + 800, '点完回读：没看到讲解中')], T + 900)).toEqual({ done: true, ok: false, message: '点完回读：没看到讲解中' })
    expect(inflightOutcome(inflight, [rec(37, 'blocked', T + 800)], T + 900)).toEqual({ done: true, ok: false, message: '被拦下了' })
  })

  it('执行中的记录不算结果', () => {
    expect(inflightOutcome(inflight, [rec(37, 'executing', T + 800)], T + 900)).toEqual({ done: false })
  })

  it('等太久：结束等待并提示去页面看一眼', () => {
    expect(inflightOutcome(inflight, [], T + 10_500)).toMatchObject({ done: true, ok: false })
  })
})

describe('价格', () => {
  it('整数不带小数，小数保留两位，没有价格不显示', () => {
    expect(formatPrice(99)).toBe('¥99')
    expect(formatPrice(9.9)).toBe('¥9.90')
    expect(formatPrice(undefined)).toBe('')
  })
})

describe('演示：操作台', () => {
  it('开场读到 41 个商品（一共 56 个，演示没读全），3 号讲解中，列表随时间更新；stale 时不更新', () => {
    const demo = createDemo(T)
    expect(demo.getState().cart).toHaveLength(41)
    expect(demo.getState().cart?.find((r) => r.explaining)?.cartIndex).toBe(3)
    demo.tick(T + 5000)
    expect(demo.getState().cartUpdatedAt).toBe(T + 5000)
    const stale = createDemo(T, { cartStale: true })
    stale.tick(T + 5000)
    expect(cartFreshness(stale.getState().cart, stale.getState().cartUpdatedAt, T + 5000).stale).toBe(true)
  })

  it('代点讲解：0.9 秒后最近操作里出结果，成功后讲解中换成这一行；能从最近操作里取到结果', async () => {
    const demo = createDemo(T)
    let now = T + 1000
    const act = demo.actions(() => now)
    await expect(act.explainNow(37)).resolves.toEqual({ ok: true })
    // 防连点：上一个没点完不接新的
    await expect(act.explainNow(5)).resolves.toMatchObject({ ok: false })
    const inflight = { cartIndex: 37, startedAt: now }
    now = T + 2000
    demo.tick(now)
    expect(inflightOutcome(inflight, demo.getState().recent, now)).toEqual({ done: true, ok: true })
    expect(demo.getState().cart?.find((r) => r.explaining)?.cartIndex).toBe(37)
    expect(demo.getState().currentExplain?.cartIndex).toBe(37)
  })

  it('暂停时、没有这个序号时不接', async () => {
    const demo = createDemo(T)
    const act = demo.actions(() => T)
    await expect(act.explainNow(99)).resolves.toMatchObject({ ok: false, message: '商品列表里没有 99 号' })
    act.takeover()
    await expect(act.explainNow(5)).resolves.toMatchObject({ ok: false })
  })

  it('演示页面窗口可以模拟“停止刷新”', async () => {
    const page = createDemoPageWindow(createDemo(T), () => T, 'stalled')
    await expect(page.getPageWindowState()).resolves.toMatchObject({ separate: true, rendering: 'stalled' })
  })
})

describe('正式运行：操作台代点讲解的接口容错', () => {
  it('没有 explainNow 接口、抛错：返回说明，不报错', async () => {
    const { createLiveActions } = await import('./source')
    await expect(createLiveActions(() => ({}) as never).explainNow(3)).resolves.toMatchObject({ ok: false })
    const api = { explainNow: async () => { throw new Error('页面没打开') } }
    await expect(createLiveActions(() => api as never).explainNow(3)).resolves.toEqual({ ok: false, message: '没点成：页面没打开' })
    const ok = { explainNow: async (n: number) => ({ ok: n === 3 }) }
    await expect(createLiveActions(() => ok as never).explainNow(3)).resolves.toEqual({ ok: true })
  })
})
