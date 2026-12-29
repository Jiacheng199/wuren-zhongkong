/**
 * 测试工具：把假中控台页面（mock/zhongkong/index.html）装进 jsdom，并配一个假的“排版”。
 * jsdom 不会算元素位置，所以这里用一套简单的规则顶上：
 * 页面上的按钮从上到下每 60 像素一个，视口 1000×700，超出的要滚动才看得到；
 * 有遮挡弹窗时，任何位置最上面一层都是弹窗。
 *
 * 虚拟列表（?listHeight=…）另有一套：列表区域固定在屏幕上 (300, 100) 起、宽 700、高 listHeight；
 * 行的位置 = 页面给它写的 top − 列表滚动了多少；滚出列表区域的部分点不到。行里的按钮从左到右排开。
 * 这时列表以外的按钮排在左边（x = 100），不和列表区域重叠。
 *
 * 多行输入框（评论回复框、给主播发消息的框）单独排在最左边一列（x = 10，宽 80，高 60，从 y = 40 起每 100 像素一个），
 * 不跟着页面滚动，也不占按钮的位置。
 */
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { JSDOM } from 'jsdom'
import type { Geometry } from './geometry'

const MOCK_HTML = readFileSync(resolve(__dirname, '../../../mock/zhongkong/index.html'), 'utf8')
const BUTTONS = 'button, [role="button"]'
/** 有位置的元素：按钮和输入框 */
const PLACED = 'button, [role="button"], input'
/** 盖在页面上面的层：遮挡弹窗、改价弹窗（原版）、改价抽屉（改版）、长时间未操作保护弹窗。后出现的在上面 */
const OVERLAY = '.mask_J7, .mask_E1, .drawer-Zz1, .auxo-modal-wrap'
const VIEWPORT = { width: 1000, height: 700 }
const ROW_HEIGHT = 60
/** 虚拟列表在假排版里的位置 */
const VLIST = { x: 300, y: 100, width: 700 }
const VLIST_SCROLLER = '.rl-vscroll'
const VLIST_ROW = '.rl-vscroll [role="button"][style]'
/** 多行输入框在假排版里的位置 */
const TEXTAREA = { x: 10, y: 40, width: 80, height: 60, gap: 100 }

export interface MockApi {
  state: {
    online: number
    explaining: number
    clicks: number
    /** 每点一次“弹出讲解卡”记下是几号 */
    pops: number[]
    saves: number
    editing: number
    overlay: boolean
    idleModal: boolean
    idleModalSticky?: boolean
    cart: { index: number; title: string; price: number; stock: number }[]
    comments: { user: string; text: string }[]
    /** 从回复框发出去的评论 */
    replies: string[]
    /** 发给主播看板的消息 */
    hostMessages: string[]
    /** 左边的悬停菜单收到几次“鼠标离开”、被点了几次 */
    menuLeaves: number
    menuClicks: number
  }
  replyBox(): HTMLTextAreaElement | null
  hostBox(): HTMLTextAreaElement | null
  menuOpen(): boolean
  addComment(user: string, text: string): void
  setOnline(n: number): void
  openOverlay(): void
  closeOverlay(): void
  setIdleModal(on: boolean, opts?: { sticky?: boolean }): void
  openEdit(index: number): void
  closeEdit(): void
  /** 虚拟列表：滚到指定位置（模拟运营自己滚动列表） */
  scrollListTo(px: number): number
  listScrollTop(): number
  /** fault=popdisabled：让变灰的“弹出讲解卡”恢复 */
  enablePop(): void
  /** “滚到底才加载”的列表（loadDelay=manual）：有没有等着的加载、让它现在加载 */
  loadPending(): boolean
  flushLoad(): boolean
  /** count：现在加载了几个（“滚到底才加载”的列表会变多）；total：一共几个 */
  list: { rowHeight: number; height: number; count: number; total: number }
}

export interface MockPage {
  dom: JSDOM
  window: Window
  document: Document
  mock: MockApi
  geometry: Geometry
  /** 假排版当前滚到了哪里 */
  scrollY(): number
  /** 按文字找页面上的按钮（测试里代替“运营看着页面找按钮”） */
  buttons(text: string): Element[]
  /**
   * 在这个点上滚一下滚轮（deltaY > 0 是往下滚，单位像素）。点在虚拟列表区域里滚的是列表，否则滚整个页面；
   * 被弹窗挡住就不起作用。返回实际滚动了多少。
   */
  wheel(point: { x: number; y: number }, deltaY: number): number
  close(): void
}

/** search 例子：'variant=v2&fault=covered'。默认加 static=1，页面不会自己刷评论 */
export function loadMock(search = ''): MockPage {
  const query = ['static=1', search].filter(Boolean).join('&')
  const dom = new JSDOM(MOCK_HTML, { url: `file:///opt/wzk/mock/zhongkong/index.html?${query}`, runScripts: 'dangerously', pretendToBeVisual: true })
  const window = dom.window as unknown as Window
  const document = window.document
  let scrollY = 0

  const mock = (window as unknown as { __mock: MockApi }).__mock
  const scroller = (): HTMLElement | null => document.querySelector(VLIST_SCROLLER)
  const listHeight = (): number => mock.list?.height ?? 0
  /** 虚拟列表里的行（el 自己是行，或者在行里面） */
  const vRowOf = (el: Element): HTMLElement | null => (scroller() ? (el.closest(VLIST_ROW) as HTMLElement | null) : null)
  const vRowRect = (row: HTMLElement): { x: number; y: number; width: number; height: number } => ({
    x: VLIST.x,
    y: VLIST.y + parseFloat(row.style.top) - mock.listScrollTop(),
    width: VLIST.width,
    height: parseFloat(row.style.height)
  })
  /** 行里的按钮和输入框：从左到右一个挨一个 */
  const vPlacedRect = (row: HTMLElement, el: Element): { x: number; y: number; width: number; height: number } => {
    const inRow = Array.from(row.querySelectorAll(PLACED))
    const r = vRowRect(row)
    return { x: VLIST.x + 20 + inRow.indexOf(el) * 70, y: r.y + r.height / 2 - 15, width: 60, height: 30 }
  }
  const inList = (x: number, y: number): boolean => !!scroller() && x >= VLIST.x && x < VLIST.x + VLIST.width && y >= VLIST.y && y < VLIST.y + listHeight()
  const inside = (r: { x: number; y: number; width: number; height: number }, x: number, y: number): boolean => x >= r.x && x < r.x + r.width && y >= r.y && y < r.y + r.height

  /** 列表以外的按钮和输入框 */
  const outerPlaced = (): Element[] => Array.from(document.querySelectorAll(PLACED)).filter((el) => !vRowOf(el))
  const absoluteTop = (el: Element): number | undefined => {
    const owner = el.closest(PLACED)
    const i = owner ? outerPlaced().indexOf(owner) : -1
    return i < 0 ? undefined : 40 + i * ROW_HEIGHT
  }
  /** 点到的元素：pointer-events: none 的点不到，点到的是外面那层（和浏览器一样） */
  const pointable = (el: Element): Element => {
    if ((el as HTMLElement).style?.pointerEvents === 'none') return el.parentElement ?? el
    return el.firstElementChild ?? el
  }
  const textareas = (): Element[] => Array.from(document.querySelectorAll('textarea'))
  const textareaRect = (el: Element): { x: number; y: number; width: number; height: number } | undefined => {
    const i = textareas().indexOf(el)
    return i < 0 ? undefined : { x: TEXTAREA.x, y: TEXTAREA.y + i * TEXTAREA.gap, width: TEXTAREA.width, height: TEXTAREA.height }
  }
  const overlayOf = (): Element | undefined => {
    const overlays = Array.from(document.querySelectorAll(OVERLAY))
    return overlays[overlays.length - 1]
  }

  const geometry: Geometry = {
    rect(el) {
      const area = textareaRect(el)
      if (area) return area
      if (el === scroller()) return { x: VLIST.x, y: VLIST.y, width: VLIST.width, height: listHeight() }
      const row = vRowOf(el)
      if (row) {
        if (el === row) return vRowRect(row)
        const owner = el.closest(PLACED)
        return owner && owner !== row ? vPlacedRect(row, owner) : vRowRect(row)
      }
      if (el.matches('.auxo-modal-wrap')) return { x: 0, y: 0, width: VIEWPORT.width, height: VIEWPORT.height }
      if (el.closest('.auxo-modal-wrap')) {
        const modal = el.closest('.auxo-modal-wrap')!
        const btns = Array.from(modal.querySelectorAll(PLACED))
        const idx = btns.indexOf(el)
        if (idx >= 0) return { x: Math.round(VIEWPORT.width / 2) - 40 + idx * 96, y: Math.round(VIEWPORT.height / 2) - 15, width: 80, height: 30 }
        return { x: Math.round(VIEWPORT.width / 2) - 180, y: Math.round(VIEWPORT.height / 2) - 100, width: 360, height: 200 }
      }
      const top = absoluteTop(el)
      if (top === undefined) return { x: 0, y: -scrollY, width: 10, height: 10 }
      return { x: scroller() ? 100 : 800, y: top - scrollY, width: 80, height: 30 }
    },
    viewport: () => VIEWPORT,
    topElementAt(x, y) {
      // 测试里这个调用非常多（读列表视野一次要几十次），所以每样东西只查一遍
      const overlay = overlayOf()
      const areas = textareas()
      for (let i = 0; i < areas.length; i++) {
        const el = areas[i]!
        if (inside({ x: TEXTAREA.x, y: TEXTAREA.y + i * TEXTAREA.gap, width: TEXTAREA.width, height: TEXTAREA.height }, x, y)) return overlay && !overlay.contains(el) ? overlay : el
      }
      const box = scroller()
      const outer = outerPlaced()
      const left = box ? 100 : 800
      if (overlay) {
        if (overlay.matches('.auxo-modal-wrap')) {
          const btns = Array.from(overlay.querySelectorAll(PLACED))
          for (let i = 0; i < btns.length; i++) {
            const el = btns[i]!
            const r = { x: Math.round(VIEWPORT.width / 2) - 40 + i * 96, y: Math.round(VIEWPORT.height / 2) - 15, width: 80, height: 30 }
            if (x >= r.x && x < r.x + r.width && y >= r.y && y < r.y + r.height) return pointable(el)
          }
          return overlay
        }
        for (let i = 0; i < outer.length; i++) {
          const el = outer[i]!
          if (!overlay.contains(el)) continue
          const r = { x: left, y: 40 + i * ROW_HEIGHT - scrollY, width: 80, height: 30 }
          if (x >= r.x && x < r.x + r.width && y >= r.y && y < r.y + r.height) return pointable(el)
        }
      }
      if (box && inList(x, y)) {
        if (overlay) return overlay
        // 列表里那一整层暂时不收点击（scrolllock）：点到的是外面的滚动容器
        if ((box.firstElementChild as HTMLElement | null)?.style.pointerEvents === 'none') return box
        for (const row of Array.from(box.querySelectorAll('[role="button"][style]')) as HTMLElement[]) {
          const r = vRowRect(row)
          if (!inside(r, x, y)) continue
          const placed = Array.from(row.querySelectorAll(PLACED))
          const hit = placed.find((_el, i) => inside({ x: VLIST.x + 20 + i * 70, y: r.y + r.height / 2 - 15, width: 60, height: 30 }, x, y))
          return hit ? pointable(hit) : row
        }
        return box
      }
      // 和 rect() 算的一样（第 i 个列表外的按钮在 40 + i × 行高），只是不再每个元素都重新查一遍列表
      for (let i = 0; i < outer.length; i++) {
        const el = outer[i]!
        const r = { x: left, y: 40 + i * ROW_HEIGHT - scrollY, width: 80, height: 30 }
        if (x >= r.x && x < r.x + r.width && y >= r.y && y < r.y + r.height) {
          // 有遮挡层时，只有层里面的元素点得到
          if (overlay && !overlay.contains(el)) return overlay
          return pointable(el)
        }
      }
      return overlay ?? document.body
    },
    rendered(el) {
      for (let node: Element | null = el; node; node = node.parentElement) {
        if (node.hasAttribute('hidden') || (node as HTMLElement).style?.display === 'none') return false
      }
      return true
    },
    scrollIntoView(el) {
      if (vRowOf(el)) return
      if (el.matches('.auxo-modal-wrap') || el.closest('.auxo-modal-wrap')) return
      const top = absoluteTop(el)
      if (top !== undefined) scrollY = Math.max(0, top - VIEWPORT.height / 2)
    },
    looksClickable: (el) => el.matches('button, a, [role="button"]'),
    scrollerOf(el) {
      const box = scroller()
      return box && box.contains(el) ? box : undefined
    },
    scrollBy(el, deltaY) {
      const box = scroller()
      if (box && box.contains(el)) {
        const before = mock.listScrollTop()
        return mock.scrollListTo(before + deltaY) - before
      }
      const before = scrollY
      scrollY = Math.min(Math.max(0, 40 + outerPlaced().length * ROW_HEIGHT - VIEWPORT.height), Math.max(0, scrollY + deltaY))
      return scrollY - before
    },
    scrollBox(el) {
      const box = scroller()
      if (box && box.contains(el)) return { top: mock.listScrollTop(), viewHeight: listHeight(), contentHeight: mock.list.count * mock.list.rowHeight, own: true }
      return { top: scrollY, viewHeight: VIEWPORT.height, contentHeight: 40 + outerPlaced().length * ROW_HEIGHT, own: false }
    }
  }

  return {
    dom,
    window,
    document,
    mock,
    geometry,
    scrollY: () => scrollY,
    buttons: (text) => Array.from(document.querySelectorAll(BUTTONS)).filter((el) => (el.textContent ?? '').replace(/\s+/g, '') === text),
    wheel(point, deltaY) {
      if (overlayOf()) return 0
      if (!inList(point.x, point.y)) {
        // 不在虚拟列表里：滚的是整个页面
        const before = scrollY
        scrollY = Math.min(Math.max(0, 40 + outerPlaced().length * ROW_HEIGHT - VIEWPORT.height), Math.max(0, scrollY + deltaY))
        return scrollY - before
      }
      const before = mock.listScrollTop()
      const moved = mock.scrollListTo(before + deltaY) - before
      // jsdom 改 scrollTop 不会派发滚动事件，这里补上（假页面的 scrolllock 靠它）
      const box = scroller()
      if (moved !== 0 && box) box.dispatchEvent(new (window as unknown as { Event: typeof Event }).Event('scroll'))
      return moved
    },
    close: () => dom.window.close()
  }
}

/** 模拟运营用鼠标点了一下（jsdom 里只能用脚本触发，所以测试里把“是不是真实点击”的判断换掉） */
export function userClick(page: MockPage, el: Element, at?: { x: number; y: number }): void {
  const r = page.geometry.rect(el)
  const Mouse = (page.window as unknown as { MouseEvent: typeof MouseEvent }).MouseEvent
  el.dispatchEvent(new Mouse('click', { bubbles: true, cancelable: true, clientX: at?.x ?? r.x + r.width / 2, clientY: at?.y ?? r.y + r.height / 2 }))
}
