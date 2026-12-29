/**
 * 云端备份的总控（不依赖 Electron，都从外面传进来）。
 *
 * 什么时候传：只在“真实百应页面 + 开关开着 + 填全了 + 正在直播（引擎的 liveStartedAt 有值）”时收集。
 * 假页面模式、自动化测试（realPage 为 false）什么都不做，一个请求也不发。没开播不收集、不上传；
 * 例外只有两种：上一场没传完的补传，和运营点“测试上传”。
 *
 * 怎么传：
 * - 每场直播在云端一个目录：前缀/日期/设备名/开始时间/，里面每类记录一个文件（操作日志.jsonl、话术记录.csv……）。
 * - 用 OSS 的追加写（AppendObject）：每 15 秒把新内容接到文件后面。选它不选“按序号分片”的理由：
 *   一场十小时的直播分片会有上万个小文件，没法直接看；追加写每类只有一个文件，直播中随时能在控制台里打开看到最新内容。
 *   追加写自带“位置”校验：位置对不上就写不进去，正好用来保证不重复。
 * - 新内容先进本机队列（queue.ts），再按顺序上传；断网时留在队列里，恢复后接着传。
 * - 全部异步、有超时、失败后退避重试（2 秒起，翻倍，最长 5 分钟）；连续失败 3 次出一条告警，不暂停引擎。
 *
 * 不丢不重：
 * - 来自文件的内容以“读到第几个字节”为准，和批文件一起落盘（见 queue.ts）。
 * - 追加写成功、但没来得及记下来就断了：重传同一批时云端说“位置对不上，现在长度是 N”，
 *   N 正好等于“上次位置 + 这一批的长度”就说明已经写进去了，不再写第二遍。
 * - 云端的文件被人删了或换了：换一段新文件接着写（操作日志.第2段.jsonl），不覆盖。
 *
 * 安全：
 * - 每场先只传“场次信息”这一个小文件，然后不带签名去读它：读得到说明这个位置公开可读，立刻停止上传并告警。
 * - 上传前把密钥抹掉（scrub.ts）。不传音频、素材文件、Cookie、登录信息。
 */
import type { EngineState } from '@shared/types'
import { createOssClient, type FetchLike, type OssClient, type OssCredentials } from './oss'
import { createBackupQueue, newStreamState, type BackupQueue, type ChunkRef, type SessionState } from './queue'
import { dropQuery, scrubText, stripSecretFields } from './scrub'
import type { BackupSettingsStore } from './settings'
import { dayKey, findLogOffset, listLogFiles, readNew, routeLogLines, splitByLines } from './tail'
import { INFO_OBJECT, STREAMS, STREAM_IDS, streamObjectName, type BackupPhase, type BackupStatus, type BackupTestResult, type StreamId } from './types'

export interface BackupErrorInput {
  /** main 主进程 / window 我们自己的界面窗口 / page 百应页面 / backup 备份自己 */
  source: 'main' | 'window' | 'page' | 'backup'
  /** error console.error；uncaught 未捕获异常；rejection 没人接的 Promise 错误；crash 进程崩溃 */
  level: 'error' | 'uncaught' | 'rejection' | 'crash'
  message: string
  detail?: string
  /** 哪个窗口 */
  where?: string
  /** 马上落盘（软件快要退出了） */
  fatal?: boolean
}

export interface CloudBackupOptions {
  /** 本机排队目录：join(app.getPath('userData'), 'backup-queue') */
  queueDir: string
  settings: Pick<BackupSettingsStore, 'getStatus' | 'getCredentials' | 'getSecrets'>
  /** 是不是对着真实的百应页面。假页面模式、自动化测试传 false：什么都不做、不连网 */
  realPage: boolean
  sources: {
    /** 操作日志目录（createLogStore 的 dir） */
    logDir: string
    /** 话术记录现在在写的文件：() => transcript.getInfo()?.path */
    transcriptFile?: () => string | undefined
    /** 评论记录现在在写的文件：() => recorder.getInfo()?.path */
    commentFile?: () => string | undefined
  }
  /** 本场配置（会去掉一切像密钥的字段） */
  getConfig?: () => unknown
  /** 每分钟一次的运行情况：内存、各模块状态 */
  getRuntime?: () => Record<string, unknown>
  /** 场次开始时记一次的环境：系统版本、屏幕和缩放 */
  getEnvironment?: () => Record<string, unknown>
  /** 别的模块的密钥原文（语音服务、回复模型），上传前从文字里抹掉 */
  extraSecrets?: () => string[]
  appVersion?: string
  /** 连续失败、位置公开可读时出一条告警（不打断、不暂停引擎）；message 不含密钥 */
  onAlert?: (message: string) => void
  /** 恢复正常，可以把告警撤掉 */
  onRecovered?: () => void
  client?: OssClient
  fetch?: FetchLike
  now?: () => number
  /** 多久收集一批，默认 15 秒 */
  collectMs?: number
  /** 开播后多久收第一批，默认 3 秒 */
  firstCollectMs?: number
  /** 运行情况多久记一条，默认 60 秒 */
  snapshotMs?: number
  /** 内存里攒够多少字节就不等定时器、马上收一批，默认 256 KB */
  flushBytes?: number
  /** 一批最大多少字节，默认 1 MB */
  maxChunkBytes?: number
  /** 本机排队上限，默认 200 MB */
  maxQueueBytes?: number
  /** 下播后等多久再收尾（等话术、评论把最后几行写完），默认 5 秒 */
  endDelayMs?: number
  /** 软件关掉多久以内重开算同一场，默认 30 分钟（和话术、评论记录一样） */
  resumeWindowMs?: number
  /** 操作日志带上开播前多久的，默认 10 分钟 */
  logLeadMs?: number
  /** 连续失败几次告警，默认 3 */
  alertAfter?: number
  /** 排队里的场次最多留多久，默认 7 天 */
  expireMs?: number
  /** 单次请求超时，默认 20 秒 */
  timeoutMs?: number
  /** 重试间隔上限，默认 5 分钟 */
  maxBackoffMs?: number
}

export interface CloudBackup {
  /** 启动时调一次：整理上一场没传完的，开始补传 */
  start(): void
  /** 引擎状态变了就调（engine.subscribe）：靠它知道开播、下播、暂停、告警 */
  observe(state: EngineState): void
  /** 开播配置改了（config.subscribe） */
  noteConfigChanged(): void
  /** 记一条报错。没在备份时直接丢掉 */
  recordError(error: BackupErrorInput): void
  /** 备份设置改了：马上按新的来 */
  settingsChanged(): void
  /** 运营点“测试上传” */
  testUpload(): Promise<BackupTestResult>
  getStatus(): BackupStatus
  /** 状态变了就回调；返回取消订阅的函数 */
  onChange(listener: (status: BackupStatus) => void): () => void
  /** 马上把攒着的内容落到本机队列（同步）。退出前、崩溃时调 */
  flushNow(): void
  /** 等上传告一段落（队列传完，或者失败在等重试） */
  settled(): Promise<void>
  /** 退出：落盘、停定时器。不算下播，下次启动接着传 */
  stop(): void
}

const pad = (n: number, w = 2): string => String(n).padStart(w, '0')

export function localTime(at: number): string {
  const d = new Date(at)
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`
}

function sessionIdOf(at: number): string {
  const d = new Date(at)
  return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`
}

const PUBLIC_MESSAGE = '备份位置是公开可读的：不用密钥也能读到里面的文件。已经停止上传。请把这个桶的读写权限改成“私有”，或者换一个私有的桶，然后点“测试上传”'

const SOURCE_LABELS: Record<string, string> = {
  page: '页面读到的开播时间',
  manual: '运营校正的',
  seen: '软件第一次看到开播的时间，可能比真实开播晚'
}
const ENDED_LABELS: Record<NonNullable<SessionState['ended']>['by'], string> = {
  offline: '正常下播',
  recovered: '软件中途关掉或异常退出，之后补传的；下播时间按最后一次活动算',
  disabled: '运营中途关掉了云端备份'
}

/** 运行情况里放的引擎状态摘要 */
function engineSummary(s: EngineState, now: number): Record<string, unknown> {
  return {
    mode: s.mode,
    ...(s.pausedBy ? { pausedBy: s.pausedBy } : {}),
    levels: s.levels,
    alerts: s.alerts.map((a) => ({ code: a.code, message: a.message, at: a.at })),
    pending: s.pending.length,
    upcoming: s.upcoming.length,
    ...(s.currentExplain ? { currentExplain: s.currentExplain.cartIndex } : {}),
    ...(s.keepExplain ? { keepExplain: { cartIndex: s.keepExplain.cartIndex, count: s.keepExplain.count } } : {}),
    ...(s.onlineCount !== undefined ? { onlineCount: s.onlineCount } : {}),
    ...(s.cart ? { cartRows: s.cart.length } : {}),
    ...(s.cartUpdatedAt !== undefined ? { cartAgeSec: Math.max(0, Math.round((now - s.cartUpdatedAt) / 1000)) } : {}),
    mic: { ok: s.mic.ok, speaking: s.mic.speaking }
  }
}

export function createCloudBackup(options: CloudBackupOptions): CloudBackup {
  const now = options.now ?? (() => Date.now())
  const realPage = options.realPage
  const collectMs = options.collectMs ?? 15_000
  const firstCollectMs = options.firstCollectMs ?? 3_000
  const snapshotMs = options.snapshotMs ?? 60_000
  const flushBytes = options.flushBytes ?? 256 * 1024
  const maxChunkBytes = options.maxChunkBytes ?? 1024 * 1024
  const endDelayMs = options.endDelayMs ?? 5_000
  const resumeWindowMs = options.resumeWindowMs ?? 30 * 60_000
  const logLeadMs = options.logLeadMs ?? 10 * 60_000
  const alertAfter = options.alertAfter ?? 3
  const expireMs = options.expireMs ?? 7 * 24 * 60 * 60_000
  const maxBackoffMs = options.maxBackoffMs ?? 5 * 60_000
  const client = options.client ?? createOssClient({ fetch: options.fetch, now, timeoutMs: options.timeoutMs })

  /** 假页面模式下连队列目录都不碰 */
  let queue: BackupQueue | undefined
  const getQueue = (): BackupQueue | undefined => {
    if (!realPage) return undefined
    if (!queue) {
      try {
        queue = createBackupQueue({ dir: options.queueDir, maxBytes: options.maxQueueBytes })
      } catch {
        queue = undefined
      }
    }
    return queue
  }

  let stopped = false
  let live: { at: number; source?: string } | undefined
  let active: SessionState | undefined
  let lastEngine: EngineState | undefined
  /** 内存里攒着的行（运行情况、报错、本场配置） */
  const buffers: Record<'runtime' | 'errors' | 'config', string[]> = { runtime: [], errors: [], config: [] }
  let bufferedBytes = 0
  let collecting = false
  let collectTimer: ReturnType<typeof setInterval> | undefined
  let firstTimer: ReturnType<typeof setTimeout> | undefined
  let snapshotTimer: ReturnType<typeof setInterval> | undefined
  const finalizeTimers = new Map<string, ReturnType<typeof setTimeout>>()
  /** 下播的那一刻（收尾要等几秒，下播时间不能记成收尾的时间） */
  const endedAtById = new Map<string, number>()
  let resumeTimer: ReturnType<typeof setTimeout> | undefined
  // 报错限流：一分钟最多 200 条
  let errorWindowStart = 0
  let errorCount = 0
  let errorSkipped = 0

  // 上传
  let pumping: Promise<void> | undefined
  let retryTimer: ReturnType<typeof setTimeout> | undefined
  let failures = 0
  let lastError: string | undefined
  let lastSuccessAt: number | undefined
  /** 现在挂着的告警说的是哪件事：连续没传上去（通了会补传）/ 位置公开可读（已经停了，不会自己补传） */
  let alerted: 'retrying' | 'public' | undefined
  let publicBlocked = false
  let droppedBytes = 0

  const listeners = new Set<(status: BackupStatus) => void>()
  let lastEmitted = ''

  const attempt = <T>(fn: () => T): T | undefined => {
    try {
      return fn()
    } catch {
      return undefined
    }
  }

  const secrets = (): string[] => [...(attempt(() => options.settings.getSecrets()) ?? []), ...(attempt(() => options.extraSecrets?.() ?? []) ?? [])]

  const enabledNow = (): boolean => {
    if (!realPage) return false
    const st = attempt(() => options.settings.getStatus())
    return Boolean(st?.enabled && st.configured)
  }

  // ---------- 状态 ----------

  const getStatus = (): BackupStatus => {
    const st = attempt(() => options.settings.getStatus())
    const totals = queue?.totals() ?? { bytes: 0, chunks: 0 }
    let phase: BackupPhase
    if (!realPage) phase = 'unavailable'
    else if (!st?.enabled) phase = 'off'
    else if (!st.configured) phase = 'notConfigured'
    else if (publicBlocked || failures >= alertAfter) phase = 'failed'
    else if (failures > 0 || (totals.chunks > 0 && !active) || totals.bytes > 1024 * 1024) phase = 'catchingUp'
    else if (active) phase = 'backingUp'
    else phase = 'idle'
    return {
      phase,
      live: active !== undefined,
      ...(lastSuccessAt !== undefined ? { lastSuccessAt } : {}),
      queuedBytes: totals.bytes,
      queuedChunks: totals.chunks,
      ...(lastError ? { lastError } : {}),
      failures,
      droppedBytes,
      ...(active ? { sessionPath: active.keyPrefix } : {})
    }
  }

  const emit = (): void => {
    if (listeners.size === 0) return
    const status = getStatus()
    const text = JSON.stringify(status)
    if (text === lastEmitted) return
    lastEmitted = text
    for (const l of [...listeners]) attempt(() => l(status))
  }

  // ---------- 往内存里记 ----------

  const pushLine = (stream: 'runtime' | 'errors' | 'config', record: Record<string, unknown>): void => {
    if (!active) return
    let line: string
    try {
      line = JSON.stringify(record) + '\n'
    } catch {
      return
    }
    buffers[stream].push(line)
    bufferedBytes += line.length
    if (bufferedBytes >= flushBytes) collect()
  }

  const snapshot = (): void => {
    if (!active) return
    const at = now()
    pushLine('runtime', {
      type: 'snapshot',
      at,
      time: localTime(at),
      liveMinutes: Math.max(0, Math.round((at - active.liveStartedAt) / 60_000)),
      ...(lastEngine ? { engine: engineSummary(lastEngine, at) } : {}),
      ...(attempt(() => stripSecretFields(options.getRuntime?.() ?? {}) as Record<string, unknown>) ?? {}),
      backup: { queuedBytes: queue?.totals().bytes ?? 0, failures }
    })
  }

  const configSnapshot = (reason: 'start' | 'resume' | 'changed'): void => {
    if (!active || !options.getConfig) return
    const config = attempt(() => stripSecretFields(options.getConfig!()))
    if (config === undefined) return
    const at = now()
    pushLine('config', { at, time: localTime(at), reason, config })
  }

  const event = (name: string, extra: Record<string, unknown> = {}): void => {
    const at = now()
    pushLine('runtime', { type: 'event', at, time: localTime(at), event: name, ...extra })
  }

  // ---------- 收集：源文件和内存 → 本机队列 ----------

  /** 把一场的新内容收进队列。final：下播收尾，连半行也收走；until：操作日志只要不晚于它的 */
  const collectSession = (q: BackupQueue, s: SessionState, opts: { final?: boolean; until?: number; isActive: boolean }): void => {
    const data: Partial<Record<StreamId, Buffer[]>> = {}
    const add = (stream: StreamId, buf: Buffer): void => {
      if (buf.length) (data[stream] ??= []).push(buf)
    }
    const nextOffsets = new Map<string, number>()

    if (opts.isActive) {
      // 新出现的源文件：跨天的操作日志、话术和评论这一场的文件（文件写满换了下一个也认）
      for (const f of listLogFiles(options.sources.logDir, s.logFrom)) {
        const key = `log:${f.day}`
        if (!s.sources[key]) s.sources[key] = { stream: 'log', path: f.path, offset: 0 }
      }
      const track = (stream: 'transcript' | 'comments', get: (() => string | undefined) | undefined): void => {
        const path = attempt(() => get?.())
        if (!path) return
        const key = `${stream}:${path}`
        if (!s.sources[key]) s.sources[key] = { stream, path, offset: 0 }
      }
      track('transcript', options.sources.transcriptFile)
      track('comments', options.sources.commentFile)
    }

    for (const key of Object.keys(s.sources).sort()) {
      const src = s.sources[key]!
      let offset = src.offset
      // 一次最多读 8 MB，剩下的下一批再读（断网很久之后不会一口气占住主进程）
      for (let budget = 8 * 1024 * 1024; budget > 0; ) {
        const r = readNew(src.path, offset, { final: opts.final })
        if (!r || r.data.length === 0) break
        if (src.stream === 'log') {
          const routed = routeLogLines(r.data, opts.until)
          add('log', routed.log)
          add('media', routed.media)
          offset = (r.reset ? 0 : offset) + routed.consumed
          if (routed.finished) break
        } else {
          add(src.stream, r.data)
          offset = r.nextOffset
        }
        budget -= r.data.length
        if (!r.more) break
      }
      if (offset !== src.offset) nextOffsets.set(key, offset)
    }

    if (opts.isActive) {
      for (const stream of ['runtime', 'errors', 'config'] as const) {
        if (buffers[stream].length === 0) continue
        add(stream, Buffer.from(buffers[stream].join(''), 'utf8'))
        buffers[stream] = []
      }
      bufferedBytes = 0
    }

    const known = secrets()
    const items: Array<{ stream: StreamId; data: Buffer }> = []
    for (const stream of STREAM_IDS) {
      const parts = data[stream]
      if (!parts) continue
      const byPattern = stream === 'runtime' || stream === 'errors'
      const text = scrubText(Buffer.concat(parts).toString('utf8'), known, byPattern)
      for (const piece of splitByLines(Buffer.from(text, 'utf8'), maxChunkBytes)) items.push({ stream, data: piece })
    }
    q.addChunks(s, items)
    for (const [key, offset] of nextOffsets) s.sources[key]!.offset = offset
    s.lastActiveAt = Math.max(s.lastActiveAt, opts.until ?? now())
    q.save(s)
  }

  /** 丢了多少还没写进“报错”里。不在丢的当时写：那一行自己也占队列，会把真正的内容接着挤掉；等传得上去了再写一行汇总 */
  let unreportedDrop = { chunks: 0, bytes: 0 }

  const noteDropped = (q: BackupQueue): void => {
    const dropped = q.enforceCap()
    if (dropped.length === 0) return
    const bytes = dropped.reduce((n, d) => n + d.bytes, 0)
    droppedBytes += bytes
    unreportedDrop = { chunks: unreportedDrop.chunks + dropped.length, bytes: unreportedDrop.bytes + bytes }
    // 场次信息里有各文件丢了多少
    for (const d of dropped) {
      const s = q.get(d.sessionId)
      if (s) s.infoDirty = true
    }
  }

  function collect(): void {
    if (collecting || !active) return
    const q = getQueue()
    if (!q) return
    collecting = true
    try {
      collectSession(q, active, { isActive: true })
      noteDropped(q)
    } catch {
      // 磁盘满、文件被占用：这一批没收成，源文件的位置没动，下一批再来
    } finally {
      collecting = false
    }
    emit()
    pump()
  }

  // ---------- 场次 ----------

  const stopSessionTimers = (): void => {
    if (collectTimer) clearInterval(collectTimer)
    if (firstTimer) clearTimeout(firstTimer)
    if (snapshotTimer) clearInterval(snapshotTimer)
    collectTimer = firstTimer = snapshotTimer = undefined
  }

  const startSessionTimers = (): void => {
    stopSessionTimers()
    firstTimer = setTimeout(() => {
      firstTimer = undefined
      collect()
    }, firstCollectMs)
    collectTimer = setInterval(collect, collectMs)
    snapshotTimer = setInterval(snapshot, snapshotMs)
  }

  /** 把一场收尾：最后读一遍源文件、记下播时间、重传场次信息 */
  const finalize = (id: string, by: NonNullable<SessionState['ended']>['by']): void => {
    const timer = finalizeTimers.get(id)
    if (timer) clearTimeout(timer)
    finalizeTimers.delete(id)
    const q = getQueue()
    const s = q?.get(id)
    if (!q || !s || s.ended) return
    const at = by === 'recovered' ? s.lastActiveAt : (endedAtById.get(id) ?? now())
    endedAtById.delete(id)
    try {
      // 补传的那种：操作日志只要到最后一次活动后 1 分钟为止的，后面的不属于这一场
      collectSession(q, s, { final: true, isActive: false, ...(by === 'recovered' ? { until: s.lastActiveAt + 60_000 } : {}) })
    } catch {
      // 收不成也要把这一场结掉
    }
    s.ended = { at, by }
    s.infoDirty = true
    attempt(() => q.save(s))
    attempt(() => noteDropped(q))
    emit()
    pump()
  }

  const newSession = (q: BackupQueue, at: number): SessionState | undefined => {
    const st = options.settings.getStatus()
    const t = now()
    // 页面读到的开播时间可以早于现在（软件开得晚）；离谱的值（比现在晚、早了一天多）按现在算
    const startedAt = at <= t && t - at < 24 * 60 * 60_000 ? at : t
    let id = sessionIdOf(startedAt)
    for (let n = 2; q.get(id); n++) id = `${sessionIdOf(startedAt)}-${n}`
    const d = new Date(startedAt)
    const clock = `${pad(d.getHours())}-${pad(d.getMinutes())}-${pad(d.getSeconds())}${id.length > 15 ? id.slice(15) : ''}`
    const logFrom = startedAt - logLeadMs
    const s: SessionState = {
      v: 1,
      id,
      keyPrefix: `${st.prefix}/${dayKey(startedAt)}/${st.deviceName}/${clock}`,
      startedAt,
      liveStartedAt: at,
      ...(live?.source ? { liveStartSource: live.source } : {}),
      lastActiveAt: t,
      nextSeq: 1,
      logFrom,
      sources: {},
      streams: {},
      about: { 软件版本: options.appVersion ?? '', 设备名: st.deviceName, ...(attempt(() => stripSecretFields(options.getEnvironment?.() ?? {}) as Record<string, unknown>) ?? {}) },
      infoUploaded: false,
      infoDirty: false,
      publicChecked: false
    }
    for (const f of listLogFiles(options.sources.logDir, logFrom)) {
      s.sources[`log:${f.day}`] = { stream: 'log', path: f.path, offset: findLogOffset(f.path, logFrom) }
    }
    q.create(s)
    return s
  }

  const begin = (): void => {
    if (active || !live || stopped || !enabledNow()) return
    const q = getQueue()
    if (!q) return
    if (resumeTimer) clearTimeout(resumeTimer)
    resumeTimer = undefined
    const t = now()
    try {
      // 上一场没有正常下播、离最后一次活动不到 30 分钟：算同一场，接着往同一个目录里传（和话术、评论记录的规则一样）
      const open = q.sessions().filter((s) => !s.ended && !finalizeTimers.has(s.id))
      const resumable = open.filter((s) => t - s.lastActiveAt <= resumeWindowMs && !(live!.source === 'page' && live!.at > s.lastActiveAt)).pop()
      for (const s of open) if (s !== resumable) finalize(s.id, 'recovered')
      if (resumable) {
        active = resumable
        if (live.source === 'page') active.liveStartedAt = live.at
        event('resumed', { note: '软件重开后接着备份这一场' })
        configSnapshot('resume')
      } else {
        active = newSession(q, live.at)
        if (!active) return
        const at = now()
        pushLine('runtime', { type: 'start', at, time: localTime(at), liveStartedAt: active.liveStartedAt, liveStartSource: active.liveStartSource, ...active.about })
        configSnapshot('start')
      }
      snapshot()
      startSessionTimers()
    } catch {
      active = undefined
      stopSessionTimers()
    }
    emit()
    pump()
  }

  const end = (by: 'offline' | 'disabled'): void => {
    if (!active) return
    const s = active
    event(by === 'offline' ? 'liveEnded' : 'backupDisabled')
    snapshot()
    collect()
    stopSessionTimers()
    active = undefined
    buffers.runtime = []
    buffers.errors = []
    buffers.config = []
    bufferedBytes = 0
    endedAtById.set(s.id, now())
    if (by === 'disabled' || endDelayMs <= 0) finalize(s.id, by)
    else finalizeTimers.set(s.id, setTimeout(() => finalize(s.id, by), endDelayMs))
    emit()
  }

  const setLive = (at: number | undefined, source: string | undefined): void => {
    const prev = live?.at
    live = at === undefined ? undefined : { at, ...(source ? { source } : {}) }
    if (prev === undefined && at !== undefined) begin()
    else if (prev !== undefined && at === undefined) end('offline')
    else if (at !== undefined && prev !== at && active) {
      // 只是校正开播时间，不是新的一场
      active.liveStartedAt = at
      if (source) active.liveStartSource = source
      active.infoDirty = true
      event('liveStartCorrected', { liveStartedAt: at, source })
    }
  }

  // ---------- 上传 ----------

  const infoBody = (s: SessionState): Buffer => {
    const files: Record<string, unknown> = {}
    for (const id of STREAM_IDS) {
      const st = s.streams[id]
      if (!st) continue
      for (let part = 1; part <= st.part; part++) {
        if (part < st.part) files[streamObjectName(id, part)] = { 说明: '前一段，后面接不上所以换了一段' }
      }
      files[streamObjectName(id, st.part)] = { 已上传字节: st.uploaded, ...(st.dropped ? { 因本机排队超过上限丢掉的字节: st.dropped } : {}), ...(st.spooled - st.uploaded - st.dropped > 0 ? { 还在本机排队的字节: st.spooled - st.uploaded - st.dropped } : {}) }
    }
    const info = {
      说明: '无人中控台的云端备份：这个目录是一场直播的运行记录。操作日志、素材播放、运行情况、报错、本场配置是一行一条的 JSON；话术记录、评论记录是 CSV，可以用 Excel 打开',
      ...s.about,
      开播时间: localTime(s.liveStartedAt),
      ...(s.liveStartSource ? { 开播时间来源: SOURCE_LABELS[s.liveStartSource] ?? s.liveStartSource } : {}),
      操作日志起点: localTime(s.logFrom),
      状态: s.ended ? '已结束' : '直播中（文件还在往后写）',
      ...(s.ended ? { 下播时间: localTime(s.ended.at), 收尾方式: ENDED_LABELS[s.ended.by] } : {}),
      文件: files,
      更新时间: localTime(now())
    }
    return Buffer.from(scrubText(JSON.stringify(info, null, 2), secrets()) + '\n', 'utf8')
  }

  type Task = { type: 'info'; s: SessionState } | { type: 'check'; s: SessionState } | { type: 'chunk'; s: SessionState; ref: ChunkRef }
  type Outcome = { ok: true; again?: boolean } | { ok: false; message: string }

  const nextTask = (q: BackupQueue): Task | undefined => {
    for (const s of q.sessions()) {
      if (finalizeTimers.has(s.id)) continue
      if (!s.infoUploaded) return { type: 'info', s }
      if (!s.publicChecked) return { type: 'check', s }
      const ref = q.firstChunk(s.id)
      if (ref) return { type: 'chunk', s, ref }
      if (s.infoDirty) return { type: 'info', s }
      // 已经下播、全传完了：这一场在本机不用再留
      if (s.ended && s !== active) q.remove(s.id)
    }
    return undefined
  }

  const runTask = async (q: BackupQueue, task: Task, creds: OssCredentials): Promise<Outcome> => {
    const { s } = task
    if (task.type === 'info') {
      const r = await client.put(creds, `${s.keyPrefix}/${INFO_OBJECT}`, infoBody(s), 'application/json; charset=utf-8')
      if (!r.ok) return { ok: false, message: r.message }
      s.infoUploaded = true
      s.infoDirty = false
      attempt(() => q.save(s))
      return { ok: true }
    }
    if (task.type === 'check') {
      const status = await client.headAnonymous(creds, `${s.keyPrefix}/${INFO_OBJECT}`)
      if (status === undefined) return { ok: false, message: '连不上阿里云 OSS，检查网络' }
      if (status >= 200 && status < 300) {
        publicBlocked = true
        return { ok: false, message: PUBLIC_MESSAGE }
      }
      s.publicChecked = true
      attempt(() => q.save(s))
      return { ok: true }
    }
    const { ref } = task
    const body = q.read(ref)
    if (!body) {
      q.deleteChunk(ref)
      return { ok: true, again: true }
    }
    const st = (s.streams[ref.stream] ??= newStreamState())
    const done = (pos: number): Outcome => {
      st.pos = pos
      st.uploaded += body.length
      q.deleteChunk(ref)
      attempt(() => q.save(s))
      return { ok: true }
    }
    const r = await client.append(creds, `${s.keyPrefix}/${streamObjectName(ref.stream, st.part)}`, st.pos, body, STREAMS[ref.stream].contentType)
    if (r.ok) return done(r.nextPosition ?? st.pos + body.length)
    if (r.kind === 'position' && r.nextPosition === st.pos + body.length) {
      // 上一次其实已经写进去了，只是没收到回音：不再写第二遍
      return done(r.nextPosition)
    }
    if (r.kind === 'position' || r.kind === 'notAppendable') {
      // 云端这个文件接不上了（被删过、被换过、换了桶）：换一段新的，从头写，不覆盖原来的
      if (st.part >= 50) return { ok: false, message: '云端的备份文件一直接不上，检查这个目录是不是被别的程序改过' }
      st.part += 1
      st.pos = 0
      s.infoDirty = true
      attempt(() => q.save(s))
      return { ok: true, again: true }
    }
    return { ok: false, message: r.message }
  }

  const succeeded = (): void => {
    failures = 0
    lastError = undefined
    lastSuccessAt = now()
    if (alerted) {
      alerted = undefined
      attempt(() => options.onRecovered?.())
    }
    if (unreportedDrop.chunks > 0 && active) {
      const { chunks, bytes } = unreportedDrop
      unreportedDrop = { chunks: 0, bytes: 0 }
      const at = now()
      pushLine('errors', { at, time: localTime(at), source: 'backup', level: 'error', message: `本机排队超过上限，丢掉了最旧的 ${chunks} 批（${bytes} 字节）还没传上去的内容` })
    }
  }

  const failed = (message: string): void => {
    failures += 1
    lastError = message
    const kind = publicBlocked ? 'public' : failures >= alertAfter ? 'retrying' : undefined
    // 从“连续没传上去”变成“公开可读、已停”，要换文字；同一件事只提一次
    if (kind && kind !== alerted) {
      alerted = kind
      attempt(() => options.onAlert?.(publicBlocked ? `云端备份已停止：${message}` : `云端备份连续 ${failures} 次没传上去：${message}。直播不受影响，内容先留在这台电脑上排队，通了会自动补传`))
    }
  }

  const pumpLoop = async (): Promise<void> => {
    for (;;) {
      if (stopped || publicBlocked || !enabledNow()) return
      const q = getQueue()
      if (!q) return
      const task = attempt(() => nextTask(q))
      if (!task) return
      const creds = attempt(() => options.settings.getCredentials())
      if (!creds) return
      let outcome: Outcome
      try {
        outcome = await runTask(q, task, creds)
      } catch {
        outcome = { ok: false, message: '上传时出了意外的错误' }
      }
      if (stopped) return
      if (outcome.ok) {
        if (!outcome.again) succeeded()
        emit()
        continue
      }
      failed(outcome.message)
      emit()
      if (!publicBlocked) {
        const delay = Math.min(maxBackoffMs, 2000 * 2 ** Math.min(failures - 1, 20))
        retryTimer = setTimeout(() => {
          retryTimer = undefined
          pump()
        }, delay)
      }
      return
    }
  }

  function pump(): void {
    if (pumping || retryTimer || stopped || !realPage) return
    pumping = pumpLoop()
      .catch(() => undefined)
      .finally(() => {
        pumping = undefined
        emit()
      })
  }

  /** 设置改了、测试通过了：不等退避，马上重试 */
  const retryNow = (): void => {
    if (retryTimer) clearTimeout(retryTimer)
    retryTimer = undefined
    pump()
  }

  // ---------- 对外 ----------

  return {
    start() {
      const q = getQueue()
      if (!q) return
      const t = now()
      for (const s of q.sessions()) {
        if (t - s.lastActiveAt > expireMs) {
          droppedBytes += q.remove(s.id)
          continue
        }
        if (s.ended) continue
        // 上次没有正常下播。过了 30 分钟就不可能是同一场了：收尾补传；没过就等等看是不是接着播
        if (t - s.lastActiveAt > resumeWindowMs) finalize(s.id, 'recovered')
        else {
          const wait = s.lastActiveAt + resumeWindowMs - t + 1000
          if (resumeTimer) clearTimeout(resumeTimer)
          resumeTimer = setTimeout(() => {
            resumeTimer = undefined
            for (const open of q.sessions()) if (!open.ended && open !== active && !finalizeTimers.has(open.id)) finalize(open.id, 'recovered')
          }, wait)
        }
      }
      emit()
      pump()
    },

    observe(state) {
      if (!realPage || stopped) return
      const prev = lastEngine
      lastEngine = state
      setLive(state.liveStartedAt, state.liveStartSource)
      if (!active || !prev) return
      if (prev.mode !== state.mode) event(state.mode === 'paused' ? 'paused' : 'resumed', state.pausedBy ? { pausedBy: state.pausedBy } : {})
      if (prev.alerts !== state.alerts) {
        const before = new Set(prev.alerts.map((a) => a.id))
        const after = new Set(state.alerts.map((a) => a.id))
        for (const a of state.alerts) if (!before.has(a.id)) event('alertRaised', { code: a.code, message: a.message })
        for (const a of prev.alerts) if (!after.has(a.id)) event('alertCleared', { code: a.code, message: a.message })
      }
    },

    noteConfigChanged() {
      configSnapshot('changed')
    },

    recordError(error) {
      if (!active) return
      const at = now()
      if (at - errorWindowStart >= 60_000) {
        if (errorSkipped > 0) pushLine('errors', { at, time: localTime(at), source: 'backup', level: 'error', message: `上一分钟报错太多，省略了 ${errorSkipped} 条` })
        errorWindowStart = at
        errorCount = 0
        errorSkipped = 0
      }
      if (errorCount >= 200 && !error.fatal) {
        errorSkipped += 1
        return
      }
      errorCount += 1
      pushLine('errors', {
        at,
        time: localTime(at),
        source: error.source,
        level: error.level,
        ...(error.where ? { where: error.where } : {}),
        message: dropQuery(String(error.message)).slice(0, 4000),
        ...(error.detail ? { detail: dropQuery(String(error.detail)).slice(0, 8000) } : {})
      })
      if (error.fatal) collect()
    },

    settingsChanged() {
      if (!realPage || stopped) return
      publicBlocked = false
      failures = 0
      lastError = undefined
      if (alerted) {
        alerted = undefined
        attempt(() => options.onRecovered?.())
      }
      const q = getQueue()
      // 换了桶或目录：公开可读要重新查
      if (q) for (const s of q.sessions()) s.publicChecked = false
      if (!enabledNow()) end('disabled')
      else if (!active && live) begin()
      emit()
      retryNow()
    },

    async testUpload() {
      if (!realPage) return { ok: false, message: '现在是假页面模式（开发、测试用），不连云端。在安装版或者 npm run dev 里测试' }
      const st = options.settings.getStatus()
      const creds = options.settings.getCredentials()
      if (!creds) return { ok: false, message: '还没填全：地域、桶名、AccessKey ID、AccessKey Secret 都要填好并保存' }
      const started = now()
      const key = `${st.prefix}/连接测试/${st.deviceName}.txt`
      const line = Buffer.from(`${localTime(started)} 无人中控台${options.appVersion ? ` ${options.appVersion}` : ''} 测试上传\n`, 'utf8')
      const type = 'text/plain; charset=utf-8'
      try {
        // 走和正式备份一样的路：追加写；文件已经有内容就接在后面
        let r = await client.append(creds, key, 0, line, type)
        if (!r.ok && r.kind === 'position' && r.nextPosition !== undefined) r = await client.append(creds, key, r.nextPosition, line, type)
        if (!r.ok) return { ok: false, message: r.kind === 'notAppendable' ? `${key} 已经是一个普通文件，不能追加写。把它删掉再试` : r.message, ms: now() - started }
        const anonymous = await client.headAnonymous(creds, key)
        if (anonymous !== undefined && anonymous >= 200 && anonymous < 300) {
          publicBlocked = true
          // 正挂着“通了会自动补传”：已经停了，换掉
          if (alerted === 'retrying') {
            alerted = 'public'
            attempt(() => options.onAlert?.(`云端备份已停止：${PUBLIC_MESSAGE}`))
          }
          emit()
          return { ok: false, message: '传上去了，但是这个位置公开可读：不用密钥也能读到文件。直播的话术和评论不能放在这里。请把桶的读写权限改成“私有”，或者换一个私有的桶', ms: now() - started }
        }
        publicBlocked = false
        failures = 0
        lastError = undefined
        lastSuccessAt = now()
        if (alerted) {
          alerted = undefined
          attempt(() => options.onRecovered?.())
        }
        emit()
        retryNow()
        return {
          ok: true,
          message: `测试通过：在桶 ${creds.bucket} 的 ${key} 里写了一行。${anonymous === undefined ? '（没能确认这个位置是不是私有的，请在阿里云控制台看一下桶的读写权限）' : '不带密钥读不到它，位置是私有的。'}`,
          ms: now() - started
        }
      } catch {
        return { ok: false, message: '测试时出了意外的错误', ms: now() - started }
      }
    },

    getStatus,

    onChange(listener) {
      listeners.add(listener)
      return () => void listeners.delete(listener)
    },

    flushNow() {
      collect()
    },

    async settled() {
      while (pumping) await pumping
    },

    stop() {
      if (stopped) return
      // 刚下播还在等收尾的：现在就收
      for (const id of [...finalizeTimers.keys()]) finalize(id, 'offline')
      if (active) {
        snapshot()
        collect()
      }
      stopped = true
      stopSessionTimers()
      if (retryTimer) clearTimeout(retryTimer)
      if (resumeTimer) clearTimeout(resumeTimer)
      retryTimer = resumeTimer = undefined
    }
  }
}
