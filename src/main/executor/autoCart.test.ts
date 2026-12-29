import { afterEach, expect, it, vi } from 'vitest'
import type { PageSnapshotEx } from '../../preload/page/protocol'
import { automaticCart } from './autoCart'
import type { PageBridgeEx } from './bridge'
import { attachCartSweeper, connectPageToEngine } from './wire'

afterEach(() => { vi.useRealTimers() })

function setup(original = false) {
  vi.useFakeTimers()
  const snapshot = (ids: string[], room = 'one'): PageSnapshotEx => ({
    at: Date.now(), url: 'file:///mock', page: 'liveConsole', loggedIn: true, live: true,
    liveIdentity: { shop: 's', account: 'a', room }, missing: [], grants: [],
    cartPartial: true, cartTotalEstimate: ids.length,
    cart: ids.map((productId, i) => ({ productId, cartIndex: i + 1, title: '同名商品', explaining: false }))
  })
  let full = snapshot(['a', 'b', 'c'])
  const front = () => ({ ...full, cart: full.cart.slice(0, 1) })
  const source = { getSnapshot: async () => front(), onSnapshot: () => vi.fn(), onManualAction: () => vi.fn(), scrollAt: vi.fn() } as unknown as PageBridgeEx
  const back = {
    getSnapshot: vi.fn(async () => full),
    cartView: async () => ({ rows: full.cart, atStart: true, atEnd: true, wheelPoint: { x: 1, y: 1 } })
  }
  const reportPage = vi.fn()
  const connection = connectPageToEngine(source, { reportPage, raiseAlert: vi.fn(), clearAlert: vi.fn(), noteManualAction: vi.fn() })
  const reader = vi.fn(() => back)
  const background = {
    reader, current: () => true, onNavigation: () => vi.fn(), originalOnly: () => original,
    work: { allowed: () => original, lease: async () => () => original }
  }
  const sweeper = automaticCart(source, background as unknown as Parameters<typeof automaticCart>[1], connection, attachCartSweeper({ bridge: source, connection }), () => false)
  const emit = (patch: Partial<PageSnapshotEx> = {}) => connection.ingest({ ...front(), ...patch })
  const change = (ids: string[], room?: string) => { full = snapshot(ids, room); emit() }
  const ids = () => connection.catalog.rows().map(r => r.productId)
  emit()
  return { sweeper, change, emit, ids, reader, source, back, full, reportPage }
}

it('隐藏原页只在补读快照里出现的行，不等扫到底就交给讲解，切场后清空', async () => {
  const { source, full, sweeper, ids, reportPage, change } = setup(true)
  Object.assign(source, {
    getSnapshot: async () => ({ ...full, cart: full.cart.slice(1) }),
    cartView: async () => ({ rows: full.cart, atEnd: true, atStart: true, wheelPoint: { x: 1, y: 1 } })
  })
  await vi.advanceTimersByTimeAsync(500)
  expect(sweeper.getStatus()).toMatchObject({ state: 'reading', complete: false })
  expect(ids()).toEqual(['a', 'b', 'c'])
  expect(reportPage).toHaveBeenCalledWith(expect.objectContaining({
    cart: expect.arrayContaining([expect.objectContaining({ cartIndex: 2, productId: 'b' })])
  }))
  await sweeper.pause()
  expect(ids()).toEqual(['a', 'b', 'c'])
  change(['x', 'y'], 'two')
  expect(ids()).toEqual(['x'])
  sweeper.stop()
})

it('补读被讲解打断后原页到底，核实序号齐全即结束重试', async () => {
  const { source, full, emit, sweeper } = setup(true)
  const rows = full.cart.map(({ productId, ...r }) => ({ ...r, pageRowId: productId }))
  emit({ cart: rows.slice(0, 1) })
  Object.assign(source, {
    getSnapshot: async () => ({ ...full, cart: rows }),
    cartView: async () => ({ rows, atEnd: true, atStart: true, wheelPoint: { x: 1, y: 1 } })
  })
  await vi.advanceTimersByTimeAsync(500)
  expect(sweeper.isSweeping()).toBe(true)
  await sweeper.pause()
  await vi.advanceTimersByTimeAsync(100)
  emit({ cart: rows.slice(-1), cartAtEnd: true })
  await vi.advanceTimersByTimeAsync(1600)
  expect(sweeper.getStatus()).toMatchObject({ complete: true, known: 3, totalConfirmed: true })
  sweeper.stop()
})

it.each([{ url: 'file:///elsewhere' }, { cartTotalEstimate: 4 }, { offline: true }])('隐藏页失配时不提前交给讲解 %j', async patch => {
  const { source, full, sweeper, reportPage, ids } = setup(true)
  source.getSnapshot = async () => ({ ...full, ...patch })
  await vi.advanceTimersByTimeAsync(500)
  expect(ids()).toEqual(['a'])
  expect(reportPage.mock.calls.flatMap(([p]) => p.cart ?? []).some(r => r.productId === 'b')).toBe(false)
  sweeper.stop()
})

it('按商品编号处理同名换序、同数替换、上下架，重复快照不追加扫描', async () => {
  const { change, ids, reader, source, sweeper } = setup()
  const lists = [['a','b','c'], ['b','a','c'], ['d','a','c'], ['d','a'], ['d','a','f']]
  for (const list of lists) {
    change(list)
    change(list)
    await vi.advanceTimersByTimeAsync(2500)
    expect(ids()).toEqual(list)
    expect(sweeper.getStatus()).toMatchObject({ complete: true, known: list.length })
  }
  expect(reader).toHaveBeenCalledTimes(lists.length)
  expect(source.scrollAt).not.toHaveBeenCalled()
  sweeper.stop()
})

it('中断时丢弃延迟的旧场结果，断网清空，重连自动恢复，明确空与不可用分开', async () => {
  const { sweeper, change, emit, ids, back, full } = setup()
  let release!: (s: PageSnapshotEx) => void
  back.getSnapshot.mockImplementationOnce(() => new Promise(resolve => { release = resolve }))
  await vi.advanceTimersByTimeAsync(500)
  change(['x','y'], 'two')
  release(full)
  await vi.advanceTimersByTimeAsync(11000)
  expect(ids()).toEqual(['x','y'])
  emit({ offline: true })
  expect(ids()).toEqual([])
  emit()
  await vi.advanceTimersByTimeAsync(2500)
  expect(ids()).toEqual(['x','y'])
  emit({ cart: [], cartPartial: false })
  expect(sweeper.getStatus()).toMatchObject({ complete: true, known: 0 })
  emit({ cart: [], cartPartial: false, missing: ['cart'] })
  expect(sweeper.getStatus().complete).toBe(false)
  emit({ loggedIn: false })
  expect(ids()).toEqual([])
  sweeper.stop()
})

it('后台同名异物不得发布，自动重试成功', async () => {
  const { back, full, ids, sweeper } = setup()
  back.getSnapshot.mockResolvedValueOnce({ ...full, cart: full.cart.map(r => r.cartIndex === 1 ? { ...r, productId: 'z' } : r) })
  await vi.advanceTimersByTimeAsync(2500)
  expect(ids()).toEqual(['a'])
  expect(sweeper.getStatus().complete).toBe(false)
  await vi.advanceTimersByTimeAsync(11000)
  expect(ids()).toEqual(['a','b','c'])
  sweeper.stop()
})

it('仅有原页行标识时不打开副页，运营浏览到底也要等序号齐全', async () => {
  const { emit, full, reader, sweeper, source } = setup()
  const rows = full.cart.map(({productId, ...row}) => ({...row, pageRowId: productId!}))
  const show = (i: number) => emit({cart: [rows[i]!], cartAtEnd: i === 2})
  show(0)
  show(2)
  await vi.advanceTimersByTimeAsync(2000)
  expect(sweeper.getStatus().complete).toBe(false)
  show(1)
  show(2)
  await vi.advanceTimersByTimeAsync(2000)
  expect(sweeper.getStatus()).toMatchObject({complete:true, known:3, totalConfirmed:true})
  expect(reader).not.toHaveBeenCalled()
  expect(source.scrollAt).not.toHaveBeenCalled()
  sweeper.stop()
})

it('切品或续弹无需等待延迟快照，重试合并为同一轮', async () => {
  const { sweeper, reader, full, back, ids } = setup()
  let release!: (s: PageSnapshotEx) => void
  back.getSnapshot.mockImplementationOnce(() => new Promise(resolve => { release = resolve }))
  await vi.advanceTimersByTimeAsync(500)
  const pending = sweeper.readAll()
  expect(sweeper.readAll()).toBe(pending)
  await sweeper.pause()
  sweeper.noteAction()
  release(full)
  expect((await pending).complete).toBe(false)
  expect(ids()).toEqual(['a'])
  await vi.advanceTimersByTimeAsync(6000)
  expect(reader).toHaveBeenCalledTimes(2)
  expect(ids()).toEqual(['a','b','c'])
  sweeper.stop()
})

it('续弹保留连续段，断点处同名换货不能拼接', async () => {
  const { sweeper, back, full, ids } = setup()
  await vi.advanceTimersByTimeAsync(700)
  await sweeper.pause()
  await vi.advanceTimersByTimeAsync(50)
  expect(sweeper.getStatus()).toMatchObject({known:3, complete:false})
  expect(ids()).toEqual(['a'])
  back.getSnapshot.mockResolvedValueOnce({...full, cart: full.cart.map(r => r.cartIndex === 3 ? {...r,productId:'new'} : r)})
  await vi.advanceTimersByTimeAsync(4000)
  expect(sweeper.getStatus()).toMatchObject({known:1, complete:false})
  expect(ids()).toEqual(['a'])
  sweeper.stop()
})

it.each([{cartRestricted:true}, {offline:true}, {liveIdentity:undefined}, {loggedIn:false}])('中断后的断点失效 %j', async patch => {
  const { sweeper, emit, ids } = setup()
  await vi.advanceTimersByTimeAsync(700)
  await sweeper.pause()
  emit(patch)
  expect(sweeper.getStatus().known).toBeLessThan(3)
  expect(ids()).not.toContain('b')
  emit()
  await vi.advanceTimersByTimeAsync(3500)
  expect(ids()).toEqual(['a','b','c'])
  sweeper.stop()
})

it('刷新中断保留已核实目录，身份变化清空', async () => {
  const { sweeper, back, emit, ids } = setup()
  await vi.advanceTimersByTimeAsync(2500)
  expect(ids()).toEqual(['a','b','c'])
  back.getSnapshot.mockRejectedValueOnce(new Error('timeout'))
  expect((await sweeper.readAll()).complete).toBe(false)
  expect(ids()).toEqual(['a','b','c'])
  expect(sweeper.getStatus()).toMatchObject({known:3,complete:false})
  emit({cartRestricted:true})
  expect(ids()).toEqual([])
  sweeper.stop()
})

/** 收在后台的原页：60 行、一屏画 3 行；页面自己不报变化，只有补读时读到的快照 */
function longList() {
  const t = setup(true)
  const ROW = 200
  const page = { top: 0, explaining: undefined as number | undefined }
  const drawn = () => {
    const first = Math.min(57, Math.floor(page.top / ROW))
    return [first + 1, first + 2, first + 3]
  }
  const snap = (): PageSnapshotEx => ({
    ...t.full, at: Date.now(), cartTotalEstimate: 60,
    cart: drawn().map(n => ({ cartIndex: n, pageRowId: 'row' + n, title: '商品' + n, explaining: n === page.explaining })),
    ...(page.top >= 57 * ROW && { cartAtEnd: true }),
    currentExplainCartIndex: drawn().find(n => n === page.explaining)
  })
  Object.assign(t.source, {
    getSnapshot: async () => snap(),
    cartView: async () => ({
      rows: drawn().map(n => ({ cartIndex: n, rect: { x: 0, y: (n - 1) * ROW - page.top, width: 300, height: ROW }, visible: 'full' })),
      scrollTop: page.top, atStart: page.top === 0, atEnd: page.top >= 57 * ROW, rowHeight: ROW, visibleHeight: 3 * ROW, wheelPoint: { x: 1, y: 1 }
    }),
    scrollCartBy: async (delta: number) => { page.top = Math.max(0, Math.min(57 * ROW, page.top + delta)) }
  })
  const explained = () => t.reportPage.mock.calls.map(([p]) => p).filter(p => 'currentExplain' in p).at(-1)?.currentExplain
  const until = async (cond: () => boolean, ms = 60_000) => {
    for (let i = 0; i < ms && !cond(); i += 20) await vi.advanceTimersByTimeAsync(20)
    expect(cond()).toBe(true)
  }
  return { ...t, page, snap, explained, until, show: () => t.emit(snap()) }
}

it('补读时才读到的讲解中的商品，也报给引擎（页面自己报得慢，那几行可能一闪就过去了）', async () => {
  const { sweeper, page, show, explained, until, reportPage } = longList()
  page.explaining = 30
  show()
  expect(explained()).toBeUndefined()
  await until(() => sweeper.getStatus().complete)
  expect(reportPage.mock.calls.some(([p]) => p.currentExplain?.cartIndex === 30 && p.currentExplain.unverifiedSince === undefined)).toBe(true)
  expect(explained()).toMatchObject({ cartIndex: 30 })
  sweeper.stop()
})

it('读到一半被动作打断，接着读完滚回最初的位置，讲解中的 1 号又读得到（RD-0105）', async () => {
  const { sweeper, page, show, explained, until } = longList()
  page.explaining = 1
  show()
  await until(() => page.top > 4000)
  await sweeper.pause()
  sweeper.noteAction()
  await vi.advanceTimersByTimeAsync(1000)
  expect(page.top).toBeGreaterThan(4000)
  expect(explained()).toMatchObject({ cartIndex: 1, unverifiedSince: expect.any(Number) })
  await until(() => sweeper.getStatus().complete && !sweeper.isSweeping(), 20_000)
  expect(page.top).toBe(0)
  expect(explained()).toEqual({ cartIndex: 1, title: '商品1', pageRowId: 'row1' })
  sweeper.stop()
})

it('读到底、正要滚回去时被打断：序号齐了也不等两分钟，很快再读一遍滚回最初的位置', async () => {
  const { sweeper, page, show, explained, until, reportPage } = longList()
  page.explaining = 1
  show()
  await until(() => page.top === 57 * 200)
  await sweeper.pause()
  sweeper.noteAction()
  await vi.advanceTimersByTimeAsync(100)
  show()
  await until(() => sweeper.getStatus().complete, 2000)
  // 读全了这件事也报给引擎
  expect(reportPage.mock.calls.map(([p]) => p).filter(p => 'cartPartial' in p).at(-1)).toMatchObject({ cartPartial: undefined })
  await until(() => page.top === 0 && !sweeper.isSweeping(), 20_000)
  expect(explained()).toEqual({ cartIndex: 1, title: '商品1', pageRowId: 'row1' })
  sweeper.stop()
})
