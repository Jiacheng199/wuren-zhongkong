import { createServer } from 'node:http'
import { randomBytes, randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { homedir, networkInterfaces } from 'node:os'
import { join, resolve, sep } from 'node:path'
import { execFile } from 'node:child_process'
import { pathToFileURL } from 'node:url'
import { pair, PORT, LIMIT, IMAGE_LIMIT, PROBE_LIMIT, privateIP, seal, unseal } from '../src/main/admin/wire.ts'
import { feedbackSender } from './feedback.mjs'
import { createAcceptanceBridge } from './acceptance.mjs'
import { createProductBridge } from './products.mjs'
import { createReplyBookStore } from './replyBook.mjs'
import { createMediaLibrary } from './mediaLibrary.mjs'
import { cleanMediaSyncStatus } from '../src/shared/mediaLibrary.ts'

const local = 'http://127.0.0.1:18640'
const secret = () => randomBytes(32).toString('base64url')
const offline = d => !d.seen || Date.now() - d.seen > 18000

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const PAGE_RENDERING_SET = new Set(['ok', 'stalled', 'unknown'])
// confirmable 新版不再上报，留着认旧版本
const BG_PHASE_SET = new Set(['ready', 'visible', 'confirmable', 'checking', 'paused', 'loading', 'focused', 'idle'])
const PROBE_STAGE_SET = new Set([
  'waitingReady', 'rulesPending', 'loginPage', 'pageOther', 'notLiveYet',
  'browsingFlagMissing', 'urlMismatch', 'mainFrameLoading', 'homeLoading', 'syncMismatch', 'ok'
])
const MISSING_FIELD_SET = new Set(['account', 'shop', 'room'])
const VOICE_CODE_SET = new Set([
  'notLive', 'paused', 'silent', 'connecting', 'listening', 'reconnecting',
  'fatal', 'replay', 'stopped', 'off', 'disabled', 'idle', 'error', 'noKey', 'unknown'
])
const REASON_RE = /^[a-zA-Z0-9:_-]{1,48}$/
const URL_SCHEME_RE = /https?:\/\//i
const PROBE_FILENAME_RE = /^(?:(?:页面清单|探针|page-probe|probe)[-_])?(\d{8}[-_T]\d{6}(?:[-_]\d{1,4})?|\d{4}-\d{2}-\d{2}[-_T]\d{2}-\d{2}-\d{2})(?:\.json)?$/i

function isPlainObject(v) {
  return !!v && typeof v === 'object' && !Array.isArray(v)
}

function cleanReplyBookStatus(value) {
  if (!isPlainObject(value) || typeof value.rev !== 'string' || (value.rev && !/^[a-f0-9]{64}$/.test(value.rev))) return
  if (value.source !== 'admin' && value.source !== 'local') return
  const { rev, source } = value
  return { rev, source, ...(value.error ? { error: '知识库同步失败，请在直播电脑查看详情' } : {}) }
}

function sanitizeMicText(value) {
  if (typeof value !== 'string') return undefined
  const cleaned = value
    .replace(/(?:https?|wss?|file):\/\/\S+/gi, '')
    .replace(/\b[a-z0-9-]+(?:\.[a-z0-9-]+)+\/\S*/gi, '')
    .replace(/[?#]\S*/g, '')
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/\s{2,}/g, ' ')
    .trim()
  if (!cleaned) return undefined
  return Array.from(cleaned).slice(0, 40).join('').trim() || undefined
}

function stripUrlQueryHash(url) {
  if (typeof url !== 'string') return ''
  const trimmed = url.trim()
  if (!trimmed) return ''
  try {
    const parsed = new URL(trimmed)
    if (parsed.origin && parsed.origin !== 'null') return `${parsed.origin}${parsed.pathname}`
  } catch { /* fallback below */ }
  return trimmed.split(/[?#]/, 1)[0]
}

function extractSafeProbeStamp(filename) {
  if (typeof filename !== 'string' || !filename || filename.length > 120) return null
  if (/[\\/\0]|\.\./.test(filename)) return null
  const m = PROBE_FILENAME_RE.exec(filename.trim())
  if (!m) return null
  return m[1].replace(/[T_]/g, '-')
}

// 服务端二次白名单清洗实时诊断快照，丢弃一切未知字段与敏感原值。
export function sanitizeDiagnostics(raw) {
  if (!isPlainObject(raw)) return null
  if (typeof raw.collectedAt !== 'number' || !Number.isFinite(raw.collectedAt) || raw.collectedAt < 0) return null

  const out = {
    collectedAt: raw.collectedAt,
    liveElapsedMin:
      typeof raw.liveElapsedMin === 'number' && Number.isInteger(raw.liveElapsedMin) && raw.liveElapsedMin >= 0
        ? raw.liveElapsedMin
        : null,
    readOnly: typeof raw.readOnly === 'boolean' ? raw.readOnly : false,
    pageRendering: PAGE_RENDERING_SET.has(raw.pageRendering) ? raw.pageRendering : 'unknown',
    cart: {
      known:
        typeof raw.cart?.known === 'number' && Number.isInteger(raw.cart.known) && raw.cart.known >= 0
          ? raw.cart.known
          : 0,
      total:
        typeof raw.cart?.total === 'number' && Number.isInteger(raw.cart.total) && raw.cart.total >= 0
          ? raw.cart.total
          : null,
      complete: typeof raw.cart?.complete === 'boolean' ? raw.cart.complete : false
    },
    voice: {
      code: typeof raw.voice?.code === 'string' && VOICE_CODE_SET.has(raw.voice.code) ? raw.voice.code : 'unknown'
    },
    recentDiag: []
  }

  const mic = sanitizeMicText(raw.voice?.mic)
  if (mic) out.voice.mic = mic

  if (isPlainObject(raw.background)) {
    const bg = raw.background
    if (typeof bg.phase === 'string' && BG_PHASE_SET.has(bg.phase)) {
      const cleanBg = {
        phase: bg.phase,
        canEnterBrowse: bg.canEnterBrowse === true,
        hasBrowseCopy: bg.hasBrowseCopy === true
      }
      if (typeof bg.probeStage === 'string' && PROBE_STAGE_SET.has(bg.probeStage)) {
        cleanBg.probeStage = bg.probeStage
      }
      if (typeof bg.reason === 'string' && REASON_RE.test(bg.reason)) {
        cleanBg.reason = bg.reason
      }
      if (Array.isArray(bg.missingFields)) {
        const fields = [...new Set(bg.missingFields.filter(f => typeof f === 'string' && MISSING_FIELD_SET.has(f)))]
        if (fields.length > 0) cleanBg.missingFields = fields
      }
      out.background = cleanBg
    }
  }

  if (Array.isArray(raw.recentDiag)) {
    const cleaned = []
    for (const item of raw.recentDiag) {
      if (typeof item !== 'string') continue
      const s = item.replace(/[\r\n\t]+/g, ' ').trim()
      if (!s || URL_SCHEME_RE.test(s)) continue
      cleaned.push(Array.from(s).slice(0, 120).join(''))
    }
    out.recentDiag = cleaned.slice(-5)
  }

  return out
}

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
  let size = 0
  for await (const part of req) {
    size += part.length
    if (size > limit) throw Error()
    parts.push(part)
  }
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

function chooseMediaFolder() {
  const script = `try
    activate
    set mediaFolder to POSIX path of (choose folder with prompt "选择货号素材文件夹")
    display dialog ("确认同步这个文件夹？" & linefeed & mediaFolder & linefeed & "所有开启后台同步的直播电脑都会更新。新目录中没有的素材将从同步缓存移除。") buttons {"取消", "确认同步"} default button "取消" cancel button "取消"
    return mediaFolder
  on error number -128
    return ""
  end try`
  return new Promise((resolve, reject) => {
    execFile('/usr/bin/osascript', ['-e', script], { timeout: 180000 }, (err, stdout) => {
      if (err) reject(err)
      else resolve(stdout.replace(/\n$/, ''))
    })
  })
}

export function createAdmin(dir, ip, sendImage = feedbackSender(dir), acceptance = createAcceptanceBridge(dir), products = createProductBridge(dir), mediaLibrary = createMediaLibrary(dir)) {
  mkdirSync(dir, { mode: 0o700, recursive: true })
  const replyBook = createReplyBookStore(dir, products)
  const db = join(dir, 'devices.json')
  const devices = new Map()
  const token = secret()
  function add(name, secret) {
    const { id, key } = pair(ip + '/' + secret)
    devices.set(id, { name, secret, key, id, challenges: new Map(), mediaCursor: randomUUID() })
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
  function notifyMedia(d) {
    d.mediaCursor = randomUUID()
    d.wakeMedia?.()
  }
  const unsubscribe = mediaLibrary.subscribe(() => devices.forEach(notifyMedia))
  async function mediaReply(d, request, res) {
    if (request.op === 'watch') {
      if (typeof request.cursor !== 'string' || request.cursor.length > 128) return
      if (request.cursor === d.mediaCursor) {
        d.wakeMedia?.()
        await new Promise(resolve => {
          function wake() {
            clearTimeout(timer)
            res.off('close', wake)
            d.wakeMedia = undefined
            resolve()
          }
          const timer = setTimeout(wake, 20000)
          d.wakeMedia = wake
          res.once('close', wake)
        })
      }
      return { op: 'notice', cursor: d.mediaCursor, head: mediaLibrary.head() }
    }
    if (request.op !== 'page' && request.op !== 'chunk') return
    if (d.readingMedia) return { op: 'stale' }
    d.readingMedia = true
    try { return await mediaLibrary.read(request) }
    finally { d.readingMedia = false }
  }
  const lan = serve(async (req, res) => {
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
    if (req.headers['x-media-library'] === '1') {
      const request = unseal(d.key, 'media-library/' + c, await body(req, 4096))
      if (devices.get(d.id) !== d || res.destroyed || typeof request?.nonce !== 'string' || !UUID_RE.test(request.nonce)) return
      const reply = await mediaReply(d, request, res)
      if (!reply || devices.get(d.id) !== d || res.destroyed) return
      return seal(d.key, 'media-reply/' + request.nonce, reply)
    }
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
    if (req.headers['x-page-probe'] === '1') {
      const report = unseal(d.key, 'page-probe/' + c, await body(req, PROBE_LIMIT))
      if (!devices.has(d.id) || typeof report?.nonce !== 'string' || !UUID_RE.test(report.nonce)) return
      if (!isPlainObject(report.payload) || !isPlainObject(report.payload.inventory) || !isPlainObject(report.payload.rulesCheck)) return
      const safeStamp = extractSafeProbeStamp(report.filename)
      if (!safeStamp || !/^[0-9a-f]{8}$/.test(d.id.slice(0, 8))) return
      const savedName = `探针-${d.id.slice(0, 8)}-${safeStamp}.json`
      const probeDir = join(dir, '探针')
      const resolvedDir = resolve(probeDir)
      const targetPath = resolve(probeDir, savedName)
      if (!targetPath.startsWith(resolvedDir + sep)) return
      const { inventory, rulesCheck } = report.payload
      const cleanUrl = stripUrlQueryHash(inventory.url)
      const cleanVersion =
        typeof report.appVersion === 'string' && /^[a-zA-Z0-9._-]{1,32}$/.test(report.appVersion.trim())
          ? report.appVersion.trim()
          : 'unknown'
      const exportedAt =
        typeof report.exportedAt === 'number' && Number.isFinite(report.exportedAt) && report.exportedAt > 0
          ? report.exportedAt
          : Date.now()
      const cleanPayload = {
        ...report.payload,
        inventory: { ...inventory, url: cleanUrl },
        meta: { appVersion: cleanVersion, exportedAt, receivedAt: Date.now() }
      }
      if (!devices.has(d.id)) return
      mkdirSync(probeDir, { recursive: true, mode: 0o700 })
      const tmpPath = join(probeDir, `.${savedName}.${randomBytes(6).toString('hex')}.tmp`)
      writeFileSync(tmpPath, JSON.stringify(cleanPayload, null, 2), { mode: 0o600 })
      renameSync(tmpPath, targetPath)
      const existing = readdirSync(probeDir)
        .filter(f => f.startsWith('探针-') && f.endsWith('.json'))
        .map(f => {
          const p = join(probeDir, f)
          try { return { f, p, mtime: statSync(p).mtimeMs } }
          catch { return null }
        })
        .filter(Boolean)
        .sort((a, b) => (b.mtime - a.mtime) || b.f.localeCompare(a.f))
      for (const old of existing.slice(50)) {
        try { unlinkSync(old.p) } catch { /* ignore */ }
      }
      const summary = {
        file: savedName,
        exportedAt,
        appVersion: cleanVersion,
        page: typeof rulesCheck.page === 'string' && /^[a-zA-Z0-9_-]{1,32}$/.test(rulesCheck.page) ? rulesCheck.page : 'unknown',
        live: rulesCheck.live === true,
        cartCount: typeof rulesCheck.cartCount === 'number' && Number.isInteger(rulesCheck.cartCount) && rulesCheck.cartCount >= 0 ? rulesCheck.cartCount : 0,
        buttonGroups: Array.isArray(inventory.buttons) ? inventory.buttons.length : 0,
        missingCount: Array.isArray(rulesCheck.missing) ? rulesCheck.missing.length : 0
      }
      d.probes = [summary, ...(Array.isArray(d.probes) ? d.probes.filter(p => p.file !== savedName) : [])].slice(0, 10)
      return seal(d.key, 'page-probe-receipt/' + report.nonce, { status: 'saved', file: savedName })
    }
    const report = unseal(d.key, 'report/' + c, await body(req))
    if (!devices.has(d.id) || typeof report.nonce !== 'string' || typeof report.data?.revision !== 'string') return
    const nextData = { ...report.data }
    if ('replyBook' in nextData) nextData.replyBook = cleanReplyBookStatus(nextData.replyBook)
    if ('mediaSync' in nextData) nextData.mediaSync = cleanMediaSyncStatus(nextData.mediaSync)
    if ('diagnostics' in nextData) {
      const diag = sanitizeDiagnostics(nextData.diagnostics)
      if (diag) nextData.diagnostics = diag
      else delete nextData.diagnostics
    }
    d.data = nextData
    d.seen = Date.now()
    if (d.pending && d.data.ack?.id === d.pending.id) {
      d.result = d.data.ack.result
      d.pending = undefined
    }
    expire(d)
    const catalog = acceptance?.catalog?.() ?? null
    const nextAcceptance = catalog && catalog.rev !== report.acceptanceRev ? catalog : undefined
    const hasFeedbackIds = Array.isArray(report.feedbackIds) && report.feedbackIds.length > 0
    // 新版客户端才带 productRev；产品表不和验收清单、要下发的配置挤在同一次响应里（会超过 512 KB），下一次心跳再给
    const wantsProducts = typeof report.productRev === 'string'
    if (wantsProducts && report.productSync === true) products.requested()
    const wantsMedia = !!nextData.mediaSync
    const nextBook = nextData.replyBook && replyBook.forDevice(nextData.replyBook.rev)
    if (hasFeedbackIds || nextAcceptance || wantsProducts || wantsMedia || nextBook) {
      const feedback = hasFeedbackIds ? await feedbackFor(dir, report.feedbackIds) : []
      if (!devices.has(d.id)) return
      const payload = { change: d.pending ?? null, feedback }
      if (wantsMedia) payload.mediaVersion = 1
      if (nextAcceptance) payload.acceptance = nextAcceptance
      if (wantsProducts) {
        const table = products.table()
        payload.productStatus = products.status()
        if (table && !nextAcceptance && !d.pending && table.rev !== report.productRev) payload.products = table
      }
      if (nextBook && !d.pending && !nextAcceptance && !payload.products) payload.replyBook = nextBook
      const result = seal(d.key, 'change/' + report.nonce, payload)
      // 反馈进度中的转义字符可能撑破信封，等设备收下知识库后下一次再回进度。
      if (payload.replyBook && result.length > LIMIT) return seal(d.key, 'change/' + report.nonce, { ...payload, feedback: [] })
      return result
    }
    return seal(d.key, 'change/' + report.nonce, d.pending ?? null)
  })
  lan.once('close', () => {
    unsubscribe()
    mediaLibrary.close()
  })
  let choosingMedia = false
  const ui = serve(async (req, res) => {
    if (req.socket.remoteAddress !== '127.0.0.1' || req.headers.host !== new URL(local).host) return
    if (req.method === 'GET' && ['/', '/admin.js', '/style.css'].includes(req.url)) {
      const file = req.url === '/' ? '/index.html' : req.url
      const mime = { '/index.html': 'text/html', '/admin.js': 'text/javascript', '/style.css': 'text/css' }
      res.setHeader('Content-Type', mime[file] + '; charset=utf-8')
      return readFileSync(new URL('.' + file, import.meta.url), 'utf8')
    }
    if (req.method !== 'POST' || req.url !== '/api' || req.headers.origin !== local || req.headers.authorization !== 'Bearer ' + token) return
    const x = JSON.parse(await body(req))
    if (x.action === 'getReplyBook') return replyBook.get()
    if (x.action === 'saveReplyBook') return replyBook.save(x.rev, x.book)
    if (x.action === 'list') {
      return {
        ip,
        replyBook: replyBook.summary(),
        products: products.status(),
        mediaLibrary: mediaLibrary.status(),
        acceptance: acceptance?.summary?.() ?? { total: 0, pendingCount: 0, syncedAt: null, syncing: false, error: '' },
        devices: [...devices.values()].map(d => {
          expire(d)
          return { id: d.id, name: d.name, data: d.data, seen: d.seen, online: !offline(d), pending: !!d.pending, result: d.result, probes: d.probes ?? [] }
        })
      }
    }
    if (x.action === 'chooseMediaFolder') {
      if (choosingMedia) return { error: '正在选择素材文件夹' }
      choosingMedia = true
      try {
        const folder = await chooseMediaFolder()
        if (!folder) return { cancelled: true }
        await mediaLibrary.select(folder)
        return { mediaLibrary: mediaLibrary.status() }
      } catch { return { error: '无法选择素材文件夹，请检查权限后重试' } }
      finally { choosingMedia = false }
    }
    if (x.action === 'rescanMedia') {
      try {
        await mediaLibrary.rescan()
        return { mediaLibrary: mediaLibrary.status() }
      } catch { return { error: '无法重新扫描素材，请检查磁盘和文件夹权限' } }
    }
    if (x.action === 'refreshAcceptance') {
      return { acceptance: await acceptance.refresh() }
    }
    if (x.action === 'refreshProducts') return { products: await products.refresh(x.force === true) }
    if (x.action === 'pair' && typeof x.name === 'string' && x.name.trim() && x.name.length <= 40) {
      const key = secret()
      const id = add(x.name.trim(), key)
      save()
      return { id, code: ip + '/' + key }
    }
    const d = devices.get(x.id)
    if (!d) return
    if (x.action === 'retryMedia') {
      notifyMedia(d)
      return { ok: true, queued: offline(d) }
    }
    if (x.action === 'remove') {
      devices.delete(x.id)
      d.wakeMedia?.()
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
  return { ui, lan, token, acceptance, products, mediaLibrary }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const dir = join(homedir(), 'Library/Application Support/无人中控台管理')
  const ip = Object.values(networkInterfaces()).flat().find(n => !n.internal && privateIP(n.address))?.address
  if (!ip) throw Error('请先接入与直播电脑相同的局域网')
  const { ui, lan, token, acceptance, products } = createAdmin(dir, ip)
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
      products.tick()
      setInterval(() => products.tick(), 60 * 1000).unref()
      console.log('管理后台已启动。关闭此窗口或按 Control + C 可停止后台。')
      open()
    })
  })
}
