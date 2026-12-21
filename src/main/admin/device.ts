import { createHash, randomUUID } from 'node:crypto'
import { existsSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { EngineState } from '@shared/types'
import { isDeepSeek } from '@shared/deepseek'
import { scrubText } from '../backup/scrub'
import type { ModelApiStore, SafeStorageLike } from '../config/modelApi'
import { DEFAULT_COMMENT_REPLY, KNOWLEDGE_MAX_CHARS, COMMENT_REPLY_RANGES } from '../config/sanitize'
import type { ConfigStore } from '../config/store'
import type { FeedbackService } from '../feedback/service'
import {
  LIMIT, PORT, pair, seal, unseal,
  type AcceptanceCatalogWire, type AcceptanceReceipt, type AcceptanceResultReport,
  type FeedbackImageReport, type ImageReceipt
} from './wire'

interface DeviceOptions {
  dir: string
  version: string
  config: ConfigStore
  modelApi: ModelApiStore
  storage: SafeStorageLike
  state: () => EngineState
  editing: () => boolean
  secrets: () => string[]
  usage: () => unknown
  feedback?: () => Pick<FeedbackService, 'trackingIds' | 'updateTracking'> | undefined
  acceptance?: () => {
    catalogRev(): string
    updateCatalog(catalog: AcceptanceCatalogWire): void
    setPeerState(state: { paired: boolean; online: boolean }): void
  } | undefined
}
type Change = {
  id: string; revision: string; kind: string; key?: string; model: string; intentModel: string; thinking: boolean
  knowledge: string; source: 'answers' | 'model'; minIntervalSec: number; maxPerSession: number
}
export function createDevice(o: DeviceOptions) {
  const file = join(o.dir, 'admin-pair.bin')
  let peer: ReturnType<typeof pair> | undefined
  let online = false
  let timer: ReturnType<typeof setTimeout> | undefined
  let ack: { id: string; result: string } | undefined
  const instance = randomUUID()
  let generation = 0
  o.modelApi.subscribe(() => generation++)
  o.config.subscribe(() => generation++)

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
    return {
      ...data, revision: createHash('sha256').update(JSON.stringify([instance, generation, data])).digest('hex'),
      version: o.version, live: state.liveStartedAt !== undefined, editing: o.editing(), mode: state.mode,
      alerts: state.alerts.slice(-8).map(a => ({ at: a.at, code: a.code, message: scrubText(a.message, secrets).slice(0, 200) })),
      usage: o.usage(), ack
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

  function notifyPeerState() {
    o.acceptance?.()?.setPeerState({ paired: !!peer, online })
  }

  function connection(p: NonNullable<typeof peer>, timeout: number, extraHeader?: 'X-Feedback-Image' | 'X-Acceptance-Result') {
    const url = 'http://' + p.ip + ':' + PORT + '/' + p.id
    const signal = AbortSignal.timeout(timeout)
    return async (body?: string, challenge?: string) => {
      const headers: Record<string, string> = {}
      if (challenge) headers['X-Challenge'] = challenge
      if (extraHeader && body) headers[extraHeader] = '1'
      const res = await fetch(url, { signal, headers, method: body ? 'POST' : 'GET', body, redirect: 'error', cache: 'no-store' })
      if (!res.ok || !res.headers.has('content-length') || Number(res.headers.get('content-length')) > LIMIT) {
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
      const result = await request(
        seal(p.key, 'report/' + challenge, { nonce, data: snapshot(), feedbackIds, acceptanceRev }),
        challenge
      )
      if (peer !== p) return
      const response = unseal(p.key, 'change/' + nonce, result)
      // 兼容老版后台直接返回配置或 null，以及新版返回 { change, feedback?, acceptance? }。
      const isEnvelope = response !== null && typeof response === 'object' && ('change' in response || Array.isArray(response.feedback) || response.acceptance !== undefined)
      const change: Change | null = isEnvelope ? (response.change ?? null) : response
      const wasOnline = online
      online = true
      if (!wasOnline) notifyPeerState()
      if (change && change.id !== ack?.id) {
        try { ack = { id: change.id, result: apply(change) } }
        catch { ack = { id: change.id, result: '保存失败，请检查本机配置' } }
      }
      if (Array.isArray(response?.feedback) && feedbackIds?.length) feedback?.updateTracking(response.feedback)
      if (isValidAcceptanceCatalog(response?.acceptance)) acceptance?.updateCatalog(response.acceptance)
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
      peer = pair(o.storage.decryptString(readFileSync(file)))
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
      writeFileSync(file + '.tmp', o.storage.encryptString(code), { mode: 0o600 })
      renameSync(file + '.tmp', file)
      peer = p
      notifyPeerState()
      void poll(p)
    }
    return { address: peer?.ip ?? '', online }
  }
  return { manage, stop, snapshot, apply, imageRelay, acceptanceRelay }
}
