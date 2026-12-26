import { describe, expect, it, vi } from 'vitest'
import type { ActionRecord } from '@shared/types'
import type { PageSnapshotEx } from '../../preload/page/protocol'
import { createFakeBridge } from './fakeBridge'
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
})
