/**
 * 留意页面上弹出来的平台提示（RD-0104）：回复按了回车没发出去时，平台多半弹一句话，一两秒就没了，
 * 等 5 秒再去看已经看不到了，所以盯着页面的变化记。只读，不点。
 *
 * 真实的百应页面上只见过 auxo-modal 这个类名，提示用的什么类名没有证据：
 * 按同类组件库（antd 一类）的通用写法认，类名前缀不管，再加 role=alert。认多了不要紧，认漏了就看不到原因。
 * 商品、评论列表里的东西不算提示。
 *
 * 平时不干活：只在主进程要求留意的那几秒里，看新加进来的、文字变了的那几个元素，不扫整个页面。
 */
import { collectChunks, type RenderedFn } from './dom'

const TIP = [
  '[role="alert"]',
  '[class*="message-notice"]',
  '[class*="notification-notice"]',
  '[class*="form-item-explain"]',
  '[class*="toast" i]',
  '.arco-message',
  '.arco-notification'
].join(', ')
/** 比这还长的不是一句提示，是一整块内容 */
const MAX_CHARS = 200
const MAX_TIPS = 6

export interface TipWatch {
  /** 从现在起留意 ms 毫秒；之前记下的清掉。这时已经挂着的提示不算 */
  start(ms: number): void
  /** 页面变了。没在留意时马上返回 */
  see(changes: readonly MutationRecord[]): void
  read(): string[]
}

export function createTipWatch(deps: { document: Document; rendered: RenderedFn; now(): number; /** 商品、评论的各行 */ rows(): Element[] }): TipWatch {
  let until = 0
  let tips: string[] = []
  /** 开始留意时已经挂着的 */
  let before = new WeakMap<Element, string>()
  /** 看过了，是商品、评论里的东西 */
  let ignored = new WeakSet<Element>()

  const textOf = (el: Element): string => collectChunks(el, deps.rendered).map((c) => c.text).join(' ')
  /** 只有数字在变的（倒计时、人数）算同一句 */
  const shape = (text: string): string => text.replace(/\d+/g, '')

  function note(found: Element): void {
    let el = found
    for (let up = el.parentElement?.closest(TIP); up; up = up.parentElement?.closest(TIP)) el = up
    if (tips.length >= MAX_TIPS || ignored.has(el)) return
    const text = textOf(el)
    if (!text || text.length > MAX_CHARS || before.get(el) === shape(text) || tips.some((t) => shape(t).includes(shape(text)))) return
    if (deps.rows().some((row) => row.contains(el) || el.contains(row))) return void ignored.add(el)
    // 同一条提示先出来半句、再补全：只留全的
    tips = [...tips.filter((t) => !text.includes(t)), text]
  }

  return {
    start(ms) {
      until = deps.now() + ms
      tips = []
      before = new WeakMap()
      ignored = new WeakSet()
      deps.document.querySelectorAll(TIP).forEach((el) => before.set(el, shape(textOf(el))))
    },
    see(changes) {
      if (until === 0) return
      if (deps.now() >= until) {
        until = 0
        return
      }
      const found = new Set<Element>()
      for (const change of changes) {
        const target = change.target.nodeType === 1 ? (change.target as Element) : change.target.parentElement
        const around = target?.closest(TIP)
        if (around) found.add(around)
        for (const node of Array.from(change.addedNodes)) {
          if (node.nodeType !== 1) continue
          const el = node as Element
          if (el.matches(TIP)) found.add(el)
          else el.querySelectorAll(TIP).forEach((tip) => found.add(tip))
        }
      }
      found.forEach(note)
    },
    read: () => [...tips]
  }
}
