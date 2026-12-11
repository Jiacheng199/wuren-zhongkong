/**
 * 测试用的假页面桥：内存里放一份“页面”，点击按坐标落到对应的按钮上。
 * 可以打开各种故障：点击没反应、反应慢、按钮被遮住、按钮文字不对。
 */
import type { CartItem, GrantItem, LocateResult, LocateTarget, PageSnapshot, Rect } from '@shared/adapter'
import type { ExecutorBridge } from './executor'

export interface FakePage {
  page: PageSnapshot['page']
  loggedIn: boolean
  cart: CartItem[]
  grants: GrantItem[]
}

export interface FakeBridge extends ExecutorBridge {
  state: FakePage
  /** 发出去的点击（坐标中心点），按顺序 */
  clicks: { x: number; y: number; at: number }[]
  calls: string[]
  faults: {
    /** 点击没反应 */
    noop?: boolean
    /** 前 N 次点击没反应，之后正常 */
    ignoreFirstClicks?: number
    /** 点击后过多久页面才变，毫秒 */
    delayMs?: number
    /** 按钮被遮住 */
    covered?: boolean
    /** 把按钮上的文字换成这个 */
    textOverride?: string
    /** 找元素时抛错 */
    locateThrows?: boolean
  }
  /** 每次 getSnapshot / locate 返回前调用，测试用它在特定时刻做事（比如中止） */
  hooks: { beforeSnapshot?: (n: number) => void; beforeLocate?: () => void; beforeClick?: () => void }
}

const rectOfCart = (i: number): Rect => ({ x: 800, y: 100 + i * 60, width: 80, height: 30 })
const rectOfGrant = (i: number): Rect => ({ x: 800, y: 1000 + i * 60, width: 80, height: 30 })

export function createFakeBridge(now: () => number = Date.now): FakeBridge {
  const state: FakePage = {
    page: 'liveConsole',
    loggedIn: true,
    cart: [1, 2, 3, 4, 5].map((n) => ({ cartIndex: n, productId: `p${n}`, title: `商品 ${n}`, price: 99, stock: 10, explaining: false })),
    grants: [
      { kind: 'luckyBag', name: '开场福袋', available: true },
      { kind: 'luckyBag', name: '下播福袋', available: false },
      { kind: 'coupon', name: '满 99 减 10 券', available: true }
    ]
  }
  let snapshots = 0

  const applyClick = (x: number, y: number): void => {
    const inside = (r: Rect): boolean => x >= r.x && x < r.x + r.width && y >= r.y && y < r.y + r.height
    const ci = state.cart.findIndex((_c, i) => inside(rectOfCart(i)))
    if (ci >= 0) {
      const wasOn = state.cart[ci]!.explaining
      state.cart.forEach((c) => (c.explaining = false))
      state.cart[ci]!.explaining = !wasOn
      return
    }
    const gi = state.grants.findIndex((_g, i) => inside(rectOfGrant(i)))
    if (gi >= 0 && state.grants[gi]!.available) state.grants[gi]!.available = false
  }

  const bridge: FakeBridge = {
    state,
    clicks: [],
    calls: [],
    faults: {},
    hooks: {},
    async getSnapshot() {
      bridge.calls.push('snapshot')
      bridge.hooks.beforeSnapshot?.(++snapshots)
      const explaining = state.cart.find((c) => c.explaining)
      return {
        at: now(),
        url: 'file:///mock/zhongkong/index.html',
        page: state.page,
        loggedIn: state.loggedIn,
        live: true,
        cart: state.cart.map((c) => ({ ...c })),
        grants: state.grants.map((g) => ({ ...g })),
        missing: [],
        ...(explaining ? { currentExplainCartIndex: explaining.cartIndex } : {})
      }
    },
    async locate(target: LocateTarget): Promise<LocateResult> {
      bridge.calls.push('locate')
      bridge.hooks.beforeLocate?.()
      if (bridge.faults.locateThrows) throw new Error('页面 3000 毫秒内没有回答（page:locate）')
      const visible = !bridge.faults.covered
      if (target.type === 'explainButton') {
        const i = state.cart.findIndex((c) => c.cartIndex === target.cartIndex)
        if (i < 0) return { found: false }
        return { found: true, rect: rectOfCart(i), text: bridge.faults.textOverride ?? (state.cart[i]!.explaining ? '取消讲解' : '讲解'), visible }
      }
      if (target.type === 'grantButton') {
        const i = state.grants.findIndex((g) => g.kind === target.kind && g.name.replace(/\s+/g, '') === target.name.replace(/\s+/g, ''))
        if (i < 0) return { found: false }
        return { found: true, rect: rectOfGrant(i), text: bridge.faults.textOverride ?? (state.grants[i]!.available ? '发放' : '已发放'), visible }
      }
      return { found: false }
    },
    async clickAt(rect, signal) {
      bridge.calls.push('click')
      bridge.hooks.beforeClick?.()
      if (signal?.aborted) throw new Error('已中止，没有发出点击')
      const x = rect.x + rect.width / 2
      const y = rect.y + rect.height / 2
      bridge.clicks.push({ x, y, at: now() })
      if (bridge.faults.noop) return
      if (bridge.faults.ignoreFirstClicks && bridge.clicks.length <= bridge.faults.ignoreFirstClicks) return
      if (bridge.faults.delayMs) setTimeout(() => applyClick(x, y), bridge.faults.delayMs)
      else applyClick(x, y)
    }
  }
  return bridge
}
