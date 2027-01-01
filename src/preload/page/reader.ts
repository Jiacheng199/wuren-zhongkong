/**
 * 按规则读页面：读出 PageSnapshot、找元素位置、读评论、判断一次点击点的是什么。
 * 全部只读——唯一会“动”页面的是 locate 在需要时把元素滚进可视区。
 */
import { matchesPageTarget, type CartItem, type GrantItem, type LocateResult, type PageRules, type PageSnapshot } from '@shared/adapter'
import { collectChunks, findByText, findHeading, isDisabled, regionOf, repeatedRows, rowsOf, type Chunk } from './dom'
import { exposedPart } from './exposed'
import { centerOf, type Geometry } from './geometry'
import type { CartView, FormState, InputState, LocateResultEx, LocateTargetEx, ManualActionPayload, PageBlockerKind, PageSnapshotEx, RuleVitals, SetRulesResult } from './protocol'
import { CART_EDIT_PRICE, CART_EXPLAIN_POP, RULE_KEYS, parseRuleSet, type ElementRule, type FieldRule, type FlagCondition, type FormFieldRule, type FormRule, type InputRule, type ListRule, type RegionQuery, type Rule, type RuleSet } from './rules'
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
  /** 行里的其他按钮（规则的 buttons）；一行里找到不止一个同名按钮时算没找到 */
  buttons: Record<string, Element | undefined>
}

interface ListRead {
  /** 区域找到了没有（规则没写 within 时恒为 true） */
  regionFound: boolean
  rows: ReadRow[]
  /** 因为缺必需字段被丢掉的行里，缺的是哪些字段 */
  missingFields: Set<string>
  /** 有的行里找不到的必需按钮 */
  missingButtons: Set<string>
  /** 页面上明确写着“空”的文字 */
  explicitlyEmpty: boolean
}

export interface RawComment {
  user: string
  text: string
  messageId?: string
  type?: string
}

export interface PageReader {
  setRules(rules: PageRules): SetRulesResult
  hasRules(): boolean
  snapshot(): PageSnapshotEx
  /** 关键的东西各读到多少，用来比较两套规则。只读，不滚动 */
  vitals(): RuleVitals
  locate(target: LocateTargetEx, passive?: boolean, options?: { trackScroll?: boolean }): LocateResultEx
  /** 读一个表单 / 弹窗（改价窗口）的状态 */
  readForm(key: string): FormState
  /** 读一个单独的输入框（评论回复框）的状态 */
  readInput(key: string): InputState
  /** 这个元素是不是某个输入框规则找到的那个输入框 */
  isInput(target: Element, key: string): boolean
  /** 评论列表，旧的在前、新的在后 */
  readComments(onRows?: (rows: Element[]) => void): RawComment[]
  /** 商品列表和评论列表的各行 */
  listRows(): Element[]
  /** 这个元素（一次点击的目标）是不是购物车 / 福袋 / 券的按钮 */
  classify(target: Element): Omit<ManualActionPayload, 'at'> | null
  /**
   * 购物车列表画出了哪些行、能往哪边滚。没有一行露在屏幕里时，会把中间那一行滚进屏幕再看一次；
   * passive = true 时只看不动（页面探查用）。
   */
  cartView(passive?: boolean, onExplaining?: (snap: PageSnapshotEx) => void): CartView
  /** 后备：把商品列表所在的滚动区域往下滚 deltaY 像素（负数往上），返回实际滚了多少。读不到商品行时不动 */
  scrollCart(deltaY: number, trackScroll?: boolean): number
  /** 还原隐藏工作页滚动前记录的各容器横纵向位置，返回实际还原的容器数 */
  restoreScroll(): number
  /** locate 实际调用过 scrollIntoView 的次数（供 preload 在滚入后等一帧再复读稳定坐标） */
  scrollEpoch(): number
}

/** 网址是否符合某个模式：默认按前缀；以 * 开头表示“包含后面这一段” */
export function matchUrl(url: string, patterns: string[] | undefined): boolean {
  return (patterns ?? []).some((p) => (p.startsWith('*') ? url.includes(p.slice(1)) : url.startsWith(p)))
}

const IDLE_MODAL_SELECTOR = '[role="dialog"], .auxo-modal-wrap, .auxo-modal'
/** 验证码/滑块/登录类安全校验弹窗排除词：出现任意关键词绝不定位“恢复”按钮 */
const IDLE_MODAL_SECURITY_EXCLUSIONS = [
  '验证码',
  '滑块',
  '拼图',
  '图形验证',
  '安全验证',
  '人机验证',
  '人机',
  '扫码',
  '重新登录',
  '短信验证',
  '手机验证'
]

/** 真正的弹窗：公告、登录、验证码（常放在 iframe 里）这类，要运营自己处理 */
const POPUP_SELECTOR = `${IDLE_MODAL_SELECTOR}, [role="alertdialog"], [aria-modal="true"], .auxo-modal-mask, iframe`
/** 没写弹窗标记的，靠这些字认 */
const POPUP_WORDS = [...IDLE_MODAL_SECURITY_EXCLUSIONS, '公告', '登录', '我知道了']
/** 百应左边导航菜单里的项（2026-12-12 页面清单、2026-12-29 用户截图） */
const SIDE_MENU_ITEMS = ['直播预告', '直播计划', '直播中控台', '直播明细', '直播回放', '直播货盘', '直播设置', '橱窗商品管理', '橱窗装修']

/**
 * 纯只读识别：判断元素是否为百应“检测到您长时间未操作”可见保护弹窗/遮罩。
 * 严禁调用任何点击或修改 DOM 的操作；仅返回布尔值，不暴露页面原文。
 */
export function isIdleProtectionOverlay(
  el: Element | null | undefined,
  geometry?: Pick<Geometry, 'rendered' | 'rect'>
): boolean {
  if (!el || !el.matches(IDLE_MODAL_SELECTOR)) return false
  if (geometry) {
    if (!geometry.rendered(el)) return false
    const r = geometry.rect(el)
    if (r.width <= 0 || r.height <= 0) return false
  }
  const text = squash(el.textContent)
  return text.includes('检测到您长时间未操作') && (text.includes('保护机制') || text.includes('恢复'))
}

/** 纯只读识别：页面当前是否存在可见的百应“检测到您长时间未操作”保护弹窗 */
export function detectIdleProtectionModal(doc: Document, geometry: Pick<Geometry, 'rendered' | 'rect'>): boolean {
  for (const el of Array.from(doc.querySelectorAll(IDLE_MODAL_SELECTOR))) {
    if (isIdleProtectionOverlay(el, geometry)) return true
  }
  return false
}

/**
 * 纯只读定位：在已核实的百应“检测到您长时间未操作”闲置保护弹窗内，定位唯一可见且文本精确为“恢复”的按钮。
 * 遇到验证码/滑块/登录类弹窗、多弹窗歧义、或多个/零个“恢复”按钮时一律返回 undefined。
 */
export function findIdleProtectionResumeButton(
  doc: Document,
  geometry: Pick<Geometry, 'rendered' | 'rect' | 'looksClickable'>
): Element | undefined {
  const overlays = Array.from(doc.querySelectorAll(IDLE_MODAL_SELECTOR)).filter((el) => isIdleProtectionOverlay(el, geometry))
  if (overlays.length === 0) return undefined
  for (const el of overlays) {
    const text = squash(el.textContent)
    if (IDLE_MODAL_SECURITY_EXCLUSIONS.some((word) => text.includes(word))) return undefined
  }
  // 去掉外层包装节点（如 .auxo-modal-wrap 包含 .auxo-modal），只保留最内层的弹窗本体
  const innermost = overlays.filter((el) => !overlays.some((other) => other !== el && el.contains(other)))
  if (innermost.length !== 1) return undefined
  const modal = innermost[0]!

  const nativeButtons = Array.from(modal.querySelectorAll('button, [role="button"]')).filter(
    (el) => geometry.rendered(el) && squash(el.textContent) === '恢复'
  )
  const rawCandidates =
    nativeButtons.length > 0
      ? nativeButtons
      : findByText(collectChunks(modal, geometry.rendered), { equals: ['恢复'] }).filter(
          (el) => geometry.looksClickable(el) && squash(el.textContent) === '恢复'
        )
  // 同一按钮内若同时命中外层 button 与内层元素，保留最外层可点击元素避免重复计数
  const deduped = rawCandidates.filter((el) => !rawCandidates.some((other) => other !== el && other.contains(el)))
  return deduped.length === 1 ? deduped[0] : undefined
}

export function createPageReader(deps: PageReaderDeps): PageReader {
  const { document: doc, geometry } = deps
  const now = deps.now ?? Date.now
  let rules: PageRules | undefined
  let ruleSet: RuleSet = {}
  let ruleErrors: string[] = []
  /** 隐藏工作页滚入按钮或滚动列表前记下的初始横纵向位置（同一容器只记首次值，返回可见前一次性还原） */
  const savedScrolls = new Map<Element, { left: number; top: number }>()
  let locateScrollCount = 0
  const recordScrollFor = (el: Element): void => {
    for (const item of geometry.captureScroll?.(el) ?? []) {
      if (!savedScrolls.has(item.node)) savedScrolls.set(item.node, { left: item.left, top: item.top })
    }
  }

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
          // 行本身符合选择器也算（比如商品 ID 写在行自己的属性上）
          candidates = [...(rowEl.matches(f.selector) ? [rowEl] : []), ...Array.from(rowEl.querySelectorAll(f.selector))]
        } catch {
          candidates = []
        }
        if (f.unique && candidates.length !== 1) continue
        for (const el of candidates) {
          const raw = f.attr === 'value' ? String((el as HTMLInputElement).value ?? '') : f.attr ? (el.getAttribute(f.attr) ?? '') : (el.textContent ?? '')
          value = capture(raw.replace(/\s+/g, ' ').trim(), f.regex)
          if (value !== undefined) break
        }
      } else if (f.pick === 'match') {
        // 按元素看：一个元素自己直接包含的几段文字先连起来再比（“昵称”和“：”在页面上可能是分开的两段）
        const own = new Map<Element, string>()
        for (const c of rowChunks) own.set(c.el, (own.get(c.el) ?? '') + c.text)
        for (const text of own.values()) {
          value = capture(text, f.regex)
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
    const out: ListRead = { regionFound: false, rows: [], missingFields: new Set(), missingButtons: new Set(), explicitlyEmpty: false }
    const r = region(s, rule.within)
    if (!r.found || !r.root) return out
    out.regionFound = true
    const root = r.root
    const inRegion = rule.within ? s.chunks.filter((c) => root.contains(c.el)) : s.chunks
    if (rule.emptyText) out.explicitlyEmpty = findByText(inRegion, rule.emptyText).length > 0

    let anchors: (Element | undefined)[]
    let rowEls: Element[]
    // 行里的锚点必须“看起来能点”：状态文字可能和按钮文字一样（“已发放”），不能把它当按钮
    const anchorDef = rule.anchor
    const clickableAnchors = anchorDef ? findByText(inRegion, anchorDef.text, anchorDef.selector).filter((el) => geometry.looksClickable(el)) : []
    if (rule.row) {
      // 按行标记切行；锚点是行里“可能有”的按钮，一行里有不止一个时不知道该认哪个，当作没有
      let markers: Element[] = []
      if (rule.row.text) markers = findByText(inRegion, rule.row.text, rule.row.selector)
      else if (rule.row.selector) {
        try {
          markers = Array.from(root.querySelectorAll(rule.row.selector)).filter((el) => geometry.rendered(el))
        } catch {
          markers = []
        }
      }
      if (rule.row.text) rowEls = rowsOf(markers, root, r.heading)
      else {
        // 只写了选择器：符合的元素本身就是一行；套在别的行里面的不算
        const set = new Set(markers)
        rowEls = markers.filter((el) => {
          for (let up = el.parentElement; up; up = up.parentElement) if (set.has(up)) return false
          return true
        })
      }
      anchors = rowEls.map((rowEl) => {
        const inside = clickableAnchors.filter((a) => rowEl.contains(a))
        return inside.length === 1 ? inside[0] : undefined
      })
    } else if (anchorDef) {
      anchors = clickableAnchors
      rowEls = rowsOf(clickableAnchors, root, r.heading)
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
      const buttons: Record<string, Element | undefined> = {}
      for (const [name, def] of Object.entries(rule.buttons ?? {})) {
        const found = findByText(rowChunks, def.text).filter((el) => el !== anchor && geometry.looksClickable(el))
        buttons[name] = found.length === 1 ? found[0] : undefined
        if (!buttons[name] && def.required) out.missingButtons.add(name)
      }
      out.rows.push({ row: rowEl, anchor, anchorText, fields, flags, buttons })
    })
    // 同一屏虚拟列表过渡时可能同时出现两份行，重复的序号或行标识都不能用来自动讲解。
    if (rule.fields['pageRowId']) {
      const byId = new Map<string, number>()
      const byIndex = new Map<number, number>()
      for (const row of out.rows) {
        const id = row.fields['pageRowId']
        const index = cartIndexOf(row)
        if (id) byId.set(id, (byId.get(id) ?? 0) + 1)
        if (index !== undefined) byIndex.set(index, (byIndex.get(index) ?? 0) + 1)
      }
      for (const row of out.rows) {
        const id = row.fields['pageRowId']
        const index = cartIndexOf(row)
        if (id && (byId.get(id) !== 1 || index === undefined || byIndex.get(index) !== 1)) delete row.fields['pageRowId']
      }
    }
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

  /** 表单里的输入框：只认看得见、能打字的那种 */
  function formInputs(root: Element): HTMLInputElement[] {
    return (Array.from(root.querySelectorAll('input, textarea')) as HTMLInputElement[]).filter((el) => {
      const type = (el.getAttribute('type') ?? 'text').toLowerCase()
      return !['hidden', 'checkbox', 'radio', 'file', 'button', 'submit'].includes(type) && geometry.rendered(el)
    })
  }

  function findFormInput(root: Element, chunks: Chunk[], field: FormFieldRule): HTMLInputElement | undefined {
    const inputs = formInputs(root)
    if (field.placeholder) {
      const m = field.placeholder
      const hits = inputs.filter((el) => matchText(el.getAttribute('placeholder') ?? '', m) || matchText(el.getAttribute('aria-label') ?? '', m))
      if (hits.length === 1) return hits[0]
    }
    if (field.label) {
      for (const label of findByText(chunks, field.label)) {
        // 从标签往上最多 3 层，找到第一个里面有输入框的容器，取排在标签后面的第一个输入框
        let el: Element | null = label
        for (let depth = 0; depth <= 3 && el && root.contains(el); depth++, el = el.parentElement) {
          const inside = inputs.filter((input) => el!.contains(input))
          if (inside.length === 0) continue
          const after = inside.find((input) => (label.compareDocumentPosition(input) & 4) !== 0)
          if (after) return after
          break
        }
      }
    }
    return undefined
  }

  interface FormRead {
    root: Element
    fields: Record<string, HTMLInputElement | undefined>
    buttons: Record<string, Element | undefined>
    info: Record<string, string | undefined>
  }

  const hintOf = (el: Element): string => el.getAttribute('placeholder') ?? el.getAttribute('aria-label') ?? ''

  /** 符合输入框规则的输入框（应该正好一个） */
  function inputsOf(s: Scan, key: string): HTMLInputElement[] {
    const rule = ruleSet[key]
    if (!rule || rule.kind !== 'input') return []
    const input: InputRule = rule
    let root: Element | null = doc.body
    if (input.within) root = region(s, input.within).root ?? null
    if (!root) return []
    return formInputs(root).filter((el) => {
      const hint = hintOf(el)
      return hint !== '' && matchText(hint, input.placeholder) && !(input.not && matchText(hint, input.not))
    })
  }

  function readInput(key: string): InputState {
    if (!rules) return { found: false, count: 0 }
    const hits = inputsOf(scan(), key)
    const el = hits[0]
    if (hits.length !== 1 || !el) return { found: false, count: hits.length }
    const state: InputState = {
      found: true,
      count: 1,
      value: String(el.value ?? ''),
      focused: doc.activeElement === el,
      editable: !el.readOnly && !el.disabled,
      placeholder: hintOf(el),
      tag: el.tagName.toLowerCase()
    }
    const active = doc.activeElement
    if (!state.focused && active && active !== doc.body && /^(input|textarea)$/i.test(active.tagName)) state.focusedPlaceholder = hintOf(active)
    return state
  }

  function isInput(target: Element, key: string): boolean {
    if (!rules) return false
    const hits = inputsOf(scan(), key)
    return hits.length === 1 && hits[0] === target
  }

  function readFormRule(s: Scan, key: string): FormRead | undefined {
    const rule = ruleSet[key]
    if (!rule || rule.kind !== 'form') return undefined
    const form: FormRule = rule
    const r = region(s, form.within)
    if (!r.found || !r.root) return undefined
    const root = r.root
    const chunks = s.chunks.filter((c) => root.contains(c.el))
    const fields: Record<string, HTMLInputElement | undefined> = {}
    for (const [name, def] of Object.entries(form.fields)) fields[name] = findFormInput(root, chunks, def)
    const buttons: Record<string, Element | undefined> = {}
    for (const [name, def] of Object.entries(form.buttons)) {
      const found = findByText(chunks, def.text).filter((el) => geometry.looksClickable(el))
      buttons[name] = found.length === 1 ? found[0] : undefined
    }
    // “正在改哪个商品”：去掉标题、按钮、输入框标签之后剩下的文字
    const labelEls = Object.values(form.fields).flatMap((def) => (def.label ? findByText(chunks, def.label) : []))
    const skip = [r.heading, ...Object.values(buttons), ...labelEls].filter((el): el is Element => !!el)
    const infoChunks = chunks.filter((c) => !skip.some((el) => el === c.el || el.contains(c.el)))
    const info: Record<string, string | undefined> = {}
    for (const [name, def] of Object.entries(form.info ?? {})) info[name] = readField(root, infoChunks, undefined, def)
    return { root, fields, buttons, info }
  }

  function readForm(key: string): FormState {
    const state: FormState = { open: false, info: {}, fields: {}, buttons: {} }
    if (!rules) return state
    const form = readFormRule(scan(), key)
    if (!form) return state
    state.open = true
    state.info = form.info
    for (const [name, el] of Object.entries(form.fields)) {
      state.fields[name] = el ? { found: true, value: String(el.value ?? ''), focused: doc.activeElement === el, editable: !el.readOnly && !el.disabled } : { found: false }
    }
    for (const [name, el] of Object.entries(form.buttons)) state.buttons[name] = el ? { found: true, enabled: !isDisabled(el) } : { found: false }
    return state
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

  // 只上报商品视图是否受限，不传搜索词。
  function restrictedCart() {
    const searches = doc.querySelectorAll<HTMLInputElement>('input[placeholder*="商品"],input[aria-label*="商品"]')
    return Array.from(searches).some(el => geometry.rendered(el) && el.value.trim() &&
      /搜|查找|名称或ID/.test(el.placeholder + el.getAttribute('aria-label'))) ||
      Array.from(doc.querySelectorAll('[aria-sort]:not([aria-sort="none"]),[aria-pressed="true"],[aria-selected="true"]'))
        .some(el => geometry.rendered(el) && /排序|筛选|待上架商品|销量|价格|商品序号/.test(el.getAttribute('aria-label') || el.textContent || ''))
  }

  function snapshot(prior?: { scan: Scan; cart: ListRead }): PageSnapshotEx {
    const url = deps.href()
    const snap: PageSnapshotEx = { at: now(), url, page: 'other', loggedIn: true, live: false, cart: [], grants: [], missing: [] }
    if (!rules) {
      snap.missing.push('rules')
      return snap
    }
    const s = prior?.scan ?? scan()
    snap.page = pageKind(s, url)
    if (doc.defaultView?.navigator?.onLine === false) snap.offline = true
    snap.loggedIn = snap.page !== 'login'
    if (snap.page !== 'liveConsole') return snap
    if (snap.loggedIn && detectIdleProtectionModal(doc, geometry)) snap.idleProtectionModal = true

    const missing = new Set<string>()
    // 写错被丢掉的规则：对应的功能读不了，要让自检知道
    for (const key of Object.keys(rules.rules ?? {})) if (!(key in ruleSet)) missing.add(key)

    snap.live = readFlagRule(s, RULE_KEYS.live)
    // 仅使用页面明确给出的当前身份。真实百应尚未证实提供这三个字段。
    const root = doc.documentElement
    const account = root?.getAttribute('data-account-id')?.trim()
    const shop = root?.getAttribute('data-shop-id')?.trim()
    const room = root?.getAttribute('data-room-id')?.trim()
    if (account || shop || room) snap.observedIdentity = { account, shop, room }
    if (snap.live && account && shop && room && (url.startsWith('file:') ||
        [account, shop, room].every(id => /^[1-9]\d{0,21}$/.test(id)))) snap.liveIdentity = { account, shop, room }

    const checkList = (key: string, read = readList(s, key)): ReadRow[] => {
      const rule = ruleSet[key]
      if (!rule || rule.kind !== 'list' || !read) return []
      read.missingFields.forEach((f) => missing.add(`${key}.${f}`))
      read.missingButtons.forEach((b) => missing.add(`${key}.${b}`))
      // 一行都没读到：只有页面明确写着“空”才当它是空的，否则按“找不到”报（宁可多报，不要悄悄读成空）
      if (rule.required && (!read.regionFound || (read.rows.length === 0 && read.missingFields.size === 0 && !read.explicitlyEmpty))) missing.add(key)
      return read.rows
    }

    const cart: CartItem[] = []
    const cartRows = checkList(RULE_KEYS.cart, prior?.cart)
    for (const row of cartRows) {
      const cartIndex = cartIndexOf(row)
      if (cartIndex === undefined) {
        missing.add('cart.index')
        continue
      }
      const item: CartItem = { cartIndex, title: row.fields['title'] ?? '', explaining: row.flags['explaining'] === true }
      if (row.fields['productId']) item.productId = row.fields['productId']
      if (row.fields['pageRowId']) item.pageRowId = row.fields['pageRowId']
      const price = parseNumber(row.fields['price'])
      if (price !== undefined) item.price = price
      const stock = parseNumber(row.fields['stock'])
      if (stock !== undefined) item.stock = stock
      if (snap.live) {
        const sold = parseNumber(row.fields['sold'])
        const gmvYuan = parseNumber(row.fields['gmvYuan'])
        if (sold !== undefined && gmvYuan !== undefined) Object.assign(item, { sold, gmvYuan })
      }
      cart.push(item)
    }
    if (restrictedCart() || cart.some((r, i) => i > 0 && r.cartIndex !== cart[i - 1]!.cartIndex + 1)) snap.cartRestricted = true
    snap.cart = cart
    const partial = cartWindow(cartRows)
    if (partial) {
      snap.cartPartial = true
      snap.cartTotalEstimate = partial.totalEstimate
      if (partial.atEnd) snap.cartAtEnd = true
    }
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
      if (!rule.required) continue
      if (rule.kind === 'input') {
        if (inputsOf(s, key).length !== 1) missing.add(key)
        continue
      }
      if (key in WELL_KNOWN) continue
      if (rule.kind === 'element' && !findElement(s, rule)) missing.add(key)
      if (rule.kind === 'flag' && !readFlagRule(s, key)) missing.add(key)
    }

    snap.missing = [...missing].sort()
    return snap
  }

  function vitals(): RuleVitals {
    const out: RuleVitals = { page: 'other', live: 0, cart: 0, ids: 0, explain: 0, explaining: 0, pop: 0, comments: 0, replyInput: 0 }
    if (!rules) return out
    const s = scan()
    out.page = pageKind(s, deps.href())
    if (out.page !== 'liveConsole') return out
    const rows = (readList(s, RULE_KEYS.cart)?.rows ?? []).filter((r) => cartIndexOf(r) !== undefined && r.fields['title'])
    out.live = Number(readFlagRule(s, RULE_KEYS.live))
    out.cart = rows.length
    out.ids = rows.filter((r) => r.fields['productId'] || r.fields['pageRowId']).length
    out.explain = rows.filter((r) => r.anchor).length
    out.explaining = rows.filter((r) => r.flags['explaining']).length
    out.pop = rows.filter((r) => r.buttons[CART_EXPLAIN_POP]).length
    out.comments = readComments().length
    out.replyInput = Number(inputsOf(s, RULE_KEYS.commentInput).length === 1)
    return out
  }

  /** 一行的高度取中位数（个别行可能因为多一行标签而高一点） */
  const medianHeight = (rows: ReadRow[]): number => {
    const heights = rows.map((r) => geometry.rect(r.row).height).filter((h) => h > 0).sort((a, b) => a - b)
    return heights.length > 0 ? heights[Math.floor(heights.length / 2)]! : 0
  }

  /**
   * 购物车是不是虚拟列表、现在只画出了一部分：滚动区域的总高度比画出来的这些行加起来高出不止一行，
   * 就说明前后还有没画出来的行。
   */
  function cartWindow(rows: ReadRow[]): { totalEstimate: number; atEnd: boolean } | undefined {
    if (rows.length === 0) return undefined
    const rowHeight = medianHeight(rows)
    if (rowHeight <= 0) return undefined
    const box = geometry.scrollBox(rows[0]!.row)
    // 没找到单独能滚的容器：页面整体的高度里有别的东西，说明不了问题
    if (!box.own) return undefined
    // 画出来的行占的高度：从第一行的顶到最后一行的底
    const first = geometry.rect(rows[0]!.row)
    const last = geometry.rect(rows[rows.length - 1]!.row)
    const drawn = last.y + last.height - first.y
    if (box.contentHeight - drawn <= rowHeight * 1.5) return undefined
    // 滚动区域里除了商品行可能还有别的东西（整页滚动时），所以这只是个估计
    return { totalEstimate: Math.max(rows.length, Math.round(box.contentHeight / rowHeight)), atEnd: box.top + box.viewHeight >= box.contentHeight - 1 }
  }

  /** 按钮的 pointer-events 是 none（点不到它，点到的是外面那层） */
  const pointerEventsNone = (el: Element): boolean => {
    const view = el.ownerDocument?.defaultView
    try {
      return !!view && view.getComputedStyle(el).pointerEvents === 'none'
    } catch {
      return false
    }
  }
  /** pointer-events: none 是从哪一层开始的（写进诊断里，用来认出页面为什么不收点击）；就是按钮自己就不写 */
  const lockHolder = (el: Element): string => {
    let holder: Element = el
    while (holder.parentElement && pointerEventsNone(holder.parentElement)) holder = holder.parentElement
    return holder === el ? '' : `（从 ${shapeOf(holder, '')} 这一层开始）`
  }
  /**
   * 按钮是灰的：自己或者所在的按钮（button / role=button）有 disabled、aria-disabled="true"。
   * 不看 class 名（真实页面的 class 是打包生成的，看名字容易把正常按钮认成灰的，那样就一个都不点了）。
   */
  const isDisabled = (el: Element): boolean => {
    const button = el.matches('button, [role="button"], input') ? el : (el.closest('button, [role="button"]') ?? el.querySelector('button, [role="button"]'))
    for (const node of [el, button].filter((n): n is Element => !!n)) {
      if ((node as HTMLButtonElement).disabled === true) return true
      if (node.getAttribute('aria-disabled') === 'true') return true
    }
    return false
  }

  /** 给诊断用：一个元素的形状（标签、role、大小、里面有多少个字），不带任何文字内容 */
  const shapeOf = (el: Element, relation: string): string => {
    const r = geometry.rect(el)
    const role = el.getAttribute('role')
    const cls = (el.getAttribute('class') ?? '').trim().split(/\s+/)[0] ?? ''
    return `${el.tagName.toLowerCase()}${role ? `[role=${role}]` : ''}${cls ? `.${cls.slice(0, 24)}` : ''} ${Math.round(r.width)}×${Math.round(r.height)}，${squash(el.textContent).length} 个字${relation ? `，${relation}` : ''}`
  }

  /** 判断遮挡元素是否属于百应“检测到您长时间未操作”保护弹窗（纯只读、脱敏枚举） */
  const blockerKindOf = (el: Element): PageBlockerKind | undefined => {
    for (let cur: Element | null = el.closest(IDLE_MODAL_SELECTOR); cur; cur = cur.parentElement?.closest(IDLE_MODAL_SELECTOR) ?? null) {
      if (isIdleProtectionOverlay(cur, geometry)) return 'idleProtection'
    }
    if (el.matches('.auxo-modal-mask') && el.parentElement) {
      for (const sibling of Array.from(el.parentElement.querySelectorAll(IDLE_MODAL_SELECTOR))) {
        if (isIdleProtectionOverlay(sibling, geometry)) return 'idleProtection'
      }
    }
    if (el.tagName !== 'BODY' && el.tagName !== 'HTML' && geometry.rendered(el)) {
      const r = geometry.rect(el)
      if (r.width > 0 && r.height > 0) {
        const text = squash(el.textContent)
        if (text.includes('检测到您长时间未操作') && (text.includes('保护机制') || text.includes('恢复'))) {
          return 'idleProtection'
        }
      }
    }
    return undefined
  }

  /**
   * 压在 el 上的 top 是不是百应左边展开的导航菜单（RD-0104）。从 top 往上找，不越过也包着 el 的那一层。
   * 按菜单项的字或 role 认，不看样式名；要靠着屏幕左边，铺满屏幕的是弹窗，不算。
   */
  const isSideMenu = (top: Element, el: Element): boolean => {
    if (top.closest(POPUP_SELECTOR)) return false
    const screen = geometry.viewport().width
    for (let cur: Element | null = top; cur && !cur.contains(el); cur = cur.parentElement) {
      const text = squash(cur.textContent)
      if (SIDE_MENU_ITEMS.filter((item) => text.includes(item)).length < 3 && cur.querySelectorAll('[role="menuitem"]').length < 3) continue
      const r = geometry.rect(cur)
      return r.x < screen / 4 && r.width < screen * 0.6
    }
    return false
  }
  /** 压在 el 上的 top 是不是真正的弹窗。没写 role 的，看这一层里有没有公告、登录、验证码这类字 */
  const isPopup = (top: Element, el: Element): boolean => {
    if (blockerKindOf(top) || top.closest(POPUP_SELECTOR)) return true
    let layer = top
    while (layer.parentElement && !layer.parentElement.contains(el)) layer = layer.parentElement
    const text = squash(layer.textContent)
    return POPUP_WORDS.some((word) => text.includes(word))
  }

  function cartView(passive = false, onExplaining?: (snap: PageSnapshotEx) => void): CartView {
    const empty: CartView = { rows: [], visibleHeight: 0, rowHeight: 0 }
    if (!rules) return empty
    type Box = { x: number; y: number; width: number; height: number }
    const intersect = (p: Box, q: Box): Box | undefined => {
      const x = Math.max(p.x, q.x)
      const y = Math.max(p.y, q.y)
      const right = Math.min(p.x + p.width, q.x + q.width)
      const bottom = Math.min(p.y + p.height, q.y + q.height)
      return right > x && bottom > y ? { x, y, width: right - x, height: bottom - y } : undefined
    }
    const read = (): { rows: ReadRow[]; view: CartView; coveredOnly: boolean; near?: ReadRow } => {
      const s = scan()
      const cart = readList(s, RULE_KEYS.cart)
      const rows = (cart?.rows ?? []).filter((r) => cartIndexOf(r) !== undefined)
      // 虚拟列表的缓冲行可能在下次定时采集前就消失，复用这次读到的整屏商品。
      if (onExplaining && cart && rows.filter(r => r.flags['explaining']).length === 1) {
        onExplaining(snapshot({ scan: s, cart }))
      }
      const viewport = geometry.viewport()
      const screen: Box = { x: 0, y: 0, width: viewport.width, height: viewport.height }
      const view: CartView = { rows: [], visibleHeight: 0, rowHeight: medianHeight(rows) }
      if (rows.length === 0) return { rows, view, coveredOnly: false }
      // 列表露在屏幕里的那一块：列表自己的滚动容器和视口重叠的部分（没有单独的容器就是整个视口）
      const scroller = geometry.scrollerOf(rows[0]!.row)
      const win = scroller ? intersect(geometry.rect(scroller), screen) : screen
      const rects = rows.map((r) => geometry.rect(r.row))
      let blocker: Element | undefined
      let blockerIsOuter = false
      /**
       * 这个点上最上面一层是什么：row = 这一行里的东西；container = 包着这一行的容器（在列表露出来的范围里）；
       * covered = 别的东西；outside = 不在屏幕里
       */
      const hitOf = (r: ReadRow, x: number, y: number): 'row' | 'container' | 'covered' | 'outside' => {
        if (x < 0 || y < 0 || x >= viewport.width || y >= viewport.height) return 'outside'
        const top = geometry.topElementAt(x, y)
        if (!top) return 'outside'
        if (top === r.row || r.row.contains(top)) return 'row'
        const within = !!win && x >= win.x && x < win.x + win.width && y >= win.y && y < win.y + win.height
        // 行点不到，但这个点上是包着这一行的那层容器：列表正在滚动时，有的页面会让行暂时“点不到”，滚轮在这里照样能滚列表
        if (within && top.contains(r.row) && (!scroller || top === scroller || scroller.contains(top))) return 'container'
        if (!blocker) {
          blocker = top
          blockerIsOuter = top.contains(r.row)
        }
        return 'covered'
      }
      const visibleOf = (r: ReadRow, rect: Box): 'full' | 'partial' | 'none' => {
        if (rect.width <= 0 || rect.height <= 0) return 'none'
        const c = centerOf(rect)
        // 正中心点不到时横着换两个位置再试（行中间可能正好压着别的东西）
        const x = [0.5, 0.3, 0.7].map((f) => rect.x + rect.width * f).find((px) => hitOf(r, px, c.y) === 'row')
        if (x === undefined) return 'none'
        // 上下两边各往里 2 像素也露着，才算整行都露出来了
        return hitOf(r, x, rect.y + 2) === 'row' && hitOf(r, x, rect.y + rect.height - 2) === 'row' ? 'full' : 'partial'
      }
      const visibility = rows.map((r, i) => visibleOf(r, rects[i]!))
      view.rows = rows.map((r, i) => ({ cartIndex: cartIndexOf(r)!, rect: rects[i]!, visible: visibility[i]! }))

      // 滚轮落点：在每一行露出来的那一块里，横着试几个位置（行中间可能正好压着图片、浮层，换个位置就行）。
      // 从列表露出来的范围的中间那一行开始试；优先要“点上就是这一行”的点，其次是“点上是包着它的容器”的点
      const parts = rows
        .map((r, i) => ({ r, part: win ? intersect(rects[i]!, win) : undefined }))
        .filter((x): x is { r: ReadRow; part: Box } => !!x.part && x.part.height >= 4 && x.part.width >= 4)
      const middle = win ? win.y + win.height / 2 : 0
      parts.sort((p, q) => Math.abs(p.part.y + p.part.height / 2 - middle) - Math.abs(q.part.y + q.part.height / 2 - middle))
      let tried = 0
      let outside = 0
      let covered = 0
      let wheelHit: 'row' | 'container' | undefined
      let second: { x: number; y: number } | undefined
      search: for (const { r, part } of parts) {
        const y = part.y + part.height / 2
        for (const fx of [0.5, 0.3, 0.7, 0.15, 0.85]) {
          const x = part.x + part.width * fx
          tried++
          const hit = hitOf(r, x, y)
          if (hit === 'row') {
            view.wheelPoint = { x, y }
            wheelHit = 'row'
            break search
          }
          if (hit === 'container') second ??= { x, y }
          else if (hit === 'outside') outside++
          else covered++
        }
      }
      if (!view.wheelPoint && second) {
        view.wheelPoint = second
        wheelHit = 'container'
      }

      // 露出来的行一共多高：按“点得到”的行算；行暂时都点不到（列表正在滚）时，按位置算（中心在露出范围里的行）
      let shown = rows.map((_r, i) => i).filter((i) => visibility[i] !== 'none')
      if (shown.length === 0 && wheelHit === 'container' && win) {
        shown = rows.map((_r, i) => i).filter((i) => {
          const c = centerOf(rects[i]!)
          return c.y >= win.y && c.y < win.y + win.height
        })
      }
      if (shown.length > 0) {
        const first = rects[shown[0]!]!
        const last = rects[shown[shown.length - 1]!]!
        view.visibleHeight = last.y + last.height - first.y
      }
      const box = geometry.scrollBox(rows[0]!.row)
      view.scrollTop = box.top
      if (box.contentHeight > box.viewHeight + 1) {
        view.atStart = box.top <= 1
        view.atEnd = box.top + box.viewHeight >= box.contentHeight - 1
      }
      const blockerKind = blocker ? blockerKindOf(blocker) : undefined
      view.diag = {
        full: visibility.filter((v) => v === 'full').length,
        partial: visibility.filter((v) => v === 'partial').length,
        hidden: visibility.filter((v) => v === 'none').length,
        tried,
        ...(wheelHit ? { wheelHit } : {}),
        outside,
        covered,
        ...(blocker ? { blocker: shapeOf(blocker, blockerIsOuter ? '是包着商品行的外层' : '不是商品列表里的东西') } : {}),
        ...(blockerKind ? { blockerKind } : {}),
        ...(win ? { window: { y: Math.round(win.y), height: Math.round(win.height) } } : {}),
        viewport: { width: Math.round(viewport.width), height: Math.round(viewport.height) },
        ownScroller: !!scroller
      }
      // 把列表挪进屏幕时用哪一行：真正排在列表滚动容器范围里的那几行的中间一行（屏幕外的缓冲行不算）
      const clip = scroller ? geometry.rect(scroller) : undefined
      const inClip = rows.filter((_r, i) => !clip || !!intersect(rects[i]!, clip))
      const near = inClip[Math.floor(inClip.length / 2)] ?? rows[Math.floor(rows.length / 2)]
      return { rows, view, coveredOnly: covered > 0 && outside === 0 && parts.length > 0, ...(near ? { near } : {}) }
    }
    let { rows, view, coveredOnly, near } = read()
    if (rows.length > 0 && !view.wheelPoint && !passive && !coveredOnly && near) {
      // 列表不在屏幕里（页面被滚到了别处）：把列表里的一行滚进来再看一次。
      // 只是被别的东西挡住的话滚了也没用，就不动页面
      geometry.scrollIntoView(near.row)
      ;({ rows, view } = read())
    }
    return view
  }

  function scrollCart(deltaY: number, trackScroll = false): number {
    if (!rules || !Number.isFinite(deltaY) || deltaY === 0) return 0
    const rows = readList(scan(), RULE_KEYS.cart)?.rows ?? []
    if (rows.length === 0) return 0
    if (trackScroll) recordScrollFor(rows[0]!.row)
    return geometry.scrollBy(rows[0]!.row, deltaY)
  }

  function restoreScroll(): number {
    if (savedScrolls.size === 0) return 0
    const items = [...savedScrolls.entries()].map(([node, pos]) => ({ node, ...pos }))
    savedScrolls.clear()
    return geometry.restoreScroll?.(items) ?? 0
  }

  function resolveTarget(s: Scan, target: LocateTargetEx): Element | undefined {
    if (target.type === 'cartButton' || target.type === 'explainButton') {
      if (restrictedCart()) return undefined
      const rows = (readList(s, RULE_KEYS.cart)?.rows ?? []).filter((r) => cartIndexOf(r) === target.cartIndex)
      if (rows.length !== 1) return undefined
      const row = rows[0]!
      // 和按钮位置用同一次扫描，避免滚动、倒数或等待点击间隔时换品。
      const expected = target.pageTarget
      if (expected && !matchesPageTarget(expected, row.fields)) return undefined
      return target.type === 'cartButton' ? row.buttons[target.button] : row.anchor
    }
    if (target.type === 'idleProtectionResume') return findIdleProtectionResumeButton(doc, geometry)
    if (target.type === 'input') {
      const hits = inputsOf(s, target.key)
      return hits.length === 1 ? hits[0] : undefined
    }
    if (target.type === 'formField') return readFormRule(s, target.form)?.fields[target.field]
    if (target.type === 'formButton') return readFormRule(s, target.form)?.buttons[target.button]
    if (target.type === 'grantButton') {
      const key = target.kind === 'luckyBag' ? RULE_KEYS.luckyBag : RULE_KEYS.coupon
      const rows = (readList(s, key)?.rows ?? []).filter((r) => squash(r.fields['name']) === squash(target.name))
      return rows.length === 1 ? rows[0]?.anchor : undefined
    }
    const rule: Rule | undefined = ruleSet[target.key]
    return rule?.kind === 'element' ? findElement(s, rule) : undefined
  }

  function locate(target: LocateTargetEx, passive = false, options?: { trackScroll?: boolean }): LocateResultEx {
    if (!rules) return { found: false }
    const el = resolveTarget(scan(), target)
    if (!el) return { found: false }
    // 输入框没有“按钮上的文字”，返回它当前的值
    // 单独的输入框（评论回复框）返回它的提示文字：调用方靠它确认没有认错输入框
    const text = target.type === 'formField' ? String((el as HTMLInputElement).value ?? '') : target.type === 'input' ? hintOf(el) : squash(el.textContent)
    if (!geometry.rendered(el)) return { found: true, text, visible: false }
    const inView = (p: { x: number; y: number }): boolean => {
      const v = geometry.viewport()
      return p.x >= 0 && p.y >= 0 && p.x < v.width && p.y < v.height
    }
    /** 压在这些点上的不相干的东西（弹窗、浮层）。包着它的外层不算 */
    const strangers = new Set<Element>()
    const hit = (p: { x: number; y: number }): boolean => {
      const top = inView(p) ? geometry.topElementAt(p.x, p.y) : null
      if (!top) return false
      if (top === el || el.contains(top)) return true
      if (!top.contains(el)) strangers.add(top)
      return false
    }
    const innerPoints = (r: typeof rect): { x: number; y: number }[] => {
      const c = centerOf(r)
      return [c, { x: c.x - r.width / 4, y: c.y - r.height / 4 }, { x: c.x + r.width / 4, y: c.y - r.height / 4 }, { x: c.x - r.width / 4, y: c.y + r.height / 4 }, { x: c.x + r.width / 4, y: c.y + r.height / 4 }]
    }
    // 可见 = 有大小，并且中心点和四个内缩点上最上面一层都是它自己。
    // 只看中心点不够：按钮可能卡在滚动区域的边上，中心刚好露出来，坐标一取整就点到外面去了。
    const hittable = (r: typeof rect): boolean => r.width > 0 && r.height > 0 && innerPoints(r).every(hit)
    let rect = geometry.rect(el)
    let visible = hittable(rect)
    /**
     * 整个按钮都在屏幕里（也在列表露出来的范围里），只是它所在的那一层暂时不收点击（pointer-events: none）：
     * 很多虚拟列表在滚动时这样做，停下一会儿才恢复。这时再去“滚到中间”，列表又算刚滚过，锁得更久，所以只如实报告、不挪。
     */
    const lockedInPlace = (r: typeof rect): boolean => {
      if (r.width <= 0 || r.height <= 0 || !pointerEventsNone(el)) return false
      const scroller = geometry.scrollerOf(el)
      const clip = scroller ? geometry.rect(scroller) : undefined
      const shown = (p: { x: number; y: number }): boolean =>
        inView(p) && (!clip || (p.x >= clip.x && p.y >= clip.y && p.x < clip.x + clip.width && p.y < clip.y + clip.height))
      const c = centerOf(r)
      if (![c, { x: r.x + 1, y: r.y + 1 }, { x: r.x + r.width - 1, y: r.y + r.height - 1 }].every(shown)) return false
      const top = geometry.topElementAt(c.x, c.y)
      return !!top && top !== el && top.contains(el)
    }
    if (!passive && !visible && !lockedInPlace(rect)) {
      // 不在屏幕内、或者只露出一部分：滚到可视区中间再看一次。被弹窗挡住的话滚了也没用，照样是不可见
      if (options?.trackScroll) recordScrollFor(el)
      locateScrollCount++
      geometry.scrollIntoView(el)
      rect = geometry.rect(el)
      visible = hittable(rect)
    }
    const disabled = isDisabled(el)
    if (visible) return { found: true, rect, text, visible, ...(disabled ? { disabled } : {}) }
    // 为什么不可见：
    // - 中心点不在屏幕里（或者只露出一部分，边上的点出了屏幕）= 不在屏幕内，滚一下就好；
    // - 中心点上是按钮外面那一层（按钮本身 pointer-events: none）= 点不到，多半是按钮变灰了或者页面正在刷新；
    // - 中心点上是不相干的东西 = 被挡住（弹窗、浮层）
    const c = centerOf(rect)
    const v = geometry.viewport()
    const top = inView(c) ? geometry.topElementAt(c.x, c.y) : null
    let cover = top && top !== el && !el.contains(top) && !top.contains(el) ? top : undefined
    strangers.clear()
    innerPoints(rect).forEach(hit)
    if (target.type === 'input') {
      // 输入框只要点到就能拿到输入焦点，不像按钮要防点偏：被浮层盖住一部分时，点露着的那一块（RD-0104）。
      // 真正的弹窗盖着、或者正中间被认不出的东西盖着时不找露着的地方，照样当成被挡住，让运营知道
      const open = exposedPart(rect, hit)
      const around = [...strangers]
      const menu = around.filter((s) => isSideMenu(s, el))
      const popup = around.find((s) => !menu.includes(s) && (s === cover || isPopup(s, el)))
      if (open && !popup) {
        const over = menu[0] ?? around[0]
        return { found: true, rect: open, text, visible: true, ...(disabled ? { disabled } : {}), ...(over ? { blocker: shapeOf(over, '') } : {}), ...(menu[0] ? { blockerKind: 'sideMenu' } : {}) }
      }
      cover = popup ?? cover ?? menu[0] ?? around[0]
    } else {
      // 按钮的正中间露着、只有一角被左边菜单压住：也说清是菜单挡着，不然会当成“不在屏幕内”。照样不点
      cover ??= [...strangers].find((s) => isSideMenu(s, el))
    }
    const blocked = !!top && top !== el && !el.contains(top) && top.contains(el)
    const allIn = [c, { x: rect.x + 1, y: rect.y + 1 }, { x: rect.x + rect.width - 1, y: rect.y + rect.height - 1 }].every(inView)
    const hidden = cover ? 'covered' : blocked && allIn ? 'blocked' : 'offscreen'
    const r = (n: number): number => Math.round(n)
    const diag = `按钮在 (${r(rect.x)}, ${r(rect.y)}) 宽 ${r(rect.width)} 高 ${r(rect.height)}，视口 ${r(v.width)}×${r(v.height)}，中心点${!inView(c) ? '不在视口里' : top ? `上是 ${shapeOf(top, top === el || el.contains(top) ? '是按钮自己' : top.contains(el) ? '是按钮外面那层' : '不相干')}` : '上什么都没有'}${pointerEventsNone(el) ? `，按钮本身 pointer-events: none${lockHolder(el)}` : ''}${disabled ? '，按钮是灰的' : ''}`
    const blockerKind = cover && (blockerKindOf(cover) ?? (isSideMenu(cover, el) ? 'sideMenu' : undefined))
    return {
      found: true,
      rect,
      text,
      visible,
      hidden,
      ...(disabled ? { disabled } : {}),
      ...(cover ? { blocker: shapeOf(cover, '') } : {}),
      ...(blockerKind ? { blockerKind } : {}),
      diag
    }
  }

  function readComments(onRows?: (rows: Element[]) => void): RawComment[] {
    if (!rules) return []
    const rule = ruleSet[RULE_KEYS.comments]
    if (rule?.kind !== 'list') return []
    // 百应评论行可直接按选择器定位，评论滚动时不反复扫描商品区的全部文字。
    const direct = rule.row?.selector && !rule.row.text && !rule.within && !rule.anchor && !rule.emptyText
    const { rows } = readListRule(direct ? { chunks: [], headings: new Map() } : scan(), rule)
    const visible = rows.filter((r) => r.fields['text'])
    onRows?.(visible.map((r) => r.row))
    return visible.map(({ row, fields }) => {
      // 只认消息本身的编号，不能拿用户、行号或虚拟列表的节点编号去重。
      const messageId = ['data-comment-id', 'data-message-id', 'data-msg-id']
        .map((attr) => row.getAttribute(attr)?.trim())
        .find((id) => id && !/^(?:0|-|null|undefined)$/i.test(id))
      const text = fields['text']!
      const kind = row.getAttribute('data-type') ?? ''
      const reply = /^(reply|comment_reply|回复)$/i.test(kind) || !!row.getAttribute('data-reply-to-id') ||
        /^回复\s*[@＠][^：:\n]{1,40}[：:]/.test(text)
      const type = reply ? '观众回复' : fields['type'] || (['求讲解', '问询', '粉丝'].includes(kind) ? kind : undefined)
      return { user: fields['user'] ?? '', text, ...(messageId ? { messageId } : {}), ...(type ? { type } : {}) }
    })
  }

  function listRows(): Element[] {
    if (!rules) return []
    const s = scan()
    return [RULE_KEYS.cart, RULE_KEYS.comments].flatMap((key) => readList(s, key)?.rows.map((r) => r.row) ?? [])
  }

  function classify(target: Element): Omit<ManualActionPayload, 'at'> | null {
    if (!rules) return null
    const s = scan()
    const hit = (key: string): ReadRow | undefined => readList(s, key)?.rows.find((r) => r.anchor && (r.anchor === target || r.anchor.contains(target)))
    // 改价：购物车行里的“改价”按钮，或者改价窗口里的按钮（保存 / 取消）
    const editRow = readList(s, RULE_KEYS.cart)?.rows.find((r) => {
      const b = r.buttons[CART_EDIT_PRICE]
      return !!b && (b === target || b.contains(target))
    })
    if (editRow) {
      const cartIndex = cartIndexOf(editRow)
      return { kind: 'flashStart', text: squash(editRow.buttons[CART_EDIT_PRICE]?.textContent), ...(cartIndex !== undefined ? { cartIndex } : {}) }
    }
    const form = readFormRule(s, RULE_KEYS.priceForm)
    const formButton = form && Object.values(form.buttons).find((b) => !!b && (b === target || b.contains(target)))
    if (formButton) return { kind: 'flashStart', text: squash(formButton.textContent) }
    // 持续讲解的“弹出讲解卡”
    const popRow = readList(s, RULE_KEYS.cart)?.rows.find((r) => {
      const b = r.buttons[CART_EXPLAIN_POP]
      return !!b && (b === target || b.contains(target))
    })
    if (popRow) {
      const cartIndex = cartIndexOf(popRow)
      return { kind: 'explainPop', text: squash(popRow.buttons[CART_EXPLAIN_POP]?.textContent), ...(cartIndex !== undefined ? { cartIndex } : {}) }
    }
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
    vitals,
    locate,
    readForm,
    readInput,
    isInput,
    readComments,
    listRows,
    classify,
    cartView,
    scrollCart,
    restoreScroll,
    scrollEpoch: () => locateScrollCount
  }
}

const WELL_KNOWN: Record<string, true> = Object.fromEntries(Object.values(RULE_KEYS).map((k) => [k, true]))
