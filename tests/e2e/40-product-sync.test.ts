/**
 * 链路 40：飞书产品信息表同步（RD-0092）。
 * 起一个只听 127.0.0.1 的假 Mac 管理后台（真的后台代码 + 编的飞书数据），在“这台电脑”页配对 → “商品”页看得到同步情况、
 * 本场商品挂得上资料 → 直播中飞书改了，点“马上同步”就换成新的 → Mac 断开、软件重启后还在用上次那份 → Mac 回来接着同步。
 */
import type { IncomingMessage, Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { SessionProductsView } from '@shared/productCatalog'
import { BAIYING_RULES } from '../../src/preload/page/defaultRules'
import { launchApp, until, type App } from './app'
import { enabled, kit, mockConfig, requireBuild } from './kit'

const MAC = '192.168.10.2'
const SECRET = Buffer.alloc(32, 7).toString('base64url')
/** 假页面 1、2 号的行标识 */
const A = '1800000000000010001', B = '1800000000000010002'
type Row = Record<string, unknown>
const row = (f: Row): Row => ({ 店铺上架状态: ['已上架'], 推进阶段: '07 在售推广', 工厂货号: '机密厂', '售卖价格（元）': 654, 决策说明: '内部说明', ...f })

describe.skipIf(!enabled)('联调：飞书产品信息表同步', { timeout: 120_000 }, () => {
  let app: App
  let k: ReturnType<typeof kit>
  let dir: string
  let lan: Server
  let port = 0
  let env: Record<string, string>
  let clock = 0
  let rows = [
    row({ 抖店商品ID: A, 公司货号: 'T1-1', 颜色: '黑色', 鞋面材料: '牛反绒' }),
    row({ 抖店商品ID: A, 公司货号: 'T1-2', 颜色: '棕色', 鞋面材料: '牛反绒' })
  ]
  const lark = async (args: string[]) => {
    if (args[1] === '+field-list') return { ok: true, data: { fields: Object.keys(rows[0]!).map((name) => ({ name })) } }
    const names = args.flatMap((a, i) => (a === '--field-id' ? [args[i + 1]!] : []))
    return { ok: true, data: { rev: 1, fields: names, record_id_list: rows.map((_, i) => 'rec' + i), data: rows.map((r) => names.map((n) => r[n] ?? null)), has_more: false } }
  }

  const ui = <T>(code: string): Promise<T> => app.js<T>('config', code)
  const text = (): Promise<string> => ui<string>('document.body.innerText').catch(() => '')
  const tab = (name: string): Promise<unknown> => until(`打开 ${name} 页`, () => ui(`(() => { const b = document.querySelector('[data-tab="${name}"]'); if (!b) return false; b.click(); return true })()`))
  const click = (label: string): Promise<unknown> =>
    until(`点“${label}”`, () => ui(`(() => { const b = [...document.querySelectorAll('button')].find((x) => !x.disabled && x.textContent.trim() === ${JSON.stringify(label)}); if (!b) return false; b.click(); return true })()`), 15_000)
  const see = (part: string): Promise<unknown> => until(`看到“${part}”`, async () => (await text()).includes(part), 20_000)
  const factsOf = async (cartIndex: number): Promise<Record<string, string>> => {
    const { rows: list } = await app.js<SessionProductsView>('console', 'window.wzk.getSessionProducts()')
    return Object.fromEntries((list.find((r) => r.cartIndex === cartIndex)?.facts ?? []).map((f) => [f.label, f.value]))
  }

  /** 打开软件，左边换成有行标识的假页面，再打开开播配置的“商品”页 */
  async function open(dataRoot?: string): Promise<void> {
    app = await launchApp({ env, ...(dataRoot ? { dataRoot } : { config: mockConfig({ products: [] }) }) })
    k = kit(app)
    await app.run(
      `const wc = h.need('page')
       const send = wc.send.bind(wc)
       wc.send = (name, msg) => { if (name === 'page:setRules') msg.payload = { ...msg.payload, rules: arg }; send(name, msg) }`,
      BAIYING_RULES.rules
    )
    await k.switchPage('?variant=real&live=1&rowKeys=1&static=1&count=5', { waitRead: false })
    await until('读到行标识', async () => (await k.state()).cart?.some((r) => r.pageRowId === A))
    await k.resume()
    expect(await k.clickFooter('开播配置')).toBe(true)
    await tab('products')
  }

  beforeAll(async () => {
    requireBuild()
    dir = mkdtempSync(join(tmpdir(), 'wzk-e2e-mac-'))
    writeFileSync(join(dir, 'devices.json'), JSON.stringify([{ name: '联调', secret: SECRET }]))
    process.env['WZK_PRODUCT_TABLE'] = 'TestBase0001/tblTest0001'
    const { createAdmin } = await import('../../admin/server.mjs' as string)
    const { createProductBridge } = await import('../../admin/products.mjs' as string)
    const products = createProductBridge(dir, { run: lark, now: () => Date.now() + clock })
    await products.refresh()
    lan = createAdmin(dir, MAC, async () => 'failed', { catalog: () => null, summary: () => ({}) }, products).lan
    // 后台只认局域网地址，配对码里也只能写局域网地址：两头都转到本机，不往真的局域网上发
    lan.prependListener('request', (req: IncomingMessage) => { Object.defineProperty(req.socket, 'remoteAddress', { value: '192.168.10.3', configurable: true }) })
    await new Promise<void>((r) => lan.listen(0, '127.0.0.1', r))
    port = (lan.address() as AddressInfo).port
    const redirect = join(dir, 'fetch.cjs')
    writeFileSync(redirect, `const real = globalThis.fetch
globalThis.fetch = (url, init) => String(url).startsWith('http://${MAC}:18641/') ? real('http://127.0.0.1:${port}' + new URL(url).pathname, init) : Promise.reject(new Error('联调里不往外连'))`)
    env = { NODE_OPTIONS: `--require "${redirect.replaceAll('\\', '/')}"` }
    await open()
  })
  afterAll(async () => {
    await app?.close()
    lan?.closeAllConnections()
    lan?.close()
    rmSync(dir, { recursive: true, force: true })
  })

  it('没配对时说清楚；在“这台电脑”页配对后，直播中自动收到，本场商品挂上资料，内部列不落盘', async () => {
    await see('还没和 Mac 管理后台配对')
    expect(await factsOf(1)).toEqual({})
    await tab('computer')
    await until('填配对码', () => ui(`(() => { const i = document.querySelector('[aria-label="Mac 配对码"]'); if (!i) return false; Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(i, '${MAC}/${SECRET}'); i.dispatchEvent(new Event('input', { bubbles: true })); return true })()`))
    await click('配对')
    await see('已连接')
    await tab('products')
    await see('正在用飞书的产品信息表：1 个商品')
    expect((await k.state()).liveStartedAt).toBeDefined()
    expect(await factsOf(1)).toEqual({ 颜色: '黑色、棕色', 鞋面材料: '牛反绒' })
    expect(await factsOf(2)).toEqual({})
    const saved = readFileSync(join(app.userData, 'product-catalog-feishu.json'), 'utf8')
    for (const bad of ['机密厂', /\b654\b/, '内部说明', '工厂货号', '售卖价格', '推进阶段']) expect(saved).not.toMatch(bad)
  })

  it('直播中飞书改了，点“马上同步”就换成新的，运行状态不受影响', async () => {
    rows = [...rows, row({ 抖店商品ID: B, 公司货号: 'T2', 颜色: '白色' })]
    clock += 60_000
    await click('马上同步')
    await see('正在用飞书的产品信息表：2 个商品')
    expect(await factsOf(2)).toEqual({ 颜色: '白色' })
    expect((await k.state()).mode).toBe('running')
  })

  it('Mac 断开、软件重启后照样能查；Mac 回来接着更新', async () => {
    lan.closeAllConnections()
    await new Promise((r) => lan.close(r))
    await see('现在连不上 Mac，先用上次收到的这份')
    const { dataRoot } = app
    expect(await k.problems()).toEqual({ blocked: [], mainErrors: [], uiErrors: [] })
    await app.close({ keepData: true })
    await open(dataRoot)
    await see('正在用飞书的产品信息表：2 个商品')
    await see('现在连不上 Mac')
    expect(await factsOf(1)).toMatchObject({ 颜色: '黑色、棕色' })

    rows = [row({ 抖店商品ID: A, 公司货号: 'T1-1', 颜色: '黑色', 鞋面材料: '头层牛皮' }), rows[2]!]
    await new Promise<void>((r) => lan.listen(port, '127.0.0.1', r))
    await until('重新连上', async () => !(await text()).includes('现在连不上 Mac'), 20_000)
    clock += 60_000
    await click('马上同步')
    await until('换成新的', async () => (await factsOf(1))['鞋面材料'] === '头层牛皮', 20_000)
    expect(await k.problems()).toEqual({ blocked: [], mainErrors: [], uiErrors: [] })
  })
})
