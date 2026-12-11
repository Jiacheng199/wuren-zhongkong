/**
 * 测试工具：把假中控台页面（mock/zhongkong/index.html）装进 jsdom，并配一个假的“排版”。
 * jsdom 不会算元素位置，所以这里用一套简单的规则顶上：
 * 页面上的按钮从上到下每 60 像素一个，视口 1000×700，超出的要滚动才看得到；
 * 有遮挡弹窗时，任何位置最上面一层都是弹窗。
 */
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { JSDOM } from 'jsdom'
import type { Geometry } from './geometry'

const MOCK_HTML = readFileSync(resolve(__dirname, '../../../mock/zhongkong/index.html'), 'utf8')
const BUTTONS = 'button, [role="button"]'
/** 有位置的元素：按钮和输入框 */
const PLACED = 'button, [role="button"], input'
/** 盖在页面上面的层：遮挡弹窗、改价弹窗（原版）、改价抽屉（改版）。后出现的在上面 */
const OVERLAY = '.mask_J7, .mask_E1, .drawer-Zz1'
const VIEWPORT = { width: 1000, height: 700 }
const ROW_HEIGHT = 60

export interface MockApi {
  state: {
    online: number
    explaining: number
    clicks: number
    saves: number
    editing: number
    overlay: boolean
    cart: { index: number; title: string; price: number; stock: number }[]
    comments: { user: string; text: string }[]
  }
  addComment(user: string, text: string): void
  setOnline(n: number): void
  closeOverlay(): void
  openEdit(index: number): void
  closeEdit(): void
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
  close(): void
}

/** search 例子：'variant=v2&fault=covered'。默认加 static=1，页面不会自己刷评论 */
export function loadMock(search = ''): MockPage {
  const query = ['static=1', search].filter(Boolean).join('&')
  const dom = new JSDOM(MOCK_HTML, { url: `file:///opt/wzk/mock/zhongkong/index.html?${query}`, runScripts: 'dangerously', pretendToBeVisual: true })
  const window = dom.window as unknown as Window
  const document = window.document
  let scrollY = 0

  const absoluteTop = (el: Element): number | undefined => {
    const all = Array.from(document.querySelectorAll(PLACED))
    const owner = el.closest(PLACED)
    const i = owner ? all.indexOf(owner) : -1
    return i < 0 ? undefined : 40 + i * ROW_HEIGHT
  }

  const geometry: Geometry = {
    rect(el) {
      const top = absoluteTop(el)
      if (top === undefined) return { x: 0, y: -scrollY, width: 10, height: 10 }
      return { x: 800, y: top - scrollY, width: 80, height: 30 }
    },
    viewport: () => VIEWPORT,
    topElementAt(x, y) {
      const overlays = Array.from(document.querySelectorAll(OVERLAY))
      const overlay = overlays[overlays.length - 1]
      for (const el of Array.from(document.querySelectorAll(PLACED))) {
        const r = geometry.rect(el)
        if (x >= r.x && x < r.x + r.width && y >= r.y && y < r.y + r.height) {
          // 有遮挡层时，只有层里面的元素点得到
          if (overlay && !overlay.contains(el)) return overlay
          return el.firstElementChild ?? el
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
      const top = absoluteTop(el)
      if (top !== undefined) scrollY = Math.max(0, top - VIEWPORT.height / 2)
    },
    looksClickable: (el) => el.matches('button, a, [role="button"]')
  }

  return {
    dom,
    window,
    document,
    mock: (window as unknown as { __mock: MockApi }).__mock,
    geometry,
    scrollY: () => scrollY,
    buttons: (text) => Array.from(document.querySelectorAll(BUTTONS)).filter((el) => (el.textContent ?? '').replace(/\s+/g, '') === text),
    close: () => dom.window.close()
  }
}

/** 模拟运营用鼠标点了一下（jsdom 里只能用脚本触发，所以测试里把“是不是真实点击”的判断换掉） */
export function userClick(page: MockPage, el: Element, at?: { x: number; y: number }): void {
  const r = page.geometry.rect(el)
  const Mouse = (page.window as unknown as { MouseEvent: typeof MouseEvent }).MouseEvent
  el.dispatchEvent(new Mouse('click', { bubbles: true, cancelable: true, clientX: at?.x ?? r.x + r.width / 2, clientY: at?.y ?? r.y + r.height / 2 }))
}
