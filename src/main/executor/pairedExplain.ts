import type { CartItem } from '@shared/adapter'
import type { ActionRecord } from '@shared/types'
import type { LocateTargetEx, PageSnapshotEx } from '../../preload/page/protocol'
import type { PageBridgeEx } from './bridge'
import type { CatalogRow } from './cartCatalog'
import { formatRecheckCoveredMessage } from './blockerMessage'
import { explainingRows, sleep, type ExecutorBridge } from './executor'
import { assertDrawn, buttonMoved, PageNotReadyError } from './pageNotReady'

export function liveKey(snap: PageSnapshotEx): string | undefined {
  const id = snap.liveIdentity
  if (snap.cartRestricted || snap.offline || snap.page !== 'liveConsole' || !snap.live || !snap.loggedIn || !id?.account || !id.shop || !id.room) return
  return JSON.stringify([id.account, id.shop, id.room])
}

/** 只认是不是同一场。商品序号暂时断开、列表被筛选（cartRestricted）不算换场，由核对商品的地方拦 */
export function sessionKey(snap: PageSnapshotEx): string | undefined {
  return liveKey({ ...snap, cartRestricted: false })
}

/** 点之前等讲解状态稳定：一次动作总共最多等 1 秒。页面只认登记后 2 秒内的软件点击，不能再长 */
const SETTLE_MS = 1000
const SETTLE_POLL_MS = 100

/**
 * 切换商品时页面会短暂同时亮着新旧两行，这时不能点：点到正在讲解的商品会变成“取消讲解”。
 * 返回的函数会重读到 unclear 不成立为止；等不到、或者被接管了，就交回最后读到的，由调用方拒点。
 */
export function settleExplain<T>(read: () => Promise<T>, unclear: (value: T) => boolean, maxMs = SETTLE_MS): (signal?: AbortSignal) => Promise<T> {
  let left = maxMs
  return async signal => {
    let value = await read()
    while (unclear(value) && left > 0) {
      const from = Date.now()
      await sleep(SETTLE_POLL_MS, signal)
      if (signal?.aborted) break
      value = await read()
      left -= Math.max(SETTLE_POLL_MS, Date.now() - from)
    }
    return value
  }
}

/** 点完以后还没切换完的那一页：新旧两行都亮着，或者目标行只在另一页亮了。两页都切换完返回 undefined */
function switchingPage(front: PageSnapshotEx, back: PageSnapshotEx, n: number | undefined): PageSnapshotEx | undefined {
  const two = [back, front].find(p => explainingRows(p).length > 1)
  if (two) return two
  const a = front.cart.find(r => r.cartIndex === n)
  const b = back.cart.find(r => r.cartIndex === n)
  return a && b && a.explaining !== b.explaining ? (a.explaining ? back : front) : undefined
}

function sameProduct(a: CatalogRow | CartItem, b: CartItem): boolean {
  // pageRowId 只在单页内有效，两份页面之间必须有相同的平台商品编号。
  return !!a.productId && a.productId === b.productId && !!a.title && a.title === b.title
}

function offscreen(snap: PageSnapshotEx, index: number | undefined): boolean {
  return index !== undefined && !!snap.cartPartial && snap.currentExplainCartIndex === undefined &&
    !snap.missing.includes('cart') && !snap.missing.includes('cart.index') &&
    !snap.cart.some(r => r.cartIndex === index || r.explaining)
}

/** 两页独立读取。只接受本场已核实的商品，不把相同序号或相同标题当作同一商品。 */
export function checkPair(
  front: PageSnapshotEx,
  back: PageSnapshotEx,
  key: string,
  record: ActionRecord,
  cached?: CatalogRow,
  options?: { overrideManual?: boolean; clicked?: boolean }
): void {
  if (sessionKey(front) !== key || sessionKey(back) !== key) throw Error('两页账号、店铺或直播场次无法核对')
  if ([front, back].some(p => p.cartRestricted || p.missing.some(m => ['cart', 'cart.index', 'cart.title'].includes(m)))) throw Error('商品列表无法核实，请恢复全部商品和默认排序')
  const n = record.cartIndex
  const rows = front.cart.filter(r => r.cartIndex === n)
  const targets = back.cart.filter(r => r.cartIndex === n)
  if (!n || rows.length > 1 || targets.length > 1) throw Error('讲解商品序号不唯一')
  const a = rows[0] ?? (front.cartPartial && cached?.cartIndex === n ? cached : undefined)
  const b = targets[0]
  if (!a || !b) throw Error(`无法在两页核实 ${n} 号商品`)
  if (!a.productId || !b.productId) throw Error(`${n} 号缺少稳定商品编号，无法核实两页是否为同一商品`)
  if ([front, back].some(p => p.cart.some(r => r.cartIndex !== n && r.productId === b.productId))) throw Error('同一商品编号对应多个序号')
  if (!sameProduct(a, b) || (cached && !sameProduct(cached, b))) throw Error(`${n} 号在两页的商品编号或标题不一致`)
  if (record.pageTarget && (a.pageRowId !== record.pageTarget.rowId || a.title !== record.pageTarget.title)) throw Error('讲解商品已变化')
  if (record.productId && record.productId !== b.productId) throw Error('讲解商品编号不符')
  for (const page of [front, back]) {
    const active = explainingRows(page)
    if ((!options?.clicked && active.length > 1) || active[0]?.cartIndex !== page.currentExplainCartIndex) throw Error('页面讲解状态不明确')
  }
  // 点完以后两页先后变过来是正常的，由执行器接着等，不在这里判失败
  if (options?.clicked && switchingPage(front, back, n)) return
  if (rows[0] && rows[0].explaining !== b.explaining) throw Error('两页目标商品讲解状态不同步')
  const allowExplainDrift = options?.overrideManual === true && record.kind === 'explain'
  if (!allowExplainDrift) {
    const f = front.currentExplainCartIndex
    const g = back.currentExplainCartIndex
    if (f !== g && !((f === undefined && front.cartPartial && !front.cart.some(r => r.cartIndex === g)) ||
      (g === undefined && back.cartPartial && !back.cart.some(r => r.cartIndex === f)))) throw Error('两页正在讲解的商品不同步')
  }
}

/** 只把查行、定位、滚轮和一次讲解点击交给原执行器。评论、键盘、表单没有后台入口。 */
export function pairedBridge(
  front: Pick<PageBridgeEx, 'getSnapshot'>,
  back: Pick<PageBridgeEx, 'getSnapshot' | 'locate' | 'clickAt' | 'cartView' | 'scrollAt'>,
  key: string,
  record: ActionRecord,
  cached: CatalogRow | undefined,
  checkActive: () => void,
  startingPage?: PageSnapshotEx,
  previous?: CatalogRow,
  onInputSent?: () => void,
  overrideManualWhileRunning?: () => boolean
): ExecutorBridge & Pick<PageBridgeEx, 'locate'> {
  const overrideManual = () => overrideManualWhileRunning ? overrideManualWhileRunning() : true
  let target: LocateTargetEx | undefined
  let clicked = false
  /** 目标商品这一行。目录里没有时，用点击前两页核对过的那一行：点完前台正好滚走、没画出来，也能接着核对 */
  let known: CatalogRow | undefined = cached
  let initial = startingPage
  const pop = record.kind === 'explainPop'
  const readPages = settleExplain(async () => {
    checkActive()
    const pages = await Promise.all([front.getSnapshot(), back.getSnapshot()])
    checkActive()
    if (pages.some(p => sessionKey(p) !== key)) throw Error('后台讲解的登录状态或直播场次已变化')
    if (pages.some(p => p.cartRestricted)) throw new PageNotReadyError('商品列表无法核实，请恢复全部商品和默认排序')
    return pages
  }, pages => !clicked && pages.some(p => explainingRows(p).length > 1))
  const read = async (required = false, signal?: AbortSignal) => {
    const [a, b] = await readPages(signal)
    initial ??= a
    const allowOverride = overrideManual()
    if (!clicked && a.currentExplainCartIndex !== initial.currentExplainCartIndex && !offscreen(a, initial.currentExplainCartIndex)) {
      if (!(allowOverride && !pop)) {
        // 切品前，虚拟列表也可能重新画出正在讲解的旧商品。只接受指令开始前本场已核实的那一行。
        const n = pop ? record.cartIndex : previous?.cartIndex
        const id = pop ? record.productId ?? (cached?.cartIndex === n ? cached?.productId : undefined) : previous?.productId
        if (liveKey(initial) !== key || !offscreen(initial, n) || !id || a.currentExplainCartIndex !== n ||
            !a.cart.some(r => r.cartIndex === n && r.explaining && r.productId === id && (pop || r.title === previous?.title)) ||
            (!pop && !offscreen(b, n) && !b.cart.some(r => r.cartIndex === n && r.explaining && r.productId === id && r.title === previous?.title))) {
          throw Error('等待期间前台已切换讲解商品')
        }
      }
    }
    if (required || b.cart.some(r => r.cartIndex === record.cartIndex)) {
      checkPair(a, b, key, record, known, { overrideManual: allowOverride, clicked })
      const seen = a.cart.find(r => r.cartIndex === record.cartIndex)
      if (!known && seen) known = { cartIndex: seen.cartIndex, productId: seen.productId, pageRowId: seen.pageRowId, title: seen.title, seenAt: a.at }
    }
    // 点完以后只要有一页没切换完，就把那一页交给执行器，它会接着等
    return (clicked ? switchingPage(a, b, record.cartIndex) : undefined) ?? b
  }
  return {
    getSnapshot: signal => read(clicked, signal),
    cartView: async (o) => {
      checkActive()
      const view = await back.cartView(o)
      if (!overrideManual()) return view
      const { operatorInputAgoMs: _ignored, ...rest } = view
      return rest
    },
    scrollAt: (point, delta, signal) => {
      checkActive()
      return back.scrollAt(point, delta, signal, () => { checkActive(); onInputSent?.(); return true })
    },
    locate: async t => {
      target = t
      const found = await back.locate(t)
      if (found.hidden === 'covered') throw Error('后台讲解按钮被遮挡')
      return found
    },
    async clickAt(rect, signal) {
      const button = target
      if (!button || (pop ? button.type !== 'cartButton' || button.button !== 'explainPop' : button.type !== 'explainButton') ||
          !('cartIndex' in button) || button.cartIndex !== record.cartIndex || clicked) throw Error('后台拒绝重复或非讲解操作')
      await back.clickAt(rect, signal, async () => {
        const page = await read(true, signal)
        if ((page.currentExplainCartIndex === record.cartIndex) !== pop) {
          throw Error(pop ? `${record.cartIndex} 号现在不在讲解中，没有点“弹出讲解卡”` : '点击前讲解状态已变化')
        }
        const found = await back.locate(button)
        checkActive()
        if (found.found && !found.visible && found.hidden === 'covered') {
          throw Error(formatRecheckCoveredMessage(found.blockerKind, '讲解按钮'))
        }
        assertDrawn(found)
        if (!found.found || found.disabled || !found.rect || found.text?.trim() !== (pop ? '弹出讲解卡' : '讲解')) {
          throw Error('讲解按钮或状态已变化，未点击')
        }
        const moved = buttonMoved(rect, found)
        if (moved) throw moved
        if (!found.visible) throw Error('讲解按钮或状态已变化，未点击')
        clicked = true
        onInputSent?.()
      })
    }
  }
}
