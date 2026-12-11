/**
 * 在页面里按“文字 + 相邻关系”找东西的基本功：文字段、按文字找元素、圈区域、切行。
 * 全部只读。
 */
import type { RegionQuery, TextMatch } from './rules'
import { matchText, squash, tidy } from './text'

/** 页面上的一段文字（一个文字节点）和它所在的元素 */
export interface Chunk {
  el: Element
  /** 并掉多余空白后的文字 */
  text: string
}

const SHOW_TEXT = 4
const SKIP_TAGS = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE'])
const CLICKABLE = 'button, a, [role="button"], [role="tab"], [role="menuitem"]'
const HEADING_LIKE = 'h1, h2, h3, h4, h5, h6, [role="heading"], [role="tab"]'
/** 往上找“整个元素的文字”时，超过这个长度的元素不看（它是容器，不是按钮或标签） */
const MAX_LABEL_LENGTH = 40

export type RenderedFn = (el: Element) => boolean

/** 按页面顺序收集 root 里所有看得见的文字段 */
export function collectChunks(root: Element, rendered: RenderedFn): Chunk[] {
  const doc = root.ownerDocument
  const walker = doc.createTreeWalker(root, SHOW_TEXT)
  const chunks: Chunk[] = []
  const seen = new Map<Element, boolean>()
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const el = node.parentElement
    if (!el || SKIP_TAGS.has(el.tagName)) continue
    const text = tidy(node.nodeValue)
    if (!text) continue
    let ok = seen.get(el)
    if (ok === undefined) {
      ok = rendered(el)
      seen.set(el, ok)
    }
    if (ok) chunks.push({ el, text })
  }
  return chunks
}

/** 把匹配到的文字元素换成它外面那个“可点的元素”（如果有，并且文字一样） */
function promoteToClickable(el: Element, match: TextMatch): Element {
  const clickable = el.closest(CLICKABLE)
  if (clickable && clickable !== el && matchText(clickable.textContent ?? '', match)) return clickable
  return el
}

/**
 * 按文字找元素。对每段文字，依次看：它所在的元素、往上两层（比的是整个元素的文字，
 * 所以“讲解中”不会被当成“讲解”）；第一个符合的算数，再换成外面可点的元素。
 * 结果按页面顺序、去重。
 */
export function findByText(chunks: Chunk[], match: TextMatch, selector?: string): Element[] {
  const found = new Set<Element>()
  for (const chunk of chunks) {
    let hit: Element | undefined
    const ownLength = squash(chunk.el.textContent).length
    if (ownLength > MAX_LABEL_LENGTH) {
      // 文字直接散落在一个大容器里：只能按这一段文字本身来认
      if (matchText(chunk.text, match)) hit = chunk.el
    } else {
      let el: Element | null = chunk.el
      for (let depth = 0; depth < 3 && el && el.tagName !== 'BODY' && el.tagName !== 'HTML'; depth++, el = el.parentElement) {
        const full = el.textContent ?? ''
        if (full.length > MAX_LABEL_LENGTH * 4) break
        if (squash(full).length <= MAX_LABEL_LENGTH && matchText(full, match)) {
          hit = el
          break
        }
      }
    }
    if (!hit) continue
    hit = promoteToClickable(hit, match)
    if (selector) {
      const narrowed = hit.closest(selector)
      if (!narrowed) continue
      hit = narrowed
    }
    found.add(hit)
  }
  return [...found]
}

/** 找区域标题：符合文字的元素里，优先取“像标题的”（h1–h6、role=heading / tab），否则取页面上第一个 */
export function findHeading(chunks: Chunk[], query: RegionQuery): Element | undefined {
  const candidates = findByText(chunks, query.heading, query.selector)
  return candidates.find((el) => el.matches(HEADING_LIKE) || el.closest(HEADING_LIKE) !== null) ?? candidates[0]
}

/** 区域 = 从标题往上，不包含别的标题的最大一层 */
export function regionOf(heading: Element, otherHeadings: Element[]): Element {
  let node = heading
  for (;;) {
    const parent = node.parentElement
    if (!parent || parent.tagName === 'BODY' || parent.tagName === 'HTML') break
    if (otherHeadings.some((o) => o !== heading && parent.contains(o))) break
    node = parent
  }
  return node
}

/**
 * 行 = 从按钮往上，只包含这一个按钮、且不包含区域标题的最大一层（不超出区域）。
 * 返回的数组和 anchors 一一对应。
 */
export function rowsOf(anchors: Element[], root: Element, heading?: Element): Element[] {
  return anchors.map((anchor) => {
    let node = anchor
    for (;;) {
      const parent = node.parentElement
      if (!parent || parent === root || !root.contains(parent)) break
      if (heading && parent.contains(heading)) break
      if (anchors.some((a) => a !== anchor && parent.contains(a))) break
      node = parent
    }
    return node
  })
}

/** 没有按钮的列表：区域里“同一种标签的子元素最多”的容器，它的这些子元素就是各行 */
export function repeatedRows(root: Element, heading?: Element): Element[] {
  let best: Element[] = []
  const consider = (el: Element): void => {
    const groups = new Map<string, Element[]>()
    for (const child of Array.from(el.children)) {
      if (heading && child.contains(heading)) continue
      const list = groups.get(child.tagName) ?? []
      list.push(child)
      groups.set(child.tagName, list)
    }
    for (const list of groups.values()) if (list.length > best.length) best = list
  }
  consider(root)
  root.querySelectorAll('*').forEach(consider)
  return best.length >= 2 ? best : []
}

/** 元素是否被禁用：disabled 属性、aria-disabled，或样式名里带 disabled 这个词 */
export function isDisabled(el: Element): boolean {
  if ((el as HTMLButtonElement).disabled === true) return true
  if (el.getAttribute('aria-disabled') === 'true') return true
  if (el.closest('[disabled], [aria-disabled="true"]')) return true
  return /(^|[\s_-])disabled($|[\s_-])/i.test(el.getAttribute('class') ?? '')
}
