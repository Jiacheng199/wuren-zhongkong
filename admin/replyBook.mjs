import { createHash, randomUUID } from 'node:crypto'
import { readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { cleanReplyBook, makeReplySnapshot, readReplySnapshot } from '../src/shared/replyBook.ts'

function prepareReplyBook(raw, catalog, updatedAt) {
  const book = cleanReplyBook(raw)
  const items = new Map(catalog.map(item => [item.id, item]))
  const shops = Object.fromEntries(catalog.filter(item => item.shop).map(item => [item.id, item.shop]))
  const bound = new Set(book.entries.flatMap(entry => [entry.one, entry.two]))
  const conflicts = []
  for (const entry of book.entries) {
    const expected = {}
    for (const shop of ['one', 'two']) {
      const id = entry[shop]
      if (!id) continue
      const item = items.get(id)
      if (item?.conflict) continue
      shops[id] ??= shop
      if (!item?.peer || item.shop !== shop) continue
      const other = shop === 'one' ? 'two' : 'one'
      const peer = items.get(item.peer)
      if (peer?.shop !== other || peer.peer !== id || peer.conflict) continue
      if (entry[other] === peer.id) continue
      if (entry[other]) expected[other] = peer.id
      else if (!bound.has(peer.id)) {
        entry[other] = peer.id
        bound.add(peer.id)
      }
    }
    if (expected.one || expected.two) conflicts.push({ one: entry.one, two: entry.two, expected })
  }
  return { snapshot: makeReplySnapshot(book, shops, updatedAt), conflicts }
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

  function save(rev, book, confirmBindings) {
    const current = get()
    if (current.error) return current
    if (rev !== current.rev) return { error: '知识库已更新，请重新读取后再发布' }
    let prepared
    try {
      prepared = prepareReplyBook(book, current.catalog, Math.max(Date.now(), (current.updatedAt ?? 0) + 1))
    } catch (e) { return { error: e.message } }
    const { snapshot: next, conflicts } = prepared
    if (conflicts.length) {
      const digest = createHash('sha256').update(JSON.stringify([rev, next.book, conflicts])).digest('hex')
      if (confirmBindings !== digest) return { error: '请核对两店商品配对', bindingReview: { conflicts, digest } }
    } else if (confirmBindings !== undefined) {
      return { error: '商品配对已变化，请重新发布' }
    }
    const tmp = file + '.' + randomUUID() + '.tmp'
    try {
      writeFileSync(tmp, JSON.stringify(next), { flag: 'wx', mode: 0o600, flush: true })
      renameSync(tmp, file)
    } catch {
      try { unlinkSync(tmp) } catch {}
      return { error: '评论知识库未保存，请检查磁盘空间和文件夹权限' }
    }
    published = next
    return { rev: next.rev, updatedAt: next.updatedAt, book: next.book, catalog: current.catalog }
  }

  return { summary, get, save, forDevice: rev => published?.rev !== rev ? published : undefined }
}
