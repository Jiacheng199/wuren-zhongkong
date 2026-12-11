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
}

const CLICKABLE = 'button, a, [role="button"], [role="tab"], [role="menuitem"]'

export function browserGeometry(win: Window): Geometry {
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
      el.scrollIntoView({ block: 'center', inline: 'nearest', behavior: 'instant' })
    },
    looksClickable(el) {
      if (el.matches(CLICKABLE)) return true
      const cursor = win.getComputedStyle(el).cursor
      return cursor === 'pointer' || cursor === 'not-allowed'
    }
  }
}

export function centerOf(rect: Rect): { x: number; y: number } {
  return { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 }
}
