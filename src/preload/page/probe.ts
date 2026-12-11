/**
 * 页面探查：把当前页面的“按钮和结构清单”整理出来，用来给真实中控台写规则。只在开发时用，对页面只读。
 *
 * 不导出的内容：cookie、本地存储、输入框里的值、网址里的参数、图片和链接地址。
 * 页面上的文字只有“界面文字”原样保留（按钮、标题、表头、标签，以及在页面上重复出现 3 次以上的短文字，
 * 比如“库存”“讲解中”）；其余文字（商品名、用户名、评论、手机号……）只保留形状：
 * 汉字换成“汉”、字母换成“a”，数字一律换成 9。
 */
import { collectChunks, isDisabled, type Chunk } from './dom'
import type { Geometry } from './geometry'
import { squash } from './text'

export interface ProbeNode {
  tag: string
  role?: string
  /** 这个元素直接包含的文字（已脱敏） */
  text?: string
  children?: ProbeNode[]
}

export interface ProbeButton {
  /** 按钮文字（界面文字，数字已换成 9） */
  text: string
  count: number
  disabledCount: number
  tag: string
  role?: string
  /** 从 body 到按钮的层级：标签名（带 role 和“第几个同类”） */
  path: string
  /** 离它最近的区域标题 */
  nearestHeading?: string
  /** 它所在的“一行”的结构（最多给 2 个例子） */
  rowSamples: ProbeNode[]
}

export interface PageInventory {
  /** 清单格式版本 */
  format: 1
  at: string
  /** 只有协议、域名和路径，不带参数 */
  url: string
  title: string
  viewport: { width: number; height: number }
  /** 像标题的文字，按页面顺序 */
  headings: string[]
  buttons: ProbeButton[]
  /** 输入框：只有类型和旁边的提示文字，没有值 */
  inputs: { type: string; label?: string; path: string }[]
  /** 页面里有没有 iframe（预加载脚本读不到 iframe 里面） */
  iframes: number
  notes: string[]
}

const INTERACTIVE = 'button, a, [role="button"], [role="tab"], [role="menuitem"], [role="switch"], [role="checkbox"]'
const HEADING = 'h1, h2, h3, h4, h5, h6, [role="heading"], [role="tab"], th, label, legend'
const MAX_BUTTON_GROUPS = 200
const MAX_UI_TEXT = 12

/** 数字一律换成 9（序号、价格、人数、手机号都不原样导出） */
const maskDigits = (text: string): string => text.replace(/\d/g, '9')

/** 只保留形状：汉字 → 汉，字母 → a，数字 → 9，标点和货币符号保留 */
export function maskText(text: string): string {
  const shaped = text.replace(/[一-鿿]/g, '汉').replace(/[A-Za-z]/g, 'a').replace(/\d/g, '9')
  return shaped.length > 24 ? `${shaped.slice(0, 24)}…（共 ${shaped.length} 字）` : shaped
}

function describe(el: Element): string {
  const role = el.getAttribute('role')
  const tag = el.tagName.toLowerCase()
  const parent = el.parentElement
  let nth = ''
  if (parent) {
    const same = Array.from(parent.children).filter((c) => c.tagName === el.tagName)
    if (same.length > 1) nth = `:nth(${same.indexOf(el) + 1}/${same.length})`
  }
  return `${tag}${role ? `[role=${role}]` : ''}${nth}`
}

function pathOf(el: Element): string {
  const parts: string[] = []
  for (let node: Element | null = el; node && node.tagName !== 'BODY' && node.tagName !== 'HTML'; node = node.parentElement) parts.unshift(describe(node))
  return parts.slice(-10).join(' > ')
}

export function probePage(doc: Document, location: { origin: string; pathname: string; protocol: string }, geometry: Geometry): PageInventory {
  const body = doc.body
  const chunks: Chunk[] = body ? collectChunks(body, geometry.rendered) : []

  // 界面文字 = 交互元素 / 标题上的字，或者重复出现 3 次以上的短文字
  const frequency = new Map<string, number>()
  for (const c of chunks) {
    const key = maskDigits(squash(c.text))
    frequency.set(key, (frequency.get(key) ?? 0) + 1)
  }
  const isUiText = (c: Chunk): boolean => {
    const key = maskDigits(squash(c.text))
    if (key.length > MAX_UI_TEXT) return false
    if (c.el.closest(INTERACTIVE) || c.el.closest(HEADING)) return true
    return (frequency.get(key) ?? 0) >= 3
  }
  const safeText = (c: Chunk): string => (isUiText(c) ? maskDigits(c.text) : maskText(c.text))

  const safeByElement = new Map<Element, string[]>()
  for (const c of chunks) {
    const list = safeByElement.get(c.el) ?? []
    list.push(safeText(c))
    safeByElement.set(c.el, list)
  }

  const toNode = (el: Element, depth: number): ProbeNode => {
    const node: ProbeNode = { tag: el.tagName.toLowerCase() }
    const role = el.getAttribute('role')
    if (role) node.role = role
    const text = safeByElement.get(el)
    if (text) node.text = text.join(' ')
    const kids = Array.from(el.children).filter((c) => geometry.rendered(c))
    if (kids.length > 0) {
      node.children = depth >= 6 ? [{ tag: `…（还有 ${kids.length} 个子元素）` }] : kids.slice(0, 12).map((k) => toNode(k, depth + 1))
      if (depth < 6 && kids.length > 12) node.children.push({ tag: `…（还有 ${kids.length - 12} 个子元素）` })
    }
    return node
  }

  const headingEls = body ? Array.from(body.querySelectorAll(HEADING)).filter((el) => geometry.rendered(el)) : []
  const headingText = (el: Element): string => maskDigits(squash(el.textContent)).slice(0, MAX_UI_TEXT * 2)
  const headings = [...new Set(headingEls.map(headingText).filter(Boolean))].slice(0, 200)

  const nearestHeading = (el: Element): string | undefined => {
    // 文档顺序上排在它前面、离它最近的标题
    let best: Element | undefined
    for (const h of headingEls) {
      if (h === el || el.contains(h)) continue
      if (h.compareDocumentPosition(el) & 4) best = h
      else break
    }
    return best ? headingText(best) : undefined
  }

  const buttonEls = body ? Array.from(body.querySelectorAll(INTERACTIVE)).filter((el) => geometry.rendered(el)) : []
  const groups = new Map<string, { els: Element[]; disabled: number }>()
  for (const el of buttonEls) {
    const text = maskDigits(squash(el.textContent))
    if (!text || text.length > MAX_UI_TEXT * 2) continue
    const g = groups.get(text) ?? { els: [], disabled: 0 }
    g.els.push(el)
    if (isDisabled(el)) g.disabled++
    groups.set(text, g)
  }

  const rowOf = (el: Element, siblings: Element[]): Element => {
    let node = el
    for (;;) {
      const parent = node.parentElement
      if (!parent || parent.tagName === 'BODY') break
      if (siblings.some((s) => s !== el && parent.contains(s))) break
      // 只有一个这样的按钮时没法靠“别的同类按钮”截断，最多往上 4 层
      if (siblings.length === 1 && depthBetween(el, parent) > 4) break
      node = parent
    }
    return node
  }

  const buttons: ProbeButton[] = [...groups.entries()].slice(0, MAX_BUTTON_GROUPS).map(([text, g]) => {
    const first = g.els[0]!
    const role = first.getAttribute('role')
    const heading = nearestHeading(first)
    return {
      text,
      count: g.els.length,
      disabledCount: g.disabled,
      tag: first.tagName.toLowerCase(),
      ...(role ? { role } : {}),
      path: pathOf(first),
      ...(heading ? { nearestHeading: heading } : {}),
      rowSamples: g.els.slice(0, 2).map((el) => toNode(rowOf(el, g.els), 0))
    }
  })

  const inputs = (body ? Array.from(body.querySelectorAll('input, textarea, select')) : [])
    .filter((el) => geometry.rendered(el))
    .slice(0, 100)
    .map((el) => {
      const label = el.getAttribute('aria-label') ?? el.getAttribute('placeholder')
      return { type: el.getAttribute('type') ?? el.tagName.toLowerCase(), ...(label ? { label: maskDigits(label).slice(0, 24) } : {}), path: pathOf(el) }
    })

  const viewport = geometry.viewport()
  return {
    format: 1,
    at: new Date().toISOString(),
    url: location.protocol === 'file:' ? `file://…${location.pathname.split('/').slice(-3).join('/')}` : `${location.origin}${location.pathname}`,
    title: maskDigits(doc.title).slice(0, 60),
    viewport,
    headings,
    buttons,
    inputs,
    iframes: doc.querySelectorAll('iframe').length,
    notes: [
      '只导出了界面文字和结构；商品名、用户名、评论等内容只保留形状（汉 / a / 9）。',
      '没有导出 cookie、本地存储、输入框的值、网址参数。'
    ]
  }
}

function depthBetween(el: Element, ancestor: Element): number {
  let depth = 0
  for (let node: Element | null = el; node && node !== ancestor; node = node.parentElement) depth++
  return depth
}
