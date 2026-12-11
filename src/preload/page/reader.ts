/**
 * 按规则读页面：读出 PageSnapshot、找元素位置、读评论、判断一次点击点的是什么。
 * 全部只读——唯一会“动”页面的是 locate 在需要时把元素滚进可视区。
 */
import type { CartItem, GrantItem, LocateResult, LocateTarget, PageRules, PageSnapshot } from '@shared/adapter'
import { collectChunks, findByText, findHeading, isDisabled, regionOf, repeatedRows, rowsOf, type Chunk } from './dom'
import { centerOf, type Geometry } from './geometry'
import type { ManualActionPayload, PageSnapshotEx, SetRulesResult } from './protocol'
import { RULE_KEYS, parseRuleSet, type ElementRule, type FieldRule, type FlagCondition, type ListRule, type RegionQuery, type Rule, type RuleSet } from './rules'
import { capture, literalsOf, matchText, parseDuration, parseNumber, squash } from './text'

export interface PageReaderDeps {
  document: Document
  /** 当前网址 */
  href: () => string
  geometry: Geometry
  now?: () => number
}

/** 列表里读出来的一行 */
export interface ReadRow {
  row: Element
  anchor?: Element
  /** 按钮上的文字（去掉空白） */
  anchorText: string
  fields: Record<string, string | undefined>
  flags: Record<string, boolean>
}

interface ListRead {
  /** 区域找到了没有（规则没写 within 时恒为 true） */
  regionFound: boolean
  rows: ReadRow[]
  /** 因为缺必需字段被丢掉的行里，缺的是哪些字段 */
  missingFields: Set<string>
  /** 页面上明确写着“空”的文字 */
  explicitlyEmpty: boolean
}

export interface RawComment {
  user: string
  text: string
}

export interface PageReader {
  setRules(rules: PageRules): SetRulesResult
  hasRules(): boolean
  snapshot(): PageSnapshotEx
  locate(target: LocateTarget): LocateResult
  /** 评论列表，旧的在前、新的在后 */
  readComments(): RawComment[]
  /** 这个元素（一次点击的目标）是不是购物车 / 福袋 / 券的按钮 */
  classify(target: Element): Omit<ManualActionPayload, 'at'> | null
}

/** 网址是否符合某个模式：默认按前缀；以 * 开头表示“包含后面这一段” */
export function matchUrl(url: string, patterns: string[] | undefined): boolean {
  return (patterns ?? []).some((p) => (p.startsWith('*') ? url.includes(p.slice(1)) : url.startsWith(p)))
}

export function createPageReader(deps: PageReaderDeps): PageReader {
  const { document: doc, geometry } = deps
  const now = deps.now ?? Date.now
  let rules: PageRules | undefined
  let ruleSet: RuleSet = {}
  let ruleErrors: string[] = []

  /** 一次读取里共用的东西：全页文字段、各区域 */
  interface Scan {
    chunks: Chunk[]
    headings: Map<string, Element | undefined>
  }

  function scan(): Scan {
    const body = doc.body
    const chunks = body ? collectChunks(body, geometry.rendered) : []
    const headings = new Map<string, Element | undefined>()
    for (const rule of Object.values(ruleSet)) {
      const within = 'within' in rule ? rule.within : undefined
      if (!within) continue
      const key = JSON.stringify(within)
      if (!headings.has(key)) headings.set(key, findHeading(chunks, within))
    }
    return { chunks, headings }
  }

  function region(s: Scan, within: RegionQuery | undefined): { found: boolean; root?: Element; heading?: Element } {
    if (!within) return { found: !!doc.body, root: doc.body ?? undefined }
    const heading = s.headings.get(JSON.stringify(within))
    if (!heading) return { found: false }
    const others = [...s.headings.values()].filter((h): h is Element => !!h)
    return { found: true, root: regionOf(heading, others), heading }
  }

  function readField(rowEl: Element, rowChunks: Chunk[], anchor: Element | undefined, field: FieldRule | FieldRule[]): string | undefined {
    for (const f of Array.isArray(field) ? field : [field]) {
      let value: string | undefined
      if (f.selector) {
        let candidates: Element[] = []
        try {
          candidates = Array.from(rowEl.querySelectorAll(f.selector))
        } catch {
          candidates = []
        }
        for (const el of candidates) {
          const raw = f.attr === 'value' ? String((el as HTMLInputElement).value ?? '') : f.attr ? (el.getAttribute(f.attr) ?? '') : (el.textContent ?? '')
          value = capture(raw.replace(/\s+/g, ' ').trim(), f.regex)
          if (value !== undefined) break
        }
      } else if (f.pick) {
        const texts = rowChunks.filter((c) => !anchor || !anchor.contains(c.el)).map((c) => c.text)
        const picked = f.pick === 'first' ? texts[0] : f.pick === 'last' ? texts[texts.length - 1] : texts.reduce<string | undefined>((a, b) => (a === undefined || b.length > a.length ? b : a), undefined)
        value = picked === undefined ? undefined : capture(picked, f.regex)
      } else {
        value = capture(rowChunks.map((c) => c.text).join(' '), f.regex)
      }
      if (value !== undefined) return value.trim()
    }
    return undefined
  }

  function readFlag(cond: FlagCondition, rowChunks: Chunk[], anchor: Element | undefined, anchorText: string): boolean {
    const results: boolean[] = []
    if (cond.anchorText) results.push(!!anchor && matchText(anchorText, cond.anchorText))
    if (cond.rowText) results.push(findByText(rowChunks, cond.rowText).some((el) => !anchor || !anchor.contains(el)))
    if (cond.anchorEnabled !== undefined) results.push(!!anchor && !isDisabled(anchor) === cond.anchorEnabled)
    if (results.length === 0) return false
    return cond.mode === 'any' ? results.some(Boolean) : results.every(Boolean)
  }

  function readList(s: Scan, key: string): ListRead | undefined {
    const rule = ruleSet[key]
    if (!rule || rule.kind !== 'list') return undefined
    return readListRule(s, rule)
  }

  function readListRule(s: Scan, rule: ListRule): ListRead {
    const out: ListRead = { regionFound: false, rows: [], missingFields: new Set(), explicitlyEmpty: false }
    const r = region(s, rule.within)
    if (!r.found || !r.root) return out
    out.regionFound = true
    const root = r.root
    const inRegion = rule.within ? s.chunks.filter((c) => root.contains(c.el)) : s.chunks
    if (rule.emptyText) out.explicitlyEmpty = findByText(inRegion, rule.emptyText).length > 0

    let anchors: (Element | undefined)[]
    let rowEls: Element[]
    if (rule.anchor) {
      // 行里的锚点必须“看起来能点”：状态文字可能和按钮文字一样（“已发放”），不能把它当按钮
      const found = findByText(inRegion, rule.anchor.text, rule.anchor.selector).filter((el) => geometry.looksClickable(el))
      anchors = found
      rowEls = rowsOf(found, root, r.heading)
    } else {
      rowEls = repeatedRows(root, r.heading)
      anchors = rowEls.map(() => undefined)
    }

    rowEls.forEach((rowEl, i) => {
      const anchor = anchors[i]
      const rowChunks = collectChunks(rowEl, geometry.rendered)
      const anchorText = anchor ? squash(anchor.textContent) : ''
      const fields: Record<string, string | undefined> = {}
      for (const [name, field] of Object.entries(rule.fields)) fields[name] = readField(rowEl, rowChunks, anchor, field)
      const lacking = (rule.requiredFields ?? []).filter((name) => fields[name] === undefined)
      if (lacking.length > 0) {
        lacking.forEach((name) => out.missingFields.add(name))
        return
      }
      const flags: Record<string, boolean> = {}
      for (const [name, cond] of Object.entries(rule.flags ?? {})) flags[name] = readFlag(cond, rowChunks, anchor, anchorText)
      out.rows.push({ row: rowEl, anchor, anchorText, fields, flags })
    })
    if (rule.newestFirst) out.rows.reverse()
    return out
  }

  function readValue(s: Scan, key: string): string | undefined {
    const rule = ruleSet[key]
    if (!rule || rule.kind !== 'value') return undefined
    const label = findByText(s.chunks, rule.label)[0]
    if (!label) return undefined
    const literals = literalsOf(rule.label)
    let el: Element | null = label
    for (let depth = 0; depth <= 3 && el && el.tagName !== 'BODY' && el.tagName !== 'HTML'; depth++, el = el.parentElement) {
      // 只看标签文字后面的部分，免得把标签前面或标签里的数字当成值
      const chunks = collectChunks(el, geometry.rendered)
      const start = chunks.findIndex((c) => label.contains(c.el))
      let rest = chunks.slice(Math.max(start, 0)).map((c) => c.text).join(' ')
      for (const lit of literals) {
        if (rest.includes(lit)) {
          rest = rest.slice(rest.indexOf(lit) + lit.length)
          break
        }
      }
      const value = capture(rest, rule.regex)
      if (value !== undefined) return value
    }
    return undefined
  }

  function readFlagRule(s: Scan, key: string): boolean {
    const rule = ruleSet[key]
    if (!rule || rule.kind !== 'flag') return false
    if (rule.within) {
      const r = region(s, rule.within)
      if (!r.root) return false
      const root = r.root
      return findByText(s.chunks.filter((c) => root.contains(c.el)), rule.text).length > 0
    }
    return findByText(s.chunks, rule.text).length > 0
  }

  function findElement(s: Scan, rule: ElementRule): Element | undefined {
    let chunks = s.chunks
    if (rule.within) {
      const r = region(s, rule.within)
      if (!r.root) return undefined
      const root = r.root
      chunks = chunks.filter((c) => root.contains(c.el))
    }
    return findByText(chunks, rule.text, rule.selector)[rule.nth ?? 0]
  }

  function pageKind(s: Scan, url: string): PageSnapshot['page'] {
    if (!rules) return 'other'
    if (matchUrl(url, rules.urlPatterns.login)) return 'login'
    if (readFlagRule(s, RULE_KEYS.login)) return 'login'
    if (matchUrl(url, rules.urlPatterns.liveConsole)) return 'liveConsole'
    if (matchUrl(url, rules.urlPatterns.shopAdmin)) return 'shopAdmin'
    return 'other'
  }

  const cartIndexOf = (row: ReadRow): number | undefined => {
    const n = parseNumber(row.fields['index'])
    return n !== undefined && Number.isInteger(n) ? n : undefined
  }

  function snapshot(): PageSnapshotEx {
    const url = deps.href()
    const snap: PageSnapshotEx = { at: now(), url, page: 'other', loggedIn: true, live: false, cart: [], grants: [], missing: [] }
    if (!rules) {
      snap.missing.push('rules')
      return snap
    }
    const s = scan()
    snap.page = pageKind(s, url)
    snap.loggedIn = snap.page !== 'login'
    if (snap.page !== 'liveConsole') return snap

    const missing = new Set<string>()
    // 写错被丢掉的规则：对应的功能读不了，要让自检知道
    for (const key of Object.keys(rules.rules ?? {})) if (!(key in ruleSet)) missing.add(key)

    snap.live = readFlagRule(s, RULE_KEYS.live)

    const checkList = (key: string): ReadRow[] => {
      const rule = ruleSet[key]
      const read = readList(s, key)
      if (!rule || rule.kind !== 'list' || !read) return []
      read.missingFields.forEach((f) => missing.add(`${key}.${f}`))
      // 一行都没读到：只有页面明确写着“空”才当它是空的，否则按“找不到”报（宁可多报，不要悄悄读成空）
      if (rule.required && (!read.regionFound || (read.rows.length === 0 && read.missingFields.size === 0 && !read.explicitlyEmpty))) missing.add(key)
      return read.rows
    }

    const cart: CartItem[] = []
    for (const row of checkList(RULE_KEYS.cart)) {
      const cartIndex = cartIndexOf(row)
      if (cartIndex === undefined) {
        missing.add('cart.index')
        continue
      }
      const item: CartItem = { cartIndex, title: row.fields['title'] ?? '', explaining: row.flags['explaining'] === true }
      if (row.fields['productId']) item.productId = row.fields['productId']
      const price = parseNumber(row.fields['price'])
      if (price !== undefined) item.price = price
      const stock = parseNumber(row.fields['stock'])
      if (stock !== undefined) item.stock = stock
      cart.push(item)
    }
    snap.cart = cart
    const explaining = cart.find((c) => c.explaining)
    if (explaining) snap.currentExplainCartIndex = explaining.cartIndex

    const grants: GrantItem[] = []
    for (const [key, kind] of [[RULE_KEYS.luckyBag, 'luckyBag'], [RULE_KEYS.coupon, 'coupon']] as const) {
      for (const row of checkList(key)) grants.push({ kind, name: row.fields['name'] ?? '', available: row.flags['available'] === true })
    }
    snap.grants = grants

    for (const key of [RULE_KEYS.onlineCount, RULE_KEYS.liveElapsed] as const) {
      const rule = ruleSet[key]
      if (!rule || rule.kind !== 'value') continue
      const raw = readValue(s, key)
      const value = key === RULE_KEYS.onlineCount ? parseNumber(raw) : parseDuration(raw)
      if (value === undefined) {
        if (rule.required) missing.add(key)
      } else if (key === RULE_KEYS.onlineCount) snap.onlineCount = Math.round(value)
      else snap.liveElapsedSec = value
    }

    const comments = ruleSet[RULE_KEYS.comments]
    if (comments?.kind === 'list' && comments.required && !readList(s, RULE_KEYS.comments)?.regionFound) missing.add(RULE_KEYS.comments)

    // 自定义的元素 / 开关规则里标了 required 的
    for (const [key, rule] of Object.entries(ruleSet)) {
      if (!rule.required || key in WELL_KNOWN) continue
      if (rule.kind === 'element' && !findElement(s, rule)) missing.add(key)
      if (rule.kind === 'flag' && !readFlagRule(s, key)) missing.add(key)
    }

    snap.missing = [...missing].sort()
    return snap
  }

  function resolveTarget(s: Scan, target: LocateTarget): Element | undefined {
    if (target.type === 'explainButton') {
      const rows = (readList(s, RULE_KEYS.cart)?.rows ?? []).filter((r) => cartIndexOf(r) === target.cartIndex)
      // 同一个序号出现两行：不知道该点哪个，就当没找到
      return rows.length === 1 ? rows[0]?.anchor : undefined
    }
    if (target.type === 'grantButton') {
      const key = target.kind === 'luckyBag' ? RULE_KEYS.luckyBag : RULE_KEYS.coupon
      const rows = (readList(s, key)?.rows ?? []).filter((r) => squash(r.fields['name']) === squash(target.name))
      return rows.length === 1 ? rows[0]?.anchor : undefined
    }
    const rule: Rule | undefined = ruleSet[target.key]
    return rule?.kind === 'element' ? findElement(s, rule) : undefined
  }

  function locate(target: LocateTarget): LocateResult {
    if (!rules) return { found: false }
    const el = resolveTarget(scan(), target)
    if (!el) return { found: false }
    const text = squash(el.textContent)
    if (!geometry.rendered(el)) return { found: true, text, visible: false }
    const inView = (p: { x: number; y: number }): boolean => {
      const v = geometry.viewport()
      return p.x >= 0 && p.y >= 0 && p.x < v.width && p.y < v.height
    }
    let rect = geometry.rect(el)
    if (!inView(centerOf(rect))) {
      geometry.scrollIntoView(el)
      rect = geometry.rect(el)
    }
    const center = centerOf(rect)
    const top = inView(center) ? geometry.topElementAt(center.x, center.y) : null
    // 可见 = 有大小、中心点在屏幕内、并且中心点最上面一层就是它自己（没被弹窗之类的东西挡住）
    const visible = rect.width > 0 && rect.height > 0 && !!top && (top === el || el.contains(top))
    return { found: true, rect, text, visible }
  }

  function readComments(): RawComment[] {
    if (!rules) return []
    const read = readList(scan(), RULE_KEYS.comments)
    return (read?.rows ?? []).map((r) => ({ user: r.fields['user'] ?? '', text: r.fields['text'] ?? '' })).filter((c) => c.text !== '')
  }

  function classify(target: Element): Omit<ManualActionPayload, 'at'> | null {
    if (!rules) return null
    const s = scan()
    const hit = (key: string): ReadRow | undefined => readList(s, key)?.rows.find((r) => r.anchor && (r.anchor === target || r.anchor.contains(target)))
    const cartRow = hit(RULE_KEYS.cart)
    if (cartRow) {
      const cartIndex = cartIndexOf(cartRow)
      return { kind: 'explain', text: cartRow.anchorText, ...(cartIndex !== undefined ? { cartIndex } : {}) }
    }
    const bag = hit(RULE_KEYS.luckyBag)
    if (bag) return { kind: 'grantLuckyBag', text: bag.anchorText, name: bag.fields['name'] ?? '' }
    const coupon = hit(RULE_KEYS.coupon)
    if (coupon) return { kind: 'grantCoupon', text: coupon.anchorText, name: coupon.fields['name'] ?? '' }
    return null
  }

  return {
    setRules(next) {
      const parsed = parseRuleSet(next)
      rules = next
      ruleSet = parsed.ruleSet
      ruleErrors = parsed.errors
      return { ok: ruleErrors.length === 0, errors: ruleErrors }
    },
    hasRules: () => rules !== undefined,
    snapshot,
    locate,
    readComments,
    classify
  }
}

const WELL_KNOWN: Record<string, true> = Object.fromEntries(Object.values(RULE_KEYS).map((k) => [k, true]))
