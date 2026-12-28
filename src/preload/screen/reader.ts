/**
 * 抖音罗盘「直播大屏·专业版」商品表纯只读 DOM 解析器（RD-0068）。
 *
 * 严格遵循 CLAUDE.md 安全红线：
 * - 100% 纯只读：绝不点击、绝不修改 DOM、绝不向 window 挂载任何属性；
 * - 仅依赖标准 DOM API，不引入 node:* 模块（兼容 Electron sandbox preload 与 jsdom 单测）；
 * - 绝不采集账号、Cookie、观众昵称或 URL 查询参数；弹窗/登录遮挡仅返回布尔值。
 */
import {
  EMPTY_SCREEN_COLUMNS,
  type ScreenBlockedReason,
  type ScreenOverviewMetrics,
  type ScreenProductColumns,
  type ScreenProductRow,
  type ScreenProductSample,
  type ScreenProductTab
} from '@shared/productMetrics'

export type ScreenColumnKey =
  | 'index'
  | 'product'
  | 'recommend'
  | 'stock'
  | 'clicks5m'
  | 'clickRate'
  | 'clickConvertRate'
  | 'exposureConvertRate'
  | 'gmv'
  | 'action'

export type ScreenColumnMap = Partial<Record<ScreenColumnKey, number>>

const MODAL_SELECTOR = '[role="dialog"], .auxo-modal-wrap, .auxo-modal, .arco-modal-wrapper, .ant-modal-wrap, .ant-modal'
const OVERVIEW_TABLE_EXCLUSION_SELECTOR =
  'table, [role="table"], [role="grid"], .ant-table, .arco-table, .auxo-table, [class*="table-header"], [class*="table-body"], [class*="table-row"], [class*="table-container"], [class*="table-wrapper"], [class*="list-header"], [class*="list-row"]'
const OVERVIEW_SKIP_TAGS = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE', 'SVG', 'PATH', 'HEAD', 'META', 'LINK'])
const MEASURE_OR_PLACEHOLDER_SELECTOR =
  '.ant-table-measure-row, .arco-table-measure-row, .auxo-table-measure-row, .ant-table-placeholder, .arco-table-placeholder, .auxo-table-placeholder'
const EMPTY_TEXT_PATTERNS = ['暂未查询到符合条件的商品', '暂无商品', '暂无数据'] as const
const LOGIN_BLOCK_PATTERNS = ['扫码登录', '登录已失效', '请重新登录'] as const
const SOFT_LOGIN_BLOCK_PATTERNS = ['短信登录', '验证码登录', '账号密码登录', '密码登录', '抖音扫码登录', '立即登录'] as const
const LOAD_FAILED_PATTERNS = ['加载失败', '网络异常', '请求失败', '服务异常', '系统异常', '当前环境存在风险'] as const
const LOAD_FAILED_RETRY_PATTERNS = ['重新加载', '点击重试', '刷新重试', '稍后重试', '重试'] as const
const BLANK_VISIBLE_TEXT_MIN_CHARS = 4
const ACTIVE_CLASS_TOKEN_RE = /^(?:.*[-_])?(?:active|selected)(?:[-_].*)?$/i
const INACTIVE_CLASS_TOKEN_RE = /(?:^|[-_])(?:in|de|non|un)[-_]?(?:active|selected)|interactive/i
const KNOWN_RECOMMEND_TAG_RE = /推荐(?:引流|留存|转化|讲解|补库存|加库存|爆品|主推)/g
const BLOCK_TAGS = new Set(['DIV', 'P', 'BR', 'LI', 'TR', 'SECTION', 'ARTICLE', 'HEADER', 'FOOTER', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6'])

/** 归一化表头文字：全角/中文破折号统一为 `-`，并移除全部空白 */
export function normalizeHeaderText(raw: string | null | undefined): string {
  if (!raw) return ''
  return raw
    .replace(/[—–－﹣‑−]/g, '-')
    .replace(/\s+/g, '')
    .trim()
}

/** 根据归一化后的表头文本匹配列角色（严格区分点击率与点击-成交转化率，兼容罗盘商家版/达人版/新版） */
export function matchScreenColumn(rawHeader: string): ScreenColumnKey | undefined {
  const text = normalizeHeaderText(rawHeader)
  if (!text) return undefined

  if ((text.includes('序号') && !text.includes('排序')) || text === '编号') return 'index'
  if (text.includes('商品信息') || text === '商品' || text === '商品名称' || text === '直播商品') return 'product'
  if (text.includes('推荐原因')) return 'recommend'
  if (text.includes('库存') && !text.includes('活动库存')) return 'stock'
  if (
    text.includes('近5分钟商品点击') ||
    text.includes('近5分钟点击') ||
    text.includes('5分钟点击') ||
    text.includes('近5分商品点击') ||
    text.includes('近5分点击') ||
    ((text.includes('商品点击') || text.includes('点击次数') || text.includes('点击人数')) && text.includes('5分钟'))
  ) {
    return 'clicks5m'
  }
  // 必须先判断“点击-成交转化率”和“曝光-成交转化率”，避免被“点击率”误匹配
  if (
    text.includes('点击-成交转化率') ||
    text.includes('商品点击-成交转化率') ||
    text.includes('商品点击成交率') ||
    text.includes('点击成交转化率') ||
    text.includes('点击成交率')
  ) {
    return 'clickConvertRate'
  }
  if (
    text.includes('曝光-成交转化率') ||
    text.includes('商品曝光-成交转化率') ||
    text.includes('曝光成交转化率') ||
    text.includes('曝光成交率')
  ) {
    return 'exposureConvertRate'
  }
  if (
    !text.includes('点击-成交') &&
    !text.includes('点击成交') &&
    !text.includes('成交转化') &&
    (text.includes('曝光-点击转化率') ||
      text.includes('商品曝光-点击') ||
      text.includes('曝光点击率') ||
      text.includes('商品点击率') ||
      text.includes('点击率'))
  ) {
    return 'clickRate'
  }
  if (
    (text.includes('累计成交金额') || text === '成交金额' || text === '商品成交金额' || text.includes('讲解成交')) &&
    !text.includes('分钟最高成交金额') &&
    !text.includes('近5分钟成交金额')
  ) {
    return 'gmv'
  }
  if (text.includes('操作')) return 'action'

  return undefined
}

function leadingSegment(raw: string | null | undefined): string | null {
  if (!raw) return null
  const trimmed = raw.trim()
  if (!trimmed) return null
  const idx = trimmed.search(/[\s\n\r]+/)
  return idx > 0 ? trimmed.slice(0, idx) : null
}

function normalizeNumericInput(raw: string | null | undefined): string | null {
  if (!raw) return null
  const text = raw
    .replace(/[％]/g, '%')
    .replace(/[，]/g, ',')
    .replace(/[￥]/g, '¥')
    .replace(/\s+/g, '')
    .trim()
  if (!text) return null
  if (/^[-—–－﹣‑−]+%?$/.test(text)) return null
  if (/^(?:暂无|暂无数据|无|N\/A|NA|null|undefined)$/i.test(text)) return null
  return text
}

/** 解析通用数值（支持千分位逗号、万/w 单位及主值+环比副文本；`-` / `--` / `暂无` / 空字符串返回 undefined，绝不误算为 0） */
export function parseScreenNumber(raw: string | null | undefined): number | undefined {
  const parseExact = (input: string | null | undefined): number | undefined => {
    const text = normalizeNumericInput(input)
    if (!text) return undefined
    const cleaned = text.replace(/,/g, '').replace(/[¥元次件个笔人]/g, '')
    const match = cleaned.match(/^(\d+(?:\.\d+)?)(万|w|W)?$/)
    if (!match) return undefined
    const base = Number(match[1])
    if (!Number.isFinite(base) || base < 0) return undefined
    if (match[2]) {
      return Math.round(base * 10_000 * 100) / 100
    }
    return base
  }
  const direct = parseExact(raw)
  if (direct !== undefined) return direct
  const lead = leadingSegment(raw)
  return lead ? parseExact(lead) : undefined
}

/** 解析百分比数值（如 `0.62%` 或 `0.62% ↑0.1%` → `0.62`；`-` / `--` / `暂无` 返回 undefined） */
export function parseScreenPercent(raw: string | null | undefined): number | undefined {
  const parseExact = (input: string | null | undefined): number | undefined => {
    const text = normalizeNumericInput(input)
    if (!text) return undefined
    const cleaned = text.replace(/,/g, '')
    const match = cleaned.match(/^(\d+(?:\.\d+)?)%?$/)
    if (!match) return undefined
    const val = Number(match[1])
    if (!Number.isFinite(val) || val < 0) return undefined
    return Math.round(val * 10_000) / 10_000
  }
  const direct = parseExact(raw)
  if (direct !== undefined) return direct
  const lead = leadingSegment(raw)
  return lead ? parseExact(lead) : undefined
}

/** 解析金额数值（支持 `¥`/`￥`、千分位逗号、`万` 单位及主值+环比副文本；`-` / `--` / `暂无` 返回 undefined） */
export function parseScreenMoney(raw: string | null | undefined): number | undefined {
  const parseExact = (input: string | null | undefined): number | undefined => {
    const text = normalizeNumericInput(input)
    if (!text) return undefined
    const cleaned = text.replace(/,/g, '').replace(/^[¥]+/, '').replace(/元$/, '')
    const match = cleaned.match(/^(\d+(?:\.\d+)?)(万|w|W)?$/)
    if (!match) return undefined
    const base = Number(match[1])
    if (!Number.isFinite(base) || base < 0) return undefined
    const scaled = match[2] ? base * 10_000 : base
    return Math.round(scaled * 100) / 100
  }
  const direct = parseExact(raw)
  if (direct !== undefined) return direct
  const lead = leadingSegment(raw)
  return lead ? parseExact(lead) : undefined
}

/** 解析购物车序号（必须是 >= 1 的正整数） */
export function parseCartIndex(raw: string | null | undefined): number | undefined {
  if (!raw) return undefined
  const text = raw
    .replace(/讲解中|置顶|热卖|爆款/g, ' ')
    .replace(/\s+/g, '')
    .trim()
  const match = text.match(/^#?(\d+)号?$/)
  if (!match) return undefined
  const n = Number(match[1])
  if (!Number.isInteger(n) || n < 1) return undefined
  return n
}

/** 清洗商品信息单元格：剥离尾部 `讲解 N 次` 到 explainCount，保留干净主标题 */
export function parseProductTitleCell(raw: string | null | undefined): { title: string; explainCount?: number } {
  if (!raw) return { title: '' }
  let text = raw.replace(/\s+/g, ' ').trim()
  let explainCount: number | undefined
  const match = text.match(/(?:\s*[|·•-]\s*|\s*)讲解\s*(\d+)\s*次\s*$/)
  if (match) {
    const count = Number(match[1])
    if (Number.isInteger(count) && count >= 0) {
      explainCount = count
    }
    text = text.slice(0, match.index).replace(/\s*[|·•-]\s*$/, '').trim()
  }
  return explainCount !== undefined ? { title: text, explainCount } : { title: text }
}

/** 识别推荐原因标签并去重 */
export function extractRecommendTags(raw: string | null | undefined, cell?: Element): string[] {
  const tags: string[] = []
  const seen = new Set<string>()
  const pushTag = (candidate: string): void => {
    const clean = candidate.replace(/\s+/g, '').trim()
    if (!clean) return
    if (/^[-—–－﹣‑−]+$/.test(clean)) return
    if (/^(?:暂无|无|N\/A)$/i.test(clean)) return
    if (!seen.has(clean)) {
      seen.add(clean)
      tags.push(clean)
    }
  }

  const fullText = (raw ?? '').replace(/\s+/g, ' ').trim()
  if (!fullText) return []

  // 1. 优先用正则直接抽取标准官方推荐标签（即使多个 span 无空格拼接也能准确拆分）
  let matchedKnown = false
  for (const m of fullText.matchAll(KNOWN_RECOMMEND_TAG_RE)) {
    matchedKnown = true
    pushTag(m[0])
  }

  // 2. 若单元格内存在独立标签节点，补充抽取其他合法短标签
  if (cell) {
    const tagEls = Array.from(cell.querySelectorAll('[class*="tag"], [class*="badge"], [class*="chip"], span'))
    for (const el of tagEls) {
      if (el.children.length > 0) continue
      if (!isOwnVisible(el)) continue
      const t = (el.textContent ?? '').replace(/\s+/g, '').trim()
      if (!t || t.length > 16) continue
      const knownInChip = [...t.matchAll(KNOWN_RECOMMEND_TAG_RE)]
      if (knownInChip.length > 0) {
        for (const m of knownInChip) pushTag(m[0])
      } else if (!matchedKnown || !tags.some((existing) => existing.includes(t))) {
        pushTag(t)
      }
    }
  }

  // 3. 纯文本无命中标准标签时，按常见分隔符拆分
  if (tags.length === 0) {
    for (const part of fullText.split(/[\s、,，/|;；]+/)) {
      if (part.length <= 16) pushTag(part)
    }
  }

  return tags
}

function isOwnVisible(el: Element): boolean {
  if (el.hasAttribute('hidden')) return false
  if (el.getAttribute('aria-hidden') === 'true') return false
  const view = el.ownerDocument?.defaultView
  if (view) {
    try {
      const style = view.getComputedStyle(el)
      if (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0') return false
    } catch {
      // 忽略样式读取异常
    }
  }
  return true
}

function isElementVisible(el: Element | null | undefined): boolean {
  if (!el) return false
  let cur: Element | null = el
  while (cur && cur.tagName !== 'HTML') {
    if (!isOwnVisible(cur)) return false
    cur = cur.parentElement
  }
  return true
}

function isSkippedRow(row: Element): boolean {
  if (row.matches(MEASURE_OR_PLACEHOLDER_SELECTOR)) return true
  if (!isOwnVisible(row)) return true
  return false
}

/** 读取节点可见文本：对块级子节点插空格防止标题与“讲解 N 次”粘连，行内节点保持原样避免拆散数字 */
function readVisibleText(root: Element, separateBlocks: boolean): string {
  const parts: string[] = []
  const walk = (node: Node): void => {
    if (node.nodeType === 3) {
      const val = node.nodeValue ?? ''
      if (val) parts.push(val)
      return
    }
    if (node.nodeType !== 1) return
    const el = node as Element
    const tag = el.tagName
    if (tag === 'SCRIPT' || tag === 'STYLE' || tag === 'NOSCRIPT' || tag === 'TEMPLATE') return
    if (!isOwnVisible(el)) return
    const isBlock = separateBlocks && BLOCK_TAGS.has(tag)
    if (isBlock) parts.push(' ')
    for (let child = el.firstChild; child; child = child.nextSibling) {
      walk(child)
    }
    if (isBlock) parts.push(' ')
  }
  walk(root)
  return parts.join('').replace(/\s+/g, ' ').trim()
}

function mapHeaderCells(cells: Element[]): { map: ScreenColumnMap; count: number } {
  const map: ScreenColumnMap = {}
  let colIdx = 0
  let count = 0
  for (const cell of cells) {
    const spanAttr = Number(cell.getAttribute('colspan') ?? '1')
    const colSpan = Number.isInteger(spanAttr) && spanAttr > 1 ? spanAttr : 1
    const key = matchScreenColumn(readVisibleText(cell, true) || cell.textContent || '')
    if (key && map[key] === undefined) {
      map[key] = colIdx
      count++
    }
    colIdx += colSpan
  }
  return { map, count }
}

function isProductHeaderMap(map: ScreenColumnMap): boolean {
  const keys = Object.keys(map) as ScreenColumnKey[]
  if (keys.length === 0) return false
  if (
    map.clicks5m !== undefined ||
    map.clickRate !== undefined ||
    map.clickConvertRate !== undefined ||
    map.exposureConvertRate !== undefined
  ) {
    return true
  }
  if (map.index !== undefined && keys.length >= 2) return true
  if (map.product !== undefined && (map.stock !== undefined || map.gmv !== undefined || map.recommend !== undefined || map.action !== undefined)) {
    return true
  }
  return false
}

function extractNativeTableHeader(table: HTMLTableElement): { map: ScreenColumnMap; headerRow?: Element } {
  const theadRows = Array.from(table.querySelectorAll('thead tr')).filter((tr) => !tr.matches(MEASURE_OR_PLACEHOLDER_SELECTOR))
  let bestMap: ScreenColumnMap = {}
  let bestCount = 0
  let bestRow: Element | undefined

  const candidates = theadRows.length > 0 ? theadRows : Array.from(table.querySelectorAll('tr')).slice(0, 2)
  for (const tr of candidates) {
    if (tr.closest('table') !== table) continue
    const cells = Array.from(tr.children).filter((c) => c.tagName === 'TH' || (theadRows.length > 0 && c.tagName === 'TD'))
    if (cells.length === 0) continue
    const { map, count } = mapHeaderCells(cells)
    if (count > bestCount) {
      bestCount = count
      bestMap = map
      bestRow = tr
    }
  }
  return { map: bestMap, headerRow: bestRow }
}

function extractNativeTableBodyRows(table: HTMLTableElement, headerRow?: Element): Element[] {
  const bodies = Array.from(table.tBodies)
  const rawRows =
    bodies.length > 0
      ? bodies.flatMap((tb) => Array.from(tb.rows))
      : Array.from(table.rows).filter((tr) => tr !== headerRow)
  return rawRows.filter((tr) => {
    if (tr.closest('table') !== table) return false
    if (tr === headerRow) return false
    if (isSkippedRow(tr)) return false
    const cells = Array.from(tr.children).filter((c) => c.tagName === 'TD' || c.tagName === 'TH')
    if (cells.length === 0) return false
    // 跳过全是 th 的非数据表头行
    if (cells.every((c) => c.tagName === 'TH')) return false
    return true
  })
}

interface TableUnit {
  wrapper: Element | null
  map: ScreenColumnMap
  rows: Array<{ el: Element; cells: Element[]; rowKey?: string }>
}

function findTableWrapper(el: Element): Element | null {
  return (
    el.closest('.ant-table, .arco-table, .auxo-table, [class*="table-container"], [class*="table-wrapper"]') ??
    el.parentElement
  )
}

function findSplitBodyTable(
  headerTable: HTMLTableElement,
  allTables: HTMLTableElement[],
  usedBodies: Set<HTMLTableElement>
): HTMLTableElement | undefined {
  // 1. 常见 UI 库分体结构：*-table-header + *-table-body
  const headerBox = headerTable.closest('.ant-table-header, .arco-table-header, .auxo-table-header, [class*="table-header"]')
  if (headerBox?.parentElement) {
    const bodyBox = Array.from(headerBox.parentElement.children).find(
      (el) =>
        el !== headerBox &&
        el.matches('.ant-table-body, .arco-table-body, .auxo-table-body, [class*="table-body"]') &&
        isElementVisible(el)
    )
    const bodyTable = bodyBox?.querySelector('table') as HTMLTableElement | null
    if (bodyTable && bodyTable !== headerTable && !usedBodies.has(bodyTable) && isElementVisible(bodyTable)) {
      return bodyTable
    }
  }

  // 2. 同一表格容器内紧邻的下一个 <table>
  const idx = allTables.indexOf(headerTable)
  const headerWrapper = findTableWrapper(headerTable)
  for (let i = idx + 1; i < allTables.length; i++) {
    const cand = allTables[i]!
    if (usedBodies.has(cand) || !isElementVisible(cand)) continue
    const candHeader = extractNativeTableHeader(cand)
    const candRows = extractNativeTableBodyRows(cand, candHeader.headerRow)
    if (candRows.length === 0) continue
    // 如果候选项本身就有完整表头（且不是纯空/隐藏表头），则它是独立表而非分体表体
    if (Object.keys(candHeader.map).length > 0 && isElementVisible(candHeader.headerRow)) break
    const candWrapper = findTableWrapper(cand)
    if (
      cand.parentElement === headerTable.parentElement ||
      (headerWrapper && candWrapper && (headerWrapper === candWrapper || headerWrapper.contains(cand)))
    ) {
      return cand
    }
    break
  }

  return undefined
}

function collectNativeTableUnits(doc: Document): TableUnit[] {
  const allTables = Array.from(doc.querySelectorAll('table')) as HTMLTableElement[]
  const usedBodies = new Set<HTMLTableElement>()
  const units: TableUnit[] = []

  for (const table of allTables) {
    if (usedBodies.has(table) || !isElementVisible(table)) continue
    const { map, headerRow } = extractNativeTableHeader(table)
    if (Object.keys(map).length === 0) continue

    const ownRows = extractNativeTableBodyRows(table, headerRow)
    if (ownRows.length > 0) {
      units.push({
        wrapper: findTableWrapper(table),
        map,
        rows: ownRows.map((tr) => ({
          el: tr,
          cells: Array.from(tr.children).filter((c) => c.tagName === 'TD' || c.tagName === 'TH'),
          rowKey: tr.getAttribute('data-row-key') ?? tr.getAttribute('data-key') ?? undefined
        }))
      })
      continue
    }

    // 表头表（无数据行）：尝试匹配分体表体表
    const bodyTable = findSplitBodyTable(table, allTables, usedBodies)
    if (bodyTable) {
      usedBodies.add(bodyTable)
      const bodyHeader = extractNativeTableHeader(bodyTable)
      const bodyRows = extractNativeTableBodyRows(bodyTable, bodyHeader.headerRow)
      units.push({
        wrapper: findTableWrapper(table) ?? findTableWrapper(bodyTable),
        map,
        rows: bodyRows.map((tr) => ({
          el: tr,
          cells: Array.from(tr.children).filter((c) => c.tagName === 'TD' || c.tagName === 'TH'),
          rowKey: tr.getAttribute('data-row-key') ?? tr.getAttribute('data-key') ?? undefined
        }))
      })
    } else {
      // 保留空表头单元（便于感知已勾选列与空表状态）
      units.push({
        wrapper: findTableWrapper(table),
        map,
        rows: []
      })
    }
  }

  return units
}

function collectAriaTableUnits(doc: Document): TableUnit[] {
  const containers = Array.from(doc.querySelectorAll('[role="table"], [role="grid"]')).filter(
    (el) => el.tagName !== 'TABLE' && isElementVisible(el)
  )
  const units: TableUnit[] = []

  for (const container of containers) {
    const allRows = Array.from(container.querySelectorAll('[role="row"]')).filter(
      (r) => r.closest('[role="table"], [role="grid"]') === container && !isSkippedRow(r)
    )
    let bestMap: ScreenColumnMap = {}
    let bestCount = 0
    const headerRowSet = new Set<Element>()

    for (const row of allRows) {
      const colHeaders = Array.from(row.querySelectorAll('[role="columnheader"]')).filter(
        (c) => c.closest('[role="row"]') === row
      )
      if (colHeaders.length === 0) continue
      headerRowSet.add(row)
      const { map, count } = mapHeaderCells(colHeaders)
      if (count > bestCount) {
        bestCount = count
        bestMap = map
      }
    }

    if (Object.keys(bestMap).length === 0) continue

    const dataRows: Array<{ el: Element; cells: Element[]; rowKey?: string }> = []
    for (const row of allRows) {
      if (headerRowSet.has(row)) continue
      const cells = Array.from(row.querySelectorAll('[role="cell"], [role="gridcell"]')).filter(
        (c) => c.closest('[role="row"]') === row
      )
      if (cells.length === 0) continue
      dataRows.push({
        el: row,
        cells,
        rowKey: row.getAttribute('data-row-key') ?? row.getAttribute('data-key') ?? undefined
      })
    }

    units.push({
      wrapper: container,
      map: bestMap,
      rows: dataRows
    })
  }

  return units
}

function collectDivTableUnits(doc: Document): TableUnit[] {
  const headerContainers = Array.from(
    doc.querySelectorAll('[class*="table-header"], [class*="table-thead"], [class*="list-header"]')
  ).filter(
    (el) =>
      el.tagName !== 'TABLE' &&
      !el.closest('table, [role="table"], [role="grid"]') &&
      !el.querySelector('table, [role="table"], [role="grid"]') &&
      isElementVisible(el)
  )

  const units: TableUnit[] = []
  const seenWrappers = new Set<Element>()

  for (const headerEl of headerContainers) {
    const headerRow =
      headerEl.querySelector('[class*="header-row"], [class*="table-row"], [class*="tr"]') ?? headerEl
    const headerCells = Array.from(headerRow.children).filter((c) => isElementVisible(c))
    if (headerCells.length < 2) continue
    const { map } = mapHeaderCells(headerCells)
    if (!isProductHeaderMap(map)) continue

    const wrapper = findTableWrapper(headerEl) ?? headerEl.parentElement
    if (!wrapper || seenWrappers.has(wrapper)) continue
    seenWrappers.add(wrapper)

    const bodyRows = Array.from(
      wrapper.querySelectorAll('[class*="table-row"], [class*="list-row"], [class*="table-tr"]')
    ).filter((r) => {
      if (headerEl.contains(r) || r === headerRow || isSkippedRow(r)) return false
      const cells = Array.from(r.children).filter((c) => isElementVisible(c))
      return cells.length >= 2
    })

    units.push({
      wrapper,
      map,
      rows: bodyRows.map((el) => ({
        el,
        cells: Array.from(el.children).filter((c) => isElementVisible(c)),
        rowKey: el.getAttribute('data-row-key') ?? el.getAttribute('data-key') ?? undefined
      }))
    })
  }

  return units
}

function extractEmbeddedCartIndex(
  rowEl: Element,
  productCell?: Element,
  productRawText?: string
): { cartIndex: number; strippedTitle?: string } | undefined {
  for (const attr of ['data-cart-index', 'data-index', 'data-seq']) {
    const raw = rowEl.getAttribute(attr)?.trim()
    if (raw && /^\d{1,3}$/.test(raw)) {
      const n = Number(raw)
      if (Number.isInteger(n) && n >= 1 && n <= 999) return { cartIndex: n }
    }
  }

  if (productCell) {
    const badges = Array.from(
      productCell.querySelectorAll('[class*="index"], [class*="seq"], [class*="num"], [class*="badge"], [class*="order"], [class*="rank"]')
    )
    for (const badge of badges) {
      if (!isOwnVisible(badge)) continue
      const n = parseCartIndex(readVisibleText(badge, false))
      if (n !== undefined && n <= 999) {
        const text = (productRawText ?? readVisibleText(productCell, true)).trim()
        const stripped = text.replace(new RegExp(`^#?${n}号?\\s+`), '').trim()
        return { cartIndex: n, ...(stripped && stripped !== text ? { strippedTitle: stripped } : {}) }
      }
    }
  }

  if (productRawText) {
    const leadMatch = productRawText.trim().match(/^#?(\d{1,3})号?\s+(.+)$/)
    if (leadMatch) {
      const n = Number(leadMatch[1])
      if (Number.isInteger(n) && n >= 1 && n <= 999) {
        return { cartIndex: n, strippedTitle: leadMatch[2]!.trim() }
      }
    }
  }

  return undefined
}

function detectRowExplaining(rowEl: Element, actionCell?: Element): boolean {
  if (rowEl.getAttribute('data-explaining') === 'true') return true
  if (rowEl.querySelector('[data-explaining="true"]')) return true
  const actionText = actionCell ? readVisibleText(actionCell, true) : ''
  if (actionText.includes('取消讲解') || actionText.includes('讲解中')) return true
  const rowText = readVisibleText(rowEl, true)
  return rowText.includes('取消讲解') || rowText.includes('讲解中')
}

function parseRowFromUnit(
  row: { el: Element; cells: Element[]; rowKey?: string },
  map: ScreenColumnMap,
  fallbackCartIndex?: number
): ScreenProductRow | undefined {
  const cellAt = (key: ScreenColumnKey): Element | undefined => {
    const idx = map[key]
    return idx !== undefined ? row.cells[idx] : undefined
  }

  const indexCell = cellAt('index')
  const productCell = cellAt('product')
  const productRawText = productCell ? readVisibleText(productCell, true) : ''

  let cartIndex = indexCell ? parseCartIndex(readVisibleText(indexCell, true)) : fallbackCartIndex
  let titleInput = productRawText
  if (cartIndex === undefined && !indexCell && productCell) {
    const embedded = extractEmbeddedCartIndex(row.el, productCell, productRawText)
    if (embedded) {
      cartIndex = embedded.cartIndex
      if (embedded.strippedTitle) titleInput = embedded.strippedTitle
    }
  }
  if (cartIndex === undefined || !Number.isInteger(cartIndex) || cartIndex < 1) return undefined

  const { title, explainCount } = parseProductTitleCell(titleInput)

  const stockCell = cellAt('stock')
  const stockNum = stockCell ? parseScreenNumber(readVisibleText(stockCell, true)) : undefined
  const stock = stockNum !== undefined ? Math.round(stockNum) : undefined

  const clicksCell = cellAt('clicks5m')
  const clicksNum = clicksCell ? parseScreenNumber(readVisibleText(clicksCell, true)) : undefined
  const clicks5m = clicksNum !== undefined ? Math.round(clicksNum) : undefined

  const clickRateCell = cellAt('clickRate')
  const clickRatePct = clickRateCell ? parseScreenPercent(readVisibleText(clickRateCell, true)) : undefined

  const clickConvertCell = cellAt('clickConvertRate')
  const clickConvertRatePct = clickConvertCell ? parseScreenPercent(readVisibleText(clickConvertCell, true)) : undefined

  const exposureConvertCell = cellAt('exposureConvertRate')
  const exposureConvertRatePct = exposureConvertCell
    ? parseScreenPercent(readVisibleText(exposureConvertCell, true))
    : undefined

  const gmvCell = cellAt('gmv')
  const gmvYuan = gmvCell ? parseScreenMoney(readVisibleText(gmvCell, true)) : undefined

  const recommendCell = cellAt('recommend')
  const recommendTags = recommendCell ? extractRecommendTags(readVisibleText(recommendCell, true), recommendCell) : []

  const actionCell = cellAt('action')
  const explaining = detectRowExplaining(row.el, actionCell)

  const parsed: ScreenProductRow = {
    cartIndex,
    title
  }
  if (explaining) parsed.explaining = true
  if (explainCount !== undefined) parsed.explainCount = explainCount
  if (stock !== undefined) parsed.stock = stock
  if (clicks5m !== undefined) parsed.clicks5m = clicks5m
  if (clickRatePct !== undefined) parsed.clickRatePct = clickRatePct
  if (clickConvertRatePct !== undefined) parsed.clickConvertRatePct = clickConvertRatePct
  if (exposureConvertRatePct !== undefined) parsed.exposureConvertRatePct = exposureConvertRatePct
  if (gmvYuan !== undefined) parsed.gmvYuan = gmvYuan
  if (recommendTags.length > 0) parsed.recommendTags = recommendTags

  return parsed
}

function mergeProductRow(existing: ScreenProductRow, incoming: ScreenProductRow): ScreenProductRow {
  const merged: ScreenProductRow = {
    cartIndex: existing.cartIndex,
    title: existing.title || incoming.title
  }
  if (existing.explaining || incoming.explaining) merged.explaining = true
  const explainCount = existing.explainCount ?? incoming.explainCount
  if (explainCount !== undefined) merged.explainCount = explainCount
  const stock = existing.stock ?? incoming.stock
  if (stock !== undefined) merged.stock = stock
  const clicks5m = existing.clicks5m ?? incoming.clicks5m
  if (clicks5m !== undefined) merged.clicks5m = clicks5m
  const clickRatePct = existing.clickRatePct ?? incoming.clickRatePct
  if (clickRatePct !== undefined) merged.clickRatePct = clickRatePct
  const clickConvertRatePct = existing.clickConvertRatePct ?? incoming.clickConvertRatePct
  if (clickConvertRatePct !== undefined) merged.clickConvertRatePct = clickConvertRatePct
  const exposureConvertRatePct = existing.exposureConvertRatePct ?? incoming.exposureConvertRatePct
  if (exposureConvertRatePct !== undefined) merged.exposureConvertRatePct = exposureConvertRatePct
  const gmvYuan = existing.gmvYuan ?? incoming.gmvYuan
  if (gmvYuan !== undefined) merged.gmvYuan = gmvYuan

  if (existing.recommendTags?.length || incoming.recommendTags?.length) {
    merged.recommendTags = Array.from(new Set([...(existing.recommendTags ?? []), ...(incoming.recommendTags ?? [])]))
  }
  return merged
}

/**
 * 纯只读识别：大屏当前是否处于阻断/异常态，并返回脱敏枚举原因（绝不暴露弹窗原文或账号信息，RD-0075）。
 * - roleMismatch：罗盘提示“当前账号类型不支持访问直播大屏 / 身份不符”
 * - modal：平台“检测到您长时间未操作”等保护弹窗遮挡
 * - loginRequired：未登录或登录态失效（独立商家会话首次登录抖店时常见）
 * - loadFailed：无商品行且页面明确出现“加载失败 + 重新加载/重试”
 */
export function detectScreenBlockedReason(doc: Document, hasRows = false): ScreenBlockedReason | undefined {
  for (const modal of Array.from(doc.querySelectorAll(MODAL_SELECTOR))) {
    if (!isElementVisible(modal)) continue
    const text = readVisibleText(modal, true).replace(/\s+/g, '')
    if (
      text.includes('当前账号类型不支持访问直播大屏') ||
      (text.includes('身份不符') && (text.includes('罗盘') || text.includes('商家请访问') || text.includes('达人请访问')))
    ) {
      return 'roleMismatch'
    }
    if (text.includes('检测到您长时间未操作') && (text.includes('保护机制') || text.includes('恢复'))) {
      return 'modal'
    }
  }
  const body = doc.body
  if (body) {
    const bodyText = readVisibleText(body, true).replace(/\s+/g, '')
    if (
      bodyText.includes('当前账号类型不支持访问直播大屏') ||
      (bodyText.includes('身份不符') && (bodyText.includes('商家请访问罗盘') || bodyText.includes('达人请访问罗盘')))
    ) {
      return 'roleMismatch'
    }
    if (LOGIN_BLOCK_PATTERNS.some((pattern) => bodyText.includes(pattern))) {
      return 'loginRequired'
    }
    if (!hasRows && SOFT_LOGIN_BLOCK_PATTERNS.some((pattern) => bodyText.includes(pattern))) {
      return 'loginRequired'
    }
    if (
      !hasRows &&
      LOAD_FAILED_PATTERNS.some((pattern) => bodyText.includes(pattern)) &&
      LOAD_FAILED_RETRY_PATTERNS.some((pattern) => bodyText.includes(pattern))
    ) {
      return 'loadFailed'
    }
  }
  return undefined
}

type OverviewMetricKey = keyof ScreenOverviewMetrics

function normalizeOverviewLabel(raw: string | null | undefined): string {
  if (!raw) return ''
  // 括号里写着“近5分钟”“退款”之类的是另一个指标，不能去掉括号后当成累计值（RD-0089）
  if (/[（(][^）)]*(?:分钟|小时|昨|退|取消|目标|预计|最高|峰值|人均)[^）)]*[）)]/.test(raw)) return ''
  return raw
    .replace(/[—–－﹣‑−]/g, '-')
    .replace(/[（(][^）)]{1,10}[）)]/g, '')
    .replace(/[:：?？\s]+/g, '')
    .trim()
}

/** 严格匹配直播大屏实时核心大盘概况指标标签（排除累计观看/人均观看时长/近5分钟/分钟最高等干扰项） */
export function matchOverviewMetricKey(rawLabel: string | null | undefined): OverviewMetricKey | undefined {
  const text = normalizeOverviewLabel(rawLabel)
  if (!text || text.length < 2 || text.length > 20) return undefined

  if (
    !text.includes('累计观看') &&
    !text.includes('总观看') &&
    !text.includes('人均') &&
    !text.includes('时长') &&
    !text.includes('最高') &&
    !text.includes('峰值') &&
    !text.includes('平均') &&
    !text.includes('趋势') &&
    !text.includes('占比') &&
    !text.includes('率') &&
    (text === '在线人数' ||
      text === '实时在线' ||
      text === '实时在线人数' ||
      text === '当前在线' ||
      text === '当前在线人数' ||
      text === '直播间在线人数' ||
      text === '观看人数' ||
      text === '实时观看人数' ||
      text === '当前观看人数')
  ) {
    return 'onlineCount'
  }

  if (
    !text.includes('5分钟') &&
    !text.includes('5分') &&
    !text.includes('1分钟') &&
    !text.includes('点击率') &&
    !text.includes('转化率') &&
    !text.includes('点击-成交') &&
    !text.includes('点击成交') &&
    !text.includes('曝光-点击') &&
    !text.includes('曝光点击') &&
    !text.includes('人均') &&
    !text.includes('占比') &&
    !text.includes('最高') &&
    !text.includes('峰值') &&
    (text === '商品点击' ||
      text === '商品点击次数' ||
      text === '累计商品点击' ||
      text === '累计商品点击次数' ||
      text === '商品点击人数' ||
      text === '累计商品点击人数' ||
      text === '直播间商品点击' ||
      text === '直播间商品点击次数')
  ) {
    return 'productClicks'
  }

  if (
    !text.includes('5分钟') &&
    !text.includes('5分') &&
    !text.includes('1分钟') &&
    !text.includes('客单') &&
    !text.includes('转化率') &&
    !text.includes('率') &&
    !text.includes('取消') &&
    !text.includes('退款') &&
    !text.includes('退单') &&
    !text.includes('最高') &&
    !text.includes('峰值') &&
    !text.includes('人均') &&
    !text.includes('占比') &&
    !text.includes('金额') &&
    (text === '成交订单' ||
      text === '直播间成交订单数' ||
      text === '本场成交订单数' ||
      text === '成交订单数' ||
      text === '累计成交订单' ||
      text === '累计成交订单数' ||
      text === '成交件数' ||
      text === '累计成交件数' ||
      text === '有效订单数' ||
      text === '有效成交订单数' ||
      text === '成交单数' ||
      text === '支付订单数' ||
      text === '成交笔数')
  ) {
    return 'orderCount'
  }

  if (
    !text.includes('分钟最高') &&
    !text.includes('最高成交') &&
    !text.includes('5分钟') &&
    !text.includes('5分') &&
    !text.includes('1分钟') &&
    !text.includes('千次') &&
    !text.toUpperCase().includes('GPM') &&
    !text.includes('人均') &&
    !text.includes('客单') &&
    !text.includes('退款') &&
    !text.includes('退单') &&
    !text.includes('目标') &&
    !text.includes('预计') &&
    !text.includes('环比') &&
    !text.includes('同比') &&
    !text.includes('占比') &&
    !text.includes('率') &&
    (text === '成交金额' ||
      text === '累计成交金额' ||
      text === '支付金额' ||
      text === '累计支付金额' ||
      text === '用户支付金额' ||
      text === '直播间成交金额' ||
      text === '直播间用户支付金额' ||
      text === '本场成交金额' ||
      text === '实时成交额' ||
      text === '实时成交金额' ||
      text === '成交额' ||
      text === '累计成交额' ||
      /^(?:成交|实时|累计|直播间)?gmv$/i.test(text))
  ) {
    return 'gmvYuan'
  }

  return undefined
}

function parseOverviewValue(key: OverviewMetricKey, raw: string | null | undefined, exactOnly = false): number | undefined {
  if (!raw) return undefined
  const trimmed = raw.trim()
  if (!trimmed) return undefined

  const tryOne = (input: string): number | undefined => {
    const normalized = input.replace(/^([¥￥])\s+/, '$1').trim()
    if (!normalized) return undefined
    if (/[%％]/.test(normalized)) return undefined
    if (key === 'gmvYuan') {
      const compact = normalizeNumericInput(normalized)
      if (!compact) return undefined
      const cleaned = compact.replace(/,/g, '').replace(/^[¥]+/, '').replace(/元$/, '')
      const match = cleaned.match(/^(\d+(?:\.\d+)?)(万|w|W)?$/)
      if (!match) return undefined
      const base = Number(match[1])
      if (!Number.isFinite(base) || base < 0) return undefined
      const scaled = match[2] ? base * 10_000 : base
      return Math.round(scaled * 100) / 100
    }
    if (/[¥￥]/.test(normalized)) return undefined
    const compact = normalizeNumericInput(normalized)
    if (!compact) return undefined
    const cleaned = compact.replace(/,/g, '').replace(/[次件个笔人单]$/, '')
    const match = cleaned.match(/^(\d+(?:\.\d+)?)(万|w|W)?$/)
    if (!match) return undefined
    const base = Number(match[1])
    if (!Number.isFinite(base) || base < 0) return undefined
    const scaled = match[2] ? base * 10_000 : base
    return Math.round(scaled)
  }

  const direct = tryOne(trimmed)
  if (direct !== undefined) return direct
  if (exactOnly) return undefined
  const normalizedLeadSource = trimmed.replace(/^([¥￥])\s+/, '$1')
  const lead = leadingSegment(normalizedLeadSource)
  return lead ? tryOne(lead) : undefined
}

function isInsideExcludedOverviewZone(el: Element, excludedContainers?: ReadonlySet<Element>): boolean {
  if (el.closest(OVERVIEW_TABLE_EXCLUSION_SELECTOR)) return true
  if (el.closest(MODAL_SELECTOR)) return true
  if (excludedContainers && excludedContainers.size > 0) {
    let cur: Element | null = el
    while (cur) {
      if (excludedContainers.has(cur)) return true
      cur = cur.parentElement
    }
  }
  return false
}

function readDirectText(el: Element): string {
  const parts: string[] = []
  for (let child = el.firstChild; child; child = child.nextSibling) {
    if (child.nodeType === 3) {
      const val = child.nodeValue ?? ''
      if (val) parts.push(val)
    }
  }
  return parts.join(' ').replace(/\s+/g, ' ').trim()
}

function containerHasOtherOverviewLabel(container: Element, labelEl: Element, ownKey: OverviewMetricKey): boolean {
  const descendants = Array.from(container.querySelectorAll('*'))
  for (const el of descendants) {
    if (el === labelEl || labelEl.contains(el) || el.contains(labelEl)) continue
    if (OVERVIEW_SKIP_TAGS.has(el.tagName) || !isOwnVisible(el)) continue
    const text = readVisibleText(el, true)
    if (text && text.length <= 24) {
      const otherKey = matchOverviewMetricKey(text)
      if (otherKey && otherKey !== ownKey) return true
    }
    const direct = readDirectText(el)
    if (direct && direct.length <= 24) {
      const otherDirectKey = matchOverviewMetricKey(direct)
      if (otherDirectKey && otherDirectKey !== ownKey) return true
    }
  }
  return false
}

const visibleBlockText = (el: Element): string => (isOwnVisible(el) ? readVisibleText(el, true).trim() : '')

/** 数值的位置上明写着“-”“--”“暂无”：这个指标现在没有数，不能再去认旁边别的卡片的数字（RD-0089） */
function isBlankValue(el: Element): boolean {
  const text = visibleBlockText(el)
  const lead = leadingSegment(text) ?? text
  return lead !== '' && normalizeNumericInput(lead) === null
}

/** 像另一个指标的名字，例如“成交人数”“退款金额”“点击率” */
const isMetricName = (text: string): boolean => /^[^\d¥%]{2,14}(?:数|额|率|量|价|时长|gmv)(?:[（(][^）)]*[）)])?$/i.test(text.replace(/\s+/g, ''))

/** 旁边是一张完整的别的指标卡（有名字也有数字） */
function isOtherMetricCard(el: Element): boolean {
  let name = false
  let value = false
  for (const node of [el, ...Array.from(el.querySelectorAll('*'))]) {
    if (node.children.length > 0 && !readDirectText(node)) continue
    const text = node.children.length > 0 ? readDirectText(node) : visibleBlockText(node)
    if (!text || !isOwnVisible(node)) continue
    if (isMetricName(text)) name = true
    else if (/\d/.test(text)) value = true
    if (name && value) return true
  }
  return false
}

/** 同一层里属于这个标签的兄弟元素：碰到下一个指标名、别的指标卡就到头 */
function ownSiblings(container: Element, labelEl: Element): Element[] {
  const children = Array.from(container.children)
  const at = children.findIndex((c) => c === labelEl || c.contains(labelEl))
  const stop = (c: Element): boolean => isMetricName(visibleBlockText(c)) || isOtherMetricCard(c)
  const after: Element[] = []
  for (const c of children.slice(at + 1)) {
    if (stop(c)) break
    after.push(c)
  }
  const before: Element[] = []
  for (const c of children.slice(0, at).reverse()) {
    if (stop(c)) break
    before.push(c)
  }
  return [...after, ...before]
}

function extractValueFromCandidateNodes(
  candidates: Element[],
  key: OverviewMetricKey,
  skipRoot?: Element
): number | undefined {
  let fallback: number | undefined
  for (const cand of candidates) {
    if (skipRoot && (cand === skipRoot || cand.contains(skipRoot) || skipRoot.contains(cand))) continue
    if (OVERVIEW_SKIP_TAGS.has(cand.tagName) || !isOwnVisible(cand)) continue
    const compactText = readVisibleText(cand, false)
    if (!compactText || compactText.length > 48) continue
    if (matchOverviewMetricKey(compactText) !== undefined) continue
    const exact = parseOverviewValue(key, compactText, true)
    if (exact !== undefined) return exact
    if (fallback === undefined) {
      const blockText = readVisibleText(cand, true)
      const loose = parseOverviewValue(key, blockText, false)
      if (loose !== undefined) fallback = loose
    }
  }
  return fallback
}

/**
 * 纯只读采集直播大屏实时核心大盘概况（在线人数 / 商品点击 / 成交订单 / 成交金额，RD-0082）。
 * 严格排除商品表（table / role=table / role=grid / 虚拟表）与弹窗区域，仅读取可见元素；
 * 解析不到合法非负数则省略该字段；4 个字段全无时返回 undefined。
 */
export function readScreenOverview(
  doc: Document,
  excludedContainers?: ReadonlySet<Element>
): ScreenOverviewMetrics | undefined {
  const body = doc.body
  if (!body) return undefined

  const result: ScreenOverviewMetrics = {}
  /** 件数只在整页都没有订单数时才当单数用：两个混着认，数字会来回跳（RD-0089） */
  let pieces: number | undefined
  let orderLabelSeen = false
  const put = (key: OverviewMetricKey, label: string, value: number | undefined): void => {
    if (key === 'orderCount') {
      if (label.includes('件数')) {
        pieces ??= value
        return
      }
      orderLabelSeen = true
    }
    if (value !== undefined) result[key] = value
  }
  const allElements = Array.from(body.querySelectorAll('*'))

  for (const el of allElements) {
    if (OVERVIEW_SKIP_TAGS.has(el.tagName)) continue
    if (
      result.onlineCount !== undefined &&
      result.productClicks !== undefined &&
      result.orderCount !== undefined &&
      result.gmvYuan !== undefined
    ) {
      break
    }
    if (!isElementVisible(el) || isInsideExcludedOverviewZone(el, excludedContainers)) continue

    // 1. 容器直接文本节点为标签 + 子节点为数值（兼容 mock/zhongkong/screen.html 的 <section>在线人数<strong>1,284</strong></section>）
    const directText = readDirectText(el)
    if (directText && el.children.length > 0) {
      const directKey = matchOverviewMetricKey(directText)
      if (directKey && result[directKey] === undefined) {
        const children = Array.from(el.children)
        const blank = children.some(isBlankValue)
        const val = blank
          ? undefined
          : (extractValueFromCandidateNodes(children, directKey) ??
            extractValueFromCandidateNodes(Array.from(el.querySelectorAll('*')), directKey))
        put(directKey, directText, val)
        if (blank || val !== undefined) continue
      }
    }

    const visibleText = readVisibleText(el, true)
    if (!visibleText || visibleText.length > 48) continue

    // 2. 独立标签元素 + 兄弟/同卡片数值节点（常见 Arco / Auxo / 罗盘指标卡）
    const labelKey = matchOverviewMetricKey(visibleText)
    if (labelKey && result[labelKey] === undefined) {
      // 跳过仅包裹更深层同类标签的外层元素，优先从最内层标签元素出发
      const hasInnerMatchingChild = Array.from(el.children).some(
        (child) => isOwnVisible(child) && matchOverviewMetricKey(readVisibleText(child, true)) === labelKey
      )
      if (hasInnerMatchingChild) continue

      let found: number | undefined
      let blank = false

      // 2a. 优先检查紧邻下一个兄弟元素（兼容 <dl><dt>标签</dt><dd>数值</dd></dl>）
      const nextSib = el.nextElementSibling
      if (nextSib && isOwnVisible(nextSib) && !isInsideExcludedOverviewZone(nextSib, excludedContainers)) {
        const nextText = readVisibleText(nextSib, true)
        if (isBlankValue(nextSib)) blank = true
        else if (matchOverviewMetricKey(nextText) === undefined && !isMetricName(nextText) && !isOtherMetricCard(nextSib)) {
          found =
            extractValueFromCandidateNodes([nextSib], labelKey) ??
            extractValueFromCandidateNodes(Array.from(nextSib.querySelectorAll('*')), labelKey)
        }
      }

      // 2b. 沿父容器向上最多找 2 层独立指标卡（禁止跨越包含其他指标标签的多卡容器）
      let container: Element | null = el.parentElement
      for (let depth = 0; !blank && found === undefined && depth < 2 && container && container !== body; depth++) {
        if (isInsideExcludedOverviewZone(container, excludedContainers)) break
        if (containerHasOtherOverviewLabel(container, el, labelKey)) break
        const siblings = ownSiblings(container, el)
        if (siblings.some(isBlankValue)) {
          blank = true
          break
        }

        // 独立单卡内兼容“数值在前、标签在后”的布局
        if (depth === 0 && el.previousElementSibling && siblings.includes(el.previousElementSibling) && isOwnVisible(el.previousElementSibling)) {
          found =
            extractValueFromCandidateNodes([el.previousElementSibling], labelKey) ??
            extractValueFromCandidateNodes(Array.from(el.previousElementSibling.querySelectorAll('*')), labelKey)
        }
        if (found === undefined) {
          found =
            extractValueFromCandidateNodes(siblings, labelKey, el) ??
            extractValueFromCandidateNodes(siblings.flatMap((s) => Array.from(s.querySelectorAll('*'))), labelKey, el)
        }
        if (found === undefined) {
          const parentDirect = readDirectText(container)
          if (parentDirect) found = parseOverviewValue(labelKey, parentDirect, false)
        }
        container = container.parentElement
      }

      put(labelKey, visibleText, found)
      if (blank || found !== undefined) continue
    }

    // 3. 单行内联节点：“在线人数：1,284” / “成交金额 ¥1.2万”
    if (el.children.length === 0) {
      const inlineMatch = visibleText.match(
        /^([^\d¥￥:：\s]{2,16})\s*[:：]?\s*([¥￥]?\s*\d[\d,.]*(?:\s*[万wW])?(?:\s*[元次件个笔人单])?)$/
      )
      if (inlineMatch) {
        const inlineKey = matchOverviewMetricKey(inlineMatch[1])
        if (inlineKey && result[inlineKey] === undefined) {
          const val = parseOverviewValue(inlineKey, inlineMatch[2], true)
          put(inlineKey, inlineMatch[1]!, val)
        }
      }
    }
  }

  if (!orderLabelSeen && pieces !== undefined) result.orderCount = pieces
  return Object.keys(result).length > 0 ? result : undefined
}

/**
 * 纯只读扫描罗盘·经营 `/shop/live-list` 中的合法商家直播大屏链接（绝不点击任何按钮，RD-0082）。
 * 仅在当前页为 `https://compass.jinritemai.com/shop/live-list` 且页面存在带查询参数（如 live_room_id）的
 * `/screen/live/shop` 可见链接时返回目标 URL；否则返回 undefined。
 */
export function findShopLiveScreenHref(doc: Document, currentHref?: string): string | undefined {
  const baseRaw = currentHref ?? doc.location?.href ?? ''
  if (!baseRaw) return undefined
  let baseUrl: URL
  try {
    baseUrl = new URL(baseRaw)
  } catch {
    return undefined
  }
  if (
    baseUrl.protocol !== 'https:' ||
    baseUrl.hostname.toLowerCase() !== 'compass.jinritemai.com' ||
    !(baseUrl.pathname === '/shop/live-list' || baseUrl.pathname.startsWith('/shop/live-list/'))
  ) {
    return undefined
  }

  let bestHref: string | undefined
  let bestScore = -1
  for (const anchor of Array.from(doc.querySelectorAll('a[href]'))) {
    if (!isElementVisible(anchor)) continue
    const rawHref = anchor.getAttribute('href')?.trim()
    if (!rawHref) continue
    let resolved: URL
    try {
      resolved = new URL(rawHref, baseUrl)
    } catch {
      continue
    }
    if (resolved.protocol !== 'https:' || resolved.username || resolved.password || resolved.port) continue
    if (resolved.hostname.toLowerCase() !== 'compass.jinritemai.com') continue
    if (!resolved.pathname.startsWith('/screen/live/shop') && !resolved.pathname.startsWith('/live/screen/shop')) {
      continue
    }
    if (!resolved.search) continue

    let score = 10
    const linkText = readVisibleText(anchor, true)
    if (linkText.includes('直播大屏') || linkText.includes('进入大屏') || linkText.includes('看大屏')) score += 3
    const rowContext = anchor.closest('tr, [role="row"], [class*="row"], [class*="card"], [class*="item"], li')
    const contextText = rowContext ? readVisibleText(rowContext, true) : linkText
    if (contextText.includes('直播中') || contextText.includes('正在直播') || contextText.includes('开播中')) {
      score += 5
    }
    if (score > bestScore) {
      bestScore = score
      bestHref = resolved.href
    }
  }
  return bestHref
}

/** 纯只读识别：大屏当前是否处于全空白/未渲染出可见正文状态（用于防止将空白页误判为商品页，RD-0078） */
export function isBlankScreenDocument(doc: Document): boolean {
  const body = doc.body
  if (!body) return true
  const visibleText = readVisibleText(body, true).replace(/\s+/g, '')
  if (visibleText.length >= BLANK_VISIBLE_TEXT_MIN_CHARS) return false
  return readScreenOverview(doc) === undefined
}

function hasActiveClassToken(el: Element): boolean {
  const rawClass = typeof el.className === 'string' ? el.className : el.getAttribute('class') ?? ''
  if (!rawClass) return false
  for (const token of rawClass.split(/\s+/)) {
    if (!token) continue
    if (INACTIVE_CLASS_TOKEN_RE.test(token)) continue
    if (ACTIVE_CLASS_TOKEN_RE.test(token)) return true
  }
  return false
}

/** 纯只读识别：大屏当前是否被保护弹窗遮挡、未登录、身份不符或加载失败（仅返回布尔值，不暴露原文） */
export function detectScreenBlocked(doc: Document): boolean {
  return detectScreenBlockedReason(doc, false) !== undefined
}

/** 纯只读识别：页面是否明确显示无符合条件商品 / 暂无数据 */
export function detectScreenEmpty(doc: Document): boolean {
  const body = doc.body
  if (!body) return false
  const text = readVisibleText(body, true).replace(/\s+/g, '')
  return EMPTY_TEXT_PATTERNS.some((pattern) => text.includes(pattern))
}

/** 纯只读识别：大屏商品区当前激活子标签（兼容罗盘旧版、新版“全部商品”与商家版） */
export function detectScreenTab(
  doc: Document,
  hasRecommendCol: boolean,
  hasRows: boolean,
  hasProductTable = false
): ScreenProductTab {
  if (!hasRows && !hasProductTable && isBlankScreenDocument(doc)) {
    return 'unknown'
  }

  const selectorGroups: Array<{ selector: string; requireActiveClassToken: boolean }> = [
    { selector: '[role="tab"][aria-selected="true"], [aria-selected="true"]', requireActiveClassToken: false },
    { selector: '[data-active="true"]', requireActiveClassToken: false },
    { selector: '.active, [class*="active"], [class*="selected"]', requireActiveClassToken: true }
  ]

  for (const { selector, requireActiveClassToken } of selectorGroups) {
    for (const el of Array.from(doc.querySelectorAll(selector))) {
      if (!isElementVisible(el)) continue
      if (el.getAttribute('aria-selected') === 'false' || el.getAttribute('data-active') === 'false') continue
      if (requireActiveClassToken && !hasActiveClassToken(el)) continue
      const text = readVisibleText(el, true).replace(/\s+/g, '')
      if (!text || text.length > 48) continue
      const isRecommend = text.includes('商品推荐') || text.includes('推荐商品')
      const isCart =
        text.includes('当前购物车商品') ||
        text.includes('全部商品') ||
        text.includes('直播间商品') ||
        text.includes('挂车商品') ||
        text.includes('在售商品') ||
        text.includes('实时商品')
      if (isRecommend && !isCart) return 'recommend'
      if (isCart && !isRecommend) return 'cart'
    }
  }

  if (hasRecommendCol) return 'recommend'
  if (hasRows || hasProductTable) return 'cart'
  return 'unknown'
}

/**
 * 读取直播大屏当前一帧商品快照（100% 纯只读）。
 */
export function readLiveScreenSample(doc: Document, now = Date.now()): ScreenProductSample {
  const nativeUnits = collectNativeTableUnits(doc)
  const ariaUnits = collectAriaTableUnits(doc)
  const divUnits = collectDivTableUnits(doc)
  const allUnits = [...nativeUnits, ...ariaUnits, ...divUnits]
  // 先过滤出与商品指标相关的表格单元（同时保留同 wrapper 下只含操作列的固定右列单元）
  const productUnits = allUnits.filter((u) => isProductHeaderMap(u.map))
  const productWrappers = new Set(productUnits.map((u) => u.wrapper).filter((w): w is Element => w !== null))
  const companionUnits = allUnits.filter(
    (u) => !isProductHeaderMap(u.map) && u.map.action !== undefined && u.wrapper !== null && productWrappers.has(u.wrapper)
  )
  const units = [...productUnits, ...companionUnits]

  const columns: ScreenProductColumns = { ...EMPTY_SCREEN_COLUMNS }
  let hasRecommendCol = false

  for (const unit of units) {
    if (unit.map.clicks5m !== undefined) columns.hasClicks5m = true
    if (unit.map.clickRate !== undefined) columns.hasClickRate = true
    if (unit.map.clickConvertRate !== undefined) columns.hasClickConvertRate = true
    if (unit.map.exposureConvertRate !== undefined) columns.hasExposureConvertRate = true
    if (unit.map.recommend !== undefined) hasRecommendCol = true
  }

  // 记录同 wrapper 下的行键/行序号映射，支持固定左列（含序号）与主表/固定右列（无序号）合并
  const wrapperKeyToCartIndex = new Map<Element, Map<string, number>>()
  const wrapperPosToCartIndex = new Map<Element, number[]>()
  const wrappersWithExplicitIndex = new Set(
    units.filter((u) => u.map.index !== undefined && u.wrapper !== null).map((u) => u.wrapper!)
  )
  const primaryUnits = new Set<TableUnit>()

  const rowsByCartIndex = new Map<number, ScreenProductRow>()

  // 第一轮：解析自带“序号”列的表单元；若某容器无独立序号列，则兼容从“商品信息”列内嵌角标抽取序号
  for (const unit of units) {
    const canBePrimary =
      unit.map.index !== undefined ||
      (unit.map.product !== undefined && (!unit.wrapper || !wrappersWithExplicitIndex.has(unit.wrapper)))
    if (!canBePrimary) continue
    primaryUnits.add(unit)
    const keyMap = unit.wrapper ? (wrapperKeyToCartIndex.get(unit.wrapper) ?? new Map<string, number>()) : undefined
    const posList: number[] = []
    if (unit.wrapper && keyMap) wrapperKeyToCartIndex.set(unit.wrapper, keyMap)

    for (const row of unit.rows) {
      const parsed = parseRowFromUnit(row, unit.map)
      if (!parsed) {
        posList.push(-1)
        continue
      }
      posList.push(parsed.cartIndex)
      if (row.rowKey && keyMap) keyMap.set(row.rowKey, parsed.cartIndex)
      const prev = rowsByCartIndex.get(parsed.cartIndex)
      rowsByCartIndex.set(parsed.cartIndex, prev ? mergeProductRow(prev, parsed) : parsed)
    }

    if (unit.wrapper && posList.some((n) => n > 0) && !wrapperPosToCartIndex.has(unit.wrapper)) {
      wrapperPosToCartIndex.set(unit.wrapper, posList)
    }
  }

  // 第二轮：合并同 wrapper 下不含“序号”列的拆分表单元（如固定右列“操作”或拆分指标列）
  for (const unit of units) {
    if (primaryUnits.has(unit) || !unit.wrapper) continue
    const keyMap = wrapperKeyToCartIndex.get(unit.wrapper)
    const posList = wrapperPosToCartIndex.get(unit.wrapper)
    if (!keyMap && !posList) continue

    unit.rows.forEach((row, idx) => {
      let cartIndex: number | undefined
      if (row.rowKey && keyMap?.has(row.rowKey)) {
        cartIndex = keyMap.get(row.rowKey)
      } else if (posList && posList.length === unit.rows.length && posList[idx]! > 0) {
        cartIndex = posList[idx]
      }
      if (cartIndex === undefined) return
      const parsed = parseRowFromUnit(row, unit.map, cartIndex)
      if (!parsed) return
      const prev = rowsByCartIndex.get(parsed.cartIndex)
      rowsByCartIndex.set(parsed.cartIndex, prev ? mergeProductRow(prev, parsed) : parsed)
    })
  }

  const rows = Array.from(rowsByCartIndex.values())
  const divTableContainers = new Set<Element>(
    divUnits
      .map((u) => u.wrapper)
      .filter((w): w is Element => w !== null && w !== doc.body && w !== doc.documentElement)
  )
  const overview = readScreenOverview(doc, divTableContainers)
  const blockedReason = detectScreenBlockedReason(doc, rows.length > 0 || overview !== undefined)
  const blocked = blockedReason !== undefined
  const explicitlyEmpty = rows.length === 0 && detectScreenEmpty(doc)
  const hasMetricColumns =
    columns.hasClicks5m || columns.hasClickRate || columns.hasClickConvertRate || columns.hasExposureConvertRate
  const hasProductTable = productUnits.length > 0 && (rows.length > 0 || hasMetricColumns || explicitlyEmpty)
  const tab = detectScreenTab(doc, hasRecommendCol, rows.length > 0, hasProductTable)

  const sample: ScreenProductSample = {
    at: now,
    tab,
    columns,
    rows
  }
  if (overview) sample.overview = overview
  if (blocked) {
    sample.blocked = true
    sample.blockedReason = blockedReason
  }
  if (explicitlyEmpty) sample.explicitlyEmpty = true
  return sample
}
