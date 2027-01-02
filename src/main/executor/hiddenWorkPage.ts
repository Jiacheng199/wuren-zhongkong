import type { BaseWindow, WebContents, WebContentsView } from 'electron'
import { matchesPageTarget, type CartItem } from '@shared/adapter'
import type { ActionRecord } from '@shared/types'
import type { PageSnapshotEx } from '../../preload/page/protocol'
import type { PageBridgeEx } from './bridge'
import type { CatalogRow } from './cartCatalog'
import { explainingRows, rowNames, type ExecutorBridge } from './executor'
import { settleExplain } from './pairedExplain'
import { assertDrawn, buttonMoved, coveredAtLast, PageNotReadyError } from './pageNotReady'
import { identityChanged, type WorkPageState } from './sameSessionGuard'

export const hiddenHint =
  '原直播页当前在前台显示（未隐藏），前台不会自动点击或滚动；百应页面暂未提供自动核验所需的账号、店铺或直播场次（无法核实账号、店铺或直播场次）。请点“开启后台运行”，或切到其他标签隐藏原页'

export function canRead(s: PageSnapshotEx) {
  return s.page === 'liveConsole' && s.loggedIn && s.live && !s.offline && !s.cartRestricted &&
    !s.missing.some(m => ['rules', 'cart', 'cart.index', 'cart.title'].includes(m))
}

/**
 * 动作进行中原页出了必须停掉全部的事，返回原因；只是商品列表这一下没读全，返回 undefined（RD-0087）。
 * 规则还没生效时什么都读不出来，不能据此说下播；页面真的重新加载由导航事件管。
 */
export function workPageFault(from: PageSnapshotEx, s: PageSnapshotEx): string | undefined {
  if (s.offline) return '直播工作页网络已断开'
  if (!s.loggedIn || s.page === 'login') return '直播工作页登录失效'
  if (s.url !== from.url) return '直播工作页已变化'
  if (s.missing.includes('rules')) return
  if (s.page !== 'liveConsole' || !s.live || identityChanged(from, s)) return '直播工作页已变化'
  return
}

export function unreadableHint(s: PageSnapshotEx): string {
  return s.cartRestricted ? '商品列表这会儿没读全，或者被搜索、筛选、排序过' : '商品列表这会儿没读全'
}

/** 点完以后列表一直读不全，最多接着等这么久（和执行器等回读的时间一样） */
const READBACK_SETTLE_MS = 3000

// Electron 隐藏原生视图时 document.visibilityState 仍可能是 visible。只信绑定的视图及这一次隐藏。
export function hiddenWorkPage(host: BaseWindow | undefined, front: WebContents, source: PageBridgeEx, interrupt: (visible: boolean) => void) {
  const view = host?.contentView.children.find(v => (v as WebContentsView).webContents === front)
  let hidden = !!view && !view.getVisible()
  let epoch = 0
  let position: number | undefined
  const attached = () => !!host && !!view && !host.isDestroyed() && !front.isDestroyed() &&
    host.contentView.children.includes(view) && !view.getVisible() && !front.isFocused() && !front.isLoadingMainFrame()
  const state = (): WorkPageState => {
    if (!host || !view || host.isDestroyed() || front.isDestroyed() || !host.contentView.children.includes(view)) return 'detached'
    if (front.isLoadingMainFrame()) return 'loading'
    if (view.getVisible() || !hidden) return 'visible'
    if (front.isFocused()) return 'focused'
    return 'ready'
  }
  const allowed = () => hidden && attached()
  const invalidate = () => { epoch++; position = undefined }
  const visibility = (visible: boolean, wait?: (cleanup: Promise<void>) => void) => {
    if (visible === !hidden) return
    const top = position
    invalidate()
    hidden = !visible
    interrupt(visible)
    if (!visible) return
    if (!wait || !attached()) return
    const token = epoch
    const before = Date.now() + 400
    // 标记旧输入失效后，等渲染端处理已发出的滚轮/定位滚动，再依次还原全部横纵向滚动容器与列表纵向位置。过期或再切页就放弃恢复。
    wait((async () => {
      await new Promise(resolve => setTimeout(resolve, 65))
      if (token !== epoch || !attached() || Date.now() >= before) return
      await source.restoreScroll?.(before)
      if (token !== epoch || !attached() || Date.now() >= before) return
      const state = await source.cartView({ passive: true })
      if (top === undefined || state.scrollTop === undefined || top === state.scrollTop ||
          token !== epoch || !attached() || Date.now() >= before) return
      await source.scrollCartBy(top - state.scrollTop, undefined, before)
      await source.cartView({ passive: true })
    })().catch(() => {}))
  }
  const events: NodeJS.EventEmitter = front
  events.on('wzk-work-page-visibility', visibility)
  return {
    allowed, state, invalidate,
    async lease() {
      const token = epoch
      const current = () => token === epoch && allowed()
      if (!current()) throw new PageNotReadyError(hiddenHint)
      if (position === undefined) {
        const box = await source.cartView({ passive: true })
        if (!current()) throw new PageNotReadyError(hiddenHint)
        position = box.scrollTop
      }
      return current
    },
    dispose() {
      hidden = false
      invalidate()
      events.off('wzk-work-page-visibility', visibility)
    }
  }
}

export type ExplainBaseline = Pick<CatalogRow, 'cartIndex' | 'productId' | 'pageRowId' | 'title'>

export interface OriginalExplainContext {
  previousExplain?: ExplainBaseline
  catalogRows?: readonly CatalogRow[]
  /** 接管中是否允许覆盖运营手动操作，默认 true（RD-0081） */
  overrideManualWhileRunning?: () => boolean
}

function matchesExplainRow(expected: ExplainBaseline, actual: Pick<CartItem, 'cartIndex' | 'productId' | 'pageRowId' | 'title'>): boolean {
  if (expected.cartIndex !== actual.cartIndex) return false
  if (expected.title && actual.title !== expected.title) return false
  if (expected.productId && actual.productId !== expected.productId) return false
  if (expected.pageRowId && actual.pageRowId !== expected.pageRowId) return false
  return true
}

function conflictsWithCatalog(catalogRows: readonly CatalogRow[] | undefined, actual: Pick<CartItem, 'cartIndex' | 'productId' | 'pageRowId' | 'title'>): boolean {
  if (!catalogRows || catalogRows.length === 0) return false
  const sameIndex = catalogRows.find(r => r.cartIndex === actual.cartIndex)
  if (sameIndex) {
    if (sameIndex.productId && actual.productId !== sameIndex.productId) return true
    if (sameIndex.pageRowId && actual.pageRowId !== sameIndex.pageRowId) return true
    if (sameIndex.title && actual.title !== sameIndex.title) return true
  }
  return catalogRows.some(r => r.cartIndex !== actual.cartIndex && (
    (actual.productId !== undefined && r.productId === actual.productId) ||
    (actual.pageRowId !== undefined && r.pageRowId === actual.pageRowId)
  ))
}

/** 原直播文档自行采集和执行，页内行号不会用于另一个页面。 */
export function originalExplain(
  source: PageBridgeEx,
  snap: PageSnapshotEx,
  record: ActionRecord,
  row: CatalogRow | undefined,
  check: () => void,
  verifyBrowser: () => Promise<void>,
  onInputSent?: () => void,
  context?: OriginalExplainContext
): ExecutorBridge {
  const n = record.cartIndex
  const pop = record.kind === 'explainPop'
  const overrideManual = () => context?.overrideManualWhileRunning ? context.overrideManualWhileRunning() : true
  if (!n) throw Error('讲解动作缺少商品序号，未执行')
  if (!row) throw Error(`目标商品 ${n} 号尚未在商品列表中读到（读表未全），等读全商品后再试`)
  if (!row.title || !(row.productId || row.pageRowId)) throw Error(`目标商品 ${n} 号缺少可核对的商品编号或页面行标识，未执行`)
  if ((record.productId && row.productId && record.productId !== row.productId) ||
      (record.pageTarget && !matchesPageTarget(record.pageTarget, row))) {
    throw Error(`目标商品 ${n} 号的商品编号、行标识或标题已变化，未执行`)
  }
  const initialRow = snap.currentExplainCartIndex === undefined
    ? undefined
    : snap.cart.find(r => r.cartIndex === snap.currentExplainCartIndex && r.explaining)
  let baselineExplain: ExplainBaseline | undefined = initialRow
    ? {
        cartIndex: initialRow.cartIndex,
        ...(initialRow.productId ? { productId: initialRow.productId } : {}),
        ...(initialRow.pageRowId ? { pageRowId: initialRow.pageRowId } : {}),
        title: initialRow.title
      }
    : snap.currentExplainCartIndex !== undefined
      ? { cartIndex: snap.currentExplainCartIndex, title: '' }
      : undefined
  let clicked = false
  const readOnce = async () => {
    check()
    const s = await source.getSnapshot()
    check()
    const fault = workPageFault(snap, s)
    if (fault) throw Error(fault)
    if (!canRead(s)) return s
    const matches = s.cart.filter(r => r.cartIndex === n || (row.productId ? r.productId === row.productId : r.pageRowId === row.pageRowId))
    if (matches.length > 1 || matches.some(r => r.cartIndex !== n || r.productId !== row.productId || r.pageRowId !== row.pageRowId || r.title !== row.title)) {
      throw Error('商品身份或排序变化，未继续操作')
    }
    return s
  }
  // 商品列表这一下没读全：等它读全。点之前读到新旧两行同时在讲：等它稳定；点完以后这种不在这里等，交给执行器的回读
  const readBefore = settleExplain(readOnce, s => !canRead(s) || explainingRows(s).length > 1)
  const readAfter = settleExplain(readOnce, s => !canRead(s), READBACK_SETTLE_MS)
  const getSnapshot = async (signal?: AbortSignal) => {
    const s = await (clicked ? readAfter : readBefore)(signal)
    if (!canRead(s)) throw new PageNotReadyError(unreadableHint(s))
    const explaining = explainingRows(s)
    const explainingRow = explaining[0]
    if (!clicked && explaining.length > 1) throw Error(`讲解状态变化，未继续操作（页面同时显示 ${rowNames(explaining)}在讲解）`)
    if (explainingRow?.cartIndex !== s.currentExplainCartIndex) throw Error('讲解状态变化，未继续操作')
    if (!overrideManual() && !clicked && s.currentExplainCartIndex !== undefined && s.currentExplainCartIndex !== n) {
      if (baselineExplain !== undefined) {
        if (!explainingRow || !matchesExplainRow(baselineExplain, explainingRow)) {
          throw Error('讲解状态变化，未继续操作')
        }
      } else {
        // 虚拟列表（或未显式标为完整列表的部分视图）滚动把原本离屏的在讲商品滚回视口时，
        // 若为切品（非续弹）且与切品前已知在讲商品及目录不冲突，首次锁定为本次动作基线；后续再变仍严格拦截。
        const wasOffscreen = snap.cartPartial !== false && !snap.cart.some(r => r.cartIndex === s.currentExplainCartIndex)
        if (pop || !wasOffscreen || !explainingRow) {
          throw Error('讲解状态变化，未继续操作')
        }
        const prev = context?.previousExplain
        if (prev) {
          const hasIdentity = !!(prev.productId || prev.pageRowId || prev.title)
          if (!hasIdentity || !matchesExplainRow(prev, explainingRow) || conflictsWithCatalog(context?.catalogRows, explainingRow)) {
            throw Error('讲解状态变化，未继续操作')
          }
        } else if (conflictsWithCatalog(context?.catalogRows, explainingRow)) {
          throw Error('讲解状态变化，未继续操作')
        }
        baselineExplain = {
          cartIndex: explainingRow.cartIndex,
          ...(explainingRow.productId ? { productId: explainingRow.productId } : {}),
          ...(explainingRow.pageRowId ? { pageRowId: explainingRow.pageRowId } : {}),
          title: explainingRow.title
        }
      }
    }
    return s
  }
  const button = pop
    ? { type: 'cartButton', cartIndex: n, button: 'explainPop', ...(record.pageTarget ? { pageTarget: record.pageTarget } : {}) } as const
    : { type: 'explainButton', cartIndex: n, ...(record.pageTarget ? { pageTarget: record.pageTarget } : {}) } as const
  // 定位阶段仅在已核实隐藏的工作页内允许安全滚入横向/纵向越界按钮并记录原位置；
  // 点击前重检严格保持 passive: true，绝不挪动页面，发现坐标或状态变化立即拒点。
  const locate = async () => {
    check()
    const found = await source.locate({ ...button, before: Date.now() + 200, trackScroll: true })
    check()
    return found
  }
  const locatePassive = () => { check(); return source.locate({ ...button, passive: true }) }
  return {
    getSnapshot, locate,
    leaveMouse: () => { check(); source.leaveMouse?.() },
    cartView: async () => {
      check()
      const view = await source.cartView({ passive: true, observeExplain: pop && record.reason.type === 'manual' })
      if (!overrideManual()) return view
      const { operatorInputAgoMs: _ignored, ...rest } = view
      return rest
    },
    // 这里的滚动是页面内滚动、不看落点：行都不在可视区时找行的代码照样可以往目标滚（见 ./seek）
    scrollsInPage: true,
    scrollAt: async (_point, delta, signal) => { check(); onInputSent?.(); await source.scrollCartBy(delta, signal, Date.now() + 200) },
    clickAt: (rect, signal) => source.clickAt(rect, signal, async () => {
      await verifyBrowser()
      const latest = await getSnapshot(signal)
      const item = latest.cart.find(r => r.cartIndex === n)
      const found = await locatePassive()
      check()
      if (!clicked && found.found && !found.visible && found.hidden === 'covered') {
        throw coveredAtLast(found.blockerKind)
      }
      assertDrawn(found)
      if (!clicked && pop && (!item || !item.explaining)) {
        throw Error(`${n} 号现在不在讲解中，没有点“弹出讲解卡”`)
      }
      if (clicked || !item || item.explaining !== pop || !found.found || found.disabled ||
          !found.rect || found.text?.trim() !== (pop ? '弹出讲解卡' : '讲解')) throw Error('讲解按钮或状态已变化，未点击')
      const moved = buttonMoved(rect, found)
      if (moved) throw moved
      if (!found.visible) throw Error('讲解按钮或状态已变化，未点击')
      clicked = true
      onInputSent?.()
    })
  }
}
