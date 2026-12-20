/**
 * 每场直播的评论记录（CSV）。本机保存 90 天；云端备份由已有的备份模块控制。
 *
 * 场次：按引擎的 liveStartedAt 划分。
 * - undefined → 有值：新的一场（或软件重启后接着上一场，见下）。
 * - 有值 → 另一个值：只是校正开播时间（seen→manual、manual→manual），不换文件，之后的“开播后第几分钟”按新的开播时间算。
 * - 有值 → undefined：下播，把攒着的写完，这一场收尾。
 *
 * 重启续写：目录里有一个 current-session.json，记着正在写的文件、开播时间、最后活动时间、是否已下播。
 * 新的一场开始时，满足下面全部条件就接着写那个文件（追加，不覆盖），否则开新文件：
 * - 上一场没有正常下播（软件是中途关掉或崩溃的）；
 * - 距离上一场最后活动不超过 30 分钟（直播中每分钟记一次活动）；
 * - 如果这次的开播时间是从页面读到的（source 为 page，准确），它不晚于上一场的最后活动时间。
 * 局限：页面读不到开播时长时（source 为 seen），软件关掉不到 30 分钟又开了新的一场，会被当成同一场续写。
 * 续写时开播时间沿用上一场记的（seen 会偏晚，记下来的可能是运营校正过的），页面读到的准确时间除外。
 *
 * 同场按页面消息编号去重。没有编号时，仅在列表重放时按昵称与正文核对出现次数，正常追加的相同发言都记。
 *
 * 写入：攒一小批（默认 2 秒或 50 条）追加写，不每条都同步写。写失败（磁盘满、文件被 Excel 占用）时
 * 评论留在内存里（最多 5000 条），告警一次，每 5 秒重试，写成功后接着写并解除告警。所有错误都接住，不影响别的功能。
 */
import { createHash } from 'node:crypto'
import * as fsp from 'node:fs/promises'
import { join } from 'node:path'
import { CSV_BOM, csvLine, distinctComments, formatLocalTime, guardFormula, OWN_REPLY, parseCsv, RECORD_COLUMNS, RECORD_FILE_PATTERN, recordFileName } from './csv'
import { classificationPath, classifyRecording, type ClassifyBatch } from './classification'
import { CATEGORY_LABELS, type CommentCategory, type CommentRecordInfo } from './types'

export type LiveStartSource = 'page' | 'seen' | 'manual'

export interface RecordEntry {
  messageId?: string
  snapshotIndex?: number
  appended?: boolean
  at: number
  user: string
  text: string
  /** 页面上的评论类型（问询 / 粉丝 / 求讲解），读不到就不给 */
  type?: string
  category: CommentCategory
  /** 标红原因；空数组表示没标红 */
  reasons: string[]
  /** 这是软件自己发出去的回复（读回来的） */
  own?: boolean
  /** 未提回复时的固定原因，不含评论、昵称或模型原文。 */
  skipReason?: string
  /** 软件为这条评论提了建议回复：回复原文和当前进展 */
  reply?: { readonly text: string; getStatus: () => { label: string; final: boolean } | undefined; byModel?: boolean }
}

/** 用到的文件操作，测试时可以换成会出错的版本 */
export interface RecorderFs {
  mkdir(path: string, options: { recursive: true }): Promise<unknown>
  appendFile(path: string, data: string): Promise<void>
  writeFile(path: string, data: string): Promise<void>
  readFile(path: string, encoding: 'utf8'): Promise<string>
  stat(path: string): Promise<{ size: number; mtimeMs: number }>
  readdir(path: string): Promise<string[]>
  unlink(path: string): Promise<void>
}

const nodeFs: RecorderFs = {
  mkdir: (p, o) => fsp.mkdir(p, o),
  appendFile: (p, d) => fsp.appendFile(p, d, 'utf8'),
  writeFile: (p, d) => fsp.writeFile(p, d, 'utf8'),
  readFile: (p, e) => fsp.readFile(p, e),
  stat: (p) => fsp.stat(p),
  readdir: (p) => fsp.readdir(p),
  unlink: (p) => fsp.unlink(p)
}

export interface CommentRecorderOptions {
  /** 记录目录：join(app.getPath('userData'), 'comments') */
  dir: string
  now?: () => number
  fs?: RecorderFs
  /** 攒多久写一次。默认 2 秒 */
  flushMs?: number
  /** 攒够多少条立刻写。默认 50 */
  batchSize?: number
  /** 写失败后多久重试。默认 5 秒 */
  retryMs?: number
  /** 写不进去时内存里最多攒多少条，超出丢最早的。默认 5000 */
  maxPending?: number
  /** 软件关掉多久以内重开算同一场。默认 30 分钟 */
  resumeWindowMs?: number
  /** 直播中多久记一次活动。默认 1 分钟 */
  heartbeatMs?: number
  /** 有建议回复的评论，最多等多久结果（发了 / 作废）再写这一行；后面的行跟着等，保持顺序。默认 30 秒 */
  replyHoldMs?: number
  /** 保留天数。默认 90 */
  retentionDays?: number
  /** 写失败告警（一次失败期只调一次） */
  onAlert?: (message: string) => void
  /** 写失败后恢复 */
  onRecovered?: () => void
  /** 记录文件或条数变了 */
  onChange?: () => void
}

export interface CommentRecorder {
  setClassifier?(get: () => ClassifyBatch | undefined): void
  /** 引擎的开播时间变了就调（engine.subscribe 里） */
  setLive(liveStartedAt: number | undefined, source?: LiveStartSource): void | Promise<{ file: string | null; comments: number | null }>
  /** 只对本场新收的行做回复判断。历史尚未加载完时只记录，不补发。 */
  record(entry: RecordEntry, onAccepted?: (entry: RecordEntry, opening: boolean) => void): 'queued' | 'duplicate' | void
  /** 当前这一场的文件和已写入条数；没在记录时为 null */
  getInfo(): CommentRecordInfo | null
  /** 把攒着的写掉，等所有文件操作做完 */
  flush(): Promise<void>
  /** 删掉 90 天前的记录文件。返回删了几个 */
  prune(): Promise<number>
  /** 写完攒着的、停掉定时器。不标“已下播”，下次启动还能续写 */
  stop(): Promise<void>
}

interface Marker {
  file: string
  liveStartedAt: number
  lastActiveAt: number
  ended: boolean
}

interface Session {
  /** 文件名；还在打开（决定续写还是新开）时为空 */
  file: string
  path: string
  /** 开播时间，“开播后第几分钟”按它算 */
  baseline: number
  /** 运营在打开期间校正过：以校正的为准 */
  corrected: boolean
  opened: boolean
  count: number
  ownCount: number
  classifyWhenSaved?: boolean
  ids: Set<string>
  // 只计每种发言的次数，不反复扫描整场历史。每次重放只取实际遇到的键。
  counts: Map<string, Occurrences>
  replay?: Map<string, Occurrences>
  /** 续写时首屏会分段加载，见到上次结束行之前，尾部出现的不一定是新评论。 */
  resumeTail?: string
  /** 文件里已经有表头 */
  ready: boolean
  /** 这个文件的表头（续写旧版本的文件时按它写） */
  columns: readonly string[]
}

interface PendingRow {
  s: Session
  e: RecordEntry
  onAccepted?: (entry: RecordEntry, opening: boolean) => void
}

const MARKER_FILE = 'current-session.json'
const DAY = 24 * 60 * 60 * 1000

function fingerprint(value: string): string {
  return createHash('sha256').update(value).digest('hex').slice(0, 32)
}

interface Occurrences {
  total: number
  unidentified: number
}

function remember(s: Session, key: string, id: string | undefined): void {
  const count = s.counts.get(key) ?? { total: 0, unidentified: 0 }
  count.total++
  if (id) s.ids.add(id)
  else count.unidentified++
  s.counts.set(key, count)
}

/** 旧行会因排序、滚动、分批加载而改变位置。一次重读中，每个历史实例最多抵消一行。 */
function accept(s: Session, e: RecordEntry): boolean {
  const id = e.messageId
  const key = fingerprint(JSON.stringify([guardFormula(e.user), guardFormula(e.text)]))
  if (e.snapshotIndex === 0) s.replay = s.counts.size ? new Map() : undefined
  if (e.appended && !s.resumeTail) s.replay = undefined
  const known = !!id && s.ids.has(id)
  if (s.replay) {
    let left = s.replay.get(key)
    if (!left) {
      const count = s.counts.get(key)
      left = { total: count?.total ?? 0, unidentified: count?.unidentified ?? 0 }
      s.replay.set(key, left)
    }
    // 已有编号不与不同编号合并；旧行没有编号时可在重读中补认一个。
    if (left.total > 0 && (!id || known || left.unidentified > 0)) {
      left.total--
      if (s.resumeTail === key && left.total === 0) s.resumeTail = undefined
      if (id && !known) {
        left.unidentified--
        s.counts.get(key)!.unidentified--
        s.ids.add(id)
      }
      return false
    }
    if (e.snapshotIndex === undefined && !known) s.replay = undefined
  }
  if (known) return false
  s.resumeTail = undefined
  remember(s, key, id)
  return true
}

export function createCommentRecorder(options: CommentRecorderOptions): CommentRecorder {
  const fs = options.fs ?? nodeFs
  const now = options.now ?? Date.now
  const dir = options.dir
  const flushMs = options.flushMs ?? 2000
  const batchSize = options.batchSize ?? 50
  const retryMs = options.retryMs ?? 5000
  const maxPending = options.maxPending ?? 5000
  const resumeWindowMs = options.resumeWindowMs ?? 30 * 60 * 1000
  const heartbeatMs = options.heartbeatMs ?? 60 * 1000
  const retentionMs = (options.retentionDays ?? 90) * DAY
  const replyHoldMs = options.replyHoldMs ?? 30_000
  const markerPath = join(dir, MARKER_FILE)

  const safe = (fn: (() => void) | undefined): void => {
    try {
      fn?.()
    } catch {
      // 回调出错不影响记录
    }
  }

  let lastLive: number | undefined
  /** 正在记录的这一场；下播后为 undefined（没写完的行仍然挂在自己那一场上等重试） */
  let session: Session | undefined
  let pending: PendingRow[] = []
  let failing = false
  let flushTimer: ReturnType<typeof setTimeout> | undefined
  let heartbeat: ReturnType<typeof setInterval> | undefined
  let stopped = false
  /** 所有文件操作排成一队，一个做完再做下一个 */
  let queue: Promise<void> = Promise.resolve()
  let getClassifier: (() => ClassifyBatch | undefined) | undefined
  const shutdown = new AbortController()
  const jobs = new Set<Promise<void>>()

  // 模型请求不占用写盘队列，下一场可立即开播。写失败则等最后一批补写完成。
  const classifyIfReady = (s: Session): void => {
    if (!getClassifier || !s.classifyWhenSaved || !s.ready || pending.some((r) => r.s === s)) return
    s.classifyWhenSaved = false
    let classify: ClassifyBatch | undefined
    try { classify = getClassifier() } catch { /* 接口不可用时保留原始记录 */ }
    const job = classifyRecording(s.path, classify, shutdown.signal).catch(() => {
      safe(() => options.onAlert?.('本场评论归类未能保存，原评论仍可回看'))
    })
    jobs.add(job)
    void job.finally(() => jobs.delete(job))
  }

  const enqueue = (task: () => Promise<void>): Promise<void> => {
    queue = queue.then(task).catch(() => undefined)
    return queue
  }

  const readMarker = async (): Promise<Marker | undefined> => {
    try {
      const m = JSON.parse(await fs.readFile(markerPath, 'utf8')) as Partial<Marker>
      if (typeof m.file !== 'string' || !RECORD_FILE_PATTERN.test(m.file)) return undefined
      if (typeof m.liveStartedAt !== 'number' || typeof m.lastActiveAt !== 'number') return undefined
      return { file: m.file, liveStartedAt: m.liveStartedAt, lastActiveAt: m.lastActiveAt, ended: m.ended === true }
    } catch {
      return undefined
    }
  }

  const writeMarker = async (s: Session, ended: boolean): Promise<void> => {
    if (!s.opened) return
    const marker: Marker = { file: s.file, liveStartedAt: s.baseline, lastActiveAt: now(), ended }
    try {
      await fs.mkdir(dir, { recursive: true })
      await fs.writeFile(markerPath, JSON.stringify(marker))
    } catch {
      // 记不下来最多是重启后开新文件，不告警
    }
  }

  const exists = async (path: string): Promise<boolean> => {
    try {
      await fs.stat(path)
      return true
    } catch {
      return false
    }
  }

  /** 续写和回看使用相同的历史行，旧文件没有编号时也保留发言次数。 */
  const loadExisting = async (s: Session): Promise<void> => {
    let rows: string[][]
    try {
      rows = parseCsv(await fs.readFile(s.path, 'utf8'))
    } catch {
      return
    }
    const header = rows[0] ?? []
    if (header[0] !== RECORD_COLUMNS[0]) return
    s.ready = true
    s.columns = header
    const iId = header.indexOf('评论标识')
    const iUser = header.indexOf('昵称')
    const iText = header.indexOf('内容')
    const body = distinctComments(header, rows.slice(1).filter((r) => r.length > 1 || (r[0] ?? '') !== ''))
    s.count = body.length
    const status = header.indexOf('回复状态')
    s.ownCount = body.filter((r) => r[status] === OWN_REPLY).length
    for (const r of body) {
      s.resumeTail = fingerprint(JSON.stringify([r[iUser] ?? '', r[iText] ?? '']))
      remember(s, s.resumeTail, r[iId])
    }
  }

  const openSession = async (s: Session, source: LiveStartSource | undefined): Promise<void> => {
    const startedAt = s.baseline
    const marker = await readMarker()
    if (
      marker &&
      !marker.ended &&
      now() - marker.lastActiveAt <= resumeWindowMs &&
      !(source === 'page' && startedAt > marker.lastActiveAt) &&
      (await exists(join(dir, marker.file)))
    ) {
      // 接着写上一场的文件（追加，不覆盖）
      s.file = marker.file
      s.path = join(dir, marker.file)
      if (!s.corrected && source !== 'page') s.baseline = marker.liveStartedAt
      await loadExisting(s)
    } else {
      // 新的一场。同一分钟已经有文件（比如刚下播又开播）就加后缀，绝不覆盖
      let file = recordFileName(startedAt)
      for (let i = 1; i < 100 && (await exists(join(dir, file))); i++) file = recordFileName(startedAt, i)
      s.file = file
      s.path = join(dir, file)
    }
    // 开场读旧文件时首屏可能已经到了；等历史就绪再判断是否重放。
    s.opened = true
    pending = pending.filter((r) => {
      if (r.s !== s) return true
      if (!accept(s, r.e)) return false
      r.onAccepted?.(r.e, true)
      delete r.onAccepted
      return true
    })
    if (session === s) {
      await writeMarker(s, false)
      startHeartbeat()
    } else {
      // 打开期间就已经下播了
      await writeMarker(s, true)
    }
    safe(options.onChange)
  }

  const startHeartbeat = (): void => {
    if (heartbeat || heartbeatMs <= 0) return
    heartbeat = setInterval(() => {
      const s = session
      if (s) void enqueue(() => writeMarker(s, false))
    }, heartbeatMs)
    ;(heartbeat as { unref?: () => void }).unref?.()
  }

  const stopHeartbeat = (): void => {
    if (heartbeat) clearInterval(heartbeat)
    heartbeat = undefined
  }

  const scheduleFlush = (delay: number): void => {
    if (flushTimer || stopped) return
    flushTimer = setTimeout(() => {
      flushTimer = undefined
      void enqueue(writePending)
    }, delay)
    ;(flushTimer as { unref?: () => void }).unref?.()
  }

  const toLine = (s: Session, e: RecordEntry): string => {
    const minute = Math.max(1, Math.floor((e.at - s.baseline) / 60_000) + 1)
    let replyText = ''
    let replyState = e.skipReason ?? ''
    if (e.own) replyState = OWN_REPLY
    else if (e.reply) {
      replyText = e.reply.text
      let status: { label: string } | undefined
      try {
        status = e.reply.getStatus()
      } catch {
        status = undefined
      }
      replyState = status?.label ?? '已提出'
      if (e.reply.byModel && !replyState.startsWith('模型判断不回')) replyState += '（模型起草）'
    }
    const cells: Record<string, string> = {
      时间: formatLocalTime(e.at),
      开播后第几分钟: String(minute),
      昵称: guardFormula(e.user),
      内容: guardFormula(e.text),
      类型: e.own ? '软件回复' : guardFormula(e.type || '评论'),
      归类: CATEGORY_LABELS[e.category] ?? '',
      是否标红: e.reasons.length > 0 ? '是' : '',
      标红原因: guardFormula(e.reasons.join('、')),
      软件回复: guardFormula(replyText),
      回复状态: replyState,
      评论标识: e.messageId ?? ''
    }
    return csvLine(s.columns.map((c) => cells[c] ?? ''))
  }

  /** 这一行还要不要等建议回复的结果 */
  const holding = (r: PendingRow, t: number): boolean => {
    const reply = r.e.reply
    if (!reply || t - r.e.at >= replyHoldMs) return false
    try {
      return reply.getStatus()?.final !== true
    } catch {
      return false
    }
  }

  /** 写一场攒着的行。成功返回 true；失败时把行放回去 */
  const writeSession = async (s: Session, rows: RecordEntry[]): Promise<boolean> => {
    let data = rows.map((e) => toLine(s, e)).join('')
    try {
      await fs.mkdir(dir, { recursive: true })
      const before = await fs.stat(s.path).then((st) => st.size, (err: NodeJS.ErrnoException) => {
        if (err.code === 'ENOENT') return 0
        throw err
      })
      if (before === 0) data = CSV_BOM + csvLine(s.columns) + data
      try {
        await fs.appendFile(s.path, data)
      } catch (error) {
        // 关闭文件等步骤可能在整批已写入后才报错。只有新增字节和整批内容都吻合才算成功。
        const after = await fs.stat(s.path).catch(() => undefined)
        if (after?.size !== before + Buffer.byteLength(data) || !(await fs.readFile(s.path, 'utf8')).endsWith(data)) throw error
      }
    } catch (error) {
      pending = [...rows.map((e) => ({ s, e })), ...pending].slice(-maxPending)
      if (!failing) {
        failing = true
        const code = (error as { code?: string } | null)?.code
        const why =
          code === 'EBUSY' || code === 'EPERM' || code === 'EACCES'
            ? '文件可能被 Excel 打开了，关掉后会接着写'
            : code === 'ENOSPC'
              ? '磁盘满了'
              : '稍后会重试'
        safe(() => options.onAlert?.(`评论记录写不进去（${why}）`))
        safe(options.onChange)
      }
      return false
    }
    s.ready = true
    s.count += rows.length
    s.ownCount += rows.filter((row) => row.own).length
    classifyIfReady(s)
    return true
  }

  /** force：下播、退出时不再等建议回复的结果 */
  const writePending = async (force = false): Promise<void> => {
    // 只写打开了的场次；遇到还在等回复结果的行就停，后面的行跟着等（保持时间顺序）
    const t = now()
    const ready: PendingRow[] = []
    const rest: PendingRow[] = []
    let held = false
    for (const r of pending) {
      if (!held && !force && holding(r, t)) held = true
      if (!held && r.s.opened) ready.push(r)
      else rest.push(r)
    }
    if (held) scheduleFlush(flushMs)
    if (ready.length === 0) return
    pending = rest
    // 按场次分组，各写各的文件
    const groups = new Map<Session, RecordEntry[]>()
    for (const r of ready) {
      const list = groups.get(r.s)
      if (list) list.push(r.e)
      else groups.set(r.s, [r.e])
    }
    let ok = true
    for (const [s, rows] of groups) {
      if (!(await writeSession(s, rows))) ok = false
    }
    if (ok && failing) {
      failing = false
      safe(options.onRecovered)
    }
    safe(options.onChange)
    if (!ok) scheduleFlush(retryMs)
    else if (!held && pending.some((r) => r.s.opened)) scheduleFlush(flushMs)
  }

  void Promise.resolve().then(() => recorder.prune())

  const recorder: CommentRecorder = {
    setClassifier(get) { getClassifier = get },
    setLive(liveStartedAt, source) {
      if (stopped) return
      const value = typeof liveStartedAt === 'number' && Number.isFinite(liveStartedAt) ? liveStartedAt : undefined
      const prev = lastLive
      lastLive = value
      if (prev === value) return
      if (value === undefined) {
        // 下播：写完这一场，标“已下播”
        const s = session
        session = undefined
        stopHeartbeat()
        if (flushTimer) clearTimeout(flushTimer)
        flushTimer = undefined
        const done = enqueue(async () => {
          await writePending(true)
          if (s) {
            await writeMarker(s, true)
            s.classifyWhenSaved = true
            classifyIfReady(s)
          }
        })
        safe(options.onChange)
        // 没有采集记录时无法断言观众没有发言。只收到软件自己的回复时，观众留言确为零条。
        return done.then(() => ({
          file: s?.ready ? s.file : null,
          comments: s?.ready && !pending.some((r) => r.s === s) ? s.count - s.ownCount : null
        }))
      }
      if (prev === undefined || !session) {
        const s: Session = { file: '', path: '', baseline: value, corrected: false, opened: false, count: 0, ownCount: 0, ids: new Set(), counts: new Map(), ready: false, columns: RECORD_COLUMNS }
        session = s
        void enqueue(() => openSession(s, source)).then(() => {
          if (pending.length > 0) scheduleFlush(0)
        })
        return
      }
      // 校正开播时间：同一个文件
      const s = session
      s.baseline = value
      s.corrected = true
      void enqueue(() => writeMarker(s, false))
    },
    record(entry, onAccepted) {
      const s = session
      if (stopped || !s) return
      if (typeof entry.text !== 'string' || entry.text.trim() === '') return
      const e = { ...entry, user: typeof entry.user === 'string' ? entry.user.trim() : '', text: entry.text.trim(), reasons: entry.reasons ?? [] }
      // CSV 可能跟随原有设置备份，只存不可直接读出原编号的摘要。
      e.messageId = typeof entry.messageId === 'string' && entry.messageId ? 'm' + fingerprint(entry.messageId) : undefined
      if (s.opened && !accept(s, e)) return 'duplicate'
      if (s.opened) onAccepted?.(e, false)
      pending.push({ s, e, ...(!s.opened && onAccepted ? { onAccepted } : {}) })
      if (failing && pending.length > maxPending) pending = pending.slice(-maxPending)
      if (!s.opened) return 'queued'
      if (pending.length >= batchSize && !failing) {
        if (flushTimer) clearTimeout(flushTimer)
        flushTimer = undefined
        void enqueue(writePending)
      } else scheduleFlush(flushMs)
    },
    getInfo() {
      const s = session
      return s && s.opened ? { path: s.path, count: s.count, failing } : null
    },
    flush() {
      if (flushTimer) clearTimeout(flushTimer)
      flushTimer = undefined
      return enqueue(writePending)
    },
    prune() {
      let removed = 0
      return enqueue(async () => {
        let names: string[]
        try {
          names = await fs.readdir(dir)
        } catch {
          return
        }
        const cutoff = now() - retentionMs
        for (const name of names) {
          if (!RECORD_FILE_PATTERN.test(name) || name === session?.file) continue
          try {
            const st = await fs.stat(join(dir, name))
            if (st.mtimeMs < cutoff) {
              await fs.unlink(join(dir, name))
              await fs.unlink(classificationPath(join(dir, name))).catch(() => undefined)
              removed++
            }
          } catch {
            // 删不掉（被占用）下次启动再删
          }
        }
      }).then(() => removed)
    },
    async stop() {
      if (stopped) return
      if (flushTimer) clearTimeout(flushTimer)
      flushTimer = undefined
      stopHeartbeat()
      const s = session
      await enqueue(async () => {
        await writePending(true)
        // 不标“已下播”：下次启动还在播就接着写
        if (s) await writeMarker(s, false)
      })
      stopped = true
      if (jobs.size) {
        const timer = setTimeout(() => shutdown.abort(), 1500)
        try { await Promise.allSettled(jobs) } finally { clearTimeout(timer) }
      }
    }
  }
  return recorder
}
