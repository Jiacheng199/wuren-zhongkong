/** 货号素材的服务层：扫描、产品信息表概况、测试入口；本机素材服务只放行扫描到的、还在总文件夹里的文件 */
import { mkdirSync, mkdtempSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { startMediaServer } from '../server'
import { fakeTimers } from '../testkit'
import { catalogItem, fakeCatalog } from './fakeCatalog'
import { createProductMediaService, type ProductContext } from './service'
import { defaultProductMediaSettings, type ProductMediaSettings } from './types'
import { filesForCode } from './mediaIndex'
import type { ProductCatalog } from '@shared/productCatalog'

let userData: string
let root: string
let outside: string
const put = (rel: string, body = 'video-bytes'): string => {
  const p = join(root, ...rel.split('/'))
  mkdirSync(join(p, '..'), { recursive: true })
  writeFileSync(p, body)
  return p
}
beforeEach(() => {
  userData = mkdtempSync(join(tmpdir(), 'wzk-pm-ud-'))
  root = mkdtempSync(join(tmpdir(), 'wzk-pm-root-'))
  outside = mkdtempSync(join(tmpdir(), 'wzk-pm-outside-'))
})
afterEach(() => {
  for (const d of [userData, root, outside]) rmSync(d, { recursive: true, force: true })
})

function setup(opts: { ctx?: ProductContext; pm?: Partial<ProductMediaSettings>; catalog?: ProductCatalog | null } = {}) {
  const timers = fakeTimers()
  let settings: ProductMediaSettings = { ...defaultProductMediaSettings(), enabled: true, folder: root, ...opts.pm }
  const ctx: ProductContext = opts.ctx ?? { explain: { cartIndex: 3, title: '男款跑鞋' } }
  const catalog = opts.catalog === null ? undefined : (opts.catalog ?? fakeCatalog([catalogItem('ABC123', ['ABC123-BLK'], { title: '男款跑鞋', productIds: ['1001'] }), catalogItem('NOPE', [], { title: '没素材的' })]))
  let changes = 0
  const svc = createProductMediaService({
    getSettings: () => settings,
    getContext: () => ctx,
    getCatalog: () => catalog,
    timers,
    onChange: () => changes++
  })
  return { svc, timers, catalog, setSettings: (p: Partial<ProductMediaSettings>) => (settings = { ...settings, ...p }), changes: () => changes }
}

describe('服务层', () => {
  it('扫描文件夹以后能查到素材；概况里有产品信息表、货号数、文件数、有素材的款数', async () => {
    put('ABC123/上脚效果.mp4')
    put('XY900-细节.mp4')
    const t = setup()
    await t.svc.rescan()
    const v = t.svc.view()
    expect(v.catalog).toEqual({ connected: true, count: 2, source: '假表.xlsx', updatedAt: 1 })
    expect(v.scan).toMatchObject({ codes: 2, files: 2, productsWithMedia: 1, scanning: false })
    expect(t.svc.resolve(undefined)).toMatchObject({ ok: true, code: 'ABC123' })
  })
  it('没有可用货号的款（导入时用“ID+商品 ID”占位）：测试和真的播说法一致，占位的不当货号显示、也不拿去找文件', async () => {
    const id = '3800000000000000002'
    put(`ID${id}/上脚效果.mp4`)
    const t = setup({ ctx: { explain: { cartIndex: 3, pageRowId: id } }, catalog: fakeCatalog([catalogItem(`ID${id}`, [], { productIds: [id] })]) })
    await t.svc.rescan()
    expect(t.svc.view().scan?.productsWithMedia).toBe(0)
    expect(t.svc.test({}).message).toContain('没有可用的货号')
    const r = t.svc.test({ text: '播一下上脚效果视频' })
    expect(r).toMatchObject({ ok: false, groups: [] })
    expect(r).not.toHaveProperty('styleNo')
    expect(r).not.toHaveProperty('chosen')
    expect(t.svc.resolve(undefined)).toMatchObject({ ok: false, reason: 'noMedia' })
  })
  it('产品信息表没接上：概况写明，查的时候都是没有相关素材', async () => {
    put('ABC123/上脚效果.mp4')
    const t = setup({ catalog: null })
    await t.svc.rescan()
    expect(t.svc.view().catalog).toEqual({ connected: false, count: 0 })
    expect(t.svc.resolve(undefined)).toMatchObject({ ok: false, reason: 'noCatalog' })
    expect(t.svc.test({}).message).toContain('还没接上')
  })
  it('设置里的文件夹换了才重新扫描', async () => {
    put('A/1.mp4')
    const t = setup()
    await t.svc.rescan()
    const before = t.svc.index()
    t.svc.settingsChanged()
    expect(t.svc.index()).toBe(before)
    const other = mkdtempSync(join(tmpdir(), 'wzk-pm-other-'))
    t.setSettings({ folder: other })
    t.svc.settingsChanged()
    await vi.waitFor(() => expect(t.svc.index()?.root).toBe(other))
    rmSync(other, { recursive: true, force: true })
  })
  it('目录暂时不可访问时显示原因，同一路径恢复后重新扫描可找到新增视频', async () => {
    const folder = join(root, '测试 素材')
    const t = setup({ pm: { folder } })
    await t.svc.rescan()
    expect(t.svc.view().scan?.error).toContain('读不了')
    const path = put('测试 素材/ABC123/上脚效果.MP4')
    put('测试 素材/ABC123/说明.txt')
    const scan = await t.svc.rescan()
    expect(scan).toMatchObject({ folder, scanning: false, files: 1, productsWithMedia: 1 })
    expect(scan.error).toBeUndefined()
    expect(t.svc.test({ text: '播一下上脚效果视频' }).chosen).toBe('ABC123/上脚效果.MP4')
    const token = filesForCode(t.svc.index()!, 'ABC123')[0]!.token
    expect(t.svc.resolveToken(token)).toBe(path)
  })
  it('测试入口：用当前讲解的商品（序号 + 标题），列出 SKU / SPU 各自的素材和类型，说出这句话会播哪个', async () => {
    put('ABC123/上脚1.mp4')
    put('ABC123/上脚2.mp4')
    put('ABC123-BLK/细节.mp4')
    const t = setup()
    await t.svc.rescan()
    const r = t.svc.test({ text: '播一下上脚效果视频' })
    expect(r).toMatchObject({ ok: true, cartIndex: 3, title: '男款跑鞋', matchedBy: 'title', styleNo: 'ABC123', skus: ['ABC123-BLK'], chosen: 'ABC123/上脚1.mp4' })
    expect(r.groups).toEqual([
      { code: 'ABC123-BLK', kind: 'sku', files: [{ name: 'ABC123-BLK/细节.mp4', types: ['细节'] }] },
      // 款号也认“ABC123-BLK/”这种以它开头、后面跟分隔符的文件夹
      {
        code: 'ABC123',
        kind: 'spu',
        files: [
          { name: 'ABC123-BLK/细节.mp4', types: ['细节'] },
          { name: 'ABC123/上脚1.mp4', types: ['上脚效果'] },
          { name: 'ABC123/上脚2.mp4', types: ['上脚效果'] }
        ]
      }
    ])
    expect(r.message).toContain('轮着播')
    expect(t.svc.test({ productId: '1001' })).toMatchObject({ ok: true, matchedBy: 'productId' })
    expect(t.svc.test({ productId: '9999' }).message).toContain('找不到')
    expect(t.svc.test({ text: '你好' }).intent).toContain('不会触发')
    expect(t.svc.test({ text: '播一下整体' }).message).toContain('没有整体的素材')
  })
  it('货号 A 与 A-1 属于不同款，不能把 A-1 的素材播给 A，换表后立即重算', async () => {
    put('A-1/上脚.mp4')
    const catalog = fakeCatalog([catalogItem('A', [], { title: '男款跑鞋' }), catalogItem('A-1', [], { productIds: ['2002'] })])
    const t = setup({ catalog })
    await t.svc.rescan()
    expect(t.svc.resolve(undefined)).toMatchObject({ ok: false, reason: 'noMedia' })
    expect(t.svc.test({ productId: '2002', text: '播一下上脚' })).toMatchObject({ chosen: 'A-1/上脚.mp4' })
    expect(t.svc.view().scan?.productsWithMedia).toBe(1)
    catalog.items.pop()
    catalog.items[0]!.skuCodes = ['A-1']
    t.svc.catalogChanged()
    expect(t.svc.resolve(undefined)).toMatchObject({ ok: true, code: 'A-1' })
  })
  it('产品信息表更新了：重算有素材的款数', async () => {
    put('ABC123/上脚.mp4')
    put('NEW1/上脚.mp4')
    const t = setup()
    await t.svc.rescan()
    expect(t.svc.view().scan?.productsWithMedia).toBe(1)
    const cat = t.catalog as ReturnType<typeof fakeCatalog>
    cat.items.push(catalogItem('NEW1'))
    t.svc.catalogChanged()
    expect(t.svc.view().scan?.productsWithMedia).toBe(2)
  })
})

describe('本机素材服务只放行扫描到的文件', () => {
  it('扫描到的能取；随便编的名字、media 以外的路径、总文件夹外面的文件都取不到', async () => {
    const good = put('ABC123/上脚.mp4', '0123456789')
    writeFileSync(join(outside, 'secret.mp4'), 'secret')
    const t = setup()
    await t.svc.rescan()
    const f = filesForCode(t.svc.index()!, 'ABC123')[0]!
    expect(t.svc.resolveToken(f.token)).toBe(good)
    expect(t.svc.resolveToken('pm-000000000000000000000000.mp4')).toBeNull()
    expect(t.svc.resolveToken(join(outside, 'secret.mp4'))).toBeNull()
    expect(t.svc.resolveToken('../secret.mp4')).toBeNull()

    const server = await startMediaServer((name) => t.svc.resolveToken(name))
    try {
      const ok = await fetch(server.urlFor(f.token))
      expect(ok.status).toBe(200)
      expect(await ok.text()).toBe('0123456789')
      for (const bad of ['../secret.mp4', join(outside, 'secret.mp4'), 'pm-x.mp4', encodeURIComponent('..%2Fsecret.mp4')]) {
        const r = await fetch(server.urlFor(bad))
        expect(r.status).toBe(404)
      }
    } finally {
      await server.close()
    }
  })
  it('扫描以后文件被换成指到外面的链接、或者被删了：取不到', async () => {
    const p = put('ABC123/上脚.mp4')
    writeFileSync(join(outside, 'secret.mp4'), 'secret')
    const t = setup()
    await t.svc.rescan()
    const f = filesForCode(t.svc.index()!, 'ABC123')[0]!
    unlinkSync(p)
    expect(t.svc.resolveToken(f.token)).toBeNull()
    symlinkSync(join(outside, 'secret.mp4'), p)
    expect(t.svc.resolveToken(f.token)).toBeNull()
  })
  it('同名文件被覆盖后旧令牌作废，重新扫描才可播', async () => {
    const p = put('ABC123/上脚.mp4')
    const t = setup()
    await t.svc.rescan()
    const before = filesForCode(t.svc.index()!, 'ABC123')[0]!
    writeFileSync(p, 'different-length-replacement')
    expect(t.svc.resolveToken(before.token)).toBeNull()
    await t.svc.rescan()
    const after = filesForCode(t.svc.index()!, 'ABC123')[0]!
    expect(after.token).not.toBe(before.token)
    expect(t.svc.resolveToken(after.token)).toBe(p)
  })
  it('原货号文件夹被换成指向同一总目录中另一款的链接，拒绝旧令牌', async () => {
    put('ABC123/上脚.mp4')
    const t = setup()
    await t.svc.rescan()
    const f = filesForCode(t.svc.index()!, 'ABC123')[0]!
    renameSync(join(root, 'ABC123'), join(root, 'XY900'))
    symlinkSync(join(root, 'XY900'), join(root, 'ABC123'), 'junction')
    expect(t.svc.resolveToken(f.token)).toBeNull()
  })
  it('换目录即时失效，快速换回原目录也只用最后一次扫描', async () => {
    put('ABC123/上脚.mp4')
    const t = setup()
    await t.svc.rescan()
    const f = filesForCode(t.svc.index()!, 'ABC123')[0]!
    t.setSettings({ folder: outside })
    t.svc.settingsChanged()
    expect(t.svc.resolveToken(f.token)).toBeNull()
    expect(t.svc.resolve(undefined)).toMatchObject({ ok: false, reason: 'noFolder' })
    t.setSettings({ folder: root })
    t.svc.settingsChanged()
    await vi.waitFor(() => expect(t.svc.index()?.root).toBe(root))
    expect(t.svc.resolve(undefined)).toMatchObject({ ok: true, code: 'ABC123' })
  })
  it('换了文件夹重新扫描后，旧文件夹的文件取不到', async () => {
    put('ABC123/上脚.mp4')
    const t = setup()
    await t.svc.rescan()
    const f = filesForCode(t.svc.index()!, 'ABC123')[0]!
    t.setSettings({ folder: outside })
    await t.svc.rescan()
    expect(t.svc.resolveToken(f.token)).toBeNull()
  })
})
