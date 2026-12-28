import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import type { IncomingMessage } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { EngineState } from '@shared/types'
import { createProductCatalog } from '../catalog'
import { createFeishuSync } from '../catalog/feishuSync'
import { createModelApiStore } from '../config/modelApi'
import { createFileConfigStore } from '../config/store'
import { createDevice } from './device'
import { LIMIT } from './wire'

const { createAdmin } = await import('../../../admin/server.mjs' as string)
const { createProductBridge } = await import('../../../admin/products.mjs' as string)
process.env['WZK_PRODUCT_TABLE'] = 'TestBase0001/tblTest0001'
let dir: string
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'products-')) })
afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); rmSync(dir, { recursive: true, force: true }) })

type Row = Record<string, unknown>
const A = '3700000000000000001', B = '3700000000000000002'
const COLUMNS = ['抖店商品ID', '公司货号', '商品名称', '颜色', '鞋面材料', '大底材料', '跟高（cm）', '店铺上架状态', '推进阶段', '工厂货号', '商品卡最低ROI', '售卖价格（元）', '决策说明']
const row = (f: Row): Row => ({ 店铺上架状态: ['已上架'], 推进阶段: '07 在售推广', 工厂货号: '机密厂', 商品卡最低ROI: 9.87, '售卖价格（元）': 654, 决策说明: '内部说明', ...f })
const base = [
  row({ 抖店商品ID: A, 公司货号: 'T1-1', 颜色: '黑色', 鞋面材料: '牛反绒', 大底材料: ['橡胶', 'EVA'], '跟高（cm）': '3' }),
  row({ 抖店商品ID: A, 公司货号: 'T1-2', 颜色: '棕色', 鞋面材料: '头层牛皮', 大底材料: ['橡胶', 'EVA'], '跟高（cm）': '3' }),
  row({ 抖店商品ID: A, 公司货号: 'T1-3', 颜色: '绿色', 推进阶段: '10 已放弃' }),
  row({ 抖店商品ID: B, 公司货号: 'T1-1', 颜色: '白色', 推进阶段: '10 已放弃' }),
  row({ 公司货号: 'Z', 颜色: '白色' }),
  { 颜色: '白色' }
]
const many = (n: number) => Array.from({ length: n }, (_, i) => row({ 抖店商品ID: String(3700000000000000100n + BigInt(i)), 颜色: '黑色' }))

function lark(o: { rows: () => Row[]; columns?: () => string[]; rev?: () => number; fail?: () => boolean; offline?: () => boolean }) {
  return vi.fn(async (args: string[]) => {
    if (o.fail?.()) return o.offline?.() ? { ok: false, error: { type: 'network', message: 'Get "https://open.feishu.cn/xx"' } } : { ok: false, error: { message: '没有权限' } }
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
  for (const bad of ['工厂货号', '商品卡最低ROI', '售卖价格（元）', '决策说明']) expect(asked).not.toContain(bad)
  const disk = readFileSync(join(dir, '产品信息表.json'), 'utf8')
  for (const bad of ['机密厂', '9.87', '654', '内部说明', '推进阶段', '上架状态', '绿色']) expect(disk).not.toContain(bad)
  expect(bridge.table().rows).toHaveLength(3)
})

it('读失败、少了 ID 列、商品一下少一半：留着旧的并说明原因；强制更新可以过；重启从文件恢复', async () => {
  let rows = many(250), fail = false, offline = false, columns = COLUMNS, t = 0
  const run = lark({ rows: () => rows, fail: () => fail, offline: () => offline, columns: () => columns })
  const bridge = createProductBridge(dir, { run, now: () => t })
  const { rev } = await bridge.refresh()
  expect(bridge.status()).toMatchObject({ products: 250, syncedAt: 0 })
  fail = true
  expect(await bridge.refresh()).toMatchObject({ rev, products: 250, error: '没有权限' })
  offline = true
  expect((await bridge.refresh()).error).toBe('连不上飞书，稍后自动再试')
  fail = false; columns = COLUMNS.filter(c => c !== '抖店商品ID')
  expect(await bridge.refresh()).toMatchObject({ rev, error: expect.stringContaining('抖店商品ID') })
  columns = COLUMNS; rows = many(20)
  expect(await bridge.refresh()).toMatchObject({ rev, error: expect.stringContaining('少了一半以上') })
  expect(await bridge.refresh(true)).toMatchObject({ products: 20 })
  expect(createProductBridge(dir, { run }).status()).toMatchObject({ products: 20 })
  // 失败 1 分钟后重试，成功的 5 分钟读一次；“马上同步” 30 秒内最多一次
  const calls = () => run.mock.calls.length
  let n = calls(); t = 60_000; bridge.tick(); expect(calls()).toBe(n)
  t = 29_000; bridge.requested(); expect(calls()).toBe(n)
  t = 300_000; bridge.tick(); expect(calls()).toBe(n + 1)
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

it('真实加密通道：直播中也自动收，版本没变不重发，断开后重启照样能查；本机导入过的不悄悄换掉', async () => {
  const secret = Buffer.alloc(32, 9).toString('base64url')
  writeFileSync(join(dir, 'devices.json'), JSON.stringify([{ name: '测试', secret }]))
  let rows: Row[] = base
  const products = createProductBridge(dir, { run: lark({ rows: () => rows }) })
  await products.refresh()
  // 验收清单和产品表同时要发时，分两次
  const list = { rev: 'a'.repeat(16), syncedAt: 1, items: [] }
  const { lan } = createAdmin(dir, '192.168.10.2', async () => 'failed', { catalog: () => list, summary: () => ({}) }, products)
  lan.prependListener('request', (req: IncomingMessage) => { Object.defineProperty(req.socket, 'remoteAddress', { value: '192.168.10.3', configurable: true }) })
  await new Promise<void>(r => lan.listen(0, '127.0.0.1', r))
  const real = globalThis.fetch, sizes: number[] = []
  vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
    const res = await real('http://127.0.0.1:' + lan.address().port + new URL(url).pathname, init)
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

    const again = createProductCatalog(win, () => [])
    expect(again.resolve({ productId: A })).toMatchObject({ ok: true })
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

it('新表用不了时继续用旧的，也不会每 5 秒重收；Mac 还是旧版时说得出来', () => {
  const catalog = createProductCatalog(dir, () => [])
  const sync = createFeishuSync(catalog, () => ({ address: '192.168.10.2', online: true }))
  expect(sync.view().link).toBe('oldAdmin')
  sync.apply({ rev: '1'.repeat(16), columns: ['抖店商品ID', '公司货号'], rows: [[A, 'X']] }, 1)
  sync.apply({ rev: '2'.repeat(16), columns: ['抖店商品ID', '公司货号'], rows: [[A, '12E5']] }, 2)
  expect(sync.rev()).toBe('2'.repeat(16))
  expect(sync.view()).toMatchObject({ using: 'feishu', feishuCount: 1, error: expect.stringContaining('继续用原来的') })
  expect(catalog.resolve({ productId: A })).toMatchObject({ ok: true, item: { styleNo: 'X' } })
  sync.requestSync()
  expect([sync.takeSyncRequest(), sync.takeSyncRequest()]).toEqual([true, false])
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
