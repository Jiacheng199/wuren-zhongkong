/**
 * 测试用的假页面桥：内存里放一份“页面”，点击按坐标落到对应的按钮上。
 * 可以打开各种故障：点击没反应、反应慢、按钮被遮住、按钮文字不对。
 */
import type { CartItem, GrantItem, LocateResult, PageSnapshot, Rect } from '@shared/adapter'
import type { FormState, LocateTargetEx } from '../../preload/page/protocol'
import type { FlashBridge } from './flash'

export interface FakePage {
  page: PageSnapshot['page']
  loggedIn: boolean
  cart: CartItem[]
  grants: GrantItem[]
  /** 改价窗口 */
  form: { open: boolean; cartIndex: number; price: string; stock: string; focused?: 'price' | 'stock' }
}

export interface FakeBridge extends FlashBridge {
  state: FakePage
  /** 点到了什么（'edit:3'、'price'、'stock'、'save'、'cancel'、'explain:3'、'grant:0'），按顺序 */
  hits: string[]
  /** 发出去的按键（字符或功能键名），按顺序 */
  keys: string[]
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
    /** 点“改价”没反应（窗口不出现） */
    openNoop?: boolean
    /** 改价窗口里显示的是另一个商品 */
    formShowsIndex?: number
    /** 点输入框拿不到输入焦点 */
    noFocus?: boolean
    /** 输入框填不进去（按键没效果） */
    inputLocked?: boolean
    /** 每个字符被输入两次 */
    doubleType?: boolean
    /** 点“保存”没反应 */
    saveNoop?: boolean
    /** 点“保存”后窗口关了，但价格库存没变 */
    saveStale?: boolean
    /** 点“保存”后只有价格变了，库存没变 */
    saveDropsStock?: boolean
    /** 点“取消”没反应 */
    cancelNoop?: boolean
    /** 页面上没有“改价”按钮（没有规则，或者平台改版） */
    noEditButton?: boolean
  }
  /** 每次 getSnapshot / locate 返回前调用，测试用它在特定时刻做事（比如中止） */
  hooks: { beforeSnapshot?: (n: number) => void; beforeLocate?: () => void; beforeClick?: () => void; beforeKey?: (key: string) => void; afterHit?: (hit: string) => void }
}

const rectOfCart = (i: number): Rect => ({ x: 800, y: 100 + i * 60, width: 80, height: 30 })
const rectOfGrant = (i: number): Rect => ({ x: 800, y: 1000 + i * 60, width: 80, height: 30 })
const rectOfEdit = (i: number): Rect => ({ x: 700, y: 100 + i * 60, width: 60, height: 30 })
const FORM_RECTS = {
  price: { x: 400, y: 2000, width: 200, height: 30 },
  stock: { x: 400, y: 2060, width: 200, height: 30 },
  cancel: { x: 500, y: 2120, width: 60, height: 30 },
  save: { x: 600, y: 2120, width: 60, height: 30 }
} satisfies Record<string, Rect>

export function createFakeBridge(now: () => number = Date.now): FakeBridge {
  const state: FakePage = {
    page: 'liveConsole',
    loggedIn: true,
    cart: [1, 2, 3, 4, 5].map((n) => ({ cartIndex: n, productId: `p${n}`, title: `商品 ${n}`, price: 99, stock: 10, explaining: false })),
    grants: [
      { kind: 'luckyBag', name: '开场福袋', available: true },
      { kind: 'luckyBag', name: '下播福袋', available: false },
      { kind: 'coupon', name: '满 99 减 10 券', available: true }
    ],
    form: { open: false, cartIndex: 0, price: '', stock: '' }
  }
  let snapshots = 0

  const hit = (name: string): void => {
    bridge.hits.push(name)
    bridge.hooks.afterHit?.(name)
  }
  const applyClick = (x: number, y: number): void => {
    const inside = (r: Rect): boolean => x >= r.x && x < r.x + r.width && y >= r.y && y < r.y + r.height
    const form = state.form
    if (form.open) {
      // 改价窗口开着时，窗口后面的按钮点不到
      if (inside(FORM_RECTS.price) || inside(FORM_RECTS.stock)) {
        const field = inside(FORM_RECTS.price) ? 'price' : 'stock'
        hit(field)
        if (!bridge.faults.noFocus) form.focused = field
      } else if (inside(FORM_RECTS.cancel)) {
        hit('cancel')
        if (!bridge.faults.cancelNoop) form.open = false
      } else if (inside(FORM_RECTS.save)) {
        hit('save')
        if (bridge.faults.saveNoop) return
        const item = state.cart.find((c) => c.cartIndex === form.cartIndex)
        if (item && !bridge.faults.saveStale) {
          item.price = Number(form.price)
          if (!bridge.faults.saveDropsStock) item.stock = Number(form.stock)
        }
        form.open = false
      }
      return
    }
    const ei = bridge.faults.noEditButton ? -1 : state.cart.findIndex((_c, i) => inside(rectOfEdit(i)))
    if (ei >= 0) {
      const item = state.cart[ei]!
      hit(`edit:${item.cartIndex}`)
      if (bridge.faults.openNoop) return
      state.form = { open: true, cartIndex: bridge.faults.formShowsIndex ?? item.cartIndex, price: (item.price ?? 0).toFixed(2), stock: String(item.stock ?? 0) }
      return
    }
    const ci = state.cart.findIndex((_c, i) => inside(rectOfCart(i)))
    if (ci >= 0) {
      hit(`explain:${state.cart[ci]!.cartIndex}`)
      const wasOn = state.cart[ci]!.explaining
      state.cart.forEach((c) => (c.explaining = false))
      state.cart[ci]!.explaining = !wasOn
      return
    }
    const gi = state.grants.findIndex((_g, i) => inside(rectOfGrant(i)))
    if (gi >= 0) hit(`grant:${gi}`)
    if (gi >= 0 && state.grants[gi]!.available) state.grants[gi]!.available = false
  }
  const key = (name: string): void => {
    bridge.hooks.beforeKey?.(name)
    bridge.keys.push(name)
    const form = state.form
    if (!form.open || !form.focused || bridge.faults.inputLocked) return
    // 简化：光标总在末尾，所以 Backspace 删最后一个字，Delete 没有可删的
    if (name === 'Backspace') form[form.focused] = form[form.focused].slice(0, -1)
    else if (name.length === 1) form[form.focused] += bridge.faults.doubleType ? name + name : name
  }

  const bridge: FakeBridge = {
    state,
    clicks: [],
    hits: [],
    keys: [],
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
    async locate(target: LocateTargetEx): Promise<LocateResult> {
      bridge.calls.push('locate')
      bridge.hooks.beforeLocate?.()
      if (bridge.faults.locateThrows) throw new Error('页面 3000 毫秒内没有回答（page:locate）')
      if (target.type === 'formField' || target.type === 'formButton') {
        if (!state.form.open) return { found: false }
        const name = target.type === 'formField' ? target.field : target.button
        if (name !== 'price' && name !== 'stock' && name !== 'save' && name !== 'cancel') return { found: false }
        const text = name === 'price' || name === 'stock' ? state.form[name] : (bridge.faults.textOverride ?? (name === 'save' ? '保存' : '取消'))
        return { found: true, rect: FORM_RECTS[name], text, visible: !bridge.faults.covered }
      }
      // 改价窗口开着时，后面的按钮被挡住
      const visible = !bridge.faults.covered && !state.form.open
      if (target.type === 'cartButton') {
        const i = state.cart.findIndex((c) => c.cartIndex === target.cartIndex)
        if (i < 0 || bridge.faults.noEditButton || target.button !== 'editPrice') return { found: false }
        return { found: true, rect: rectOfEdit(i), text: bridge.faults.textOverride ?? '改价', visible }
      }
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
    },
    async readForm(): Promise<FormState> {
      bridge.calls.push('readForm')
      const form = state.form
      if (!form.open) return { open: false, info: {}, fields: {}, buttons: {} }
      const item = state.cart.find((c) => c.cartIndex === form.cartIndex)
      return {
        open: true,
        info: { index: `${form.cartIndex} 号`, title: item?.title },
        fields: {
          price: { found: true, value: form.price, focused: form.focused === 'price', editable: true },
          stock: { found: true, value: form.stock, focused: form.focused === 'stock', editable: true }
        },
        buttons: { save: { found: true, enabled: true }, cancel: { found: true, enabled: true } }
      }
    },
    async typeText(text, signal) {
      for (const ch of text) {
        if (signal?.aborted) throw new Error('已中止，没有再发出点击或按键')
        key(ch)
      }
    },
    async pressKey(name, times = 1, signal) {
      for (let i = 0; i < times; i++) {
        if (signal?.aborted) throw new Error('已中止，没有再发出点击或按键')
        key(name)
      }
    }
  }
  return bridge
}
