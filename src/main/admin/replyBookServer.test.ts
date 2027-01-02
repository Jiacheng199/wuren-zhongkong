import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { request, type IncomingMessage, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { text } from 'node:stream/consumers'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { readReplySnapshot } from '@shared/replyBook'
import { LIMIT, pair, seal, unseal } from './wire'

const { createAdmin } = await import('../../../admin/server.mjs' as string)
const one = '3700000000000000001', two = '3700000000000000002', manual = '3700000000000000003'
const ambiguous = '3700000000000000004', extra = '3700000000000000005'
const empty = { text: '', answers: [], entries: [] }
const entry = { one, knowledge: { sizing: '按脚长选码' }, answers: [{ keywords: ['多久'], answer: '共用', one: '一店回答' }] }
const book = { ...empty, text: '只答已知信息', entries: [entry] }
const status = { rev: '', source: 'local' }
const items = [
  { id: one, shop: 'one', peer: two }, { id: two, shop: 'two', peer: one },
  { id: ambiguous, shop: null, conflict: true }, { id: extra, shop: 'one', conflict: true }
].map(item => ({ ...item, title: '目录标题', skus: ['SKU'] }))

let dir: string, admin: ReturnType<typeof createAdmin>, port: number, url: string, key: Buffer, id: string
let catalog: typeof items, acceptance: { rev: string } | null

async function listen(server: Server) {
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  return (server.address() as AddressInfo).port
}

async function api(action: string, fields = {}, token = admin.token) {
  const body = JSON.stringify({ action, ...fields })
  const req = request({ port, host: '127.0.0.1', method: 'POST', path: '/api', headers: {
    Host: '127.0.0.1:18640', Origin: 'http://127.0.0.1:18640', Authorization: 'Bearer ' + token, 'Content-Length': Buffer.byteLength(body)
  } })
  req.end(body)
  const [res] = await once(req, 'response')
  const data = await text(res)
  return res.statusCode === 200 ? JSON.parse(data) : { status: res.statusCode }
}

async function start() {
  const products = { status: () => ({ products: 2 }), knowledgeCatalog: () => catalog, table: () => ({ rev: 'products' }) }
  admin = createAdmin(dir, '192.168.10.2', async () => 'failed', { catalog: () => acceptance }, products)
  admin.lan.prependListener('request', (req: IncomingMessage) => {
    Object.defineProperty(req.socket, 'remoteAddress', { value: '192.168.10.3', configurable: true })
  })
  port = await listen(admin.ui)
  if (!id) {
    const paired = pair((await api('pair', { name: '测试设备' })).code)
    id = paired.id
    key = paired.key
  }
  url = 'http://127.0.0.1:' + await listen(admin.lan) + '/' + id
}

function stop() {
  for (const server of [admin.lan, admin.ui]) {
    server.close()
    server.closeAllConnections()
  }
}

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'reply-book-'))
  catalog = items
  acceptance = null
  id = ''
  await start()
})
afterEach(() => {
  stop()
  rmSync(dir, { recursive: true, force: true })
})

async function beat(data = {}, other = {}) {
  const challenge = await (await fetch(url)).text(), nonce = randomUUID()
  const body = seal(key, 'report/' + challenge, { nonce, data: { revision: 'r', ...data }, ...other })
  const res = await fetch(url, { method: 'POST', headers: { 'X-Challenge': challenge }, body })
  const result = await res.text()
  expect(result.length).toBeLessThanOrEqual(LIMIT)
  return unseal(key, 'change/' + nonce, result)
}

it('本地授权才能读写；同一版本并发保存只有一份生效，写入失败和重启保留上次发布', async () => {
  expect(await api('getReplyBook', {}, 'wrong')).toEqual({ status: 403 })
  expect(await api('saveReplyBook', { rev: '', book }, 'wrong')).toEqual({ status: 403 })
  expect(await api('getReplyBook')).toEqual({ rev: '', updatedAt: null, book: empty, catalog })
  const results = await Promise.all(['甲', '乙'].map(text => api('saveReplyBook', { rev: '', book: { ...book, text } })))
  expect(results.filter(x => x.error)).toHaveLength(1)
  const saved = results.find(x => x.rev)
  expect(saved.book.entries).toEqual([{ ...entry, two }])
  expect(await api('getReplyBook')).toEqual(saved)
  renameSync(dir, dir + '-held')
  try {
    expect(await api('saveReplyBook', { rev: saved.rev, book: empty })).toHaveProperty('error')
    expect(await api('getReplyBook')).toEqual(saved)
  } finally { renameSync(dir + '-held', dir) }
  stop()
  await start()
  expect(await api('getReplyBook')).toEqual(saved)
  expect((await api('list')).replyBook).toEqual({ rev: saved.rev, updatedAt: saved.updatedAt, count: 1 })
})

it('尚未发布与明确发布空库有不同版本；设备同步失败重试，管理页不回显错误原文', async () => {
  expect((await api('list')).replyBook).toEqual({ rev: '', updatedAt: null, count: 0 })
  expect(await beat({ replyBook: status })).toBeNull()
  const saved = await api('saveReplyBook', { rev: '', book: empty })
  expect(saved.rev).toMatch(/^[a-f0-9]{64}$/)
  const first = readReplySnapshot((await beat({ replyBook: status })).replyBook)
  expect(first).toMatchObject({ rev: saved.rev, book: empty })
  const retry = await beat({ replyBook: { ...status, error: '/private/设备路径' } })
  expect(retry.replyBook).toEqual(first)
  const reported = (await api('list')).devices[0].data.replyBook
  expect(reported.error).toMatch(/同步失败/)
  expect(reported.error).not.toContain('/private/')
  expect(await beat({ replyBook: { ...status, rev: saved.rev } })).toBeNull()
})

it('只补唯一互指的一对，尊重手填和其他款的绑定，拒绝反店，跨店冲突不认店', async () => {
  const saved = await api('saveReplyBook', { rev: '', book })
  const second = { two, knowledge: {}, answers: [] }
  const wrong = { ...book, entries: [{ ...entry, one: two }] }
  expect((await api('saveReplyBook', { rev: saved.rev, book: wrong })).error).toMatch(/归属/)
  const entries = [{ ...entry, two: manual }, second, { ...entry, one: ambiguous }]
  const draft = { rev: saved.rev, book: { ...book, entries } }
  const review = await api('saveReplyBook', draft)
  expect(review.bindingReview?.conflicts).toEqual([{ one, two: manual, expected: { two } }])
  const current = await api('saveReplyBook', { ...draft, confirmBindings: review.bindingReview.digest })
  expect(current.book.entries).toEqual(entries)
  catalog = []
  const snap = readReplySnapshot((await beat({ replyBook: status })).replyBook)
  expect(snap.shops).toEqual({ [one]: 'one', [two]: 'two', [manual]: 'two', [extra]: 'one' })
  expect(snap.shops[ambiguous]).toBeUndefined()
  expect(snap.book.entries).toEqual(entries)
  expect(JSON.stringify(snap)).not.toContain('目录标题')
  expect((await api('getReplyBook')).catalog).toEqual([])
  catalog = items.slice(0, 1)
  expect((await api('saveReplyBook', { rev: current.rev, book })).book).toEqual(book)
})

it('仅修改全店规则也核对两店配对，确认只对当时的配对和知识库版本有效', async () => {
  const linked = (a: string, b: string) => [
    { id: a, shop: 'one', peer: b, title: '', skus: [] },
    { id: b, shop: 'two', peer: a, title: '', skus: [] }
  ]
  catalog = [...linked(one, two), ...linked(manual, extra)]
  const saved = await api('saveReplyBook', { rev: '', book })
  const draft = { rev: saved.rev, book: { ...saved.book, text: '只改全店规则' } }
  catalog = [...linked(one, extra), ...linked(manual, two)]
  const review = await api('saveReplyBook', draft)
  expect((await api('getReplyBook')).book.text).toBe('只答已知信息')
  expect(review.bindingReview?.conflicts).toEqual([{ one, two, expected: { one: manual, two: extra } }])
  expect((await api('saveReplyBook', { ...draft, confirmBindings: true })).error).toBeTruthy()
  const approved = { ...draft, confirmBindings: review.bindingReview.digest }
  catalog = linked(one, two)
  expect((await api('saveReplyBook', approved)).error).toBeTruthy()
  catalog = linked(manual, two)
  const changed = await api('saveReplyBook', approved)
  expect(changed.bindingReview.conflicts).toEqual([{ one, two, expected: { one: manual } }])
  expect(await beat({ replyBook: { ...status, rev: saved.rev } })).toBeNull()
  expect((await api('getReplyBook')).book).toEqual(saved.book)
  const keep = { ...draft, confirmBindings: changed.bindingReview.digest }
  const current = await api('saveReplyBook', keep)
  expect(current.book).toEqual(draft.book)
  expect((await api('saveReplyBook', keep)).error).toMatch(/已更新/)
  expect((await api('saveReplyBook', { ...keep, rev: current.rev })).bindingReview).toBeTruthy()
  expect((await beat({ replyBook: status })).replyBook.book).toEqual(draft.book)
})

it('旧设备不发，新设备按配置、验收、产品表、知识库分次下发，同版不重发，移除后作废', async () => {
  const data = { replyBook: status }
  const saved = await api('saveReplyBook', { rev: '', book })
  expect(await beat({}, { replyBookRev: '' })).toBeNull()
  expect((await beat({}, { productRev: '' })).replyBook).toBeUndefined()
  expect((await beat({ replyBook: { rev: '' } }))?.replyBook).toBeUndefined()
  const change = { kind: 'comments', revision: 'r' }
  expect(await api('change', { id, change })).toMatchObject({ ok: true })
  const pending = await beat(data)
  expect(pending.change).toMatchObject(change)
  expect(pending.replyBook).toBeUndefined()
  acceptance = { rev: 'acceptance' }
  const first = await beat({ ...data, ack: { id: pending.change.id } }, { productRev: '' })
  expect(first.acceptance).toEqual(acceptance)
  expect(first.replyBook).toBeUndefined()
  const second = await beat(data, { acceptanceRev: 'acceptance', productRev: '' })
  expect(second.products.rev).toBe('products')
  expect(second.replyBook).toBeUndefined()
  const third = await beat(data, { acceptanceRev: 'acceptance', productRev: 'products' })
  expect(readReplySnapshot(third.replyBook)).toMatchObject({ rev: saved.rev, book: saved.book })
  acceptance = null
  const applied = { rev: saved.rev, source: 'admin' }
  expect((await beat({ replyBook: { ...applied, book } }))?.replyBook).toBeUndefined()
  const list = await api('list')
  expect(list.devices[0].data.replyBook).toEqual(applied)
  expect(JSON.stringify(list)).not.toContain('一店回答')
  const challenge = await (await fetch(url)).text()
  expect(await api('remove', { id })).toEqual({ ok: true })
  const body = seal(key, 'report/' + challenge, { nonce: randomUUID(), data: { revision: 'r', ...data } })
  expect((await fetch(url, { method: 'POST', headers: { 'X-Challenge': challenge }, body })).status).toBe(403)
})

it('超限拒绝且不改旧库；大快照与过大的反馈进度分次传，允许显式清空', async () => {
  const large = (n: number) => ({ ...empty, answers: [{ keywords: ['问'.repeat(n)], answer: '可以' }] })
  const saved = await api('saveReplyBook', { rev: '', book: large(87000) })
  expect(saved.rev).toBeTruthy()
  expect((await api('saveReplyBook', { rev: saved.rev, book: large(88000) })).error).toMatch(/256/)
  const feedback = Array.from({ length: 32 }, (_, i) => ({
    feedbackId: `20261229-0000${String(i).padStart(2, '0')}-abcd`, status: '处理中',
    progress: '\u0001'.repeat(1000), updatedAt: '2026-12-29'
  }))
  writeFileSync(join(dir, '反馈进度.json'), JSON.stringify({ feedback }))
  const other = { feedbackIds: feedback.map(row => row.feedbackId) }
  expect((await beat({ replyBook: status }, other)).replyBook.rev).toEqual(saved.rev)
  expect((await beat({ replyBook: { ...status, rev: saved.rev } }, other)).feedback).toHaveLength(32)
  const reset = await api('saveReplyBook', { rev: saved.rev, book: empty })
  expect((await beat({ replyBook: { ...status, rev: saved.rev } })).replyBook).toMatchObject({ rev: reset.rev, book: empty })
})

it('启动发现损坏的发布文件时不覆盖、不发空库', async () => {
  await api('saveReplyBook', { rev: '', book })
  stop()
  const file = join(dir, '评论知识库.json')
  const broken = JSON.stringify({ ...JSON.parse(readFileSync(file, 'utf8')), book: empty })
  writeFileSync(file, broken)
  await start()
  expect((await api('list')).replyBook.error).toBeTruthy()
  expect(await api('getReplyBook')).toHaveProperty('error')
  expect(await api('saveReplyBook', { rev: '', book: empty })).toHaveProperty('error')
  expect((await beat({ replyBook: status }))?.replyBook).toBeUndefined()
  expect(readFileSync(file, 'utf8')).toEqual(broken)
})
