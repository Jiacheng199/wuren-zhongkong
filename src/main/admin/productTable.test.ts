import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import type { IncomingMessage, Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { EngineState } from '@shared/types'
import { createProductCatalog } from '../catalog'
import { createFeishuSync } from '../catalog/feishuSync'
import { createModelApiStore } from '../config/modelApi'
import { createFileConfigStore } from '../config/store'
import { indexCatalogFiles } from '../media/product/mediaIndex'
import { resolveProductMedia } from '../media/product/resolver'
import { DEFAULT_PRODUCT_TYPES } from '../media/product/types'
import { createDevice } from './device'
import { LIMIT, pair, seal, unseal } from './wire'

const { createAdmin } = await import('../../../admin/server.mjs' as string)
const { createProductBridge } = await import('../../../admin/products.mjs' as string)
process.env['WZK_PRODUCT_TABLE'] = 'TestBase0001/tblTest0001'
let dir: string
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'products-')) })
afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); rmSync(dir, { recursive: true, force: true }) })

type Row = Record<string, unknown>
const A = '3700000000000000001', B = '3700000000000000002'
const COLUMNS = ['抖店商品ID', '公司货号', '商品名称', '颜色', '鞋面材料', '大底材料', '跟高（cm）', '店铺上架状态', '推进阶段', '工厂货号', '商品卡最低ROI', '售卖价格（元）', '决策说明', '剩余库存数量（双）', 'ERP已同步店铺', '淘宝商品链接', '颜色（工厂）', '颜色［工厂］', '颜色﹙工厂﹚', '跟高【工厂】']
/** 内部列：列名和值都不能出现在 Mac 文件、发出去的内容、直播电脑文件里 */
const SECRET = ['工厂货号', '商品卡最低ROI', '售卖价格', '决策说明', '剩余库存', 'ERP', '淘宝', '颜色（工厂）', '颜色［工厂］', '颜色﹙工厂﹚', '跟高【工厂】', '推进阶段', '上架状态', '机密厂', '9.87', '654', '内部说明', '4321', '某店', 'taobao', '厂里叫法', '在售推广']
const row = (f: Row): Row => ({
  店铺上架状态: ['已上架'], 推进阶段: '07 在售推广', 工厂货号: '机密厂', 商品卡最低ROI: 9.87, '售卖价格（元）': 654, 决策说明: '内部说明',
  '剩余库存数量（双）': 4321, ERP已同步店铺: ['某店'], 淘宝商品链接: 'https://item.taobao.com/x', '颜色（工厂）': '厂里叫法', '颜色［工厂］': '厂里叫法', '颜色﹙工厂﹚': '厂里叫法', '跟高【工厂】': '厂里叫法', ...f
})
const base = [
  row({ 抖店商品ID: A, 公司货号: 'T1-1', 颜色: '黑色', 鞋面材料: '牛反绒', 大底材料: ['橡胶', 'EVA'], '跟高（cm）': '3' }),
  row({ 抖店商品ID: A, 公司货号: 'T1-2', 颜色: '棕色', 鞋面材料: '头层牛皮', 大底材料: ['橡胶', 'EVA'], '跟高（cm）': '3' }),
  row({ 抖店商品ID: A, 公司货号: 'T1-3', 颜色: '绿色', 推进阶段: '10 已放弃' }),
  row({ 抖店商品ID: B, 公司货号: 'T1-1', 颜色: '白色', 推进阶段: '10 已放弃' }),
  row({ 公司货号: 'Z', 颜色: '白色' }),
  { 颜色: '白色' }
]
const many = (n: number) => Array.from({ length: n }, (_, i) => row({ 抖店商品ID: String(3700000000000000100n + BigInt(i)), 颜色: '黑色' }))

function lark(o: { rows: () => Row[]; columns?: () => string[]; rev?: () => number; error?: () => object | undefined }) {
  return vi.fn(async (args: string[]) => {
    const error = o.error?.()
    if (error) return { ok: false, error: { message: 'Get "https://open.feishu.cn/TestBase0001" failed', ...error } }
    if (args[1] === '+field-list') return { ok: true, data: { fields: (o.columns?.() ?? COLUMNS).map(name => ({ name })), total: 1 } }
    const names = args.flatMap((a, i) => (a === '--field-id' ? [args[i + 1]!] : []))
    const off = Number(args[args.indexOf('--offset') + 1]), all = o.rows(), page = all.slice(off, off + 200)
    return { ok: true, data: { rev: o.rev?.() ?? 1, fields: names, record_id_list: page.map((_, i) => 'rec' + i), data: page.map(r => names.map(n => r[n] ?? null)), has_more: off + 200 < all.length } }
  })
}

it('只向飞书要白名单里的列，内部列不落 Mac 文件；放弃的颜色不下发；已上架没填 ID 的数得出来', async () => {
  const run = lark({ rows: () => base })
  const bridge = createProductBridge(dir, { run })
  const s = await bridge.refresh()
  expect(s).toMatchObject({ products: 2, listedWithoutId: 1, syncing: false })
  expect(s.missingColumns).toContain('已确认卖点')
  const asked = run.mock.calls.flatMap(([a]) => a.flatMap((x, i) => (x === '--field-id' ? [a[i + 1]] : [])))
  expect([...new Set(asked)].sort()).toEqual(['抖店商品ID', '公司货号', '商品名称', '颜色', '鞋面材料', '大底材料', '跟高（cm）', '店铺上架状态', '推进阶段'].sort())
  const disk = readFileSync(join(dir, '产品信息表.json'), 'utf8')
  for (const bad of [...SECRET, '绿色']) expect(disk).not.toContain(bad)
  expect(bridge.table().rows).toHaveLength(3)
  expect(bridge.knowledgeCatalog()).toEqual([
    { id: A, shop: null, skus: ['T1-1', 'T1-2'], title: '' },
    { id: B, shop: null, skus: ['T1-1'], title: '' }
  ])
})

it('一行两个店的链接都能查同一货号，各店只带自己填了 ID 的颜色，仍下发单列商品 ID', async () => {
  const columns = ['1号店抖店商品ID', '2号店抖店商品ID', ...COLUMNS.slice(1), '内部抖店商品ID']
  const rows = [
    row({ '1号店抖店商品ID': A, '2号店抖店商品ID': B, 公司货号: 'T1-1', 颜色: '黑色' }),
    row({ '1号店抖店商品ID': A, 公司货号: 'T1-2', 颜色: '白色' }),
    row({ '2号店抖店商品ID': B, 公司货号: 'T1-3', 颜色: '棕色' }),
    row({ '1号店抖店商品ID': A, '2号店抖店商品ID': A, 公司货号: 'T1-4' }),
    row({ '1号店抖店商品ID': A + '、' + B, '2号店抖店商品ID': B, 公司货号: 'T1-5' }),
    row({ '1号店抖店商品ID': Number(A), '内部抖店商品ID': A, 公司货号: 'X' }),
    row({ 公司货号: 'Y' })
  ]
  const run = lark({ rows: () => rows, columns: () => columns })
  const bridge = createProductBridge(dir, { run })
  expect(await bridge.refresh()).toMatchObject({ products: 2, listedWithoutId: 2 })
  expect(run.mock.calls[1]![0]).not.toContain('内部抖店商品ID')
  const table = bridge.table()
  expect(table.columns.filter((n: string) => n.includes('商品ID'))).toEqual(['抖店商品ID'])
  expect(table.rows).toHaveLength(6)
  const catalog = createProductCatalog(dir, () => [])
  catalog.applyFeishu(table, 1)
  expect(catalog.resolve({ productId: A })).toMatchObject({ ok: true, item: { styleNo: 'T1-1', skuCodes: ['T1-2', 'T1-4'], facts: [{ label: '颜色', value: '黑色、白色' }] } })
  expect(catalog.resolve({ productId: B })).toMatchObject({ ok: true, item: { styleNo: 'T1-3', skuCodes: ['T1-5', 'T1-1'], facts: [{ label: '颜色', value: '黑色、棕色' }] } })
})

const shopColumns = () => ['1号店抖店商品ID', '2号店抖店商品ID', ...COLUMNS.slice(1)]
const linked = (one: unknown, two: unknown, fields: Row = {}) =>
  row({ '1号店抖店商品ID': one, '2号店抖店商品ID': two, ...fields })

it('知识库按同一行的两店 ID 配对，合并在售货号，重启后不重读飞书，换店不改下发的表', async () => {
  let rows = [
    linked(' ' + A, B, { 公司货号: 'T1', 商品名称: '短靴' }),
    linked(A, B, { 公司货号: 'T1、T2' }),
    linked(A, B, { 公司货号: 'T3', 店铺上架状态: ['已下架'] })
  ]
  const run = lark({ rows: () => rows, columns: shopColumns })
  const bridge = createProductBridge(dir, { run })
  expect(bridge.knowledgeCatalog()).toEqual([])
  await bridge.refresh()
  const table = bridge.table()
  const expected = [
    { id: A, shop: 'one', peer: B, skus: ['T1', 'T2'], title: '短靴' },
    { id: B, shop: 'two', peer: A, skus: ['T1', 'T2'], title: '短靴' }
  ]
  expect(bridge.knowledgeCatalog()).toEqual(expected)
  expect(createProductBridge(dir, { run }).knowledgeCatalog()).toEqual(expected)
  expect(run).toHaveBeenCalledTimes(2)
  expect(Object.keys(table).sort()).toEqual(['columns', 'rev', 'rows'])
  const file = join(dir, '产品信息表.json')
  const disk = readFileSync(file, 'utf8')
  for (const bad of [...SECRET, 'T3']) expect(disk).not.toContain(bad)
  const saved = JSON.parse(disk)
  rows = rows.map(r => ({ ...r, '1号店抖店商品ID': B, '2号店抖店商品ID': A }))
  await bridge.refresh()
  expect(bridge.table()).toEqual(table)
  expect(bridge.knowledgeCatalog()).toEqual([{ ...expected[0], shop: 'two' }, { ...expected[1], shop: 'one' }])
  for (const cache of [{ table, syncedAt: 1 }, { ...saved, links: { [A]: saved.links[A] } }]) {
    writeFileSync(file, JSON.stringify(cache))
    const restored = createProductBridge(dir, { run })
    expect(restored.table()).toEqual(table)
    expect(restored.knowledgeCatalog()).toEqual(expected.map(({ id, skus, title }) => ({ id, skus, title, shop: null })))
  }
})

it('只有下架颜色的两店 ID 在同一行时，不替在售商品配对；全部下架时仍可查原来的同款', async () => {
  const off = linked(A, B, { 店铺上架状态: ['已下架'] })
  let rows = [off, linked(A, null), linked(null, B)]
  const bridge = createProductBridge(dir, { run: lark({ rows: () => rows, columns: shopColumns }) })
  await bridge.refresh()
  const one = { id: A, shop: 'one', skus: [], title: '' }, two = { id: B, shop: 'two', skus: [], title: '' }
  expect(bridge.knowledgeCatalog()).toEqual([one, two])
  rows = [off]
  await bridge.refresh()
  expect(bridge.knowledgeCatalog()).toEqual([{ ...one, peer: B }, { ...two, peer: A }])
})

it('一对多时两边都提示冲突，同一个 ID 跨店时连店别也不猜', async () => {
  const C = '3700000000000000003'
  let rows = [linked(A, B), linked(A, C)]
  const bridge = createProductBridge(dir, { run: lark({ rows: () => rows, columns: shopColumns }) })
  await bridge.refresh()
  const conflict = { conflict: true, skus: [], title: '' }
  expect(bridge.knowledgeCatalog()).toEqual([
    { id: A, shop: 'one', ...conflict }, { id: B, shop: 'two', ...conflict }, { id: C, shop: 'two', ...conflict }
  ])
  rows = [linked(B, A), linked(C, A)]
  await bridge.refresh()
  expect(bridge.knowledgeCatalog()).toEqual([
    { id: A, shop: 'two', ...conflict }, { id: B, shop: 'one', ...conflict }, { id: C, shop: 'one', ...conflict }
  ])
  rows = [linked(A, null), linked(null, A), linked(B, B)]
  await bridge.refresh()
  expect(bridge.knowledgeCatalog()).toEqual([{ id: A, shop: null, ...conflict }, { id: B, shop: null, ...conflict }])
  rows = [linked(A, B), linked(C, A), linked(B, B)]
  await bridge.refresh()
  expect(bridge.knowledgeCatalog()).toEqual([
    { id: A, shop: null, ...conflict }, { id: B, shop: null, ...conflict }, { id: C, shop: 'one', ...conflict }
  ])
})

it('知识库忽略失真、混写和多 ID 的格子，不按相同货号或名称配对', async () => {
  const fields = { 公司货号: 'T1', 商品名称: '短靴' }
  const rows = [
    linked(A, Number(B), fields), linked(A + '、' + B, B, fields),
    linked('0' + B, '编号3700000000000000003'), linked([A], B + '00000')
  ]
  const bridge = createProductBridge(dir, { run: lark({ rows: () => rows, columns: shopColumns }) })
  await bridge.refresh()
  expect(bridge.knowledgeCatalog()).toEqual([
    { id: A, shop: 'one', skus: ['T1'], title: '短靴' },
    { id: B, shop: 'two', skus: ['T1'], title: '短靴' }
  ])
})

it('分店表缺了任何一家店的 ID 列，保留上一次同步结果', async () => {
  const ids = ['1号店抖店商品ID', '2号店抖店商品ID']
  const columns = [...ids, ...COLUMNS.slice(1)]
  const rows = [row({ '1号店抖店商品ID': A, '2号店抖店商品ID': B, 公司货号: 'T1' })]
  let missing = ''
  const bridge = createProductBridge(dir, { run: lark({ rows: () => rows, columns: () => columns.filter(c => c !== missing) }) })
  const { rev } = await bridge.refresh()
  const before = bridge.knowledgeCatalog()
  for (const id of ids) {
    missing = id
    expect(await bridge.refresh(true)).toMatchObject({ rev, products: 2, error: expect.stringContaining(id) })
    expect(bridge.knowledgeCatalog()).toEqual(before)
  }
})

it('读失败、权限失效、少了 ID 列、表被清空、商品一下少一半：留着旧的并说明原因；强制更新可以过；重启从文件恢复', async () => {
  let rows = many(250), error: object | undefined, columns = COLUMNS, t = 0
  const run = lark({ rows: () => rows, error: () => error, columns: () => columns })
  const bridge = createProductBridge(dir, { run, now: () => t })
  const { rev } = await bridge.refresh()
  expect(bridge.status()).toMatchObject({ products: 250, syncedAt: 0 })
  const reason = async (e: object) => {
    error = e
    const s = await bridge.refresh()
    expect(s).toMatchObject({ rev, products: 250 })
    expect(s.error).not.toMatch(/feishu|TestBase/)
    return s.error
  }
  expect(await reason({ type: 'network' })).toBe('连不上飞书，稍后自动再试')
  expect(await reason({ type: 'authentication', subtype: 'token_expired' })).toContain('重新登录飞书')
  expect(await reason({ type: 'authorization', subtype: 'missing_scope', code: 99991679 })).toContain('重新登录飞书')
  expect(await reason({ type: 'api', code: 91403 })).toContain('没有读这张表的权限')
  expect(await reason({ type: 'api', code: 91402 })).toBe('飞书没给产品信息表（错误码 91402）')
  error = undefined; columns = COLUMNS.filter(c => c !== '抖店商品ID')
  expect(await bridge.refresh()).toMatchObject({ rev, error: expect.stringContaining('抖店商品ID') })
  columns = COLUMNS; rows = []
  expect(await bridge.refresh(true)).toMatchObject({ rev, products: 250, error: expect.stringContaining('没有填了抖店商品 ID') })
  rows = many(20)
  expect(await bridge.refresh()).toMatchObject({ rev, error: expect.stringContaining('少了一半以上') })
  expect(await bridge.refresh(true)).toMatchObject({ products: 20 })
  expect(createProductBridge(dir, { run }).status()).toMatchObject({ products: 20 })
  // 失败 1 分钟后重试，成功的 5 分钟读一次；“马上同步” 30 秒内最多一次
  const calls = () => run.mock.calls.length
  let n = calls(); t = 60_000; bridge.tick(); expect(calls()).toBe(n)
  t = 300_000; bridge.tick(); expect(calls()).toBe(n + 1)
  await bridge.refresh()
  // 刚读过又点“马上同步”：不马上读，也不能让他等满 5 分钟
  n = calls(); t = 329_000; bridge.requested(); expect(calls()).toBe(n)
  t = 360_000; bridge.tick(); expect(calls()).toBe(n + 1)
})

it('认商品、挑颜色用的列改了名：留着旧的并说出是哪一列；只是资料列改了名：照常更新，说得出少了哪几列', async () => {
  let columns = COLUMNS, given = (names: string[]) => names
  const good = lark({ rows: () => base, columns: () => columns })
  const run = async (args: string[]) => {
    const res = await good(args)
    return args[1] === '+field-list' ? res : { ...res, data: { ...res.data, fields: given(res.data!.fields as string[]) } }
  }
  const bridge = createProductBridge(dir, { run })
  const { rev } = await bridge.refresh()
  for (const name of ['抖店商品ID', '公司货号', '店铺上架状态', '推进阶段']) {
    columns = COLUMNS.map(c => (c === name ? '改过的' + c : c))
    expect(await bridge.refresh(true)).toMatchObject({ rev, error: expect.stringContaining(`“${name}”`) })
    // 读完列名、取数据之前才改的，飞书不报错，只是少给一列
    columns = COLUMNS; given = names => names.map(c => (c === name ? '别的列' : c))
    expect(await bridge.refresh(true)).toMatchObject({ rev, error: expect.stringContaining(`“${name}”`) })
    given = names => names
  }
  columns = COLUMNS.map(c => (c === '鞋面材料' ? '鞋面' : c))
  const s = await bridge.refresh()
  expect(s).toMatchObject({ products: 2, missingColumns: expect.arrayContaining(['鞋面材料']) })
  expect(s.error).toBeUndefined()
  expect(s.rev).not.toBe(rev)
})

it('正好在自动重读时点了确认：等那次读完再按确认的读一遍，不会当没点过', async () => {
  let rows = many(50), t = 0
  const bridge = createProductBridge(dir, { run: lark({ rows: () => rows }), now: () => t })
  await bridge.refresh()
  rows = many(20); t = 300_000
  bridge.tick()
  expect(bridge.status().syncing).toBe(true)
  const s = await bridge.refresh(true)
  expect(s).toMatchObject({ products: 20, syncing: false })
  expect(s.error).toBeUndefined()
})

it('表太大：不更新，说太大', async () => {
  const bridge = createProductBridge(dir, { run: lark({ rows: () => rows }) })
  let rows = many(1)
  const { rev } = await bridge.refresh()
  rows = many(700).map(r => ({ ...r, 鞋面材料: '皮'.repeat(400) }))
  expect(await bridge.refresh()).toMatchObject({ rev, error: expect.stringContaining('太大') })
  rows = many(2001)
  expect(await bridge.refresh()).toMatchObject({ rev, error: expect.stringContaining('太大') })
  rows = many(4001)
  expect(await bridge.refresh()).toMatchObject({ rev, error: expect.stringContaining('太大') })
})

it('飞书给的列、行顺序变了不算改动', async () => {
  let rows = base, columns = COLUMNS
  const bridge = createProductBridge(dir, { run: lark({ rows: () => rows, columns: () => columns }) })
  const { rev } = await bridge.refresh()
  rows = [...base].reverse(); columns = [...COLUMNS].reverse()
  expect((await bridge.refresh()).rev).toBe(rev)
  rows = [...base, row({ 抖店商品ID: B, 颜色: '蓝色' })]
  expect((await bridge.refresh()).rev).not.toBe(rev)
})

it('翻页途中表被改了就从头读，不拼出一半新一半旧的表', async () => {
  let n = 0
  const run = lark({ rows: () => many(201), rev: () => [1, 2, 3, 3][n++]! })
  expect(await createProductBridge(dir, { run }).refresh()).toMatchObject({ products: 201 })
  expect(n).toBe(4)
})

async function serveAdmin(lan: Server) {
  lan.prependListener('request', (req: IncomingMessage) => { Object.defineProperty(req.socket, 'remoteAddress', { value: '192.168.10.3', configurable: true }) })
  await new Promise<void>(r => lan.listen(0, '127.0.0.1', r))
  return (lan.address() as AddressInfo).port
}

it('旧版客户端照旧，什么都不多给；新版收到的明文里没有内部列；要下发配置时产品表让一让，不撑破 512 KB', async () => {
  const code = '192.168.10.2/' + Buffer.alloc(32, 9).toString('base64url')
  writeFileSync(join(dir, 'devices.json'), JSON.stringify([{ name: '测试', secret: code.split('/')[1] }]))
  let rows: Row[] = base
  const products = createProductBridge(dir, { run: lark({ rows: () => rows }) })
  await products.refresh()
  const admin = createAdmin(dir, '192.168.10.2', async () => 'failed', { catalog: () => null, summary: () => ({}) }, products)
  const { id, key } = pair(code), url = `http://127.0.0.1:${await serveAdmin(admin.lan)}/${id}`
  const data = { revision: 'r', live: false, editing: false }
  const beat = async (extra: object) => {
    const challenge = await (await fetch(url)).text(), nonce = randomUUID()
    const res = await (await fetch(url, { method: 'POST', headers: { 'X-Challenge': challenge }, body: seal(key, 'report/' + challenge, { nonce, data, ...extra }) })).text()
    return { size: res.length, body: unseal(key, 'change/' + nonce, res) }
  }
  try {
    expect((await beat({})).body).toBeNull()
    expect(Object.keys((await beat({ feedbackIds: ['20261229-000000-abcd'] })).body)).toEqual(['change', 'feedback'])

    const { body } = await beat({ productRev: '', productSync: false })
    expect(body).toMatchObject({ change: null, products: { rev: products.table().rev }, productStatus: { products: 2 } })
    for (const bad of SECRET) expect(JSON.stringify(body)).not.toContain(bad)
    expect((await beat({ productRev: body.products.rev, productSync: false })).body.products).toBeUndefined()

    rows = many(280).map(r => ({ ...r, 鞋面材料: '皮'.repeat(290) }))
    expect(await products.refresh()).not.toHaveProperty('error')
    writeFileSync(join(dir, '反馈进度.json'), JSON.stringify({ feedback: Array.from({ length: 32 }, (_, i) => ({ feedbackId: `20261229-0000${String(i).padStart(2, '0')}-abcd`, status: '处理中', progress: '进'.repeat(1000), updatedAt: '2026-12-29' })) }))
    const feedbackIds = Array.from({ length: 32 }, (_, i) => `20261229-0000${String(i).padStart(2, '0')}-abcd`)
    const full = await beat({ productRev: '', productSync: false, feedbackIds })
    expect(full.body.products.rows).toHaveLength(280)
    expect(full.body.feedback).toHaveLength(32)
    expect(full.size).toBeLessThan(LIMIT)

    await new Promise<void>(r => admin.ui.listen(0, '127.0.0.1', r))
    const change = { kind: 'comments', revision: 'r', source: 'answers', knowledge: '知'.repeat(20000), minIntervalSec: 30, maxPerSession: 30 }
    const { request } = await import('node:http')
    await new Promise<void>((resolve, reject) => request({
      port: (admin.ui.address() as AddressInfo).port, host: '127.0.0.1', method: 'POST', path: '/api',
      headers: { Host: '127.0.0.1:18640', Origin: 'http://127.0.0.1:18640', Authorization: 'Bearer ' + admin.token, 'Content-Length': Buffer.byteLength(JSON.stringify({ action: 'change', id, change })) }
    }, res => { res.resume(); res.on('end', () => (res.statusCode === 200 ? resolve() : reject(new Error(String(res.statusCode))))) }).on('error', reject).end(JSON.stringify({ action: 'change', id, change })))
    const busy = await beat({ productRev: '', productSync: false, feedbackIds })
    expect(busy.body.change).toMatchObject({ kind: 'comments' })
    expect(busy.body.products).toBeUndefined()
    expect(busy.size).toBeLessThan(LIMIT)
  } finally { admin.lan.close(); admin.ui.close() }
})

it('真实加密通道：直播中也自动收，版本没变不重发，断开后重启照样能查；本机导入过的不悄悄换掉', async () => {
  const secret = Buffer.alloc(32, 9).toString('base64url')
  writeFileSync(join(dir, 'devices.json'), JSON.stringify([{ name: '测试', secret }]))
  let rows: Row[] = base
  const products = createProductBridge(dir, { run: lark({ rows: () => rows }) })
  await products.refresh()
  // 验收清单和产品表同时要发时，分两次
  const list = { rev: 'a'.repeat(16), syncedAt: 1, items: [] }
  const { lan } = createAdmin(dir, '192.168.10.2', async () => 'failed', { catalog: () => list, summary: () => ({}) }, products)
  const port = await serveAdmin(lan)
  const real = globalThis.fetch, sizes: number[] = []
  vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
    const res = await real('http://127.0.0.1:' + port + new URL(url).pathname, init)
    if (init?.method === 'POST') sizes.push(Number(res.headers.get('content-length')))
    return res
  })
  const win = join(dir, 'win'); mkdirSync(win)
  const catalog = createProductCatalog(win, () => [])
  const changed = vi.fn(); catalog.subscribe(changed)
  const storage = { isEncryptionAvailable: () => true, encryptString: (s: string) => Buffer.from(s), decryptString: (b: Buffer) => b.toString() }
  let accRev = ''
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  const device = createDevice({
    dir: win, storage, config: createFileConfigStore({ dir: win, allowAuto: true }), modelApi: createModelApiStore({ dir: win, safeStorage: storage }),
    version: 'x', secrets: () => [], usage: () => [], editing: () => false, state: () => ({ alerts: [], mode: 'running', liveStartedAt: 1 }) as unknown as EngineState,
    acceptance: () => ({ catalogRev: () => accRev, updateCatalog: (c) => { accRev = c.rev }, setPeerState: () => {} }),
    products: () => sync
  })
  const sync = createFeishuSync(catalog, () => device.manage())
  expect(sync.view()).toMatchObject({ link: 'notPaired', using: 'none' })
  const beat = async (n: number) => {
    for (let i = 0; i < 400 && sizes.length < n; i++) await new Promise(r => setImmediate(r))
    for (let i = 0; i < 20; i++) await new Promise(r => setImmediate(r))
    expect(sizes).toHaveLength(n)
  }
  try {
    device.manage('192.168.10.2/' + secret)
    await beat(1)
    expect(accRev).toBe(list.rev)
    expect(changed).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(5000); await beat(2)
    expect(changed).toHaveBeenCalledTimes(1)
    const hit = catalog.resolve({ productId: A })
    expect(hit).toMatchObject({ ok: true, by: 'productId' })
    expect(hit.ok && hit.item.facts).toEqual(expect.arrayContaining([
      { label: '颜色', value: '黑色、棕色' }, { label: '鞋面材料', value: '黑色 牛反绒；棕色 头层牛皮' }, { label: '大底材料', value: '橡胶、EVA' }, { label: '跟高', value: '3 厘米' }
    ]))
    // 两个链接共用一个公司货号，不让整张表作废
    expect(catalog.resolve({ productId: B })).toMatchObject({ ok: true })
    expect(sync.view()).toMatchObject({ link: 'ok', using: 'feishu', feishuCount: 2, feishu: { listedWithoutId: 1 } })
    await vi.advanceTimersByTimeAsync(5000); await beat(3)
    expect(changed).toHaveBeenCalledTimes(1)
    expect(sizes[2]!).toBeLessThan(700)
    expect(Math.max(...sizes)).toBeLessThan(LIMIT)
    device.stop()
    const saved = readFileSync(join(win, 'product-catalog-feishu.json'), 'utf8')
    for (const bad of SECRET) expect(saved).not.toContain(bad)

    const again = createProductCatalog(win, () => [])
    expect(again.resolve({ productId: A })).toMatchObject({ ok: true })
    // 启动后重收一遍：没变就不通知，升级后多收了列才换
    expect(again.feishuRev()).toBe('')
    expect(again.applyFeishu(products.table(), 4)).toBe(false)
    expect(again.feishuRev()).toBe(products.table().rev)
    writeFileSync(join(win, 't.csv'), '货号,商品ID\nQ1,3700000000000000009')
    await again.importFile(join(win, 't.csv'))
    expect(again.sources()).toMatchObject({ using: 'file', fileCount: 1, feishuCount: 2 })
    rows = [row({ 抖店商品ID: B, 颜色: '红色' })]
    await products.refresh()
    expect(again.applyFeishu(products.table(), 5)).toBe(true)
    expect(again.resolve({ productId: B })).toEqual({ ok: false, reason: 'notFound' })
    again.use('feishu')
    expect(again.resolve({ productId: B })).toMatchObject({ ok: true, item: { facts: [{ label: '颜色', value: '红色' }] } })
    expect(createProductCatalog(win, () => []).getStatus()).toMatchObject({ source: '飞书产品信息表', updatedAt: 5, count: 1 })
  } finally { device.stop(); lan.close() }
})

it('新表用不了时继续用旧的，也不会每 5 秒重收；Mac 还是旧版时说得出来，刚启动时不乱说', () => {
  const catalog = createProductCatalog(dir, () => [])
  let bad = false
  const sync = createFeishuSync({ ...catalog, applyFeishu: (t, at) => { if (bad) throw new Error('坏了'); return catalog.applyFeishu(t, at) } }, () => ({ address: '192.168.10.2', online: true }))
  expect(sync.view().link).toBe('offline')
  sync.setStatus(undefined)
  expect(sync.view().link).toBe('oldAdmin')
  sync.apply({ rev: '1'.repeat(16), columns: ['抖店商品ID', '公司货号'], rows: [[A, 'X']] }, 1)
  bad = true
  sync.apply({ rev: '2'.repeat(16), columns: ['抖店商品ID', '公司货号'], rows: [[A, 'Y']] }, 2)
  expect(sync.rev()).toBe('2'.repeat(16))
  expect(sync.view()).toMatchObject({ using: 'feishu', feishuCount: 1, error: expect.stringContaining('继续用原来的') })
  expect(catalog.resolve({ productId: A })).toMatchObject({ ok: true, item: { styleNo: 'X' } })
  sync.requestSync()
  expect([sync.takeSyncRequest(), sync.takeSyncRequest()]).toEqual([true, false])
})

it('一个货号写得怪（像科学计数、全角、一格两个、和别的商品重）不让整张表作废', () => {
  const catalog = createProductCatalog(dir, () => [])
  catalog.applyFeishu({ rev: '1'.repeat(16), columns: ['公司货号', '抖店商品ID', '颜色'], rows: [['88E12', A, '黑色'], ['K1、K2', A, '棕色'], ['Ｋ2', B, '白色'], ['k3', B, '灰色'], ['K3', B, '蓝色']] }, 1)
  expect(catalog.resolve({ productId: A })).toMatchObject({ ok: true, item: { styleNo: 'K1', skuCodes: ['K2'], facts: [{ label: '颜色', value: '黑色、棕色' }] } })
  expect(catalog.resolve({ productId: B })).toMatchObject({ ok: true, item: { styleNo: 'k3', facts: [{ label: '颜色', value: '白色、灰色、蓝色' }] } })
})

it('两个链接是同一双鞋、填同一个公司货号（旧链接下架后重新上架，或者同时在卖）：两个都找得到素材', () => {
  const catalog = createProductCatalog(dir, () => [])
  catalog.applyFeishu({ rev: '1'.repeat(16), columns: ['公司货号', '抖店商品ID', '颜色'], rows: [['K1', A, '黑色'], ['Ｋ1', B, '白色'], ['K1、K2', B, '黑色']] }, 1)
  const files = [{ path: '/m/K1/上脚.mp4', rel: 'K1/上脚.mp4', kind: 'video' as const, token: 'x' }]
  const entries = [{ norm: 'k1', files }]
  const index = { root: '/m', at: 1, entries, files: 1, codes: 1, truncated: false, byToken: new Map(), byCode: indexCatalogFiles(entries, catalog.list()) }
  for (const productId of [A, B]) {
    expect(resolveProductMedia({ explain: { cartIndex: 1, productId }, catalog, index, settings: { types: DEFAULT_PRODUCT_TYPES, folder: '/m' } }, DEFAULT_PRODUCT_TYPES[0])).toMatchObject({ ok: true, code: 'K1', files })
  }
  // 颜色还是各说各的
  expect(catalog.resolve({ productId: A })).toMatchObject({ ok: true, item: { facts: [{ label: '颜色', value: '黑色' }] } })
  expect(catalog.resolve({ productId: B })).toMatchObject({ ok: true, item: { styleNo: 'K2', skuCodes: ['K1'] } })
})

it('Mac 上没设置是哪张表：写明原因，不去读飞书', async () => {
  const before = process.env['WZK_PRODUCT_TABLE']
  delete process.env['WZK_PRODUCT_TABLE']
  try {
    const run = vi.fn()
    expect(await createProductBridge(dir, { run }).refresh()).toMatchObject({ rev: '', error: expect.stringContaining('还没设置') })
    expect(run).not.toHaveBeenCalled()
  } finally {
    process.env['WZK_PRODUCT_TABLE'] = before
  }
})
