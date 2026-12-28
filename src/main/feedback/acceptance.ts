/**
 * 测试验收（RD-0061）客户端主进程服务：不直接依赖 Electron，可独立单测。
 *
 * 职责：
 * - 持久化缓存 Mac 管理后台下发的脱敏 RD 验收清单（acceptance-catalog.json）与本机提交记录（acceptance-results.json）；
 * - 校验并保存运营提交的实际测试结果，落盘与发送前统一抹除密钥；
 * - 测试失败时可选联动现有反馈通道提交脱敏日志与截图，并绑定 feedbackId；
 * - 经配对的 Mac 管理后台加密通道同步到飞书，支持离线排队、上线自动补传、周期重试与手动重试；
 * - 未配对时生成脱敏纯文本兜底供复制。
 */
import { randomUUID } from 'node:crypto'
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  ACCEPTANCE_NOTE_MAX,
  ACCEPTANCE_OUTCOME_LABELS,
  isValidAcceptanceOutcome,
  isValidRdId,
  type AcceptanceAttachFeedback,
  type AcceptanceCatalog,
  type AcceptanceRdItem,
  type AcceptanceState,
  type AcceptanceSubmitInput,
  type AcceptanceSubmitResult,
  type AcceptanceSyncStatus,
  type AcceptanceTestResult
} from '@shared/acceptance'
import type { FeedbackInput, FeedbackRecord, FeedbackResult, FeedbackSectionId } from '@shared/feedback'
import type { AcceptanceReceipt, AcceptanceResultReport } from '../admin/wire'
import { scrubSecrets } from './redact'
import { dateTime } from './report'

export const ACCEPTANCE_RETENTION_MS = 90 * 24 * 60 * 60_000
const DEFAULT_RETRY_MS = 30_000
const CATALOG_FILE = 'acceptance-catalog.json'
const RESULTS_FILE = 'acceptance-results.json'
const MAX_CATALOG_ITEMS = 500
const MAX_FEEDBACK_DESCRIPTION = 2000
const VALID_SECTIONS = new Set<FeedbackSectionId>(['basic', 'alerts', 'log', 'errors', 'speech'])

const SYNC_STATUS_LABELS: Record<AcceptanceSyncStatus, string> = {
  synced: '已同步飞书',
  pending: '待自动同步',
  failed: '同步失败',
  localOnly: '仅本机保存（未配对 Mac 后台）'
}

export interface AcceptanceRelay {
  peerId(): string | undefined
  send(peerId: string, report: AcceptanceResultReport): Promise<AcceptanceReceipt>
}

export interface AcceptanceServiceOptions {
  dir: string
  version: string
  relay?: AcceptanceRelay
  submitFeedback?: (input: FeedbackInput) => Promise<FeedbackResult & { record?: FeedbackRecord }>
  secrets?: () => string[]
  onChange?: (state: AcceptanceState) => void
  now?: () => number
  retryMs?: number
}

export interface AcceptanceService {
  catalogRev(): string
  updateCatalog(catalog: AcceptanceCatalog): void
  setPeerState(peer: { paired: boolean; online: boolean }): void
  getState(): AcceptanceState
  submit(raw: unknown): Promise<AcceptanceSubmitResult>
  retry(submissionId: string): Promise<FeedbackResult>
  formatText(submissionId: string): string
  start(): void
  stop(): void
  /** 等待当前进行中的投递与队列刷新结束（测试用） */
  settled(): Promise<void>
}

const isRecord = (v: unknown): v is Record<string, unknown> => Boolean(v) && typeof v === 'object' && !Array.isArray(v)
const isSyncStatus = (v: unknown): v is AcceptanceSyncStatus =>
  v === 'synced' || v === 'pending' || v === 'failed' || v === 'localOnly'

function sanitizeRdItem(raw: unknown): AcceptanceRdItem | undefined {
  if (!isRecord(raw) || !isValidRdId(raw['rdId'])) return undefined
  const title = typeof raw['title'] === 'string' ? raw['title'].trim().slice(0, 200) : ''
  if (!title) return undefined
  const rdId = raw['rdId'].trim()
  const type = typeof raw['type'] === 'string' ? raw['type'].trim().slice(0, 64) : ''
  const priority = typeof raw['priority'] === 'string' && raw['priority'].trim() ? raw['priority'].trim().slice(0, 32) : undefined
  const status = typeof raw['status'] === 'string' ? raw['status'].trim().slice(0, 64) : ''
  const versions = new Set<string>()
  if (Array.isArray(raw['releaseVersions'])) {
    for (const v of raw['releaseVersions']) {
      if (typeof v !== 'string') continue
      const trimmed = v.trim().slice(0, 64)
      if (trimmed) versions.add(trimmed)
      if (versions.size >= 32) break
    }
  }
  const acceptanceCriteria = typeof raw['acceptanceCriteria'] === 'string' ? raw['acceptanceCriteria'].trim().slice(0, 4000) : ''
  const updatedAt = typeof raw['updatedAt'] === 'string' ? raw['updatedAt'].trim().slice(0, 64) : ''
  let latestResult: AcceptanceRdItem['latestResult']
  if (isRecord(raw['latestResult'])) {
    const summary = typeof raw['latestResult']['summary'] === 'string' ? raw['latestResult']['summary'].trim().slice(0, 1000) : ''
    const latestAt = typeof raw['latestResult']['updatedAt'] === 'string' ? raw['latestResult']['updatedAt'].trim().slice(0, 64) : ''
    if (summary) latestResult = { summary, updatedAt: latestAt }
  }
  return {
    rdId,
    title,
    type,
    ...(priority ? { priority } : {}),
    status,
    releaseVersions: [...versions],
    acceptanceCriteria,
    ...(latestResult ? { latestResult } : {}),
    ...(raw['stale'] === 'old' || raw['stale'] === 'unreleased' ? { stale: raw['stale'] } : {}),
    updatedAt
  }
}

function sanitizeCatalog(raw: unknown): AcceptanceCatalog | undefined {
  if (!isRecord(raw)) return undefined
  if (typeof raw['rev'] !== 'string') return undefined
  const syncedAt = raw['syncedAt']
  if (typeof syncedAt !== 'number' || !Number.isFinite(syncedAt)) return undefined
  if (!Array.isArray(raw['items'])) return undefined
  const rev = raw['rev'].trim().slice(0, 128)
  const seen = new Set<string>()
  const items: AcceptanceRdItem[] = []
  for (const entry of raw['items']) {
    const item = sanitizeRdItem(entry)
    if (!item || seen.has(item.rdId)) continue
    seen.add(item.rdId)
    items.push(item)
    if (items.length >= MAX_CATALOG_ITEMS) break
  }
  return { rev, syncedAt, items }
}

function sanitizeSubmission(raw: unknown, secrets: readonly string[]): AcceptanceTestResult | undefined {
  if (!isRecord(raw)) return undefined
  const submissionId = typeof raw['submissionId'] === 'string' ? raw['submissionId'].trim().slice(0, 128) : ''
  if (!submissionId || !isValidRdId(raw['rdId']) || !isValidAcceptanceOutcome(raw['outcome'])) return undefined
  const appVersion = typeof raw['appVersion'] === 'string' ? raw['appVersion'].trim().slice(0, 64) : ''
  const testedAt = raw['testedAt']
  if (typeof testedAt !== 'number' || !Number.isFinite(testedAt)) return undefined
  const syncStatus = raw['syncStatus']
  if (!isSyncStatus(syncStatus)) return undefined
  const rawNote = typeof raw['note'] === 'string' ? raw['note'].trim() : ''
  const note = scrubSecrets(rawNote, secrets).slice(0, ACCEPTANCE_NOTE_MAX)
  const feedbackId = typeof raw['feedbackId'] === 'string' && raw['feedbackId'].trim() ? raw['feedbackId'].trim().slice(0, 128) : undefined
  const syncedAt = typeof raw['syncedAt'] === 'number' && Number.isFinite(raw['syncedAt']) ? raw['syncedAt'] : undefined
  const syncError =
    typeof raw['syncError'] === 'string' && raw['syncError'].trim()
      ? scrubSecrets(raw['syncError'].trim(), secrets).slice(0, 300)
      : undefined
  return {
    submissionId,
    rdId: raw['rdId'].trim(),
    outcome: raw['outcome'],
    appVersion,
    testedAt,
    note,
    ...(feedbackId ? { feedbackId } : {}),
    syncStatus,
    ...(syncedAt !== undefined ? { syncedAt } : {}),
    ...(syncError ? { syncError } : {})
  }
}

function writeJsonAtomic(dir: string, file: string, data: unknown): void {
  mkdirSync(dir, { recursive: true })
  const tmp = `${file}.tmp`
  writeFileSync(tmp, JSON.stringify(data), 'utf8')
  renameSync(tmp, file)
}

export function createAcceptanceService(options: AcceptanceServiceOptions): AcceptanceService {
  const now = options.now ?? Date.now
  const retryMs = options.retryMs ?? DEFAULT_RETRY_MS
  const getSecrets = (): string[] => options.secrets?.() ?? []
  const catalogFile = join(options.dir, CATALOG_FILE)
  const resultsFile = join(options.dir, RESULTS_FILE)

  let catalog: AcceptanceCatalog | undefined
  const submissions = new Map<string, AcceptanceTestResult>()
  const order = new Map<string, number>()
  let nextSeq = 0
  let paired = Boolean(options.relay?.peerId())
  let adminOnline = false
  let stopped = false
  let timer: NodeJS.Timeout | undefined

  const inFlight = new Set<string>()
  const activeTasks = new Set<Promise<void>>()
  let flushing: Promise<void> | undefined
  let rescanNeeded = false

  const track = <T>(p: Promise<T>): Promise<T> => {
    const done = p.then(
      () => undefined,
      () => undefined
    )
    activeTasks.add(done)
    void done.finally(() => activeTasks.delete(done))
    return p
  }

  const saveCatalog = (): void => {
    if (!catalog) return
    try {
      writeJsonAtomic(options.dir, catalogFile, { ...catalog, savedBy: options.version })
    } catch {
      // 磁盘暂不可写时保留内存快照，等待下次更新重试落盘
    }
  }

  const saveResults = (): void => {
    try {
      writeJsonAtomic(options.dir, resultsFile, [...submissions.values()])
    } catch {
      // 磁盘暂不可写时不中断主进程
    }
  }

  const cleanMessage = (msg: unknown): string | undefined => {
    if (typeof msg !== 'string') return undefined
    const cleaned = scrubSecrets(msg.trim(), getSecrets()).slice(0, 300)
    return cleaned || undefined
  }

  const pruneExpired = (): boolean => {
    const cutoff = now() - ACCEPTANCE_RETENTION_MS
    let pruned = false
    for (const [id, rec] of submissions) {
      if (rec.syncStatus !== 'pending' && rec.testedAt < cutoff) {
        submissions.delete(id)
        order.delete(id)
        pruned = true
      }
    }
    return pruned
  }

  const loadFromDisk = (): void => {
    try {
      const saved: unknown = JSON.parse(readFileSync(catalogFile, 'utf8'))
      catalog = sanitizeCatalog(saved)
      // 换过软件版本就不认存下来的 rev：上一版会丢掉它不认识的字段，要让后台重发一次
      if (catalog && isRecord(saved) && saved['savedBy'] !== options.version) catalog.rev = ''
    } catch {
      catalog = undefined
    }
    try {
      const parsed: unknown = JSON.parse(readFileSync(resultsFile, 'utf8'))
      const list = Array.isArray(parsed)
        ? parsed
        : isRecord(parsed) && Array.isArray(parsed['submissions'])
          ? parsed['submissions']
          : []
      const secrets = getSecrets()
      const cutoff = now() - ACCEPTANCE_RETENTION_MS
      let pruned = false
      for (const entry of list) {
        const item = sanitizeSubmission(entry, secrets)
        if (!item || submissions.has(item.submissionId)) continue
        if (item.syncStatus !== 'pending' && item.testedAt < cutoff) {
          pruned = true
          continue
        }
        submissions.set(item.submissionId, item)
        order.set(item.submissionId, nextSeq++)
      }
      if (pruned) saveResults()
    } catch {
      // 首次使用或文件损坏时从空记录开始
    }
  }

  const getState = (): AcceptanceState => ({
    appVersion: options.version,
    paired,
    adminOnline,
    ...(catalog ? { syncedAt: catalog.syncedAt } : {}),
    items: catalog ? structuredClone(catalog.items) : [],
    submissions: [...submissions.values()]
      .sort((a, b) => b.testedAt - a.testedAt || (order.get(b.submissionId) ?? 0) - (order.get(a.submissionId) ?? 0))
      .map((s) => ({ ...s }))
  })

  const emit = (): void => {
    if (!stopped) options.onChange?.(getState())
  }

  const applyCatalog = (incoming: unknown): boolean => {
    const next = sanitizeCatalog(incoming)
    if (!next) return false
    if (catalog && catalog.rev === next.rev && catalog.syncedAt === next.syncedAt) return false
    catalog = next
    saveCatalog()
    return true
  }

  const deliver = (submissionId: string): Promise<void> =>
    track(
      (async () => {
        const rec = submissions.get(submissionId)
        if (!rec || rec.syncStatus === 'synced' || inFlight.has(submissionId)) return
        const peerId = options.relay?.peerId()
        if (!options.relay || !peerId) {
          if (rec.syncStatus !== 'localOnly') {
            rec.syncStatus = 'localOnly'
            delete rec.syncError
            saveResults()
            emit()
          }
          return
        }

        inFlight.add(submissionId)
        try {
          const report: AcceptanceResultReport = {
            submissionId: rec.submissionId,
            rdId: rec.rdId,
            outcome: rec.outcome,
            appVersion: rec.appVersion,
            testedAt: rec.testedAt,
            note: scrubSecrets(rec.note, getSecrets()),
            ...(rec.feedbackId ? { feedbackId: rec.feedbackId } : {})
          }
          const receipt = await options.relay.send(peerId, report)
          if (receipt?.status === 'synced') {
            rec.syncStatus = 'synced'
            rec.syncedAt = now()
            delete rec.syncError
            saveResults()
            if (receipt.catalog) applyCatalog(receipt.catalog)
            emit()
          } else if (receipt?.status === 'waiting') {
            rec.syncStatus = 'pending'
            rec.syncError = cleanMessage(receipt.message) || 'Mac 后台暂忙，稍后自动重试'
            saveResults()
            emit()
          } else if (receipt?.status === 'failed') {
            rec.syncStatus = 'failed'
            rec.syncError = cleanMessage(receipt.message) || '同步失败'
            saveResults()
            emit()
          } else {
            rec.syncStatus = 'pending'
            rec.syncError = '收到异常同步回执，稍后自动重试'
            saveResults()
            emit()
          }
        } catch {
          rec.syncStatus = 'pending'
          rec.syncError = '暂未连上已配对的 Mac 管理后台，连上后自动同步'
          saveResults()
          emit()
        } finally {
          inFlight.delete(submissionId)
        }
      })()
    )

  const flushPending = (): Promise<void> => {
    if (stopped) return Promise.resolve()
    if (flushing) {
      rescanNeeded = true
      return flushing
    }
    const run = track(
      (async () => {
        try {
          do {
            rescanNeeded = false
            if (stopped) break
            if (pruneExpired()) {
              saveResults()
              emit()
            }
            const peerId = options.relay?.peerId()
            if (!options.relay || !peerId) break

            // 已配对时，将此前离线本机保存的记录自动升级为待同步
            let upgraded = false
            for (const rec of submissions.values()) {
              if (rec.syncStatus === 'localOnly') {
                rec.syncStatus = 'pending'
                delete rec.syncError
                upgraded = true
              }
            }
            if (upgraded) {
              saveResults()
              emit()
            }

            const queue = [...submissions.values()]
              .filter((r) => r.syncStatus === 'pending' && !inFlight.has(r.submissionId))
              .sort((a, b) => a.testedAt - b.testedAt || (order.get(a.submissionId) ?? 0) - (order.get(b.submissionId) ?? 0))

            for (const rec of queue) {
              if (stopped || !options.relay?.peerId()) break
              await deliver(rec.submissionId)
            }
          } while (rescanNeeded && !stopped)
        } finally {
          flushing = undefined
        }
      })()
    )
    flushing = run
    return run
  }

  loadFromDisk()

  return {
    catalogRev: () => catalog?.rev ?? '',

    updateCatalog(incoming) {
      if (applyCatalog(incoming)) emit()
    },

    setPeerState(peer) {
      const nextPaired = Boolean(peer?.paired)
      const nextOnline = nextPaired && Boolean(peer?.online)
      const changed = nextPaired !== paired || nextOnline !== adminOnline
      const becameOnline = !adminOnline && nextOnline
      paired = nextPaired
      adminOnline = nextOnline
      if (changed) emit()
      if (becameOnline && !stopped) void flushPending()
    },

    getState,

    async submit(raw) {
      const input = (isRecord(raw) ? raw : {}) as Partial<Record<keyof AcceptanceSubmitInput, unknown>>
      if (!isValidRdId(input.rdId)) {
        return { ok: false, message: '请选择或填写有效的 RD 编号（如 RD-0061）' }
      }
      if (!isValidAcceptanceOutcome(input.outcome)) {
        return { ok: false, message: '请选择有效的测试结果' }
      }
      if (input.note !== undefined && typeof input.note !== 'string') {
        return { ok: false, message: '测试说明格式不正确' }
      }
      const rawNote = typeof input.note === 'string' ? input.note.trim() : ''
      if (rawNote.length > ACCEPTANCE_NOTE_MAX) {
        return { ok: false, message: `测试说明最多 ${ACCEPTANCE_NOTE_MAX} 个字` }
      }
      const rdId = input.rdId.trim()
      const outcome = input.outcome
      const note = scrubSecrets(rawNote, getSecrets()).trim().slice(0, ACCEPTANCE_NOTE_MAX)
      if ((outcome === 'failed' || outcome === 'retest') && !note) {
        return {
          ok: false,
          message: outcome === 'failed' ? '测试失败时请填写具体现象或原因说明' : '待复测时请填写需要复测的原因说明'
        }
      }

      let feedbackRecord: FeedbackRecord | undefined
      if (input.attachFeedback !== undefined) {
        if (!isRecord(input.attachFeedback)) {
          return { ok: false, message: '附带的反馈信息格式不正确' }
        }
        if (!options.submitFeedback) {
          return { ok: false, message: '当前未启用反馈联动，请取消勾选附带日志与截图后重试' }
        }
        const af = input.attachFeedback as Partial<Record<keyof AcceptanceAttachFeedback, unknown>>
        const feedbackInput: FeedbackInput = {
          kind: 'bug',
          description: `[${rdId} 测试失败 · v${options.version}] ${note}`.trim().slice(0, MAX_FEEDBACK_DESCRIPTION),
          ...(typeof af.doing === 'string' ? { doing: af.doing } : {}),
          ...(typeof af.happenedAt === 'number' && Number.isFinite(af.happenedAt) ? { happenedAt: af.happenedAt } : {}),
          imageIds: Array.isArray(af.imageIds) ? af.imageIds.map(String) : [],
          ...(typeof af.sendGroupImages === 'boolean' ? { sendGroupImages: af.sendGroupImages } : {}),
          ...(typeof af.previewId === 'string' ? { previewId: af.previewId } : {}),
          sections: Array.isArray(af.sections)
            ? af.sections.filter((s): s is FeedbackSectionId => typeof s === 'string' && VALID_SECTIONS.has(s as FeedbackSectionId))
            : []
        }
        try {
          const fb = await options.submitFeedback(feedbackInput)
          if (!fb.ok || !fb.record) {
            return { ok: false, message: fb.message || '关联反馈提交失败，请核对日志预览或截图后重试' }
          }
          feedbackRecord = fb.record
        } catch (err) {
          const msg = cleanMessage(err instanceof Error ? err.message : String(err))
          return { ok: false, message: msg ? `关联反馈提交失败：${msg}` : '关联反馈提交失败，请重试' }
        }
      }

      const hasPeer = Boolean(options.relay?.peerId())
      const submissionId = randomUUID()
      const record: AcceptanceTestResult = {
        submissionId,
        rdId,
        outcome,
        appVersion: options.version,
        testedAt: now(),
        note,
        ...(feedbackRecord ? { feedbackId: feedbackRecord.id } : {}),
        syncStatus: hasPeer ? 'pending' : 'localOnly'
      }
      submissions.set(submissionId, record)
      order.set(submissionId, nextSeq++)
      saveResults()
      emit()

      if (hasPeer) {
        await deliver(submissionId)
      }

      const latest = submissions.get(submissionId) ?? record
      return {
        ok: true,
        submission: { ...latest },
        ...(feedbackRecord ? { feedbackRecord } : {})
      }
    },

    async retry(submissionId) {
      const id = typeof submissionId === 'string' ? submissionId.trim() : ''
      const rec = submissions.get(id)
      if (!rec) return { ok: false, message: '找不到这条测试记录' }
      if (rec.syncStatus === 'synced') return { ok: true, message: '这条测试结果已同步到飞书' }
      if (inFlight.has(id)) return { ok: false, message: '正在同步中，请稍候' }
      if (!options.relay?.peerId()) {
        return { ok: false, message: '尚未配对 Mac 管理后台，可先复制测试结果或配对后自动同步' }
      }
      await deliver(id)
      const after = submissions.get(id)
      if (after?.syncStatus === 'synced') return { ok: true }
      return { ok: false, message: after?.syncError || '同步未完成，请稍后重试' }
    },

    formatText(submissionId) {
      const id = typeof submissionId === 'string' ? submissionId.trim() : ''
      const rec = submissions.get(id)
      if (!rec) return ''
      const secrets = getSecrets()
      const item = catalog?.items.find((x) => x.rdId === rec.rdId)
      const title = item?.title ? scrubSecrets(item.title, secrets) : ''
      const note = scrubSecrets(rec.note, secrets).trim()
      const lines = [
        `【测试验收】${rec.rdId}${title ? ` ${title}` : ''}`,
        `测试结果：${ACCEPTANCE_OUTCOME_LABELS[rec.outcome]}`,
        `客户端版本：v${rec.appVersion}`,
        `测试时间：${dateTime(rec.testedAt)}`,
        `测试说明：${note || '（无）'}`,
        ...(rec.feedbackId ? [`关联反馈编号：${rec.feedbackId}`] : []),
        `同步状态：${SYNC_STATUS_LABELS[rec.syncStatus]}${rec.syncedAt ? `（${dateTime(rec.syncedAt)}）` : ''}`
      ]
      return lines.join('\n')
    },

    start() {
      stopped = false
      if (timer) clearInterval(timer)
      timer = setInterval(() => {
        void flushPending()
      }, retryMs)
      timer.unref?.()
    },

    stop() {
      stopped = true
      if (timer) {
        clearInterval(timer)
        timer = undefined
      }
    },

    async settled() {
      while (activeTasks.size > 0) {
        await Promise.allSettled([...activeTasks])
      }
    }
  }
}
