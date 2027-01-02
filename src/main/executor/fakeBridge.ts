/**
 * 测试用的假页面桥：内存里放一份“页面”，点击按坐标落到对应的按钮上。
 * 可以打开各种故障：点击没反应、反应慢、按钮被遮住、按钮文字不对。
 */
import type { CartItem, GrantItem, LocateResult, PageSnapshot, Rect } from '@shared/adapter'
import type { CartView, FormState, InputState, LocateTargetEx, PageSnapshotEx } from '../../preload/page/protocol'
import type { FlashBridge } from './flash'
import type { ReplyBridge } from './reply'

export interface FakePage {
  page: PageSnapshot['page']
  loggedIn: boolean
  cart: CartItem[]
  grants: GrantItem[]
  /** 改价窗口 */
  form: { open: boolean; cartIndex: number; price: string; stock: string; focused?: 'price' | 'stock' }
  /**
   * 虚拟列表：只画出 cart 里从第 top 个开始的 size 行，其余的行“不存在”（读不到、找不到、点不到）。
   * 不设就是全部画出来。
   */
  window?: { top: number; size: number }
  /** 运营上一次自己动页面（滚轮、按下鼠标）的时间；没动过是 undefined */
  operatorInputAt?: number
  /** 评论区：回复框、“给主播发消息”的输入框、评论列表 */
  reply: {
    /** 回复框里的字 */
    value: string
    /** “给主播发消息”的输入框里的字 */
    host: string
    /** 输入焦点在哪个框上 */
    focus?: 'reply' | 'host'
    comments: { user: string; text: string }[]
    /** 从回复框发出去的评论 */
    sent: string[]
    /** 运营一共动过几次页面 */
    operatorInputCount: number
  }
}

export interface FakeBridge extends Omit<FlashBridge, 'pressKey'>, ReplyBridge {
  /** 每次 insertText 送进去的文字，按顺序 */
  inserts: string[]
  getSnapshot(): Promise<PageSnapshotEx>
  cartView(options?: { passive?: boolean }): Promise<CartView>
  /** deltaY > 0 往下滚（像素）。一行 60 像素 */
  scrollAt(point: { x: number; y: number }, deltaY: number, signal?: AbortSignal): Promise<void>
  scrollCartBy(deltaY: number, signal?: AbortSignal): Promise<number>
  /** 发出去的滚轮（像素），按顺序 */
  scrolls: number[]
  /** 页面内滚动（后备）的每一次（像素），按顺序 */
  scriptScrolls: number[]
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
    /** 换讲解商品后，旧的一行过多久才灭，毫秒（这段时间新旧两行都亮着）。Infinity 是一直不灭 */
    overlapMs?: number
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
    /** 点“弹出讲解卡”之后讲解被关掉了 */
    popCancels?: boolean
    /** 页面上没有评论回复框 */
    replyMissing?: boolean
    /** 页面上有两个像评论回复框的输入框 */
    replyDuplicated?: boolean
    /** 回复框不能输入 */
    replyReadonly?: boolean
    /** 回复框的提示语换成这个 */
    replyPlaceholder?: string
    /** 点回复框，输入焦点却落在“给主播发消息”的输入框上 */
    focusGoesToHost?: boolean
    /** 回复框显示有焦点，但输入的字进了“给主播发消息”的输入框 */
    insertGoesToHost?: boolean
    /** 输入的字只进去前 N 个 */
    insertTruncate?: number
    /** 回车没反应（字留在框里） */
    enterNoop?: boolean
    /** 回车后框清空了，但评论列表里没有出现 */
    replyLost?: boolean
    /** 回车后过多久评论才出现在列表里，毫秒 */
    commentDelayMs?: number
    /** 回车后页面弹出来的平台提示 */
    tips?: string[]
    /** 回车后过多久才弹，毫秒 */
    tipsDelayMs?: number
    /** 读评论列表出错 */
    commentsDown?: boolean
    /** 滚轮没反应（列表不动）：软件窗口被挡住或最小化时就是这样 */
    scrollNoop?: boolean
    /** 页面内滚动也没反应 */
    scriptScrollNoop?: boolean
    /** 滚动后位置变了，但新的行画不出来（页面没有在刷新） */
    rowsFrozen?: boolean
    /** 列表被遮住，没有可以发滚轮的位置 */
    listCovered?: boolean
    /** 画出来的行都不在可视区，没有东西挡着，也没有可以发滚轮的位置 */
    listOffscreen?: boolean
    /** 读不到“到头了没有”（atStart / atEnd 都没有） */
    noEdgeInfo?: boolean
    /** 滚动后过多久新的行才画出来，毫秒 */
    renderDelayMs?: number
  }
  /** 每次 getSnapshot / locate 返回前调用，测试用它在特定时刻做事（比如中止） */
  hooks: {
    beforeSnapshot?: (n: number) => void
    beforeLocate?: () => void
    beforeClick?: () => void
    beforeKey?: (key: string) => void
    afterHit?: (hit: string) => void
    beforeScroll?: (n: number) => void
    /** 文字送进去之前 / 之后 */
    beforeInsert?: () => void
    afterInsert?: () => void
    /** 每次读回复框之前（n 从 1 开始，只数读回复框的次数） */
    beforeReadInput?: (n: number) => void
  }
}

const rectOfCart = (i: number): Rect => ({ x: 800, y: 100 + i * 60, width: 80, height: 30 })
const rectOfGrant = (i: number): Rect => ({ x: 800, y: 1000 + i * 60, width: 80, height: 30 })
const rectOfEdit = (i: number): Rect => ({ x: 700, y: 100 + i * 60, width: 60, height: 30 })
/** “弹出讲解卡”：只有正在讲解的那一行有，在“取消讲解”右边 */
const rectOfPop = (i: number): Rect => ({ x: 900, y: 100 + i * 60, width: 90, height: 30 })
const REPLY_RECT: Rect = { x: 50, y: 3000, width: 200, height: 60 }
const HOST_RECT: Rect = { x: 50, y: 3100, width: 200, height: 60 }
const REPLY_HINT = '回复观众或直接发评，enter一键发送'
const HOST_HINT = '输入消息，主播可在主播看板上看到，可输入互动提示'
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
    form: { open: false, cartIndex: 0, price: '', stock: '' },
    reply: { value: '', host: '', comments: [{ user: '小鹿', text: '3 号链接多少钱' }], sent: [], operatorInputCount: 0 }
  }
  let inputReads = 0
  let tips: string[] = []
  let snapshots = 0
  /** rowsFrozen 时：行没换，只是位置挪了这么多 */
  let frozenOffset = 0
  /** 已经画出来的行（虚拟列表时只有窗口里的）。i 是它在屏幕上排第几行，位置按 i 算 */
  const drawn = (): CartItem[] => (state.window ? state.cart.slice(state.window.top, state.window.top + state.window.size) : state.cart)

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
    if (inside(REPLY_RECT) && !bridge.faults.replyMissing) {
      hit('reply')
      state.reply.focus = bridge.faults.focusGoesToHost ? 'host' : 'reply'
      return
    }
    if (inside(HOST_RECT)) {
      hit('host')
      state.reply.focus = 'host'
      return
    }
    const ei = bridge.faults.noEditButton ? -1 : drawn().findIndex((_c, i) => inside(rectOfEdit(i)))
    if (ei >= 0) {
      const item = drawn()[ei]!
      hit(`edit:${item.cartIndex}`)
      if (bridge.faults.openNoop) return
      state.form = { open: true, cartIndex: bridge.faults.formShowsIndex ?? item.cartIndex, price: (item.price ?? 0).toFixed(2), stock: String(item.stock ?? 0) }
      return
    }
    const pi = drawn().findIndex((c, i) => c.explaining && inside(rectOfPop(i)))
    if (pi >= 0) {
      const item = drawn()[pi]!
      hit(`pop:${item.cartIndex}`)
      if (bridge.faults.popCancels) item.explaining = false
      return
    }
    const ci = drawn().findIndex((_c, i) => inside(rectOfCart(i)))
    if (ci >= 0) {
      const item = drawn()[ci]!
      hit(`explain:${item.cartIndex}`)
      const wasOn = item.explaining
      const off = (): void => state.cart.forEach((c) => c !== item && (c.explaining = false))
      if (!bridge.faults.overlapMs) off()
      else if (Number.isFinite(bridge.faults.overlapMs)) setTimeout(off, bridge.faults.overlapMs)
      item.explaining = !wasOn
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
    if (!form.open && state.reply.focus) {
      // 评论区的两个输入框：退格删最后一个字；回车只对回复框有用
      const box = state.reply.focus === 'reply' ? 'value' : 'host'
      if (name === 'Backspace') state.reply[box] = [...state.reply[box]].slice(0, -1).join('')
      return
    }
    if (!form.open || !form.focused || bridge.faults.inputLocked) return
    // 简化：光标总在末尾，所以 Backspace 删最后一个字，Delete 没有可删的
    if (name === 'Backspace') form[form.focused] = form[form.focused].slice(0, -1)
    else if (name.length === 1) form[form.focused] += bridge.faults.doubleType ? name + name : name
  }

  const bridge: FakeBridge = {
    state,
    clicks: [],
    scrolls: [],
    scriptScrolls: [],
    hits: [],
    inserts: [],
    keys: [],
    calls: [],
    faults: {},
    hooks: {},
    async getSnapshot() {
      bridge.calls.push('snapshot')
      bridge.hooks.beforeSnapshot?.(++snapshots)
      const explaining = drawn().find((c) => c.explaining)
      return {
        ...(state.window ? { cartPartial: true, cartTotalEstimate: state.cart.length } : {}),
        at: now(),
        url: 'file:///mock/zhongkong/index.html',
        page: state.page,
        loggedIn: state.loggedIn,
        live: true,
        cart: drawn().map((c) => ({ ...c })),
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
      if (target.type === 'input') {
        if (target.key === 'hostMessageInput') return { found: true, rect: HOST_RECT, text: HOST_HINT, visible }
        if (target.key !== 'commentInput' || bridge.faults.replyMissing || bridge.faults.replyDuplicated) return { found: false }
        return { found: true, rect: REPLY_RECT, text: bridge.faults.replyPlaceholder ?? REPLY_HINT, visible }
      }
      if (target.type === 'cartButton') {
        const i = drawn().findIndex((c) => c.cartIndex === target.cartIndex)
        if (i >= 0 && target.button === 'explainPop') {
          // 只有正在讲解的那一行有这个按钮
          if (!drawn()[i]!.explaining) return { found: false }
          return { found: true, rect: rectOfPop(i), text: bridge.faults.textOverride ?? '弹出讲解卡', visible }
        }
        if (i < 0 || bridge.faults.noEditButton || target.button !== 'editPrice') return { found: false }
        return { found: true, rect: rectOfEdit(i), text: bridge.faults.textOverride ?? '改价', visible }
      }
      if (target.type === 'explainButton') {
        const i = drawn().findIndex((c) => c.cartIndex === target.cartIndex)
        if (i < 0) return { found: false }
        return { found: true, rect: rectOfCart(i), text: bridge.faults.textOverride ?? (drawn()[i]!.explaining ? '取消讲解' : '讲解'), visible }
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
    async cartView(): Promise<CartView> {
      bridge.calls.push('cartView')
      const rows = drawn()
      const size = rows.length
      const top = state.window?.top ?? 0
      const noPoint = bridge.faults.listCovered || bridge.faults.listOffscreen
      return {
        rows: rows.map((c, i) => ({ cartIndex: c.cartIndex, rect: { x: 300, y: 100 + i * 60 - frozenOffset, width: 600, height: 60 }, visible: 'full' as const })),
        ...(noPoint || size === 0 ? {} : { wheelPoint: { x: 600, y: 100 + Math.floor(size / 2) * 60 + 30 } }),
        ...(noPoint ? { diag: { full: 0, partial: 0, hidden: size, tried: bridge.faults.listCovered ? 5 : 0, outside: 0, covered: bridge.faults.listCovered ? 5 : 0, window: { y: 100, height: 360 }, viewport: { width: 1000, height: 700 }, ownScroller: true } } : {}),
        visibleHeight: size * 60,
        rowHeight: 60,
        ...(state.window && !bridge.faults.noEdgeInfo ? { atStart: top === 0, atEnd: top + size >= state.cart.length } : {}),
        ...(state.window ? { scrollTop: top * 60 + frozenOffset } : {}),
        ...(state.operatorInputAt !== undefined ? { operatorInputAgoMs: Math.max(0, now() - state.operatorInputAt) } : {})
      }
    },
    async scrollAt(_point, deltaY, signal) {
      bridge.calls.push('scroll')
      bridge.hooks.beforeScroll?.(bridge.scrolls.length + 1)
      if (signal?.aborted) throw new Error('已中止，没有再发出滚动')
      bridge.scrolls.push(deltaY)
      if (bridge.faults.scrollNoop || !state.window) return
      if (bridge.faults.rowsFrozen) return void (frozenOffset += deltaY)
      const w = state.window
      const max = Math.max(0, state.cart.length - w.size)
      const next = Math.min(max, Math.max(0, w.top + Math.trunc(deltaY / 60)))
      if (bridge.faults.renderDelayMs) setTimeout(() => void (w.top = next), bridge.faults.renderDelayMs)
      else w.top = next
    },
    async scrollCartBy(deltaY, signal) {
      bridge.calls.push('scriptScroll')
      if (signal?.aborted) throw new Error('已中止，没有再发出滚动')
      bridge.scriptScrolls.push(deltaY)
      if (bridge.faults.scriptScrollNoop || !state.window) return 0
      const w = state.window
      const before = w.top
      w.top = Math.min(Math.max(0, state.cart.length - w.size), Math.max(0, w.top + Math.trunc(deltaY / 60)))
      return (w.top - before) * 60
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
    async readInput(key): Promise<InputState> {
      bridge.calls.push('readInput')
      const r = state.reply
      if (key === 'hostMessageInput') return { found: true, count: 1, value: r.host, focused: r.focus === 'host', editable: true, placeholder: HOST_HINT, tag: 'textarea', operatorInputCount: r.operatorInputCount }
      bridge.hooks.beforeReadInput?.(++inputReads)
      if (key !== 'commentInput' || bridge.faults.replyMissing) return { found: false, count: 0, operatorInputCount: r.operatorInputCount }
      if (bridge.faults.replyDuplicated) return { found: false, count: 2, operatorInputCount: r.operatorInputCount }
      // insertGoesToHost：回复框“看起来”有焦点
      const focused = r.focus === 'reply'
      return {
        found: true,
        count: 1,
        value: r.value,
        focused,
        editable: !bridge.faults.replyReadonly,
        placeholder: bridge.faults.replyPlaceholder ?? REPLY_HINT,
        tag: 'textarea',
        ...(!focused && r.focus === 'host' ? { focusedPlaceholder: HOST_HINT } : {}),
        operatorInputCount: r.operatorInputCount
      }
    },
    async readComments() {
      bridge.calls.push('readComments')
      if (bridge.faults.commentsDown) throw new Error('页面 3000 毫秒内没有回答')
      return state.reply.comments.map((c) => ({ ...c }))
    },
    async watchTips() {
      bridge.calls.push('watchTips')
      const mine: string[] = (tips = [])
      return async () => (mine === tips ? [...mine] : undefined)
    },
    async insertText(text, signal) {
      bridge.calls.push('insert')
      bridge.hooks.beforeInsert?.()
      if (signal?.aborted) throw new Error('已中止，没有再发出点击或按键')
      bridge.inserts.push(text)
      const r = state.reply
      const shown = bridge.faults.insertTruncate !== undefined ? [...text].slice(0, bridge.faults.insertTruncate).join('') : text
      if (bridge.faults.insertGoesToHost || r.focus === 'host') r.host += shown
      else if (r.focus === 'reply' && !bridge.faults.replyReadonly) r.value += shown
      bridge.hooks.afterInsert?.()
    },
    async pressEnter(signal, recheck) {
      bridge.calls.push('enter')
      bridge.hooks.beforeKey?.('Enter')
      if (recheck) await recheck()
      if (signal?.aborted) throw new Error('已中止，没有再发出点击或按键')
      bridge.keys.push('Enter')
      const watched = tips
      const pop = (): void => void watched.push(...(bridge.faults.tips ?? []))
      if (bridge.faults.tipsDelayMs) setTimeout(pop, bridge.faults.tipsDelayMs)
      else pop()
      const r = state.reply
      if (r.focus !== 'reply' || bridge.faults.enterNoop || r.value.trim() === '') return
      const text = r.value.trim()
      r.sent.push(text)
      r.value = ''
      hit('enter')
      if (bridge.faults.replyLost) return
      const appear = (): void => void r.comments.push({ user: '我的小店', text })
      if (bridge.faults.commentDelayMs) setTimeout(appear, bridge.faults.commentDelayMs)
      else appear()
    },
    async typeText(text, signal) {
      for (const ch of text) {
        if (signal?.aborted) throw new Error('已中止，没有再发出点击或按键')
        key(ch)
      }
    },
    async pressKey(name, times = 1, signal, recheck) {
      if (!signal?.aborted) await recheck?.()
      for (let i = 0; i < times; i++) {
        if (signal?.aborted) throw new Error('已中止，没有再发出点击或按键')
        key(name)
      }
    }
  }
  return bridge
}
