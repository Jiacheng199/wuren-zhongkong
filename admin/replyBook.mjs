import { randomUUID } from 'node:crypto'
import { readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { cleanReplyBook, makeReplySnapshot, readReplySnapshot } from '../src/shared/replyBook.ts'

function prepareReplyBook(raw, catalog, updatedAt) {
  const book = cleanReplyBook(raw)
  const items = new Map(catalog.map(item => [item.id, item]))
  const shops = Object.fromEntries(catalog.filter(item => item.shop).map(item => [item.id, item.shop]))
  const bound = new Set(book.entries.flatMap(entry => [entry.one, entry.two]))
  for (const entry of book.entries) {
    for (const shop of ['one', 'two']) {
      const id = entry[shop]
      if (!id) continue
      const item = items.get(id)
      // 同一 ID 出现在两个店时，只能用共用答案。已知店别留给快照校验，不能被手填覆盖。
      if (item?.conflict) continue
      shops[id] ??= shop
      const other = shop === 'one' ? 'two' : 'one'
      if (entry[other] || !item?.peer || bound.has(item.peer)) continue
      const peer = items.get(item.peer)
      if (item.shop === shop && peer?.shop === other && peer.peer === id && !peer.conflict) {
        entry[other] = peer.id
        bound.add(peer.id)
      }
    }
  }
  return makeReplySnapshot(book, shops, updatedAt)
}

export function createReplyBookStore(dir, products) {
  const file = join(dir, '评论知识库.json')
  let published
  let error
  try {
    published = readReplySnapshot(JSON.parse(readFileSync(file, 'utf8')))
  } catch (e) {
    if (e.code !== 'ENOENT') error = '无法读取已发布的评论知识库，请检查文件后重启管理后台'
  }

  function summary() {
    return {
      rev: published?.rev ?? '', updatedAt: published?.updatedAt ?? null,
      count: published?.book.entries.length ?? 0, error
    }
  }

  function get() {
    if (error) return { error }
    const { rev, updatedAt } = summary()
    try {
      const catalog = products.knowledgeCatalog?.() ?? []
      return { rev, updatedAt, book: published?.book ?? { text: '', answers: [], entries: [] }, catalog }
    } catch { return { error: '无法读取商品目录，请检查产品信息表' } }
  }

  // 校验版本到替换文件之间不让出事件循环，两个编辑页从同一版本发布只能成功一次。
  function save(rev, book) {
    const current = get()
    if (current.error) return current
    if (rev !== current.rev) return { error: '知识库已更新，请重新读取后再发布' }
    let next
    try {
      next = prepareReplyBook(book, current.catalog, Math.max(Date.now(), (current.updatedAt ?? 0) + 1))
    } catch (e) { return { error: e.message } }
    const tmp = file + '.' + randomUUID() + '.tmp'
    try {
      writeFileSync(tmp, JSON.stringify(next), { flag: 'wx', mode: 0o600, flush: true })
      renameSync(tmp, file)
    } catch {
      try { unlinkSync(tmp) } catch { /* 临时文件可能没有创建 */ }
      return { error: '评论知识库未保存，请检查磁盘空间和文件夹权限' }
    }
    published = next
    return { rev: next.rev, updatedAt: next.updatedAt, book: next.book, catalog: current.catalog }
  }

  return { summary, get, save, forDevice: rev => published?.rev !== rev ? published : undefined }
}
