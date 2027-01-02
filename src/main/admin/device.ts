import { createHash, randomUUID } from 'node:crypto'
import { existsSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { hostname } from 'node:os'
import { join } from 'node:path'
import type { EngineState } from '@shared/types'
import { isDeepSeek } from '@shared/deepseek'
import { cleanMediaSyncStatus, type MediaPeer, type MediaReceiver } from '@shared/mediaLibrary'
import { cleanProductTable, type ProductTableStatus, type ProductTableWire, type ReplyBookStatus } from '@shared/productCatalog'
import { scrubText } from '../backup/scrub'
import type { ModelApiStore, SafeStorageLike } from '../config/modelApi'
import { DEFAULT_COMMENT_REPLY, KNOWLEDGE_MAX_CHARS, COMMENT_REPLY_RANGES } from '../config/sanitize'
import type { ConfigStore } from '../config/store'
import type { FeedbackService } from '../feedback/service'
import { createReplyBookCache } from './replyBookCache'
import {
  LIMIT, PORT, PROBE_LIMIT, pair, seal, unseal,
  type AcceptanceCatalogWire, type AcceptanceReceipt, type AcceptanceResultReport,
  type FeedbackImageReport, type ImageReceipt,
  type LiveDiagnosticsWire, type PageProbeReceipt, type PageProbeReport
} from './wire'

const SAFE_CODE_RE = /^[a-zA-Z0-9:_-]{1,48}$/
const ALLOWED_RENDERING = new Set<LiveDiagnosticsWire['pageRendering']>(['ok', 'stalled', 'unknown'])
const ALLOWED_MISSING_FIELDS = new Set<'account' | 'shop' | 'room'>(['account', 'shop', 'room'])

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function localHostTokens(): string[] {
  try {
    const raw = hostname().trim()
    if (!raw || raw.length < 3 || raw.toLowerCase() === 'localhost') return []
    const tokens = [raw]
    const short = raw.replace(/\.local$/i, '')
    if (short && short !== raw && short.length >= 3 && short.toLowerCase() !== 'localhost') tokens.push(short)
    return tokens
  } catch {
    return []
  }
}

function stripHostnames(text: string): string {
  let out = text
  for (const token of localHostTokens()) {
    out = out.replace(new RegExp(escapeRegExp(token), 'gi'), '')
  }
  out = out
    .replace(/\b(?:DESKTOP|LAPTOP|WIN|PC|MACBOOK|IMAC)-[A-Za-z0-9-]{3,}\b/gi, '')
    .replace(/\b[A-Za-z0-9-]{2,}\.local\b/gi, '')
  return out
}

function safeCode(value: unknown, secrets: readonly string[], maxLen = 48): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  if (!trimmed || trimmed.length > maxLen || !SAFE_CODE_RE.test(trimmed)) return undefined
  if (scrubText(trimmed, secrets) !== trimmed) return undefined
  return trimmed
}

function sanitizeMicStatus(value: unknown, secrets: readonly string[]): string | undefined {
  if (typeof value !== 'string') return undefined
  let out = scrubText(value, secrets)
  out = stripHostnames(out)
  out = out
    .replace(/https?:\/\/\S*/gi, '')
    .replace(/file:\/\/\S*/gi, '')
    .replace(/\?\S*/g, '')
    .replace(/\b(?:SN|S\/N|SERIAL|VID|PID|DEV|HDAUDIO|USB|PCI|ACPI)[-_:=\\][A-Za-z0-9_\\&.-]{2,}/gi, '')
    .replace(/\{[0-9a-fA-F-]{8,}\}/g, '')
    .replace(/\b[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}\b/g, '')
    .replace(/\b(?=[A-Za-z0-9]*\d)(?=[A-Za-z0-9]*[A-Za-z])[A-Za-z0-9]{10,}\b/g, '')
    .replace(/\b\d{10,}\b/g, '')
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/\s{2,}/g, ' ')
    .trim()
  out = Array.from(out).slice(0, 40).join('').trim()
  return out || undefined
}

function sanitizeDiagLine(value: unknown, secrets: readonly string[]): string | undefined {
  if (typeof value !== 'string') return undefined
  let out = scrubText(value, secrets)
  out = stripHostnames(out)
  out = out
    .replace(/https?:\/\/\S*/gi, '***')
    .replace(/file:\/\/\S*/gi, '***')
    .replace(/\?\S*/g, '')
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/\s{2,}/g, ' ')
    .trim()
  out = Array.from(out).slice(0, 120).join('').trim()
  return out || undefined
}

/**
 * 客户端发送实时诊断到 Mac 后台前的严格白名单清洗：
 * 仅保留协议允许的结构化脱敏字段，拦截任意注入字段、密钥、URL/query、设备序列号与系统主机名。
 */
export function sanitizeLiveDiagnostics(raw: LiveDiagnosticsWire | undefined, secrets: string[]): LiveDiagnosticsWire | undefined {
  if (!raw || typeof raw !== 'object') return undefined
  if (typeof raw.collectedAt !== 'number' || !Number.isFinite(raw.collectedAt)) return undefined

  const liveElapsedMin =
    raw.liveElapsedMin === null
      ? null
      : typeof raw.liveElapsedMin === 'number' && Number.isFinite(raw.liveElapsedMin) && raw.liveElapsedMin >= 0
        ? raw.liveElapsedMin
        : undefined

  const pageRendering: LiveDiagnosticsWire['pageRendering'] =
    typeof raw.pageRendering === 'string' && ALLOWED_RENDERING.has(raw.pageRendering as LiveDiagnosticsWire['pageRendering'])
      ? (raw.pageRendering as LiveDiagnosticsWire['pageRendering'])
      : 'unknown'

  let background: LiveDiagnosticsWire['background'] | undefined
  if (raw.background && typeof raw.background === 'object') {
    const bg = raw.background
    const phase = safeCode(bg.phase, secrets)
    if (phase) {
      const probeStage = safeCode(bg.probeStage, secrets)
      const reason = safeCode(bg.reason, secrets)
      const missingFields = Array.isArray(bg.missingFields)
        ? Array.from(new Set(
            bg.missingFields.filter((f): f is 'account' | 'shop' | 'room' =>
              typeof f === 'string' && ALLOWED_MISSING_FIELDS.has(f as 'account' | 'shop' | 'room')
            )
          ))
        : []
      background = {
        phase,
        canEnterBrowse: bg.canEnterBrowse === true,
        hasBrowseCopy: bg.hasBrowseCopy === true,
        ...(probeStage ? { probeStage } : {}),
        ...(reason ? { reason } : {}),
        ...(missingFields.length > 0 ? { missingFields } : {})
      }
    }
  }

  const rawCart = raw.cart && typeof raw.cart === 'object' ? raw.cart : undefined
  const known = typeof rawCart?.known === 'number' && Number.isFinite(rawCart.known) && rawCart.known >= 0 ? Math.trunc(rawCart.known) : 0
  const total =
    rawCart?.total === null
      ? null
      : typeof rawCart?.total === 'number' && Number.isFinite(rawCart.total) && rawCart.total >= 0
        ? Math.trunc(rawCart.total)
        : undefined
  const cart: LiveDiagnosticsWire['cart'] = {
    known,
    ...(total !== undefined ? { total } : {}),
    ...(typeof rawCart?.complete === 'boolean' ? { complete: rawCart.complete } : {})
  }

  const rawVoice = raw.voice && typeof raw.voice === 'object' ? raw.voice : undefined
  const voiceCode = safeCode(rawVoice?.code, secrets, 32) ?? 'unknown'
  const voiceMic = sanitizeMicStatus(rawVoice?.mic, secrets)
  const voice: LiveDiagnosticsWire['voice'] = {
    code: voiceCode,
    ...(voiceMic ? { mic: voiceMic } : {})
  }

  const recentDiag = Array.isArray(raw.recentDiag)
    ? raw.recentDiag
        .map(line => sanitizeDiagLine(line, secrets))
        .filter((line): line is string => Boolean(line))
        .slice(-5)
    : []

  return {
    collectedAt: raw.collectedAt,
    ...(liveElapsedMin !== undefined ? { liveElapsedMin } : {}),
    readOnly: raw.readOnly === true,
    pageRendering,
    ...(background ? { background } : {}),
    cart,
    voice,
    recentDiag
  }
}

export interface DeviceOptions {
  dir: string
  version: string
  config: ConfigStore
  modelApi: ModelApiStore
  storage: SafeStorageLike
  state: () => EngineState
  editing: () => boolean
  secrets: () => string[]
  usage: () => unknown
  diagnostics?: () => LiveDiagnosticsWire | undefined
  feedback?: () => Pick<FeedbackService, 'trackingIds' | 'updateTracking'> | undefined
  acceptance?: () => {
    catalogRev(): string
    updateCatalog(catalog: AcceptanceCatalogWire): void
    setPeerState(state: { paired: boolean; online: boolean }): void
  } | undefined
  /** 飞书产品信息表（RD-0092）：Mac 后台读好、筛好，跟着心跳下发。没接上时心跳里不带它 */
  products?: () => ProductTableReceiver | undefined
  media?: () => MediaReceiver | undefined
}
export interface ProductTableReceiver {
  rev(): string
  /** 运营点了“马上同步”；取一次就清掉 */
  takeSyncRequest(): boolean
  /** Mac 后台是旧版、不认识产品表时传 undefined */
  setStatus(status: ProductTableStatus | undefined): void
  apply(table: ProductTableWire, syncedAt: number): void
}
type Change = {
  id: string; revision: string; kind: string; key?: string; model: string; intentModel: string; thinking: boolean
  knowledge: string; source: 'answers' | 'model'; minIntervalSec: number; maxPerSession: number
}
export function createDevice(o: DeviceOptions) {
  const file = join(o.dir, 'admin-pair.bin')
  let peer: (ReturnType<typeof pair> & { replies: ReturnType<typeof createReplyBookCache> }) | undefined
  let online = false
  let mediaSession: AbortController | undefined
  let timer: ReturnType<typeof setTimeout> | undefined
  let ack: { id: string; result: string } | undefined
  const instance = randomUUID()
  let generation = 0
  o.modelApi.subscribe(() => generation++)
  o.config.subscribe(() => generation++)

  const knowledgeSource = () => o.config.get().comments?.knowledgeSource ?? 'admin'
  const getReplyBook = () => knowledgeSource() === 'admin' ? peer?.replies.current : undefined

  function replyBookStatus(): ReplyBookStatus {
    const current = peer?.replies.current
    const book = current?.book
    const entries = book?.entries ?? []
    return {
      source: knowledgeSource(), paired: !!peer, online, updatedAt: current?.updatedAt, error: peer?.replies.error,
      count: entries.reduce((sum, entry) => sum + entry.answers.length, book?.answers.length ?? 0),
      products: entries.length,
      hasText: !!book?.text || entries.some(entry => Object.keys(entry.knowledge).some(key => key !== 'avoid'))
    }
  }

  function snapshot() {
    const config = o.config.get()
    const reply = config.commentReply ?? DEFAULT_COMMENT_REPLY
    const api = o.modelApi.getStatus()
    const data = {
      model: api.model, intentModel: api.intentModel ?? '', deepseek: isDeepSeek(api.url),
      thinking: !!api.thinking, hasKey: api.hasKey, source: reply.source ?? 'answers',
      enabled: reply.enabled, level: reply.level, minIntervalSec: reply.minIntervalSec,
      maxPerSession: reply.maxPerSession, knowledge: config.comments?.knowledge?.text ?? ''
    }
    const state = o.state()
    const secrets = o.secrets()
    let diagnostics: LiveDiagnosticsWire | undefined
    try {
      diagnostics = sanitizeLiveDiagnostics(o.diagnostics?.(), secrets)
    } catch {
      diagnostics = undefined
    }
    return {
      ...data, revision: createHash('sha256').update(JSON.stringify([instance, generation, data])).digest('hex'),
      version: o.version, live: state.liveStartedAt !== undefined, editing: o.editing(), mode: state.mode,
      // 新的排在前面：超过 8 条时带最新的 8 条
      alerts: state.alerts.slice(0, 8).map(a => ({ at: a.at, code: a.code, message: scrubText(a.message, secrets).slice(0, 200) })),
      usage: o.usage(), ack,
      mediaSync: cleanMediaSyncStatus(o.media?.()?.status()),
      replyBook: { rev: peer?.replies.current?.rev ?? '', source: knowledgeSource(), error: peer?.replies.error },
      ...(diagnostics ? { diagnostics } : {})
    }
  }

  function apply(c: Change): string {
    const s = snapshot()
    if (s.live || s.editing) return '未修改，请结束直播并关闭开播配置后重试'
    if (s.revision !== c.revision) return '本机配置有变化，请重新读取后再提交'
    if (c.kind === 'model') {
      if (!/^deepseek-[a-z0-9.-]{1,70}$/.test(c.model) || (c.intentModel && !/^deepseek-[a-z0-9.-]{1,70}$/.test(c.intentModel)) ||
          typeof c.thinking !== 'boolean' || typeof c.intentModel !== 'string' || typeof c.model !== 'string') return '模型设置有误'
      if (c.key !== undefined && (typeof c.key !== 'string' || !/^[!-~]{1,500}$/.test(c.key))) return '密钥格式有误'
      if (!c.key && (!s.deepseek || !s.hasKey)) return '切换到 DeepSeek 请填写新密钥'
      if (c.key && !o.modelApi.getStatus().canStoreKey) return '本机不能加密保存密钥'
      const saved = o.modelApi.set({ url: 'https://api.deepseek.com', model: c.model, intentModel: c.intentModel, key: c.key, useAsrKey: false, thinking: c.thinking })
      if (!saved.hasKey) return '密钥未能保存'
    } else if (c.kind === 'clearKey' && s.deepseek) {
      const { url, model } = o.modelApi.getStatus()
      o.modelApi.set({ url, model, key: '', useAsrKey: false })
    } else if (c.kind === 'comments') {
      const valid = (n: number, r: { min: number; max: number }) => Number.isInteger(n) && n >= r.min && n <= r.max
      if (typeof c.knowledge !== 'string' || Array.from(c.knowledge).length > KNOWLEDGE_MAX_CHARS ||
          !['answers', 'model'].includes(c.source) || !valid(c.minIntervalSec, COMMENT_REPLY_RANGES.minIntervalSec) ||
          !valid(c.maxPerSession, COMMENT_REPLY_RANGES.maxPerSession)) return '请检查知识库和回复限制'
      const current = o.config.get()
      o.config.set({
        ...current,
        commentReply: { ...(current.commentReply ?? DEFAULT_COMMENT_REPLY), source: c.source, minIntervalSec: c.minIntervalSec, maxPerSession: c.maxPerSession },
        comments: { answers: [], ...current.comments, knowledge: { text: c.knowledge.trim() } }
      })
    } else return '不支持此操作'
    return '已保存'
  }

  function isValidAcceptanceCatalog(value: unknown): value is AcceptanceCatalogWire {
    if (!value || typeof value !== 'object') return false
    const v = value as Record<string, unknown>
    if (typeof v.rev !== 'string' || !v.rev || v.rev.length > 64) return false
    if (typeof v.syncedAt !== 'number' || !Number.isFinite(v.syncedAt)) return false
    if (!Array.isArray(v.items)) return false
    return v.items.every(item =>
      item && typeof item === 'object' &&
      typeof (item as Record<string, unknown>).rdId === 'string' &&
      typeof (item as Record<string, unknown>).title === 'string' &&
      typeof (item as Record<string, unknown>).status === 'string' &&
      Array.isArray((item as Record<string, unknown>).releaseVersions) &&
      typeof (item as Record<string, unknown>).acceptanceCriteria === 'string' &&
      typeof (item as Record<string, unknown>).updatedAt === 'string'
    )
  }

  function getMediaPeer(): MediaPeer | undefined {
    const p = peer
    if (!p) return
    if (!online) return { id: p.id }
    const session = mediaSession
    if (!session) return { id: p.id, unsupported: true }
    return {
      id: p.id,
      async request(data, signal) {
        const timeout = AbortSignal.timeout(data.op === 'watch' ? 30000 : 10000)
        const active = AbortSignal.any([signal, session.signal, timeout])
        active.throwIfAborted()
        const send = connection(p, active, 'X-Media-Library')
        const challenge = await send()
        const nonce = randomUUID()
        const reply = await send(seal(p.key, 'media-library/' + challenge, { ...data, nonce }), challenge)
        active.throwIfAborted()
        return unseal(p.key, 'media-reply/' + nonce, reply)
      }
    }
  }

  function notifyPeerState(supportsMedia = false) {
    mediaSession?.abort()
    mediaSession = supportsMedia ? new AbortController() : undefined
    o.acceptance?.()?.setPeerState({ paired: !!peer, online })
    o.media?.()?.setPeer(getMediaPeer())
  }

  function connection(p: NonNullable<typeof peer>, timeout: number | AbortSignal,
    extraHeader?: 'X-Feedback-Image' | 'X-Acceptance-Result' | 'X-Page-Probe' | 'X-Media-Library') {
    const url = 'http://' + p.ip + ':' + PORT + '/' + p.id
    const signal = typeof timeout === 'number' ? AbortSignal.timeout(timeout) : timeout
    return async (body?: string, challenge?: string) => {
      const headers: Record<string, string> = {}
      if (challenge) headers['X-Challenge'] = challenge
      if (extraHeader && body) headers[extraHeader] = '1'
      const res = await fetch(url, { signal, headers, method: body ? 'POST' : 'GET', body, redirect: 'error', cache: 'no-store' })
      const length = Number(res.headers.get('content-length'))
      if (!res.ok || !Number.isSafeInteger(length) || length <= 0 || length > LIMIT || res.headers.has('content-encoding')) {
        await res.body?.cancel()
        throw new Error('连接失败')
      }
      const text = await res.text()
      if (peer !== p || (!body && !/^[0-9a-f]{32}$/.test(text))) throw new Error('无效响应')
      return text
    }
  }
  const imageRelay = {
    peerId: () => peer?.id,
    async send(peerId: string, report: FeedbackImageReport): Promise<ImageReceipt> {
      const p = peer
      if (!p || p.id !== peerId) return 'failed'
      const request = connection(p, 60000, 'X-Feedback-Image')
      const challenge = await request()
      const nonce = randomUUID()
      const result = await request(seal(p.key, 'feedback-image/' + challenge, { ...report, nonce }), challenge)
      const status = unseal(p.key, 'feedback-receipt/' + nonce, result)
      if (!['sent', 'waiting', 'failed', 'unknown'].includes(status)) throw new Error('无效回执')
      return status
    }
  }
  const acceptanceRelay = {
    peerId: () => peer?.id,
    async send(peerId: string, report: AcceptanceResultReport): Promise<AcceptanceReceipt> {
      const p = peer
      if (!p || p.id !== peerId) return { status: 'failed', message: '未配对管理后台' }
      const request = connection(p, 45000, 'X-Acceptance-Result')
      const challenge = await request()
      const nonce = randomUUID()
      const result = await request(seal(p.key, 'acceptance-result/' + challenge, { ...report, nonce }), challenge)
      const receipt = unseal(p.key, 'acceptance-receipt/' + nonce, result) as AcceptanceReceipt
      if (!receipt || typeof receipt !== 'object' || !['synced', 'waiting', 'failed'].includes(receipt.status)) {
        throw new Error('无效回执')
      }
      const normalized: AcceptanceReceipt = {
        status: receipt.status,
        ...(typeof receipt.message === 'string' ? { message: receipt.message.slice(0, 200) } : {}),
        ...(isValidAcceptanceCatalog(receipt.catalog) ? { catalog: receipt.catalog } : {})
      }
      if (normalized.catalog && peer === p) {
        o.acceptance?.()?.updateCatalog(normalized.catalog)
      }
      return normalized
    }
  }
  async function probeRelay(report: Omit<PageProbeReport, 'nonce'>): Promise<PageProbeReceipt | { status: 'offline' | 'failed'; message?: string }> {
    const p = peer
    if (!p || !online) return { status: 'offline', message: '未配对或 Mac 管理后台离线' }
    const nonce = randomUUID()
    let approxBytes: number
    try {
      approxBytes = Buffer.byteLength(JSON.stringify({ ...report, nonce }), 'utf8')
    } catch {
      return { status: 'failed', message: '探针数据序列化失败' }
    }
    if (approxBytes > PROBE_LIMIT) {
      return { status: 'failed', message: '探针加密信封超过 2 MB 上限' }
    }
    const request = connection(p, 30000, 'X-Page-Probe')
    try {
      const challenge = await request()
      if (peer !== p) return { status: 'offline', message: '未配对或 Mac 管理后台离线' }
      const envelope = seal(p.key, 'page-probe/' + challenge, { ...report, nonce })
      if (Buffer.byteLength(envelope, 'utf8') > PROBE_LIMIT) {
        return { status: 'failed', message: '探针加密信封超过 2 MB 上限' }
      }
      const res = await request(envelope, challenge)
      let rawReceipt: unknown
      try {
        rawReceipt = unseal(p.key, 'page-probe-receipt/' + nonce, res)
      } catch {
        return { status: 'failed', message: '管理后台回执验签失败' }
      }
      if (!rawReceipt || typeof rawReceipt !== 'object') {
        return { status: 'failed', message: '管理后台返回无效回执' }
      }
      const receipt = rawReceipt as Partial<PageProbeReceipt>
      if (receipt.status !== 'saved' && receipt.status !== 'failed') {
        return { status: 'failed', message: '管理后台返回无效回执' }
      }
      return {
        status: receipt.status,
        ...(typeof receipt.file === 'string' && receipt.file ? { file: receipt.file.slice(0, 260) } : {}),
        ...(typeof receipt.message === 'string' && receipt.message ? { message: receipt.message.slice(0, 200) } : {})
      }
    } catch {
      if (peer !== p) return { status: 'offline', message: '未配对或 Mac 管理后台离线' }
      return { status: 'failed', message: '上传失败，请确认 Mac 管理后台在线' }
    }
  }
  async function poll(p: NonNullable<typeof peer>) {
    const request = connection(p, 5000)
    try {
      const challenge = await request()
      if (peer !== p) return
      const nonce = randomUUID()
      const feedback = o.feedback?.()
      const feedbackIds = feedback?.trackingIds()
      const acceptance = o.acceptance?.()
      const acceptanceRev = acceptance?.catalogRev() || undefined
      const products = o.products?.()
      const result = await request(
        seal(p.key, 'report/' + challenge, {
          nonce, data: snapshot(), feedbackIds, acceptanceRev,
          ...(products ? { productRev: products.rev(), productSync: products.takeSyncRequest() } : {})
        }),
        challenge
      )
      if (peer !== p) return
      const response = unseal(p.key, 'change/' + nonce, result)
      // 兼容老版后台直接返回配置或 null，以及新版返回 { change, feedback?, acceptance? }。
      const isEnvelope = response !== null && typeof response === 'object' && (
        'change' in response || Array.isArray(response.feedback) || response.acceptance !== undefined || response.replyBook !== undefined
      )
      const change: Change | null = isEnvelope ? (response.change ?? null) : response
      const wasOnline = online
      online = true
      const supportsMedia = isEnvelope && response.mediaVersion === 1
      if (!wasOnline || !!mediaSession !== supportsMedia) notifyPeerState(supportsMedia)
      if (change && change.id !== ack?.id) {
        try { ack = { id: change.id, result: apply(change) } }
        catch { ack = { id: change.id, result: '保存失败，请检查本机配置' } }
      }
      if (response?.replyBook !== undefined) p.replies.apply(response.replyBook)
      if (Array.isArray(response?.feedback) && feedbackIds?.length) feedback?.updateTracking(response.feedback)
      if (isValidAcceptanceCatalog(response?.acceptance)) acceptance?.updateCatalog(response.acceptance)
      if (products) {
        const status: ProductTableStatus | undefined = response?.productStatus
        products.setStatus(status)
        const table = cleanProductTable(response?.products)
        if (table) products.apply(table, status?.syncedAt ?? Date.now())
      }
    } catch {
      if (peer === p) {
        const wasOnline = online
        online = false
        if (wasOnline) notifyPeerState()
      }
    } finally {
      if (peer === p) timer = setTimeout(() => void poll(p), 5000)
    }
  }
  function stop() {
    clearTimeout(timer)
    peer = undefined
    online = false
    ack = undefined
    notifyPeerState()
  }
  try {
    if (existsSync(file)) {
      const p = pair(o.storage.decryptString(readFileSync(file)))
      peer = { ...p, replies: createReplyBookCache(o.dir, p, 'restart') }
      notifyPeerState()
      void poll(peer)
    }
  } catch { /* 不能解密时保持断开 */ }
  function manage(code?: string) {
    if (code === '') {
      rmSync(file, { force: true })
      stop()
    } else if (code !== undefined) {
      if (typeof code !== 'string' || code.length > 100 || peer) throw new Error('请先解除原配对或检查配对码')
      const p = pair(code)
      if (!o.storage.isEncryptionAvailable()) throw new Error('不能加密保存配对信息')
      const replies = createReplyBookCache(o.dir, p, 'pair')
      writeFileSync(file + '.tmp', o.storage.encryptString(code), { mode: 0o600 })
      renameSync(file + '.tmp', file)
      peer = { ...p, replies }
      notifyPeerState()
      void poll(peer)
    }
    return { address: peer?.ip ?? '', online }
  }
  return { manage, stop, snapshot, apply, getReplyBook, replyBookStatus, imageRelay, acceptanceRelay, probeRelay, getMediaPeer, getPeerIp: () => peer?.ip }
}
