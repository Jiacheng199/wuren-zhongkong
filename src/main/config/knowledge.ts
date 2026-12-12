/**
 * 飞书导出的知识库表格（见 docs/知识库模版.md）：解析成商品、全店规则、通用问答，再合并进开播配置。
 * 纯函数，不依赖 electron、不读文件：配置界面用浏览器版 read-excel-file 读出各张工作表后交给这里。
 */
import type { Product, ProductKnowledge, SessionConfig } from '@shared/types'
import { splitAliases, type CellValue } from './products'
import { ANSWER_MAX_CHARS, KNOWLEDGE_FIELDS, KNOWLEDGE_MAX_CHARS, PRODUCT_KNOWLEDGE_MAX_CHARS, answerLength } from './sanitize'

export { KNOWLEDGE_FIELDS, PRODUCT_KNOWLEDGE_MAX_CHARS }

export interface SheetLike {
  sheet: string
  data: CellValue[][]
}

export const SHEET_NAMES = { products: '商品知识', rules: '全店规则', qa: '通用问答' } as const

export interface KnowledgeIssue {
  sheet: string
  /** 表格里的行号（表头是第 1 行） */
  row?: number
  column?: string
  message: string
}

export interface SkippedRow {
  sheet: string
  row: number
  reason: string
}

export interface ImportedAnswer {
  keywords: string[]
  answer: string
}

export interface KnowledgeImport {
  /** 「商品知识」：没有这张表时为 undefined */
  products?: Product[]
  /** 「全店规则」拼好的文字：没有这张表时为 undefined；有表但内容都空时为 '' */
  rulesText?: string
  rulesCount: number
  /** 「通用问答」：没有这张表时为 undefined */
  answers?: ImportedAnswer[]
  skipped: SkippedRow[]
  issues: KnowledgeIssue[]
  /** 缺了哪几张表 */
  missingSheets: string[]
}

export function formatKnowledgeIssue(i: KnowledgeIssue | SkippedRow): string {
  const where = [`「${i.sheet}」`, i.row !== undefined ? `第 ${i.row} 行` : '', 'column' in i && i.column ? `「${i.column}」` : ''].filter(Boolean).join(' ')
  return `${where}：${'reason' in i ? i.reason : i.message}`
}

// ---------- 单元格 ----------

/** 单元格文字：去首尾空白，格内换行保留（统一成 \n） */
function text(v: CellValue): string {
  if (v === null || v === undefined) return ''
  if (v instanceof Date) return v.toISOString().slice(0, 10)
  return String(v).replace(/\r\n?/g, '\n').trim()
}

const norm = (s: string): string => s.replace(/[\s*＊:：]/g, '').toUpperCase()

/** 按表头认列：返回 列名 → 列下标。第一个非空行是表头 */
function headerMap(data: CellValue[][]): { at: number; col: Map<string, number> } | undefined {
  const at = data.findIndex((r) => r.some((c) => text(c) !== ''))
  if (at < 0) return undefined
  const col = new Map<string, number>()
  data[at]!.forEach((c, i) => {
    const h = norm(text(c))
    if (h && !col.has(h)) col.set(h, i)
  })
  return { at, col }
}

function cellOf(row: CellValue[], col: Map<string, number>, ...names: string[]): CellValue {
  for (const n of names) {
    const i = col.get(norm(n))
    if (i !== undefined) return row[i]
  }
  return undefined
}

/** 截到 max 字（按字符，表情算一个） */
function clip(s: string, max: number): { value: string; clipped: boolean } {
  if (answerLength(s) <= max) return { value: s, clipped: false }
  return { value: Array.from(s).slice(0, max).join('').trim(), clipped: true }
}

/** 价格只取数字：“¥199 元起”→ 199 */
function priceOf(v: CellValue): { value?: number; bad?: string } {
  if (typeof v === 'number') return Number.isFinite(v) && v > 0 ? { value: Math.round(v * 100) / 100 } : { bad: String(v) }
  const s = text(v)
  if (!s) return {}
  const m = s.replace(/[,，]/g, '').match(/\d+(\.\d+)?/)
  if (!m) return { bad: s }
  const n = Number(m[0])
  return n > 0 ? { value: Math.round(n * 100) / 100 } : { bad: s }
}

function cartIndexOf(v: CellValue): number | undefined {
  const n = typeof v === 'number' ? v : /^\d+$/.test(text(v)) ? Number(text(v)) : NaN
  return Number.isInteger(n) && n >= 1 && n <= 9999 ? n : undefined
}

// ---------- 三张表 ----------

function parseProducts(s: SheetLike, out: KnowledgeImport): Product[] {
  const sheet = s.sheet
  const products: Product[] = []
  const h = headerMap(s.data)
  if (!h) return products
  for (const need of ['序号', '标题']) {
    if (!h.col.has(norm(need))) {
      out.issues.push({ sheet, message: `缺少「${need}」列，这张表没有导入。表头要和模版一致` })
      return products
    }
  }
  const seen = new Map<number, number>()
  for (let r = h.at + 1; r < s.data.length; r++) {
    const row = s.data[r]!
    const rowNo = r + 1
    if (row.every((c) => text(c) === '')) continue
    const rawIndex = cellOf(row, h.col, '序号')
    const cartIndex = cartIndexOf(rawIndex)
    if (cartIndex === undefined) {
      out.skipped.push({ sheet, row: rowNo, reason: `序号“${text(rawIndex) || '空'}”不是正整数（说明行、示例行会这样跳过）` })
      continue
    }
    const title = text(cellOf(row, h.col, '标题'))
    if (!title) {
      out.skipped.push({ sheet, row: rowNo, reason: `${cartIndex} 号没填标题` })
      continue
    }
    const dup = seen.get(cartIndex)
    if (dup !== undefined) {
      out.skipped.push({ sheet, row: rowNo, reason: `序号 ${cartIndex} 和第 ${dup} 行重复` })
      continue
    }
    seen.set(cartIndex, rowNo)

    const idCell = text(cellOf(row, h.col, '商品ID', '商品 ID'))
    const p: Product = { id: idCell || `kb-${cartIndex}`, cartIndex, title, aliases: splitAliases(text(cellOf(row, h.col, '别名'))) }
    const shortName = text(cellOf(row, h.col, '短名'))
    if (shortName) p.shortName = shortName
    const price = priceOf(cellOf(row, h.col, '价格'))
    if (price.value !== undefined) p.price = price.value
    else if (price.bad) out.issues.push({ sheet, row: rowNo, column: '价格', message: `“${price.bad}”里没有有效的价格数字，价格没导入` })

    const knowledge: ProductKnowledge = {}
    for (const { field, label } of KNOWLEDGE_FIELDS) {
      const v = text(cellOf(row, h.col, label))
      if (!v) continue
      const c = clip(v, PRODUCT_KNOWLEDGE_MAX_CHARS)
      if (c.clipped) out.issues.push({ sheet, row: rowNo, column: label, message: `超过 ${PRODUCT_KNOWLEDGE_MAX_CHARS} 字，已截掉后面的部分` })
      knowledge[field] = c.value
    }
    if (Object.keys(knowledge).length) p.knowledge = knowledge
    products.push(p)
  }
  return products.sort((a, b) => a.cartIndex - b.cartIndex)
}

function parseRules(s: SheetLike, out: KnowledgeImport): string {
  const sheet = s.sheet
  const h = headerMap(s.data)
  if (!h) return ''
  if (!h.col.has(norm('内容'))) {
    out.issues.push({ sheet, message: '缺少「内容」列，这张表没有导入' })
    return ''
  }
  const lines: string[] = []
  for (let r = h.at + 1; r < s.data.length; r++) {
    const row = s.data[r]!
    const content = text(cellOf(row, h.col, '内容'))
    if (!content) continue
    const item = text(cellOf(row, h.col, '项目'))
    lines.push(item ? `${item}：${content}` : content)
  }
  out.rulesCount = lines.length
  let joined = lines.join('\n')
  const c = clip(joined, KNOWLEDGE_MAX_CHARS)
  if (c.clipped) {
    out.issues.push({ sheet, message: `全店规则加起来超过 ${KNOWLEDGE_MAX_CHARS} 字，已截掉后面的部分` })
    joined = c.value
  }
  return joined
}

function parseQa(s: SheetLike, out: KnowledgeImport): ImportedAnswer[] {
  const sheet = s.sheet
  const answers: ImportedAnswer[] = []
  const h = headerMap(s.data)
  if (!h) return answers
  for (const need of ['关键词', '标准回答']) {
    if (!h.col.has(norm(need))) {
      out.issues.push({ sheet, message: `缺少「${need}」列，这张表没有导入` })
      return answers
    }
  }
  const seen = new Set<string>()
  for (let r = h.at + 1; r < s.data.length; r++) {
    const row = s.data[r]!
    const rowNo = r + 1
    if (row.every((c) => text(c) === '')) continue
    const kw = text(cellOf(row, h.col, '关键词'))
    const answer = text(cellOf(row, h.col, '标准回答'))
    const note = text(cellOf(row, h.col, '备注'))
    if (kw.startsWith('怎么填')) {
      out.skipped.push({ sheet, row: rowNo, reason: '填写说明行' })
      continue
    }
    if (note.startsWith('示例')) {
      out.skipped.push({ sheet, row: rowNo, reason: '示例行' })
      continue
    }
    if (!answer) {
      out.skipped.push({ sheet, row: rowNo, reason: '没填标准回答' })
      continue
    }
    if (answerLength(answer) > ANSWER_MAX_CHARS) {
      out.skipped.push({ sheet, row: rowNo, reason: `标准回答 ${answerLength(answer)} 字，超过 ${ANSWER_MAX_CHARS} 字，没导入（请在飞书里改短）` })
      continue
    }
    if (seen.has(answer)) {
      out.skipped.push({ sheet, row: rowNo, reason: '和表里前面的回答一字不差，重复' })
      continue
    }
    seen.add(answer)
    const keywords = splitAliases(kw)
    if (!keywords.length) out.issues.push({ sheet, row: rowNo, column: '关键词', message: '没填关键词，很难匹配到这条回答' })
    answers.push({ keywords, answer })
  }
  return answers
}

/** 解析整本工作簿。按工作表名找三张表，缺哪张跳过哪张 */
export function parseKnowledgeWorkbook(sheets: SheetLike[]): KnowledgeImport {
  const out: KnowledgeImport = { rulesCount: 0, skipped: [], issues: [], missingSheets: [] }
  const find = (name: string): SheetLike | undefined => sheets.find((s) => s.sheet.trim() === name)
  const ps = find(SHEET_NAMES.products)
  const rs = find(SHEET_NAMES.rules)
  const qs = find(SHEET_NAMES.qa)
  if (ps) out.products = parseProducts(ps, out)
  else out.missingSheets.push(SHEET_NAMES.products)
  if (rs) out.rulesText = parseRules(rs, out)
  else out.missingSheets.push(SHEET_NAMES.rules)
  if (qs) out.answers = parseQa(qs, out)
  else out.missingSheets.push(SHEET_NAMES.qa)
  return out
}

// ---------- 合并进开播配置 ----------

export interface MergeOptions {
  /** 表里没有的旧商品：保留（默认）还是删掉 */
  removeMissingProducts?: boolean
  /** 已有知识库文字时：替换还是追加到后面（默认追加） */
  rulesMode?: 'replace' | 'append'
  /** 新标准答案的编号 */
  newAnswerId?: () => string
}

export interface MergeSummary {
  productsUpdated: number
  productsAdded: number
  productsRemoved: number
  productsKept: number
  answersAdded: number
  answersDuplicate: number
  rulesApplied: 'none' | 'set' | 'replace' | 'append'
}

let answerSeq = 0
const defaultAnswerId = (): string => `ans-kb-${Date.now().toString(36)}-${(answerSeq++).toString(36)}`

/**
 * 按序号合并：已有的商品保留它的编号和改价相关字段（价格上下限、秒杀价、秒杀库存、库存、SKU），
 * 用表里的标题、短名、别名、价格、商品知识覆盖（表里空着的就清掉：产品信息以飞书为准）。
 */
export function mergeKnowledge(config: SessionConfig, imp: KnowledgeImport, options: MergeOptions = {}): { config: SessionConfig; summary: MergeSummary } {
  const summary: MergeSummary = { productsUpdated: 0, productsAdded: 0, productsRemoved: 0, productsKept: 0, answersAdded: 0, answersDuplicate: 0, rulesApplied: 'none' }
  let products = config.products
  if (imp.products) {
    const byCart = new Map(imp.products.map((p) => [p.cartIndex, p]))
    const usedIds = new Set<string>()
    const next: Product[] = []
    for (const old of config.products) {
      const fresh = byCart.get(old.cartIndex)
      if (!fresh) {
        if (options.removeMissingProducts) summary.productsRemoved++
        else {
          summary.productsKept++
          next.push(old)
          usedIds.add(old.id)
        }
        continue
      }
      byCart.delete(old.cartIndex)
      const merged: Product = { ...old, title: fresh.title, aliases: fresh.aliases }
      for (const k of ['shortName', 'price', 'knowledge'] as const) {
        if (fresh[k] !== undefined) (merged as unknown as Record<string, unknown>)[k] = fresh[k]
        else delete merged[k]
      }
      next.push(merged)
      usedIds.add(merged.id)
      summary.productsUpdated++
    }
    for (const fresh of byCart.values()) {
      let id = fresh.id
      for (let n = 2; usedIds.has(id); n++) id = `${fresh.id}-${n}`
      usedIds.add(id)
      next.push({ ...fresh, id })
      summary.productsAdded++
    }
    products = next.sort((a, b) => a.cartIndex - b.cartIndex)
  }

  let comments = config.comments
  if (imp.answers || (imp.rulesText !== undefined && imp.rulesText !== '')) {
    const answers = [...(config.comments?.answers ?? [])]
    if (imp.answers) {
      const have = new Set(answers.map((a) => a.answer.trim()))
      const newId = options.newAnswerId ?? defaultAnswerId
      for (const a of imp.answers) {
        if (have.has(a.answer)) {
          summary.answersDuplicate++
          continue
        }
        have.add(a.answer)
        // 没有关键词时不带空数组，和 sanitize 读回来的一样（免得一保存就提示“被改过”）
        answers.push({ id: newId(), answer: a.answer, ...(a.keywords.length ? { keywords: a.keywords } : {}), category: 'other' })
        summary.answersAdded++
      }
    }
    comments = { ...(config.comments ?? {}), answers }
    if (imp.rulesText) {
      const old = config.comments?.knowledge?.text?.trim() ?? ''
      let textOut: string
      if (!old) {
        textOut = imp.rulesText
        summary.rulesApplied = 'set'
      } else if (options.rulesMode === 'replace') {
        textOut = imp.rulesText
        summary.rulesApplied = 'replace'
      } else {
        textOut = `${old}\n\n${imp.rulesText}`
        summary.rulesApplied = 'append'
      }
      comments.knowledge = { text: textOut }
    }
  }

  return { config: { ...config, products, ...(comments ? { comments } : {}) }, summary }
}

/** 这个商品有没有带知识 */
export function hasKnowledge(p: Product): boolean {
  return !!p.knowledge && Object.values(p.knowledge).some((v) => typeof v === 'string' && v.trim() !== '')
}
