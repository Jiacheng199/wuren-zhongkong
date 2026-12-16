/** 货号素材的服务层：导入、扫描、测试入口、兜底查询超时；本机素材服务只放行扫描到的、还在总文件夹里的文件 */
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { startMediaServer } from '../server'
import { fakeTimers } from '../testkit'
import { createProductMediaService, type ProductContext } from './service'
import { defaultProductMediaSettings, type ProductInfoEntry, type ProductMediaSettings } from './types'
import { filesForCode } from './mediaIndex'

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

function setup(opts: { ctx?: ProductContext; pm?: Partial<ProductMediaSettings>; fallback?: (id: string) => Promise<ProductInfoEntry | null>; live?: boolean } = {}) {
  const timers = fakeTimers()
  let settings: ProductMediaSettings = { ...defaultProductMediaSettings(), enabled: true, folder: root, ...opts.pm }
  let ctx: ProductContext = opts.ctx ?? { explain: { cartIndex: 3 }, products: [{ id: '1001', cartIndex: 3 }] }
  let changes = 0
  const svc = createProductMediaService({
    dir: join(userData, 'product-media'),
    getSettings: () => settings,
    getContext: () => ctx,
    urlForToken: (t) => `http://x/${t}`,
    timers,
    isLive: () => opts.live ?? true,
    onChange: () => changes++,
    ...(opts.fallback ? { fallback: { enabled: true, name: '假的', lookupSkus: opts.fallback } } : {})
  })
  return { svc, timers, setSettings: (p: Partial<ProductMediaSettings>) => (settings = { ...settings, ...p }), setCtx: (c: ProductContext) => (ctx = c), changes: () => changes }
}

const csv = (body: string): string => {
  const p = join(outside, 'info.csv')
  writeFileSync(p, body)
  return p
}

describe('服务层', () => {
  it('导入表、扫描文件夹以后能查到素材；概况里有行数、货号数、文件数、有素材的商品数', async () => {
    put('ABC123/上脚效果.mp4')
    put('XY900-细节.mp4')
    const t = setup()
    await t.svc.importTable(csv('商品ID,货号\n1001,ABC123\n1002,NOPE\n'))
    await t.svc.rescan()
    const v = t.svc.view()
    expect(v.table).toMatchObject({ productCount: 2, rowCount: 2 })
    expect(v.scan).toMatchObject({ codes: 2, files: 2, productsWithMedia: 1, scanning: false })
    const r = t.svc.resolve(undefined)
    expect(r instanceof Promise).toBe(false)
    expect(r).toMatchObject({ ok: true, code: 'ABC123', productId: '1001' })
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
    await new Promise((r) => setTimeout(r, 30))
    expect(t.svc.index()?.root).toBe(other)
    rmSync(other, { recursive: true, force: true })
  })
  it('文件夹读不了：概况里写明原因', async () => {
    const t = setup({ pm: { folder: join(root, '没有') } })
    await t.svc.rescan()
    expect(t.svc.view().scan?.error).toContain('读不了')
  })
  it('测试入口：用当前讲解的商品，列出 SKU / SPU 各自的素材和类型，说出这句话会播哪个', async () => {
    put('ABC123/上脚1.mp4')
    put('ABC123/上脚2.mp4')
    put('ABC123-BLK/细节.mp4')
    const t = setup()
    await t.svc.importTable(csv('商品ID,货号,SKU\n1001,ABC123,ABC123-BLK\n'))
    await t.svc.rescan()
    const r = t.svc.test({ text: '给大家看一下上脚效果' })
    expect(r).toMatchObject({ ok: true, productId: '1001', productIdFrom: '开播配置的商品表', cartIndex: 3, spu: 'ABC123', skus: ['ABC123-BLK'], chosen: 'ABC123/上脚1.mp4' })
    expect(r.groups).toEqual([
      { code: 'ABC123-BLK', kind: 'sku', files: [{ name: 'ABC123-BLK/细节.mp4', types: ['细节'] }] },
      // SPU 货号也认“ABC123-BLK/”这种以它开头、后面跟分隔符的文件夹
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
    expect(t.svc.test({ productId: '9999' }).message).toContain('没有商品 ID 9999')
    expect(t.svc.test({ text: '你好' }).intent).toContain('不会触发')
    expect(t.svc.test({ text: '看一下整体' }).message).toContain('没有整体的素材')
  })
  it('兜底查询：表里没有、直播中才查，最多等 1.5 秒；超时按查不到', async () => {
    put('ZZ/上脚.mp4')
    const t = setup({ fallback: async () => ({ productId: '1001', spu: 'ZZ', skus: [] }) })
    await t.svc.importTable(csv('商品ID,货号\n2002,ABC\n'))
    await t.svc.rescan()
    const r = t.svc.resolve(undefined)
    expect(r instanceof Promise).toBe(true)
    expect(await r).toMatchObject({ ok: true, code: 'ZZ' })

    const slow = setup({ fallback: () => new Promise(() => undefined) })
    await slow.svc.importTable(csv('商品ID,货号\n2002,ABC\n'))
    const p = slow.svc.resolve(undefined) as Promise<unknown>
    slow.timers.advance(1500)
    expect(await p).toMatchObject({ ok: false, reason: 'notInTable' })

    const offline = setup({ fallback: async () => null, live: false })
    await offline.svc.importTable(csv('商品ID,货号\n2002,ABC\n'))
    expect(offline.svc.resolve(undefined) instanceof Promise).toBe(false)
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
