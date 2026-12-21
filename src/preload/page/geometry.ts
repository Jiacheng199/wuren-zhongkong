/**
 * 元素的位置和可见性。单独抽出来是因为单元测试环境（jsdom）没有排版，要换成假的。
 * 坐标都是相对视口左上角的 CSS 像素。
 */
import type { Rect } from '@shared/adapter'

export interface Geometry {
  rect(el: Element): Rect
  viewport(): { width: number; height: number }
  /** 这个点上最上面一层的元素（被弹窗挡住时会是弹窗） */
  topElementAt(x: number, y: number): Element | null
  /** 元素有没有被渲染出来（display:none、visibility:hidden 都算没有） */
  rendered(el: Element): boolean
  /** 把元素滚到可视区中间。只滚动，不改页面内容 */
  scrollIntoView(el: Element): void
  /** 看起来能不能点：按钮、链接、带 role 的元素，或者鼠标移上去是“手型 / 禁止”的元素 */
  looksClickable(el: Element): boolean
  /**
   * 这个元素所在的、能上下滚动的那一层（往上找第一个内容比自己高、并且允许滚动的容器；找不到就是整个页面）的滚动位置。
   * 只读。虚拟列表只画出屏幕附近的行，要靠它知道“前后还有没有没画出来的”。
   */
  scrollBox(el: Element): ScrollBox
  /**
   * 把这个元素所在的、能上下滚动的那一层（和 scrollBox 找的是同一层）往下滚 deltaY 像素（负数往上），返回实际滚了多少。
   * 和 scrollIntoView 一样只挪动位置、不触发任何业务动作。只在主进程发的滚轮事件不起作用时才用
   * （软件窗口被别的窗口完全挡住、最小化时，页面不处理滚轮）。
   */
  scrollBy(el: Element, deltaY: number): number
  /**
   * 这个元素所在的、能上下滚动的那一层容器（和 scrollBox 找的是同一层）；没有单独的容器（跟着整个页面滚）就是 undefined。
   * 只读。用来知道“列表露在屏幕里的是哪一块”。
   */
  scrollerOf(el: Element): Element | undefined
  /** 收集可能被滚动的祖先容器（含页面根滚动元素）当前的横纵向滚动位置，供隐藏工作页返回可见前还原 */
  captureScroll?(el: Element): ScrollSnapshot[]
  /** 还原先前记录的滚动容器横纵向位置，返回实际还原的容器数 */
  restoreScroll?(saved: readonly ScrollSnapshot[]): number
}

export interface ScrollSnapshot {
  node: Element
  left: number
  top: number
}

export interface ScrollBox {
  /** 已经往下滚了多少 */
  top: number
  /** 这一层露出来的高度 */
  viewHeight: number
  /** 里面内容的总高度 */
  contentHeight: number
  /** 是不是找到了一个单独能滚的容器（false = 没找到，给的是整个页面的滚动位置） */
  own: boolean
}

const CLICKABLE = 'button, a, [role="button"], [role="tab"], [role="menuitem"]'

export function browserGeometry(win: Window): Geometry {
  const isScrollOverflow = (v: string): boolean => v === 'auto' || v === 'scroll' || v === 'overlay'
  /** 往上找第一个内容比自己高、并且允许上下滚动的容器 */
  const scroller = (el: Element): Element | undefined => {
    for (let node = el.parentElement; node && node !== win.document.documentElement && node !== win.document.body; node = node.parentElement) {
      if (node.scrollHeight <= node.clientHeight + 1) continue
      if (isScrollOverflow(win.getComputedStyle(node).overflowY)) return node
    }
    return undefined
  }
  const horizontalClipped = (el: Element): boolean => {
    const r = el.getBoundingClientRect()
    if (r.left < 0 || r.right > win.innerWidth) return true
    for (let node = el.parentElement; node && node !== win.document.documentElement && node !== win.document.body; node = node.parentElement) {
      if (node.scrollWidth <= node.clientWidth + 1) continue
      if (!isScrollOverflow(win.getComputedStyle(node).overflowX)) continue
      const nr = node.getBoundingClientRect()
      if (r.left < nr.left || r.right > nr.right) return true
    }
    return false
  }
  const verticalClipped = (el: Element): boolean => {
    const r = el.getBoundingClientRect()
    if (r.top < 0 || r.bottom > win.innerHeight) return true
    const box = scroller(el)
    if (box) {
      const nr = box.getBoundingClientRect()
      if (r.top < nr.top || r.bottom > nr.bottom) return true
    }
    return false
  }
  return {
    rect(el) {
      const r = el.getBoundingClientRect()
      return { x: r.left, y: r.top, width: r.width, height: r.height }
    },
    viewport: () => ({ width: win.innerWidth, height: win.innerHeight }),
    topElementAt: (x, y) => win.document.elementFromPoint(x, y),
    rendered(el) {
      const check = (el as Element & { checkVisibility?: (o?: object) => boolean }).checkVisibility
      if (typeof check === 'function') return check.call(el, { visibilityProperty: true })
      return el.getClientRects().length > 0
    },
    scrollIntoView(el) {
      const hClip = horizontalClipped(el)
      const vClip = verticalClipped(el)
      el.scrollIntoView({ block: vClip || !hClip ? 'center' : 'nearest', inline: hClip ? 'center' : 'nearest', behavior: 'instant' })
    },
    looksClickable(el) {
      if (el.matches(CLICKABLE)) return true
      const cursor = win.getComputedStyle(el).cursor
      return cursor === 'pointer' || cursor === 'not-allowed'
    },
    scrollBox(el) {
      const node = scroller(el)
      if (node) return { top: node.scrollTop, viewHeight: node.clientHeight, contentHeight: node.scrollHeight, own: true }
      const page = win.document.scrollingElement ?? win.document.documentElement
      return { top: page.scrollTop, viewHeight: win.innerHeight, contentHeight: page.scrollHeight, own: false }
    },
    scrollerOf: (el) => scroller(el),
    scrollBy(el, deltaY) {
      const node = scroller(el) ?? win.document.scrollingElement ?? win.document.documentElement
      const before = node.scrollTop
      node.scrollTo({ top: before + deltaY, behavior: 'instant' })
      return node.scrollTop - before
    },
    captureScroll(el) {
      const out: ScrollSnapshot[] = []
      const seen = new Set<Element>()
      const push = (node: Element | null | undefined): void => {
        if (!node || seen.has(node)) return
        seen.add(node)
        out.push({ node, left: node.scrollLeft, top: node.scrollTop })
      }
      for (let node = el.parentElement; node && node !== win.document.documentElement && node !== win.document.body; node = node.parentElement) {
        const style = win.getComputedStyle(node)
        const canY = node.scrollHeight > node.clientHeight + 1 && (isScrollOverflow(style.overflowY) || style.overflowY === 'hidden')
        const canX = node.scrollWidth > node.clientWidth + 1 && (isScrollOverflow(style.overflowX) || style.overflowX === 'hidden')
        if (canY || canX) push(node)
      }
      push(win.document.scrollingElement ?? win.document.documentElement)
      return out
    },
    restoreScroll(saved) {
      let restored = 0
      for (const { node, left, top } of saved) {
        if (!node.isConnected) continue
        if (node.scrollLeft !== left || node.scrollTop !== top) {
          node.scrollTo({ left, top, behavior: 'instant' })
          restored++
        }
      }
      return restored
    }
  }
}

export function centerOf(rect: Rect): { x: number; y: number } {
  return { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 }
}
