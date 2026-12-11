import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ExecResult } from '@shared/engine'
import type { ActionRecord } from '@shared/types'
import { createExecutor, type ExecutorOptions } from './executor'
import { createFakeBridge, type FakeBridge } from './fakeBridge'
import { priceText, titlesMatch } from './flash'

beforeEach(() => {
  vi.useFakeTimers()
  vi.setSystemTime(1_000_000)
})
afterEach(() => vi.useRealTimers())

let seq = 0
function flash(extra: Partial<ActionRecord> = {}, kind: 'flashStart' | 'flashEnd' = 'flashStart'): ActionRecord {
  return {
    id: `flash-${++seq}`,
    kind,
    feature: 'F1',
    level: 'confirm',
    reason: { type: 'manual', by: 'operator' },
    summary: '测试改价',
    createdAt: Date.now(),
    status: 'executing',
    statusAt: Date.now(),
    cartIndex: 3,
    productId: 'p3',
    fromPrice: 99,
    toPrice: 59.9,
    toStock: 20,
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
      await vi.advanceTimersByTimeAsync(60_000)
      return p
    }
  }
}
const item = (bridge: FakeBridge, cartIndex = 3) => bridge.state.cart.find((c) => c.cartIndex === cartIndex)!
/** 失败后的共同要求：价格库存没动、改价窗口关着 */
function expectUntouched(bridge: FakeBridge, result: ExecResult): void {
  expect(result).toMatchObject({ ok: false, verified: false })
  expect(item(bridge)).toMatchObject({ price: 99, stock: 10 })
  expect(bridge.state.form.open).toBe(false)
}

describe('改价：成功', () => {
  it('打开改价 → 用键盘填价格和库存 → 保存 → 回读确认', async () => {
    const { bridge, run } = setup()
    const result = await run(flash())
    expect(result).toEqual({ ok: true, verified: true, detail: '3 号已改成 59.9 元、库存 20（原来 99 元），页面回读一致' })
    expect(item(bridge)).toMatchObject({ price: 59.9, stock: 20 })
    expect(bridge.state.form.open).toBe(false)
    expect(bridge.hits).toEqual(['edit:3', 'price', 'stock', 'save'])
    // 价格框原来是 “99.00”（5 个字）：往前删 5 下、往后删 5 下，再打 59.9；库存框原来是 “10”
    const B = 'Backspace'
    const D = 'Delete'
    expect(bridge.keys).toEqual([B, B, B, B, B, D, D, D, D, D, '5', '9', '.', '9', B, B, D, D, '2', '0'])
    // 其他商品没被动过
    expect(item(bridge, 2)).toMatchObject({ price: 99, stock: 10 })
  })

  it('每两次点击至少隔 1 秒', async () => {
    const { bridge, run } = setup()
    await run(flash())
    expect(bridge.clicks).toHaveLength(4)
    for (let i = 1; i < bridge.clicks.length; i++) expect(bridge.clicks[i]!.at - bridge.clicks[i - 1]!.at).toBeGreaterThanOrEqual(1000)
  })

  it('没带目标库存：只改价格，库存输入框不碰', async () => {
    const { bridge, run } = setup()
    const result = await run(flash({ toStock: undefined }))
    expect(result).toMatchObject({ ok: true, verified: true })
    expect(result.detail).toBe('3 号已改成 59.9 元（原来 99 元），页面回读一致')
    expect(item(bridge)).toMatchObject({ price: 59.9, stock: 10 })
    expect(bridge.hits).toEqual(['edit:3', 'price', 'save'])
  })

  it('恢复原价（flashEnd）走同一套流程', async () => {
    const { bridge, run } = setup()
    item(bridge).price = 59.9
    item(bridge).stock = 3
    const result = await run(flash({ fromPrice: 59.9, toPrice: 99, toStock: 10 }, 'flashEnd'))
    expect(result).toMatchObject({ ok: true, verified: true })
    expect(item(bridge)).toMatchObject({ price: 99, stock: 10 })
  })

  it('已经是目标价和目标库存：不操作，直接算成功', async () => {
    const { bridge, run } = setup()
    const result = await run(flash({ toPrice: 99, toStock: 10 }))
    expect(result).toEqual({ ok: true, verified: true, detail: '3 号已经是 99 元、库存 10，没有操作' })
    expect(bridge.clicks).toHaveLength(0)
    expect(bridge.keys).toHaveLength(0)
  })

  it('配置里的标题和页面一致（允许页面带前后缀）才改', async () => {
    const { bridge, run } = setup({ expectedTitle: () => '商品 3 春季新款' })
    item(bridge).title = '【秒杀】商品 3 春季新款'
    expect(await run(flash())).toMatchObject({ ok: true, verified: true })
  })

  it('页面保存得慢（1.5 秒）：等到了就算成功', async () => {
    const { bridge, run } = setup()
    bridge.hooks.afterHit = (hit) => {
      if (hit !== 'save') return
      // 模拟：点保存后窗口和价格过 1.5 秒才变
      const saved = { ...bridge.state.form }
      bridge.state.form.open = true
      item(bridge).price = 99
      item(bridge).stock = 10
      setTimeout(() => {
        item(bridge).price = Number(saved.price)
        item(bridge).stock = Number(saved.stock)
        bridge.state.form.open = false
      }, 1500)
    }
    const result = await run(flash())
    expect(result).toMatchObject({ ok: true, verified: true })
    expect(bridge.hits).toEqual(['edit:3', 'price', 'stock', 'save'])
  })
})

describe('改价：动手之前就对不上，什么都不点', () => {
  const cases: [string, Partial<ActionRecord>, (b: FakeBridge) => void, string][] = [
    ['没带序号', { cartIndex: undefined }, () => undefined, '没有带商品序号'],
    ['没带目标价', { toPrice: undefined }, () => undefined, '没有带正确的目标价'],
    ['目标价是 0', { toPrice: 0 }, () => undefined, '没有带正确的目标价'],
    ['目标价超过两位小数', { toPrice: 9.999 }, () => undefined, '超过两位小数'],
    ['目标库存是负数', { toStock: -1 }, () => undefined, '不是正确的数量'],
    ['购物车里没有这个序号', { cartIndex: 9 }, () => undefined, '没有 9 号商品'],
    ['序号上是另一个商品（商品编号对不上）', { productId: 'p-other' }, () => undefined, '另一个商品'],
    ['读不到当前价格', {}, (b) => delete b.state.cart[2]!.price, '读不到 3 号商品现在的价格'],
    ['读不到当前库存', {}, (b) => delete b.state.cart[2]!.stock, '读不到 3 号商品现在的库存'],
    ['登录失效', {}, (b) => ((b.state.page = 'login'), (b.state.loggedIn = false)), '登录已失效'],
    ['不在中控台页面', {}, (b) => (b.state.page = 'other'), '不在直播中控台'],
    ['页面上没有改价按钮（真实页面还没有规则）', {}, (b) => (b.faults.noEditButton = true), '找不到3 号商品的“改价”按钮'],
    ['改价按钮上的文字不对', {}, (b) => (b.faults.textOverride = '调价'), '不一致'],
    ['改价按钮被遮住', {}, (b) => (b.faults.covered = true), '被遮住']
  ]
  it.each(cases)('%s', async (_name, extra, arrange, expected) => {
    const { bridge, run } = setup()
    arrange(bridge)
    const result = await run(flash(extra))
    expect(result).toMatchObject({ ok: false, verified: false })
    expect(result.detail).toContain(expected)
    expect(bridge.clicks).toHaveLength(0)
    expect(bridge.keys).toHaveLength(0)
    expect(bridge.state.form.open).toBe(false)
  })

  it('配置里的标题和页面上的不是同一个商品：不点', async () => {
    const { bridge, run } = setup({ expectedTitle: () => '防晒衣 UPF50+' })
    const result = await run(flash())
    expect(result.detail).toContain('不是同一个商品')
    expect(bridge.clicks).toHaveLength(0)
  })

  it('同一个序号有两个商品：不点', async () => {
    const { bridge, run } = setup()
    bridge.state.cart.push({ ...bridge.state.cart[2]! })
    expect((await run(flash())).detail).toContain('不知道该改哪个')
    expect(bridge.clicks).toHaveLength(0)
  })

  it('改价窗口已经开着（运营正在手动改）：不动它', async () => {
    const { bridge, run } = setup()
    bridge.state.form = { open: true, cartIndex: 1, price: '88', stock: '5' }
    const result = await run(flash())
    expect(result.detail).toContain('改价窗口已经开着')
    expect(bridge.clicks).toHaveLength(0)
    expect(bridge.state.form).toEqual({ open: true, cartIndex: 1, price: '88', stock: '5' })
  })

  it('桥不支持键盘输入：不点', async () => {
    const full = createFakeBridge()
    const executor = createExecutor({ bridge: { getSnapshot: full.getSnapshot, locate: full.locate, clickAt: full.clickAt } })
    const result = await executor.execute(flash(), new AbortController().signal)
    expect(result.detail).toContain('不支持键盘输入')
    expect(full.calls).toEqual([])
  })
})

describe('改价：中途对不上就停手，点“取消”退出，不留下改了一半的状态', () => {
  it('点了改价但窗口没出现：报失败，没有可取消的', async () => {
    const { bridge, run } = setup()
    bridge.faults.openNoop = true
    const result = await run(flash())
    expectUntouched(bridge, result)
    expect(result.detail).toContain('改价窗口没有出现')
    expect(bridge.hits).toEqual(['edit:3'])
  })

  it('改价窗口里是另一个商品：不填，取消', async () => {
    const { bridge, run } = setup()
    bridge.faults.formShowsIndex = 4
    const result = await run(flash())
    expectUntouched(bridge, result)
    expect(result.detail).toContain('改价窗口里是 4 号商品，不是要改的 3 号')
    expect(result.detail).toContain('已点“取消”关闭改价窗口')
    expect(bridge.hits).toEqual(['edit:3', 'cancel'])
    expect(bridge.keys).toHaveLength(0)
    expect(item(bridge, 4)).toMatchObject({ price: 99, stock: 10 })
  })

  it('输入框拿不到输入焦点：不打字，取消', async () => {
    const { bridge, run } = setup()
    bridge.faults.noFocus = true
    const result = await run(flash())
    expectUntouched(bridge, result)
    expect(result.detail).toContain('没有获得输入焦点')
    expect(bridge.hits).toEqual(['edit:3', 'price', 'cancel'])
    expect(bridge.keys).toHaveLength(0)
  })

  it('输入框填不进去：取消', async () => {
    const { bridge, run } = setup()
    bridge.faults.inputLocked = true
    const result = await run(flash())
    expectUntouched(bridge, result)
    expect(result.detail).toContain('清不掉')
    expect(bridge.hits).toEqual(['edit:3', 'price', 'cancel'])
    expect(result.detail).toContain('页面上的价格没有变（99 元）')
  })

  it('打进去的字和要填的不一样（每个字被输了两遍）：不保存，取消', async () => {
    const { bridge, run } = setup()
    bridge.faults.doubleType = true
    const result = await run(flash())
    expectUntouched(bridge, result)
    expect(result.detail).toContain('要填“59.9”，框里是“5599..99”')
    expect(bridge.hits).not.toContain('save')
    expect(bridge.hits.at(-1)).toBe('cancel')
  })

  it('价格填好了、库存填不进去：不保存，取消，价格也没有被改', async () => {
    const { bridge, run } = setup()
    bridge.hooks.afterHit = (hit) => {
      if (hit === 'stock') bridge.faults.inputLocked = true
    }
    const result = await run(flash())
    expectUntouched(bridge, result)
    expect(bridge.hits).toEqual(['edit:3', 'price', 'stock', 'cancel'])
  })

  it('保存按钮上的文字不对：不点保存，取消', async () => {
    const { bridge, run } = setup()
    bridge.hooks.afterHit = (hit) => {
      if (hit === 'stock') bridge.faults.textOverride = '提交审核'
    }
    bridge.hooks.beforeLocate = () => {
      // 找“取消”按钮时文字恢复正常
      if (bridge.calls.filter((c) => c === 'locate').length > 4) delete bridge.faults.textOverride
    }
    const result = await run(flash())
    expectUntouched(bridge, result)
    expect(result.detail).toContain('“保存”按钮上的文字是“提交审核”')
    expect(bridge.hits).toEqual(['edit:3', 'price', 'stock', 'cancel'])
  })

  it('点保存没反应：等不到生效，点取消退出，价格没变', async () => {
    const { bridge, run } = setup()
    bridge.faults.saveNoop = true
    const result = await run(flash())
    expectUntouched(bridge, result)
    expect(result.detail).toContain('点了“保存”，但 3 秒内页面没有变成 59.9 元、库存 20')
    expect(result.detail).toContain('已点“取消”关闭改价窗口')
    expect(result.detail).toContain('改价没有生效')
    expect(bridge.hits).toEqual(['edit:3', 'price', 'stock', 'save', 'cancel'])
  })

  it('保存后窗口关了但价格没变：如实报失败（未确认），不重试', async () => {
    const { bridge, run } = setup()
    bridge.faults.saveStale = true
    const result = await run(flash())
    expectUntouched(bridge, result)
    expect(result.detail).toContain('页面上还是原来的 99 元，改价没有生效')
    expect(bridge.hits).toEqual(['edit:3', 'price', 'stock', 'save'])
  })

  it('保存后只有价格变了、库存没变：报失败，并写明页面上现在是什么', async () => {
    const { bridge, run } = setup()
    bridge.faults.saveDropsStock = true
    const result = await run(flash())
    expect(result).toMatchObject({ ok: false, verified: false })
    expect(result.detail).toContain('页面上现在是 59.9 元、库存 10')
    expect(result.detail).toContain('请人工核对')
  })

  it('点取消也没反应：报失败，并提醒手动关闭', async () => {
    const { bridge, run } = setup()
    bridge.faults.inputLocked = true
    bridge.faults.cancelNoop = true
    const result = await run(flash())
    expect(result).toMatchObject({ ok: false, verified: false })
    expect(result.detail).toContain('请手动关闭')
    expect(item(bridge)).toMatchObject({ price: 99, stock: 10 })
  })
})

describe('改价：一键接管（中止）后立刻停，不再点、不再打字', () => {
  it('开始前已中止：什么都不做', async () => {
    const { bridge, run } = setup()
    const c = new AbortController()
    c.abort()
    const result = await run(flash(), c.signal)
    expect(result).toEqual({ ok: false, verified: false, detail: '已中止（一键接管），没有改价' })
    expect(bridge.calls).toEqual([])
  })

  it.each([
    ['刚点开改价窗口', 'edit:3'],
    ['点了价格输入框', 'price'],
    ['点了库存输入框', 'stock']
  ])('%s时中止：不再有任何点击和按键，不保存', async (_name, at) => {
    const { bridge, run } = setup()
    const c = new AbortController()
    let clicksAtAbort = -1
    let keysAtAbort = -1
    bridge.hooks.afterHit = (hit) => {
      if (hit !== at) return
      c.abort()
      clicksAtAbort = bridge.clicks.length
      keysAtAbort = bridge.keys.length
    }
    const result = await run(flash(), c.signal)
    expect(result).toEqual({ ok: false, verified: false, detail: '已中止（一键接管）：改价窗口可能还开着，没有点保存，请手动点“取消”关掉' })
    expect(bridge.clicks).toHaveLength(clicksAtAbort)
    expect(bridge.keys).toHaveLength(keysAtAbort)
    expect(bridge.hits).not.toContain('save')
    expect(bridge.hits).not.toContain('cancel')
    expect(item(bridge)).toMatchObject({ price: 99, stock: 10 })
  })

  it('打字打到一半中止：后面的字不再打，不保存', async () => {
    const { bridge, run } = setup()
    const c = new AbortController()
    bridge.hooks.beforeKey = (key) => {
      if (key === '.') c.abort()
    }
    const result = await run(flash(), c.signal)
    expect(result.detail).toContain('没有点保存')
    expect(bridge.keys.at(-1)).toBe('.')
    expect(bridge.hits).toEqual(['edit:3', 'price'])
    expect(item(bridge)).toMatchObject({ price: 99, stock: 10 })
  })

  it('点了保存之后中止：不再点，结果写明“未确认”', async () => {
    const { bridge, run } = setup()
    bridge.faults.saveNoop = true
    const c = new AbortController()
    bridge.hooks.afterHit = (hit) => {
      if (hit === 'save') c.abort()
    }
    const result = await run(flash(), c.signal)
    expect(result).toEqual({ ok: false, verified: false, detail: '已中止（一键接管）：已经点了“保存”，结果没有确认，请人工核对价格' })
    expect(bridge.hits).toEqual(['edit:3', 'price', 'stock', 'save'])
  })

  it('等点击间隔时中止：马上返回', async () => {
    const bridge = createFakeBridge()
    const executor = createExecutor({ bridge })
    const c = new AbortController()
    let settled = false
    const p = executor.execute(flash(), c.signal).then((r) => ((settled = true), r))
    await vi.advanceTimersByTimeAsync(300)
    expect(bridge.hits).toEqual(['edit:3'])
    c.abort()
    await vi.advanceTimersByTimeAsync(1)
    expect(settled).toBe(true)
    await vi.advanceTimersByTimeAsync(30_000)
    expect(bridge.hits).toEqual(['edit:3'])
    expect((await p).ok).toBe(false)
  })
})

describe('改价：出错不会变成没人接的错误', () => {
  it('页面中途不回答（桥抛错）：返回失败，不抛异常，也没有没人接的 Promise 错误', async () => {
    const unhandled: unknown[] = []
    const onUnhandled = (reason: unknown): void => void unhandled.push(reason)
    process.on('unhandledRejection', onUnhandled)
    try {
      for (const failing of ['getSnapshot', 'locate', 'clickAt', 'readForm', 'typeText', 'pressKey'] as const) {
        for (const failAt of [1, 2, 3, 5, 8]) {
          const { bridge, run } = setup()
          const original = (bridge[failing] as (...args: unknown[]) => Promise<unknown>).bind(bridge)
          let n = 0
          ;(bridge as unknown as Record<string, unknown>)[failing] = (...args: unknown[]) => (++n === failAt ? Promise.reject(new Error('页面 3000 毫秒内没有回答')) : original(...args))
          const result = await run(flash())
          expect(typeof result.ok).toBe('boolean')
          if (!result.ok) expect(result.verified).toBe(false)
        }
      }
      await vi.advanceTimersByTimeAsync(1000)
      vi.useRealTimers()
      await new Promise((r) => setTimeout(r, 20))
      expect(unhandled).toEqual([])
    } finally {
      process.off('unhandledRejection', onUnhandled)
    }
  })
})

describe('改价：小工具', () => {
  it('价格怎么打进输入框', () => {
    expect(priceText(99)).toBe('99')
    expect(priceText(59.9)).toBe('59.9')
    expect(priceText(29.99)).toBe('29.99')
    expect(priceText(0.1 + 0.2)).toBe('0.3')
  })
  it('标题是不是同一个商品', () => {
    expect(titlesMatch('小白鞋 女款', '小白鞋女款')).toBe(true)
    expect(titlesMatch('【秒杀】透气小白鞋 女款', '透气小白鞋 女款')).toBe(true)
    expect(titlesMatch('小白鞋', '【秒杀】小白鞋')).toBe(false)
    expect(titlesMatch('小白鞋 女款', '连衣裙 收腰')).toBe(false)
    expect(titlesMatch('', '小白鞋')).toBe(false)
  })
})
