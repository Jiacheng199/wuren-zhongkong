/**
 * 链路 39：评论回复按商品带上产品信息表里的公开资料（RD-0092）。
 *
 * 用户数据目录里放一份编的产品信息表，手动商品表是空的，商品从假页面上读。换掉模型接口的 fetch，看真正发出去的内容：
 * 点了号就只带那一款，没点号就带正在讲解的那一款；昵称、价格、库存、货号、商品 ID 和别的商品的资料都不在里面。
 */
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import type { SessionProductsView } from '@shared/productCatalog'
import { launchApp, until } from './app'
import { enabled, kit, mockConfig, requireBuild } from './kit'

/** 10003、10005 是假页面上 3 号、5 号的商品 ID；最后一款页面上没有。3 号有两个颜色，一行一个 */
const ROWS = [
  ['货号', '商品ID', '颜色', '鞋面材料', '内里材料', '内里是否加绒', '跟高', '售卖价格（元）', '成本价', '库存', '工厂货号', '决策说明'],
  ['HAO-三', '10003', '黑色', '三号面料甲', '三号内里乙', '否', '4', '731.5', '219.9', '8642', 'GC-三', '内部说明三'],
  ['HAO-三', '10003', '棕色', '三号面料甲', '三号内里乙', '否', '4', '731.5', '219.9', '8642', 'GC-三', '内部说明三'],
  ['HAO-五', '10005', '白色', '五号面料丙', '五号内里丁', '是', '6', '732.5', '218.9', '8643', 'GC-五', '内部说明五'],
  ['HAO-九九', '90099', '红色', '页外面料戊', '页外内里己', '是', '7', '733.5', '217.9', '8644', 'GC-九九', '内部说明九九']
]
/** 界面也不该拿到的：内部列的值、页面上没有的那一款 */
const INTERNAL = /GC-|内部说明|73[123]\.5|21[789]\.9|864[234]|90099/
/** 不能给模型的：再加上货号、商品 ID、假页面上 3 号和 5 号的价格、昵称 */
const PRIVATE = /HAO-|GC-|内部说明|73[123]\.5|21[789]\.9|864[234]|1000[35]|90099|¥|129|价格 |鹤望兰/

describe.skipIf(!enabled)('联调：商品资料进评论回复', { timeout: 120_000 }, () => {
  it('点了号带那一款，没点号带正在讲解的那一款，内部列、昵称、别的商品都不发出去', async () => {
    requireBuild()
    const dataRoot = mkdtempSync(join(tmpdir(), 'wzk-e2e-'))
    mkdirSync(join(dataRoot, 'user-data'))
    writeFileSync(join(dataRoot, 'user-data', 'product-catalog.json'), JSON.stringify({ version: 1, source: '联调用.xlsx', updatedAt: Date.now(), rows: ROWS }))
    const app = await launchApp({
      dataRoot,
      config: mockConfig({ products: [], commentReply: { enabled: true, source: 'model', level: 'confirm', minIntervalSec: 10, maxPerSession: 60 } }),
      env: { WZK_LLM_URL: 'https://example.test', WZK_LLM_MODEL: 'other', WZK_LLM_KEY: 'mock-context' }
    })
    try {
      const k = kit(app)
      await app.run(`
        h.asked = []
        globalThis.fetch = async (_url, init) => {
          h.asked.push(JSON.parse(init.body).messages)
          return new Response(JSON.stringify({ choices: [{ message: { content: '{"reply":false,"text":"","why":""}' } }] }))
        }
      `)
      const startedAt = await k.uptime()
      await k.switchPage('static=1')
      await k.resume()

      const view = await until('12 个商品都读到了', async () => {
        const v = await app.js<SessionProductsView>('console', 'window.wzk.getSessionProducts()')
        return v.rows.length === 12 && v
      })
      expect(view).toMatchObject({ linked: 2, catalog: { count: 3 } })
      expect(view.rows.filter((r) => r.info === 'linked').map((r) => r.cartIndex)).toEqual([3, 5])
      expect(view.rows.filter((r) => r.info !== 'linked').every((r) => r.info === 'notFound' && !r.facts)).toBe(true)
      expect(view.rows[2]!.facts).toEqual([
        { label: '颜色', value: '黑色、棕色' },
        { label: '鞋面材料', value: '三号面料甲' },
        { label: '内里材料', value: '三号内里乙' },
        { label: '内里加绒', value: '不加绒' },
        { label: '跟高', value: '4 厘米' }
      ])
      expect(JSON.stringify(view)).not.toMatch(INTERNAL)
      // 货号和商品 ID 只给界面看（RD-0101）
      expect(view.rows[2]).toMatchObject({ productId: '10003', styleNos: ['HAO-三'] })

      // 软件刚打开时到的评论算页面上原来就有的，不问模型（同链路 13）
      await until('过了评论助手的启动宽限期', async () => (await k.uptime()) - startedAt > 9, 30_000)
      /** 来一条评论，拿到这一次发给模型的资料和评论 */
      const ask = async (user: string, text: string): Promise<string> => {
        const before = await app.run<number>('return h.asked.length')
        await app.js('page', `window.__mock.addComment(${JSON.stringify(user)}, ${JSON.stringify(text)})`)
        const messages = await until(`“${text}”问了模型`, () => app.run<{ role: string; content: string }[] | undefined>('return h.asked[arg]', before))
        expect(await app.run('return h.asked.length')).toBe(before + 1)
        expect(JSON.stringify(messages)).not.toMatch(PRIVATE)
        const content = messages.find((m) => m.role === 'user')!.content
        expect(content).toContain(`<评论>${text}</评论>`)
        return content
      }

      await k.operatorClicksExplain(5)
      await until('页面上 5 号讲解中', async () => (await k.page()).explaining === 5)
      await until('5 号在讲解', async () => (await k.state()).currentExplain?.cartIndex === 5, 20_000)

      const asked3 = await ask('鹤望兰七四一', '3 号什么材质')
      expect(asked3).toMatch(/3 号链接：[^\n]*\n {2}产品信息：\n {2}- 颜色：黑色、棕色\n {2}- 鞋面材料：三号面料甲/)
      expect(asked3).toContain('- 跟高：4 厘米')
      expect(asked3).not.toMatch(/五号|页外/)

      const asked5 = await ask('鹤望兰八五二', '这个什么材质')
      expect(asked5).toContain('【正在讲解】5 号')
      expect(asked5).toMatch(/5 号链接：[^\n]*\n {2}产品信息：\n {2}- 颜色：白色\n {2}- 鞋面材料：五号面料丙/)
      expect(asked5).not.toMatch(/三号|页外/)

      expect(await k.problems()).toEqual({ blocked: [], mainErrors: [], uiErrors: [] })
    } finally {
      await app.close()
    }
  })
})
