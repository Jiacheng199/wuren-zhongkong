import { randomUUID } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { request as httpRequest, type IncomingMessage } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { PROBE_LIMIT, pair, seal, unseal, type LiveDiagnosticsWire, type PageProbeReceipt, type PageProbeReport } from './wire'

const adminModule = '../../../admin/server.mjs'
const { createAdmin, sanitizeDiagnostics } = await import(adminModule)

let dir: string

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'live-diag-probe-'))
})

afterEach(() => {
  rmSync(dir, { recursive: true, force: true })
})

function makeUiCaller(uiPort: number, token: string) {
  return (bodyObj: unknown) =>
    new Promise<{ status: number; json: Record<string, unknown> }>((resolve, reject) => {
      const payload = JSON.stringify(bodyObj)
      const req = httpRequest(
        {
          hostname: '127.0.0.1',
          port: uiPort,
          path: '/api',
          method: 'POST',
          headers: {
            Host: '127.0.0.1:18640',
            Origin: 'http://127.0.0.1:18640',
            Authorization: 'Bearer ' + token,
            'Content-Type': 'application/json',
            'Content-Length': Buffer.byteLength(payload)
          }
        },
        res => {
          const chunks: Buffer[] = []
          res.on('data', c => chunks.push(c))
          res.on('end', () => {
            const text = Buffer.concat(chunks).toString('utf8')
            resolve({ status: res.statusCode ?? 0, json: text ? JSON.parse(text) : {} })
          })
        }
      )
      req.on('error', reject)
      req.end(payload)
    })
}

function makeSampleProbePayload(url = 'https://buyin.jinritemai.com/dashboard/live/control?room_id=998877&token=secret#section') {
  return {
    inventory: {
      format: 2,
      at: '2026-12-21T16:15:00.000Z',
      url,
      title: '百应中控台',
      viewport: { width: 1280, height: 800 },
      headings: ['直播商品', '实时评论'],
      buttons: [
        { text: '讲解', count: 5, disabledCount: 0, tag: 'button', path: 'body>button', rowSamples: [] },
        { text: '弹出讲解卡', count: 1, disabledCount: 0, tag: 'button', path: 'body>button', rowSamples: [] }
      ],
      repeats: [],
      inputs: [],
      iframes: 0,
      notes: []
    },
    rulesCheck: {
      page: 'liveConsole',
      loggedIn: true,
      live: true,
      cartCount: 18,
      cartFields: { title: 18, price: 18, stock: 18, productId: 18 },
      cartIndexesInOrder: true,
      cartIndexes: [1, 2, 3],
      explainingIndexes: [2],
      cartPartial: true,
      explainingCount: 1,
      grantCount: 2,
      hasOnlineCount: true,
      hasLiveElapsed: true,
      commentCount: 42,
      missing: ['coupon']
    }
  }
}

describe('sanitizeDiagnostics 服务端二次白名单清洗', () => {
  it('保留合法白名单字段，剥离一切未知与敏感字段，并清洗 voice.mic 与 recentDiag', () => {
    const raw = {
      collectedAt: 1797840000000,
      liveElapsedMin: 45,
      readOnly: true,
      pageRendering: 'stalled',
      // 注入未知敏感字段
      accountName: '13800138000',
      shopName: '绝密旗舰店',
      roomId: 'room_998877',
      cookies: 'sessionid=secret',
      background: {
        phase: 'checking',
        canEnterBrowse: true,
        hasBrowseCopy: true,
        probeStage: 'syncMismatch',
        reason: 'work:visible:bound',
        missingFields: ['account', 'shop', 'account', 'secretField', 'room'],
        accountId: 'acc_secret_123',
        url: 'https://buyin.jinritemai.com/dashboard?token=xyz'
      },
      cart: {
        known: 12,
        total: 36,
        complete: false,
        titles: ['某爆款商品名']
      },
      voice: {
        code: 'listening',
        mic: '麦克风正常 https://evil.example/a?token=123 ?leak=1 #frag',
        transcript: '讲解3号链接原话'
      },
      recentDiag: [
        'explain#1[id=complete,v=0l=0f=0,b=ready,in=1/ok]',
        'bad https://buyin.jinritemai.com/live?room_id=123',
        'bad HTTP://192.168.1.2/secret',
        'explain#2[id=complete,v=0l=0f=0,b=ready,in=1/ok]',
        'explain#3[id=complete,v=0l=0f=0,b=ready,in=1/ok]',
        'explain#4[id=complete,v=0l=0f=0,b=ready,in=1/ok]',
        'explain#5[id=complete,v=0l=0f=0,b=ready,in=1/ok]',
        'x'.repeat(150)
      ]
    }

    const cleaned: LiveDiagnosticsWire | null = sanitizeDiagnostics(raw)
    expect(cleaned).toEqual({
      collectedAt: 1797840000000,
      liveElapsedMin: 45,
      readOnly: true,
      pageRendering: 'stalled',
      background: {
        phase: 'checking',
        canEnterBrowse: true,
        hasBrowseCopy: true,
        probeStage: 'syncMismatch',
        reason: 'work:visible:bound',
        missingFields: ['account', 'shop', 'room']
      },
      cart: { known: 12, total: 36, complete: false },
      voice: { code: 'listening', mic: '麦克风正常' },
      recentDiag: [
        'explain#2[id=complete,v=0l=0f=0,b=ready,in=1/ok]',
        'explain#3[id=complete,v=0l=0f=0,b=ready,in=1/ok]',
        'explain#4[id=complete,v=0l=0f=0,b=ready,in=1/ok]',
        'explain#5[id=complete,v=0l=0f=0,b=ready,in=1/ok]',
        'x'.repeat(120)
      ]
    })

    const serialized = JSON.stringify(cleaned)
    expect(serialized).not.toContain('13800138000')
    expect(serialized).not.toContain('绝密旗舰店')
    expect(serialized).not.toContain('room_998877')
    expect(serialized).not.toContain('sessionid')
    expect(serialized).not.toContain('acc_secret_123')
    expect(serialized).not.toContain('某爆款商品名')
    expect(serialized).not.toContain('讲解3号链接原话')
    expect(serialized).not.toContain('http://')
    expect(serialized).not.toContain('https://')
    expect(serialized).not.toContain('token=')
  })

  it('非法顶层/枚举/超长字段按规则兜底或丢弃', () => {
    expect(sanitizeDiagnostics(null)).toBeNull()
    expect(sanitizeDiagnostics([])).toBeNull()
    expect(sanitizeDiagnostics({ collectedAt: Number.NaN })).toBeNull()
    expect(sanitizeDiagnostics({ collectedAt: -1 })).toBeNull()

    const cleaned = sanitizeDiagnostics({
      collectedAt: 1797840000000,
      liveElapsedMin: -5,
      readOnly: 'yes',
      pageRendering: 'hacked',
      background: {
        phase: 'unknown_phase',
        canEnterBrowse: true,
        hasBrowseCopy: true
      },
      cart: { known: -1, total: 1.5, complete: 'true' },
      voice: {
        code: 'sk-secret-token',
        mic: '麦'.repeat(60)
      },
      recentDiag: ['https://a.com', 123, '   ']
    })

    expect(cleaned).toEqual({
      collectedAt: 1797840000000,
      liveElapsedMin: null,
      readOnly: false,
      pageRendering: 'unknown',
      cart: { known: 0, total: null, complete: false },
      voice: { code: 'unknown', mic: '麦'.repeat(40) },
      recentDiag: []
    })

    // 合法 phase 但非法 probeStage / reason / missingFields 仅丢弃非法子字段
    const bgFiltered = sanitizeDiagnostics({
      collectedAt: 1797840000000,
      readOnly: false,
      pageRendering: 'ok',
      background: {
        phase: 'ready',
        canEnterBrowse: false,
        hasBrowseCopy: true,
        probeStage: 'notInWhitelist',
        reason: '含中文或空格 reason?x=1',
        missingFields: ['invalid']
      },
      cart: { known: 0 },
      voice: { code: 'off', mic: 'https://only-url.example/path?a=1' },
      recentDiag: []
    })
    expect(bgFiltered).toEqual({
      collectedAt: 1797840000000,
      liveElapsedMin: null,
      readOnly: false,
      pageRendering: 'ok',
      background: {
        phase: 'ready',
        canEnterBrowse: false,
        hasBrowseCopy: true
      },
      cart: { known: 0, total: null, complete: false },
      voice: { code: 'off' },
      recentDiag: []
    })
  })
})

describe('真实 createAdmin 实时诊断心跳与加密页面结构探针', () => {
  const ip = '192.168.20.2'
  const secret = Buffer.alloc(32, 9).toString('base64url')
  const { id, key } = pair(ip + '/' + secret)

  async function startAdmin() {
    writeFileSync(join(dir, 'devices.json'), JSON.stringify([{ name: '1号直播电脑', secret }]))
    const { lan, ui, token } = createAdmin(dir, ip, async () => 'failed', {
      catalog: () => null,
      summary: () => ({ total: 0, pendingCount: 0, syncedAt: null, syncing: false, error: '' }),
      refresh: async () => ({ total: 0, pendingCount: 0, syncedAt: null, syncing: false, error: '' }),
      record: async () => ({ status: 'failed' })
    })
    lan.prependListener('request', (req: IncomingMessage) => {
      Object.defineProperty(req.socket, 'remoteAddress', { value: '192.168.20.9', configurable: true })
    })
    await new Promise<void>(resolve => lan.listen(0, '127.0.0.1', resolve))
    await new Promise<void>(resolve => ui.listen(0, '127.0.0.1', resolve))
    const lanBase = 'http://127.0.0.1:' + lan.address().port
    const callUi = makeUiCaller(ui.address().port, token)
    return { lan, ui, lanBase, callUi }
  }

  async function sendHeartbeat(lanBase: string, diagnostics: unknown) {
    const ch = await (await fetch(lanBase + '/' + id)).text()
    const nonce = randomUUID()
    const res = await fetch(lanBase + '/' + id, {
      method: 'POST',
      headers: { 'X-Challenge': ch },
      body: seal(key, 'report/' + ch, {
        nonce,
        data: {
          revision: 'rev-1',
          version: '0.1.127',
          live: true,
          editing: false,
          mode: 'running',
          alerts: [],
          usage: [],
          diagnostics
        }
      })
    })
    expect(res.status).toBe(200)
    expect(unseal(key, 'change/' + nonce, await res.text())).toBeNull()
  }

  async function sendProbe(lanBase: string, report: Record<string, unknown>, opts?: { aadPrefix?: string; deviceId?: string }) {
    const devId = opts?.deviceId ?? id
    const chRes = await fetch(lanBase + '/' + devId)
    if (chRes.status !== 200) return { status: chRes.status, text: '' }
    const ch = await chRes.text()
    const res = await fetch(lanBase + '/' + devId, {
      method: 'POST',
      headers: { 'X-Challenge': ch, 'X-Page-Probe': '1' },
      body: seal(key, (opts?.aadPrefix ?? 'page-probe/') + ch, report)
    })
    return { status: res.status, text: await res.text() }
  }

  it('心跳携带 diagnostics 后 list 返回清洗后的诊断，非法 diagnostics 自动删除', async () => {
    const { lan, ui, lanBase, callUi } = await startAdmin()
    try {
      await sendHeartbeat(lanBase, {
        collectedAt: 1797840001000,
        liveElapsedMin: 18,
        readOnly: false,
        pageRendering: 'ok',
        secretShop: '绝密店铺名',
        background: {
          phase: 'ready',
          canEnterBrowse: true,
          hasBrowseCopy: true,
          probeStage: 'ok',
          reason: 'browse:ready',
          missingFields: ['room', 'bogus'],
          secretRoomId: '99999'
        },
        cart: { known: 10, total: 20, complete: false, secretItem: '敏感品' },
        voice: { code: 'listening', mic: '正常 https://leak.test?k=1' },
        recentDiag: ['explain#3[id=complete,v=0l=0f=0,b=ready,in=1/ok]', 'https://should-drop.test']
      })

      const list1 = await callUi({ action: 'list' })
      expect(list1.status).toBe(200)
      const devices1 = list1.json.devices as Array<{ data: { diagnostics?: LiveDiagnosticsWire }; probes: unknown[] }>
      expect(devices1).toHaveLength(1)
      expect(devices1[0]!.probes).toEqual([])
      expect(devices1[0]!.data.diagnostics).toEqual({
        collectedAt: 1797840001000,
        liveElapsedMin: 18,
        readOnly: false,
        pageRendering: 'ok',
        background: {
          phase: 'ready',
          canEnterBrowse: true,
          hasBrowseCopy: true,
          probeStage: 'ok',
          reason: 'browse:ready',
          missingFields: ['room']
        },
        cart: { known: 10, total: 20, complete: false },
        voice: { code: 'listening', mic: '正常' },
        recentDiag: ['explain#3[id=complete,v=0l=0f=0,b=ready,in=1/ok]']
      })
      const rawJson = JSON.stringify(list1.json)
      expect(rawJson).not.toContain('绝密店铺名')
      expect(rawJson).not.toContain('99999')
      expect(rawJson).not.toContain('敏感品')
      expect(rawJson).not.toContain('leak.test')
      expect(rawJson).not.toContain('should-drop.test')

      // 发送非法 diagnostics 时应从 d.data 删除
      await sendHeartbeat(lanBase, { collectedAt: 'not-a-number', secret: 'leak' })
      const list2 = await callUi({ action: 'list' })
      const devices2 = list2.json.devices as Array<{ data: Record<string, unknown> }>
      expect('diagnostics' in devices2[0]!.data).toBe(false)
    } finally {
      lan.close()
      ui.close()
    }
  })

  it('X-Page-Probe 加密落盘（0o600/0o700）、二次清洗 URL query/hash、返回回执与 list 摘要，并拒绝非法请求', async () => {
    const { lan, ui, lanBase, callUi } = await startAdmin()
    try {
      const nonce = randomUUID()
      const exportedAt = 1797840005000
      const probeReport: PageProbeReport = {
        nonce,
        appVersion: '0.1.127',
        exportedAt,
        filename: '页面清单-20261221-161500.json',
        payload: makeSampleProbePayload()
      }

      const okRes = await sendProbe(lanBase, probeReport)
      expect(okRes.status).toBe(200)
      const receipt = unseal(key, 'page-probe-receipt/' + nonce, okRes.text) as PageProbeReceipt
      const expectedFile = `探针-${id.slice(0, 8)}-20261221-161500.json`
      expect(receipt).toEqual({ status: 'saved', file: expectedFile })

      const probeDir = join(dir, '探针')
      const savedPath = join(probeDir, expectedFile)
      expect(existsSync(savedPath)).toBe(true)
      if (process.platform !== 'win32') {
        expect(statSync(probeDir).mode & 0o777).toBe(0o700)
        expect(statSync(savedPath).mode & 0o777).toBe(0o600)
      }

      const savedRaw = readFileSync(savedPath, 'utf8')
      const savedDoc = JSON.parse(savedRaw) as { inventory: { url: string }; rulesCheck: { cartCount: number } }
      expect(savedDoc.inventory.url).toBe('https://buyin.jinritemai.com/dashboard/live/control')
      expect(savedRaw).not.toContain('room_id=998877')
      expect(savedRaw).not.toContain('token=secret')
      expect(savedRaw).not.toContain('#section')
      expect(savedDoc.rulesCheck.cartCount).toBe(18)

      // list 返回 probes 摘要
      const listRes = await callUi({ action: 'list' })
      const dev = (listRes.json.devices as Array<{ probes: Record<string, unknown>[] }>)[0]!
      expect(dev.probes).toEqual([
        {
          file: expectedFile,
          exportedAt,
          appVersion: '0.1.127',
          page: 'liveConsole',
          live: true,
          cartCount: 18,
          buttonGroups: 2,
          missingCount: 1
        }
      ])

      // 路径穿越与非法文件名被拒绝，且不会在目录外落盘
      for (const badFilename of [
        '../../etc/passwd',
        '../探针-20261221-161501.json',
        'sub/20261221-161501.json',
        'sub\\20261221-161501.json',
        'arbitrary-name.json',
        ''
      ]) {
        const badRes = await sendProbe(lanBase, { ...probeReport, nonce: randomUUID(), filename: badFilename })
        expect(badRes.status).toBe(403)
      }

      // 非法 nonce 被拒绝
      expect((await sendProbe(lanBase, { ...probeReport, nonce: 'not-a-uuid' })).status).toBe(403)
      // 缺少 inventory 或 rulesCheck 被拒绝
      expect((await sendProbe(lanBase, { ...probeReport, nonce: randomUUID(), payload: { rulesCheck: {} } })).status).toBe(403)
      expect((await sendProbe(lanBase, { ...probeReport, nonce: randomUUID(), payload: { inventory: {} } })).status).toBe(403)
      // 方向 AAD 不匹配被拒绝 (400)
      expect((await sendProbe(lanBase, { ...probeReport, nonce: randomUUID() }, { aadPrefix: 'report/' })).status).toBe(400)
      // 未配对设备被拒绝 (403)
      expect((await sendProbe(lanBase, { ...probeReport, nonce: randomUUID() }, { deviceId: '0'.repeat(32) })).status).toBe(403)
      // 确认仅落盘了 1 个合法文件
      expect(readdirSync(probeDir)).toEqual([expectedFile])
      expect(PROBE_LIMIT).toBe(2 * 1024 * 1024)
    } finally {
      lan.close()
      ui.close()
    }
  })

  it('探针落盘自动保留最近 50 份，设备 probes 摘要保留最近 10 条', async () => {
    const { lan, ui, lanBase, callUi } = await startAdmin()
    try {
      const payload = makeSampleProbePayload('https://buyin.jinritemai.com/dashboard/live/control')
      for (let i = 1; i <= 53; i++) {
        const sec = String(i).padStart(2, '0')
        const res = await sendProbe(lanBase, {
          nonce: randomUUID(),
          appVersion: '0.1.127',
          exportedAt: 1797840000000 + i * 1000,
          filename: `页面清单-20261221-1600${sec}.json`,
          payload
        })
        expect(res.status).toBe(200)
      }

      const probeDir = join(dir, '探针')
      const files = readdirSync(probeDir).sort()
      expect(files).toHaveLength(50)
      expect(files[0]).toBe(`探针-${id.slice(0, 8)}-20261221-160004.json`)
      expect(files.at(-1)).toBe(`探针-${id.slice(0, 8)}-20261221-160053.json`)

      const listRes = await callUi({ action: 'list' })
      const dev = (listRes.json.devices as Array<{ probes: Array<{ file: string }> }>)[0]!
      expect(dev.probes).toHaveLength(10)
      expect(dev.probes[0]!.file).toBe(`探针-${id.slice(0, 8)}-20261221-160053.json`)
      expect(dev.probes[9]!.file).toBe(`探针-${id.slice(0, 8)}-20261221-160044.json`)
    } finally {
      lan.close()
      ui.close()
    }
  })

  it('移除设备后拒绝该设备探针上传，且前端静态页满足 CSP 与零 innerHTML 规范', async () => {
    const { lan, ui, lanBase, callUi } = await startAdmin()
    try {
      const ch = await (await fetch(lanBase + '/' + id)).text()
      expect(ch).toMatch(/^[0-9a-f]{32}$/)
      const rmRes = await callUi({ action: 'remove', id })
      expect(rmRes.status).toBe(200)

      const probeAfterRemove = await fetch(lanBase + '/' + id, {
        method: 'POST',
        headers: { 'X-Challenge': ch, 'X-Page-Probe': '1' },
        body: seal(key, 'page-probe/' + ch, {
          nonce: randomUUID(),
          appVersion: '0.1.127',
          exportedAt: Date.now(),
          filename: '页面清单-20261221-162000.json',
          payload: makeSampleProbePayload()
        })
      })
      expect(probeAfterRemove.status).toBe(403)
      expect(existsSync(join(dir, '探针'))).toBe(false)

      // 校验管理前端 HTML / JS 的安全头、区块位置与无 innerHTML
      const fetchUiStatic = (path: string) =>
        new Promise<{ status: number; headers: Record<string, string | string[] | undefined>; text: string }>((resolve, reject) => {
          const req = httpRequest(
            { hostname: '127.0.0.1', port: ui.address().port, path, method: 'GET', headers: { Host: '127.0.0.1:18640' } },
            res => {
              const chunks: Buffer[] = []
              res.on('data', c => chunks.push(c))
              res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, text: Buffer.concat(chunks).toString('utf8') }))
            }
          )
          req.on('error', reject)
          req.end()
        })

      const htmlRes = await fetchUiStatic('/')
      expect(htmlRes.status).toBe(200)
      expect(htmlRes.headers['x-content-type-options']).toBe('nosniff')
      expect(String(htmlRes.headers['content-security-policy'])).toContain("default-src 'self'")
      // 两个模型的叫法和开播配置“AI 模型”页一样，照着告警才找得到是哪一格
      expect(htmlRes.text).toContain('<label>评论回复<input id="model"')
      expect(htmlRes.text).toContain('<label>判断口令和播素材<input id="intent" placeholder="留空则和评论回复用同一个"')
      const idxStats = htmlRes.text.indexOf('id="stats"')
      const idxDiag = htmlRes.text.indexOf('id="diagnostics"')
      const idxProbes = htmlRes.text.indexOf('id="probes"')
      const idxUsage = htmlRes.text.indexOf('id="usage"')
      expect(idxStats).toBeGreaterThan(-1)
      expect(idxDiag).toBeGreaterThan(idxStats)
      expect(idxProbes).toBeGreaterThan(idxDiag)
      expect(idxUsage).toBeGreaterThan(idxProbes)

      const jsRes = await fetchUiStatic('/admin.js')
      expect(jsRes.status).toBe(200)
      expect(jsRes.text).not.toContain('innerHTML')
      expect(jsRes.text).not.toContain('outerHTML')
      expect(jsRes.text).not.toContain('insertAdjacentHTML')
    } finally {
      lan.close()
      ui.close()
    }
  })
})
