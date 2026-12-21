import { createServer } from 'node:http'
import { randomBytes, randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { homedir, networkInterfaces } from 'node:os'
import { join } from 'node:path'
import { execFile } from 'node:child_process'
import { pathToFileURL } from 'node:url'
import { pair, PORT, LIMIT, IMAGE_LIMIT, privateIP, seal, unseal } from '../src/main/admin/wire.ts'
import { feedbackSender } from './feedback.mjs'
import { createAcceptanceBridge } from './acceptance.mjs'

const local = 'http://127.0.0.1:18640'
const secret = () => randomBytes(32).toString('base64url')
const offline = d => !d.seen || Date.now() - d.seen > 18000

function serve(handler) {
  return createServer({ requestTimeout: 10000, headersTimeout: 5000 }, async (req, res) => {
    res.setHeader('Cache-Control', 'no-store')
    res.setHeader('X-Content-Type-Options', 'nosniff')
    res.setHeader('Content-Security-Policy', "default-src 'self'; frame-ancestors 'none'; object-src 'none'; base-uri 'none'; form-action 'none'")
    try {
      const result = await handler(req, res)
      if (result == null) return res.writeHead(403).end()
      if (!res.hasHeader('Content-Type')) res.setHeader('Content-Type', 'application/json; charset=utf-8')
      res.end(typeof result === 'string' ? result : JSON.stringify(result))
    } catch { res.writeHead(400).end() }
  })
}
async function body(req, limit = LIMIT) {
  if (!req.headers['content-length'] || Number(req.headers['content-length']) > limit) throw Error()
  const parts = []
  for await (const part of req) parts.push(part)
  return Buffer.concat(parts).toString()
}

// 只给已配对设备回传它请求的反馈进度，不能把表内的日志、人员或消息链接带出去。
export async function feedbackFor(dir, ids) {
  const requested = new Set(ids.slice(0, 32).filter(id => typeof id === 'string' && /^\d{8}-\d{6}-[0-9a-f]{4}$/.test(id)))
  if (!requested.size) return []
  try {
    const { feedback } = JSON.parse(await readFile(join(dir, '反馈进度.json'), 'utf8'))
    const result = []
    for (const { feedbackId, status, progress, releaseVersion, updatedAt } of feedback) {
      if (!requested.delete(feedbackId) || typeof status !== 'string' || !status.trim() ||
          typeof updatedAt !== 'string' || !Number.isFinite(Date.parse(updatedAt))) continue
      result.push({ feedbackId, status: status.slice(0, 32), progress: typeof progress === 'string' ? progress.slice(0, 1000) : '',
        releaseVersion: typeof releaseVersion === 'string' ? releaseVersion.slice(0, 64) : null, updatedAt })
    }
    return result
  } catch { return [] }
}

export function createAdmin(dir, ip, sendImage = feedbackSender(dir), acceptance = createAcceptanceBridge(dir)) {
  mkdirSync(dir, { mode: 0o700, recursive: true })
  const db = join(dir, 'devices.json')
  const devices = new Map()
  const token = secret()
  function add(name, secret) {
    const { id, key } = pair(ip + '/' + secret)
    devices.set(id, { name, secret, key, id, challenges: new Map() })
    return id
  }
  if (existsSync(db)) for (const row of JSON.parse(readFileSync(db, 'utf8'))) add(row.name, row.secret)
  function save() {
    const rows = [...devices.values()].map(({ name, secret }) => ({ name, secret }))
    writeFileSync(db + '.tmp', JSON.stringify(rows), { mode: 0o600 })
    renameSync(db + '.tmp', db)
  }
  function expire(d) {
    if (d.pending && d.until < Date.now()) {
      d.pending = undefined
      d.result = '未收到回执，请重新读取设备配置'
    }
  }
  const lan = serve(async req => {
    const d = devices.get(req.url.slice(1))
    if (!d || req.headers.origin || !privateIP(req.socket.remoteAddress)) return
    if (req.method === 'GET') {
      if (d.challenges.size > 20) d.challenges.clear()
      const challenge = randomBytes(16).toString('hex')
      d.challenges.set(challenge, Date.now() + 10000)
      return challenge
    }
    const c = req.headers['x-challenge']
    if (req.method !== 'POST' || !(d.challenges.get(c) > Date.now())) return
    d.challenges.delete(c)
    if (req.headers['x-feedback-image'] === '1') {
      const image = unseal(d.key, 'feedback-image/' + c, await body(req, IMAGE_LIMIT))
      if (!devices.has(d.id) || typeof image?.nonce !== 'string' || !/^[a-f0-9-]{36}$/.test(image.nonce)) return
      const receipt = await sendImage(d.id, image, () => devices.has(d.id))
      return seal(d.key, 'feedback-receipt/' + image.nonce, receipt)
    }
    if (req.headers['x-acceptance-result'] === '1') {
      const report = unseal(d.key, 'acceptance-result/' + c, await body(req))
      if (!devices.has(d.id) || typeof report?.nonce !== 'string' || !/^[a-f0-9-]{36}$/i.test(report.nonce)) return
      const receipt = await acceptance.record(d.id, report, () => devices.has(d.id))
      if (!devices.has(d.id)) return
      return seal(d.key, 'acceptance-receipt/' + report.nonce, receipt)
    }
    const report = unseal(d.key, 'report/' + c, await body(req))
    if (!devices.has(d.id) || typeof report.nonce !== 'string' || typeof report.data?.revision !== 'string') return
    d.data = report.data
    d.seen = Date.now()
    if (d.pending && d.data.ack?.id === d.pending.id) {
      d.result = d.data.ack.result
      d.pending = undefined
    }
    expire(d)
    const catalog = acceptance?.catalog?.() ?? null
    const nextAcceptance = catalog && catalog.rev !== report.acceptanceRev ? catalog : undefined
    const hasFeedbackIds = Array.isArray(report.feedbackIds) && report.feedbackIds.length > 0
    if (hasFeedbackIds || nextAcceptance) {
      const feedback = hasFeedbackIds ? await feedbackFor(dir, report.feedbackIds) : []
      if (!devices.has(d.id)) return
      const payload = { change: d.pending ?? null, feedback }
      if (nextAcceptance) payload.acceptance = nextAcceptance
      return seal(d.key, 'change/' + report.nonce, payload)
    }
    return seal(d.key, 'change/' + report.nonce, d.pending ?? null)
  })
  const ui = serve(async (req, res) => {
    if (req.headers.host !== new URL(local).host) return
    if (req.method === 'GET' && ['/', '/admin.js', '/style.css'].includes(req.url)) {
      const file = req.url === '/' ? '/index.html' : req.url
      const mime = { '/index.html': 'text/html', '/admin.js': 'text/javascript', '/style.css': 'text/css' }
      res.setHeader('Content-Type', mime[file] + '; charset=utf-8')
      return readFileSync(new URL('.' + file, import.meta.url), 'utf8')
    }
    if (req.method !== 'POST' || req.url !== '/api' || req.headers.origin !== local || req.headers.authorization !== 'Bearer ' + token) return
    const x = JSON.parse(await body(req))
    if (x.action === 'list') {
      return {
        ip,
        acceptance: acceptance?.summary?.() ?? { total: 0, pendingCount: 0, syncedAt: null, syncing: false, error: '' },
        devices: [...devices.values()].map(d => {
          expire(d)
          return { id: d.id, name: d.name, data: d.data, seen: d.seen, online: !offline(d), pending: !!d.pending, result: d.result }
        })
      }
    }
    if (x.action === 'refreshAcceptance') {
      return { acceptance: await acceptance.refresh() }
    }
    if (x.action === 'pair' && typeof x.name === 'string' && x.name.trim() && x.name.length <= 40) {
      const key = secret()
      const id = add(x.name.trim(), key)
      save()
      return { id, code: ip + '/' + key }
    }
    const d = devices.get(x.id)
    if (!d) return
    if (x.action === 'remove') {
      devices.delete(x.id)
      save()
      return { ok: true }
    }
    if (x.action !== 'change' || !['model', 'clearKey', 'comments'].includes(x.change?.kind)) return
    if (offline(d) || d.pending || d.data.live || d.data.editing || d.data.revision !== x.change.revision) {
      return { error: '设备离线、忙碌或配置已变化，请重新读取。' }
    }
    d.pending = { ...x.change, id: randomUUID() }
    d.until = Date.now() + 30000
    d.result = ''
    const timer = setTimeout(() => expire(d), 30100)
    timer.unref()
    return { ok: true }
  })
  return { ui, lan, token, acceptance }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const dir = join(homedir(), 'Library/Application Support/无人中控台管理')
  const ip = Object.values(networkInterfaces()).flat().find(n => !n.internal && privateIP(n.address))?.address
  if (!ip) throw Error('请先接入与直播电脑相同的局域网')
  const { ui, lan, token, acceptance } = createAdmin(dir, ip)
  const access = join(dir, 'session')
  function open() {
    execFile('/usr/bin/open', [local + '/#' + readFileSync(access, 'utf8')])
  }
  ui.on('error', err => {
    if (err.code !== 'EADDRINUSE' || !existsSync(access)) throw err
    open()
  })
  ui.listen(18640, '127.0.0.1', () => {
    lan.listen(PORT, ip, () => {
      writeFileSync(access, token, { mode: 0o600 })
      void acceptance.refresh().catch(() => {})
      const acceptanceTimer = setInterval(() => { void acceptance.refresh().catch(() => {}) }, 5 * 60 * 1000)
      acceptanceTimer.unref()
      console.log('管理后台已启动。关闭此窗口或按 Control + C 可停止后台。')
      open()
    })
  })
}
