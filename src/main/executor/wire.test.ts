import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import type { PageSnapshotEx, ManualActionPayload } from '../../preload/page/protocol'
import { exportPageInventory } from './probe'
import { connectPageToEngine } from './wire'

function setup(options?: { alerts?: boolean }) {
  let onSnap: (s: PageSnapshotEx) => void = () => undefined
  let onManual: (a: ManualActionPayload) => void = () => undefined
  const off = { snap: vi.fn(), manual: vi.fn() }
  const engine = { reportPage: vi.fn(), noteManualAction: vi.fn(), raiseAlert: vi.fn(), clearAlert: vi.fn() }
  const disconnect = connectPageToEngine(
    {
      onSnapshot: (l) => ((onSnap = l), off.snap),
      onManualAction: (l) => ((onManual = l), off.manual)
    },
    engine,
    options
  )
  const snap = (patch: Partial<PageSnapshotEx> = {}): PageSnapshotEx => ({
    at: 10_000_000,
    url: 'file:///mock',
    page: 'liveConsole',
    loggedIn: true,
    live: true,
    onlineCount: 1234,
    cart: [
      { cartIndex: 1, title: '小白鞋', explaining: false },
      { cartIndex: 3, title: '防晒衣', productId: 'p3', explaining: false }
    ],
    grants: [],
    missing: [],
    ...patch
  })
  return { engine, disconnect, off, emit: (patch?: Partial<PageSnapshotEx>) => onSnap(snap(patch)), manual: (a: ManualActionPayload) => onManual(a) }
}

describe('页面上报 → 引擎', () => {
  it('在线人数和当前讲解的商品转给 reportPage；没变化不重复报', () => {
    const { engine, emit } = setup()
    emit()
    expect(engine.reportPage).toHaveBeenLastCalledWith({ onlineCount: 1234, currentExplain: undefined, liveStartedAt: undefined })
    emit()
    expect(engine.reportPage).toHaveBeenCalledTimes(1)
    emit({ currentExplainCartIndex: 3 })
    expect(engine.reportPage).toHaveBeenLastCalledWith({ onlineCount: 1234, currentExplain: { cartIndex: 3, title: '防晒衣', productId: 'p3' }, liveStartedAt: undefined })
    emit({ onlineCount: 2000 })
    expect(engine.reportPage).toHaveBeenLastCalledWith({ onlineCount: 2000, currentExplain: undefined, liveStartedAt: undefined })
  })

  it('开播时间 = 读到的时刻 − 已开播时长；时长按秒跳不会反复上报；下播后清掉', () => {
    const { engine, emit } = setup()
    emit({ liveElapsedSec: 600 })
    expect(engine.reportPage).toHaveBeenLastCalledWith(expect.objectContaining({ liveStartedAt: 10_000_000 - 600_000 }))
    emit({ at: 10_003_400, liveElapsedSec: 603 })
    expect(engine.reportPage).toHaveBeenCalledTimes(1)
    emit({ live: false })
    expect(engine.reportPage).toHaveBeenLastCalledWith(expect.objectContaining({ liveStartedAt: undefined }))
  })

  it('运营手动点击转给 noteManualAction', () => {
    const { engine, manual } = setup()
    manual({ kind: 'grantLuckyBag', name: '开场福袋', text: '发放', at: 1 })
    expect(engine.noteManualAction).toHaveBeenCalledWith('grantLuckyBag')
  })

  it('登录失效：告警一次，不上报页面内容；恢复后清掉告警', () => {
    const { engine, emit } = setup()
    emit({ page: 'login', loggedIn: false })
    emit({ page: 'login', loggedIn: false })
    expect(engine.raiseAlert).toHaveBeenCalledTimes(1)
    expect(engine.raiseAlert).toHaveBeenCalledWith(expect.objectContaining({ code: 'loginExpired' }))
    expect(engine.reportPage).not.toHaveBeenCalled()
    emit()
    expect(engine.clearAlert).toHaveBeenCalledWith('loginExpired')
  })

  it('必需元素找不到：告警里写明缺什么；缺的东西变了再报一次；都找到后清掉', () => {
    const { engine, emit } = setup()
    emit({ missing: ['cart', 'luckyBag'] })
    expect(engine.raiseAlert).toHaveBeenCalledWith(expect.objectContaining({ code: 'elementMissing', message: expect.stringContaining('购物车列表、福袋列表') }))
    emit({ missing: ['cart', 'luckyBag'] })
    expect(engine.raiseAlert).toHaveBeenCalledTimes(1)
    emit({ missing: ['cart'] })
    expect(engine.raiseAlert).toHaveBeenCalledTimes(2)
    emit()
    expect(engine.clearAlert).toHaveBeenCalledWith('elementMissing')
  })

  it('alerts 关掉时不发告警；取消接线会退订', () => {
    const { engine, emit, disconnect, off } = setup({ alerts: false })
    emit({ page: 'login', loggedIn: false })
    emit({ missing: ['cart'] })
    expect(engine.raiseAlert).not.toHaveBeenCalled()
    disconnect()
    expect(off.snap).toHaveBeenCalled()
    expect(off.manual).toHaveBeenCalled()
  })
})

describe('页面探查：导出到本地文件', () => {
  const bridge = {
    probe: async () => ({ format: 1, buttons: [{ text: '讲解', count: 12 }] }) as never,
    getSnapshot: async () => ({ at: 1, url: '', page: 'liveConsole', loggedIn: true, live: true, cart: [{ cartIndex: 1, title: '小白鞋', explaining: false }], grants: [], missing: ['coupon'] }) as PageSnapshotEx
  }

  it('写出 JSON 文件：清单 + 规则检查（只有数量和缺失项，没有商品内容）', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'wzk-probe-'))
    try {
      const file = await exportPageInventory(bridge, { dir, isPackaged: false, now: () => new Date(2026, 11, 11, 9, 5, 7) })
      expect(file).toBe(join(dir, 'page-probe', '页面清单-20261211-090507.json'))
      const text = await readFile(file, 'utf8')
      expect(JSON.parse(text).rulesCheck).toEqual({ page: 'liveConsole', loggedIn: true, live: true, cartCount: 1, grantCount: 0, hasOnlineCount: false, missing: ['coupon'] })
      expect(text).not.toContain('小白鞋')
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('正式安装包里不能用', async () => {
    await expect(exportPageInventory(bridge, { dir: tmpdir(), isPackaged: true })).rejects.toThrow('只在开发时可用')
  })
})
