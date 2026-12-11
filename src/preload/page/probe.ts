/**
 * 页面探查：把当前页面的“按钮和结构清单”整理出来，用来给真实中控台写规则。只在开发时用，对页面只读。
 *
 * 不导出的内容：cookie、本地存储、网址里的参数、图片和链接地址。
 * 输入框里的值只导出形状（比如序号框是“9”），密码框连形状也不导出。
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
  /** 属性的名字（不带值；class、style 不列）。用来找 data-xxx、aria-xxx 这类稳定的记号 */
  attrs?: string[]
  /** 输入框：类型 */
  type?: string
  /** 输入框：当前值的形状（汉 / a / 9），密码框不导出 */
  valueShape?: string
  /** 输入框的提示文字、元素的 aria-label / title（已脱敏） */
  hint?: string
  /** 是否被禁用 */
  disabled?: true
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

/** 页面上“一排长得一样的东西”（商品行、评论行……）：不靠按钮，按“同一种子元素重复很多次”找出来 */
export interface ProbeRepeat {
  /** 容器的层级 */
  path: string
  /** 重复的子元素是什么标签（带 role） */
  child: string
  count: number
  nearestHeading?: string
  /** 前 2 个子元素的完整结构 */
  samples: ProbeNode[]
}

export interface PageInventory {
  /** 清单格式版本 */
  format: 2
  at: string
  /** 只有协议、域名和路径，不带参数 */
  url: string
  title: string
  viewport: { width: number; height: number }
  /** 像标题的文字，按页面顺序 */
  headings: string[]
  buttons: ProbeButton[]
  /** 重复的行（最多 12 组，按重复次数从多到少） */
  repeats: ProbeRepeat[]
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
/** 一个例子里最多导出多少层、每层多少个子元素、一共多少个元素（商品行要能完整导出来） */
const MAX_DEPTH = 24
const MAX_CHILDREN = 40
const MAX_NODES = 800
const MAX_REPEATS = 12
const MIN_REPEAT = 3
const SKIP_ATTRS = new Set(['class', 'style', 'id', 'href', 'src', 'srcset', 'value', 'd', 'points', 'viewbox', 'xmlns', 'fill', 'stroke', 'width', 'height'])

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

  /**
   * 属性里的提示文字。输入框的 placeholder 是界面文字，留着（数字换成 9）；
   * 按钮上很短的 aria-label 也留着；其余（title、链接上的 aria-label……可能是商品名）只留形状。
   */
  const hintOf = (el: Element): string | undefined => {
    const placeholder = squash(el.getAttribute('placeholder'))
    if (placeholder) return maskDigits(placeholder).slice(0, 40)
    const aria = squash(el.getAttribute('aria-label'))
    if (aria) return el.tagName !== 'A' && el.matches(INTERACTIVE) && aria.length <= MAX_UI_TEXT ? maskDigits(aria) : maskText(aria)
    const title = squash(el.getAttribute('title'))
    return title ? maskText(title) : undefined
  }

  const toNode = (el: Element, depth: number, budget: { left: number }): ProbeNode => {
    budget.left--
    const tag = el.tagName.toLowerCase()
    const node: ProbeNode = { tag }
    const role = el.getAttribute('role')
    if (role) node.role = role
    const text = safeByElement.get(el)
    if (text) node.text = text.join(' ')
    const attrs = el.getAttributeNames().filter((n) => !SKIP_ATTRS.has(n.toLowerCase()) && n !== 'role' && n !== 'type')
    if (attrs.length > 0) node.attrs = attrs.slice(0, 12)
    if (tag === 'input' || tag === 'textarea' || tag === 'select') {
      const type = (el.getAttribute('type') ?? (tag === 'input' ? 'text' : tag)).toLowerCase()
      node.type = type
      // 值只留形状；密码框、隐藏框什么都不留
      if (!['password', 'hidden', 'file'].includes(type)) node.valueShape = maskText(String((el as HTMLInputElement).value ?? ''))
    }
    const hint = hintOf(el)
    if (hint) node.hint = hint
    if (isDisabled(el)) node.disabled = true
    // svg 里面是图形，不用往下看
    if (tag === 'svg') return node
    const kids = Array.from(el.children).filter((c) => geometry.rendered(c))
    if (kids.length > 0) {
      if (depth >= MAX_DEPTH || budget.left <= 0) node.children = [{ tag: `…（还有 ${kids.length} 个子元素）` }]
      else {
        node.children = []
        for (const k of kids.slice(0, MAX_CHILDREN)) {
          if (budget.left <= 0) break
          node.children.push(toNode(k, depth + 1, budget))
        }
        if (node.children.length < kids.length) node.children.push({ tag: `…（还有 ${kids.length - node.children.length} 个子元素）` })
      }
    }
    return node
  }
  const sample = (el: Element): ProbeNode => toNode(el, 0, { left: MAX_NODES })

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
      rowSamples: g.els.slice(0, 2).map((el) => sample(rowOf(el, g.els)))
    }
  })

  // 重复的行：一个容器里同一种子元素（标签和 role 都一样）出现 3 次以上
  const repeatGroups: { parent: Element; kids: Element[] }[] = []
  for (const parent of body ? [body, ...Array.from(body.querySelectorAll('*'))] : []) {
    if (parent.closest('svg') || !geometry.rendered(parent)) continue
    const byKind = new Map<string, Element[]>()
    for (const child of Array.from(parent.children)) {
      if (!geometry.rendered(child)) continue
      const kind = `${child.tagName}|${child.getAttribute('role') ?? ''}`
      const list = byKind.get(kind) ?? []
      list.push(child)
      byKind.set(kind, list)
    }
    for (const kids of byKind.values()) {
      // 只有带子元素的才像“行”；纯文字的重复（面包屑、标签）不算
      if (kids.length >= MIN_REPEAT && kids.filter((k) => k.children.length > 0).length >= MIN_REPEAT) repeatGroups.push({ parent, kids })
    }
  }
  repeatGroups.sort((a, b) => b.kids.length - a.kids.length)
  const repeats: ProbeRepeat[] = repeatGroups.slice(0, MAX_REPEATS).map(({ parent, kids }) => {
    const first = kids[0]!
    const role = first.getAttribute('role')
    const heading = nearestHeading(first)
    return {
      path: pathOf(parent),
      child: `${first.tagName.toLowerCase()}${role ? `[role=${role}]` : ''}`,
      count: kids.length,
      ...(heading ? { nearestHeading: heading } : {}),
      samples: kids.slice(0, 2).map(sample)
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
    format: 2,
    at: new Date().toISOString(),
    url: location.protocol === 'file:' ? `file://…${location.pathname.split('/').slice(-3).join('/')}` : `${location.origin}${location.pathname}`,
    title: maskDigits(doc.title).slice(0, 60),
    viewport,
    headings,
    buttons,
    repeats,
    inputs,
    iframes: doc.querySelectorAll('iframe').length,
    notes: [
      '只导出了界面文字和结构；商品名、用户名、评论等内容只保留形状（汉 / a / 9）。',
      '没有导出 cookie、本地存储、网址参数；输入框的值只有形状，密码框没有导出。'
    ]
  }
}

function depthBetween(el: Element, ancestor: Element): number {
  let depth = 0
  for (let node: Element | null = el; node && node !== ancestor; node = node.parentElement) depth++
  return depth
}
