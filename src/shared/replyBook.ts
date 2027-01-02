import { createHash } from 'node:crypto'
import { SHOP_PRODUCT_ID } from './productCatalog.ts'
import type { ProductKnowledge } from './types'

export type ReplyShop = 'one' | 'two'
export type ReplyQA = { keywords: string[]; answer: string; one?: string; two?: string }
export type ReplyBookEntry = { one?: string; two?: string; knowledge: ProductKnowledge; answers: ReplyQA[] }
export type ReplyBook = { text: string; answers: ReplyQA[]; entries: ReplyBookEntry[] }
export type ReplySnapshot = { rev: string; updatedAt: number; book: ReplyBook; shops: Record<string, ReplyShop> }

const REPLY_SHOPS = ['one', 'two'] as const
const REPLY_ANSWERS = [['answer', '共用回答'], ['one', '一店回答'], ['two', '二店回答']] as const
const REPLY_FIELDS = [
  ['material', '材质'], ['sizing', '尺码建议'], ['colors', '颜色款式'], ['season', '季节场景'],
  ['sellingPoints', '卖点'], ['faq', '常见问答'], ['avoid', '不能说']
] as const

function replyObject(value: unknown, label: string, fields?: string[]): asserts value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || ![null, Object.prototype].includes(Object.getPrototypeOf(value))) {
    throw new Error(`${label}格式不对，请填写对象`)
  }
  if (fields && Object.keys(value).some(key => !fields.includes(key))) throw new Error(`${label}含有不支持的字段，请删除多余字段`)
}

function checkReplySize(value: unknown) {
  let bytes: number
  try {
    bytes = Buffer.byteLength(JSON.stringify(value))
  } catch {
    throw new Error('知识库无法转换为 JSON，请检查数据格式')
  }
  if (bytes > 256 * 1024) throw new Error('知识库超过 256 KiB，请精简内容')
}

function replyText(value: unknown, label: string, limit: number) {
  if (typeof value !== 'string') throw new Error(`${label}需要填写文字`)
  const text = value.trim()
  if ([...text].length > limit) throw new Error(`${label}不能超过 ${limit} 字`)
  return text
}

function cleanReplyAnswers(value: unknown, label: string): ReplyQA[] {
  if (!Array.isArray(value)) throw new Error(`${label}问答需要填写列表`)
  if (value.length > 60) throw new Error(`${label}问答最多 60 条`)
  return Array.from(value, (raw: unknown, i) => {
    const row = `${label}第 ${i + 1} 条问答`
    replyObject(raw, row, ['keywords', 'answer', ...REPLY_SHOPS])
    if (!Array.isArray(raw.keywords) || !raw.keywords.length) throw new Error(`${row}请填写关键词`)
    const keywords = Array.from(raw.keywords, (word: unknown) => {
      if (typeof word !== 'string' || !word.trim() || /[*＊]/.test(word)) throw new Error(`${row}关键词不能为空或含星号`)
      return word.trim()
    })
    const qa: ReplyQA = { keywords, answer: '' }
    for (const [key, name] of REPLY_ANSWERS) {
      if (key !== 'answer' && raw[key] === undefined) continue
      const field = row + name
      const text = replyText(raw[key], field, 50)
      if (/^[*＊]+$|[\r\n<>]/.test(text)) throw new Error(`${field}请填写单行纯文本，不能只填星号`)
      if (text) qa[key] = text
    }
    if (!qa.answer && !qa.one && !qa.two) throw new Error(`${row}请至少填写一个回答`)
    return qa
  })
}

export function cleanReplyBook(value: unknown): ReplyBook {
  replyObject(value, '知识库', ['text', 'answers', 'entries'])
  checkReplySize(value)
  const text = replyText(value.text, '全店规则', 6000)
  const answers = cleanReplyAnswers(value.answers, '通用')
  if (!Array.isArray(value.entries)) throw new Error('商品知识需要填写列表')
  const ids = new Set<string>()
  const entries = Array.from(value.entries, (raw: unknown, i) => {
    const row = `第 ${i + 1} 款商品`
    replyObject(raw, row, [...REPLY_SHOPS, 'knowledge', 'answers'])
    const links: Partial<Record<ReplyShop, string>> = {}
    for (const shop of REPLY_SHOPS) {
      const id = raw[shop]
      if (id === undefined) continue
      const field = row + (shop === 'one' ? '一店商品 ID' : '二店商品 ID')
      if (typeof id !== 'string' || !SHOP_PRODUCT_ID.test(id)) throw new Error(`${field}请填写 15 至 22 位数字文本，首位不能为 0`)
      if (ids.has(id)) throw new Error(`${field}重复，每个商品 ID 只能绑定一次`)
      ids.add(id)
      links[shop] = id
    }
    if (!links.one && !links.two) throw new Error(`${row}请至少填写一个商品 ID`)
    replyObject(raw.knowledge, row + '资料', REPLY_FIELDS.map(([key]) => key))
    const knowledge: ProductKnowledge = {}
    for (const [key, label] of REPLY_FIELDS) {
      if (raw.knowledge[key] === undefined) continue
      const field = replyText(raw.knowledge[key], row + label, 1000)
      if (field) knowledge[key] = field
    }
    return { ...links, knowledge, answers: cleanReplyAnswers(raw.answers, row) }
  })
  return { text, answers, entries }
}

function replySnapshot(value: unknown, mapping: unknown, updatedAt: unknown): ReplySnapshot {
  if (typeof updatedAt !== 'number' || !Number.isSafeInteger(updatedAt) || updatedAt < 0) throw new Error('知识库更新时间应为非负整数毫秒')
  const book = cleanReplyBook(value)
  replyObject(mapping, '店铺归属')
  const shops: Record<string, ReplyShop> = {}
  for (const id of Object.keys(mapping).sort()) {
    const shop = mapping[id]
    if (!SHOP_PRODUCT_ID.test(id) || (shop !== 'one' && shop !== 'two')) throw new Error('请检查店铺归属中的商品 ID 和店别')
    shops[id] = shop
  }
  for (const entry of book.entries) {
    if ((entry.one && shops[entry.one] === 'two') || (entry.two && shops[entry.two] === 'one')) {
      throw new Error('商品 ID 的店铺归属与知识库不符，请检查一店和二店的绑定')
    }
  }
  const rev = createHash('sha256').update(JSON.stringify({ book, shops, updatedAt })).digest('hex')
  const snapshot = { rev, updatedAt, book, shops }
  checkReplySize(snapshot)
  return snapshot
}

export function makeReplySnapshot(book: ReplyBook, shops: Record<string, ReplyShop>, updatedAt: number): ReplySnapshot {
  return replySnapshot(book, shops, updatedAt)
}

export function readReplySnapshot(value: unknown): ReplySnapshot {
  replyObject(value, '知识库快照', ['rev', 'updatedAt', 'book', 'shops'])
  checkReplySize(value)
  const snapshot = replySnapshot(value.book, value.shops, value.updatedAt)
  if (value.rev !== snapshot.rev) throw new Error('知识库版本校验失败，请重新同步')
  return snapshot
}
