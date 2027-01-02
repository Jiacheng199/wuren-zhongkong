import { once } from 'node:events'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { request, type IncomingMessage, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { text } from 'node:stream/consumers'
import { expect, it } from 'vitest'
import type { SessionProductsView } from '@shared/productCatalog'
import type { ReplyBook } from '@shared/replyBook'
import { BAIYING_RULES } from '../../src/preload/page/defaultRules'
import { launchApp, until, type App } from './app'
import { enabled, kit, mockConfig, requireBuild } from './kit'

async function listen(server: Server) {
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  return (server.address() as AddressInfo).port
}

it.skipIf(!enabled)('后台同款共用资料，点号和当前讲解按商品 ID 取分店回答，切回本机恢复原知识库', async () => {
  requireBuild()
  const { createAdmin } = await import('../../admin/server.mjs' as string)
  // 模拟直播页 3、5、6 号的行标识，页面上没有显示商品 ID。
  const one = '1800000000000010003', two = '1800000000000010005', other = '1800000000000010006'
  const book: ReplyBook = {
    text: '到货时间以物流为准',
    answers: [{ keywords: ['包装'], answer: '统一纸盒包装' }],
    entries: [
      {
        one, knowledge: { material: '云纹棉布' },
        answers: [{ keywords: ['发货'], answer: '默认从南仓发货', one: '东仓发货', two: '西仓发货' }]
      },
      { one: other, knowledge: { material: '山茶绒' }, answers: [{ keywords: ['发货'], answer: '北仓发货' }] }
    ]
  }
  const products = {
    knowledgeCatalog: () => [{ id: one, shop: 'one', peer: two }, { id: two, shop: 'two', peer: one }],
    table: () => null, status: () => ({})
  }
  const dir = mkdtempSync(join(tmpdir(), 'wzk-e2e-book-'))
  const mac = '192.168.10.2'
  const { ui, lan, token } = createAdmin(dir, mac, async () => 'failed', { catalog: () => null }, products)
  let app!: App
  try {
    const port = await listen(ui)
    async function api(action: string, fields: object) {
      const body = JSON.stringify({ action, ...fields })
      const req = request({ host: '127.0.0.1', port, method: 'POST', path: '/api', headers: {
        Host: '127.0.0.1:18640', Origin: 'http://127.0.0.1:18640', Authorization: 'Bearer ' + token, 'Content-Length': Buffer.byteLength(body)
      } })
      req.end(body)
      const [res] = await once(req, 'response')
      expect(res.statusCode).toBe(200)
      return JSON.parse(await text(res))
    }
    const { code, id } = await api('pair', { name: '联调' })
    const saved = await api('saveReplyBook', { rev: '', book })
    expect(saved).toMatchObject({ updatedAt: expect.any(Number), book: { entries: [{ one, two }, { one: other }] } })

    lan.prependListener('request', (req: IncomingMessage) => {
      Object.defineProperty(req.socket, 'remoteAddress', { value: '192.168.10.3', configurable: true })
    })
    const lanPort = await listen(lan)
    const redirect = join(dir, 'fetch.cjs')
    writeFileSync(redirect, `const real = globalThis.fetch
globalThis.asked = []
globalThis.fetch = async (url, init) => {
  if (url === 'http://${mac}:18641/${id}') return real('http://127.0.0.1:${lanPort}/${id}', init)
  if (url !== 'https://example.test/chat/completions') throw new Error('联调里不往外连')
  globalThis.asked.push(JSON.parse(init.body).messages)
  return Response.json({ choices: [{ message: { content: '{"reply":false,"text":"","why":""}' } }] })
}`)
    app = await launchApp({
      config: mockConfig({
        products: [],
        comments: { knowledge: { text: '本机旧规则' }, answers: [{ id: 'local', keywords: ['发货'], answer: '本机旧仓发货' }] },
        commentReply: { enabled: true, source: 'model', level: 'confirm', minIntervalSec: 10, maxPerSession: 60 }
      }),
      env: {
        NODE_OPTIONS: `--require "${redirect.replaceAll('\\', '/')}"`,
        WZK_LLM_URL: 'https://example.test', WZK_LLM_MODEL: 'other', WZK_LLM_KEY: 'mock-book'
      }
    })
    const k = kit(app)
    const startedAt = await k.uptime()
    await app.run(`
      const wc = h.need('page')
      const send = wc.send.bind(wc)
      wc.send = (name, msg) => { if (name === 'page:setRules') msg.payload = { ...msg.payload, rules: arg }; send(name, msg) }
    `, BAIYING_RULES.rules)
    await k.switchPage('?variant=real&live=1&rowKeys=1&static=1&count=12', { waitRead: false })
    await app.js('page', '__mock.explain(5)')
    await app.js('console', `window.wzk.adminPair(${JSON.stringify(code)})`)
    await k.resume()
    type View = SessionProductsView & { replyBook?: { source: 'admin' | 'local'; updatedAt?: number } }
    const view = () => app.js<View>('console', 'window.wzk.getSessionProducts()')
    const synced = await until('读到两店商品和已发布的知识库', async () => {
      const v = await view()
      expect(v.rows.filter(r => [3, 5, 6].includes(r.cartIndex)).map(r => r.productId)).toEqual([one, two, other])
      expect((await k.state()).currentExplain?.pageRowId).toBe(two)
      expect(v.replyBook).toMatchObject({ source: 'admin', paired: true, online: true, updatedAt: saved.updatedAt })
      return v
    }, 20_000)
    expect(JSON.stringify(synced)).not.toMatch(/云纹棉布|东仓|西仓|山茶绒/)

    // 启动时读到的首批评论只记录，不问模型。
    await k.untilUptime(startedAt + 9)
    const ask = async (user: string, comment: string) => {
      const index = await app.run<number>('return globalThis.asked.length')
      await app.js('page', `__mock.addComment(${JSON.stringify(user)}, ${JSON.stringify(comment)})`)
      const messages = await until(`模型收到“${comment}”`, () => app.run<string>('return JSON.stringify(globalThis.asked[arg])', index))
      expect(messages).toContain(`<评论>${comment}</评论>`)
      expect(await app.run('return globalThis.asked.length')).toBe(index + 1)
      expect(messages).not.toMatch(/鹤望兰|18000000000000|山茶绒|北仓|南仓/)
      return messages
    }
    const pointed = await ask('鹤望兰甲', '3 号什么包装，哪里发货')
    expect(pointed).toContain('东仓发货')
    expect(pointed).not.toMatch(/西仓|本机旧/)
    const current = await ask('鹤望兰乙', '这款哪里发货，什么包装')
    expect(current).toContain('西仓发货')
    expect(current).not.toMatch(/东仓|本机旧/)
    for (const messages of [pointed, current]) {
      expect(messages).toContain(book.text)
      expect(messages).toContain('云纹棉布')
      expect(messages).toContain('统一纸盒包装')
    }

    await app.js('console', "window.wzk.getConfig().then(c => window.wzk.setConfig({ ...c, comments: { ...c.comments, knowledgeSource: 'local' } }))")
    expect((await view()).replyBook?.source).toBe('local')
    const local = await ask('鹤望兰丙', '5 号从哪发货')
    expect(local).toContain('本机旧规则')
    expect(local).toContain('本机旧仓发货')
    expect(local).not.toMatch(/云纹棉布|东仓|西仓|统一纸盒包装|到货时间以物流为准/)
    expect(await k.problems()).toEqual({ blocked: [], mainErrors: [], uiErrors: [] })
  } finally {
    await app?.close()
    for (const server of [lan, ui]) {
      server.close()
      server.closeAllConnections()
    }
    rmSync(dir, { recursive: true, force: true, maxRetries: 4 })
  }
})
