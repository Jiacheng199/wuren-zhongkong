/**
 * 话术记录（CLAUDE.md 第 15 条，2026-12-13 定）：直播进行中，语音识别出来的每一句完整的话写进本机的 CSV。
 * 每行记真实时间（本地）和开播时长（01:23:45），和直播大屏上的开播时间、开播时长对得上。
 * 文件开头一行场次信息（开播时间和来源）；开播时间中途校正插一行说明，之后按新的算，前面的不改；下播写一行收尾（下播时间、总时长）。
 * 每场一个文件，放在用户数据目录的 transcripts 文件夹，保留 90 天，不上传。只记文字，不落任何音频。
 * 不依赖 Electron，形状照着评论记录（src/main/comments/recorder.ts）。
 *
 * 场次：按引擎的 liveStartedAt 划分（和评论记录一样）。
 * - undefined → 有值：新的一场（或软件重启后接着上一场，见下）。
 * - 有值 → 另一个值：只是校正开播时间，不换文件，之后的“开播后第几分钟”按新的开播时间算。
 * - 有值 → undefined：下播，把攒着的写完，这一场收尾。
 * 没在直播时收到的句子不记。
 *
 * 重启续写：目录里的 current-transcript.json 记着正在写的文件、开播时间、最后活动时间、是否已下播。
 * 上一场没有正常下播、距离最后活动不超过 30 分钟、（开播时间从页面读到时）开播不晚于最后活动，就接着写那个文件。
 *
 * 去重：同一句（sentenceId 相同）只记一次。只该收最终结果；中间结果由调用方挡掉（onFinalSentence 只给最终结果）。
 *
 * 空档：两句之间超过 3 分钟（开播后第一句、下播前最后一句同理）没有任何记录，插一行备注
 * “（中间 N 分钟没有识别到语音）”。识别没连着（暂停超过 3 分钟、长时间没声音、没填密钥）或者没人说话都会这样。
 *
 * 写入：攒一小批（默认 2 秒或 20 句）追加写。写失败（磁盘满、文件被 Excel 占用）时句子留在内存（最多 5000 句），
 * 告警一次，每 5 秒重试，写成功后解除。所有错误都接住，不影响语音识别和口令。不打印话术内容。
 *
 * 大小：单个文件超过 20 MB 就换下一个文件（话术-20261213-2030-2.csv、-3……），告警一次。
 * 正常一小时 0.1–0.2 MB，到不了这个数，这只是保险。
 */
import * as fsp from 'node:fs/promises'
import { join } from 'node:path'
import type { TalkHistory } from '@shared/recap'
import { createTalkTracker, validTalks } from '../recap/talks'
import { CSV_BOM, csvLine, formatLocalTime, guardFormula, parseCsv, parseLocalTime } from '../comments/csv'

export type LiveStartSource = 'page' | 'seen' | 'manual'

export interface TranscriptEntry {
  at: number
  text: string
  sentenceId?: string
  /** 这句话落在素材播放（和回声保护期）里 */
  duringMedia?: boolean
  /** 备注：这句话和讲解口令的关系（触发了哪个号、拿不准、提到了但为什么没触发），见 FinalSentence.note */
  note?: string
}

export interface TranscriptFs {
  mkdir(path: string, options: { recursive: true }): Promise<unknown>
  appendFile(path: string, data: string): Promise<void>
  writeFile(path: string, data: string): Promise<void>
  readFile(path: string, encoding: 'utf8'): Promise<string>
  stat(path: string): Promise<{ size: number; mtimeMs: number }>
  readdir(path: string): Promise<string[]>
  unlink(path: string): Promise<void>
}

const nodeFs: TranscriptFs = {
  mkdir: (p, o) => fsp.mkdir(p, o),
  appendFile: (p, d) => fsp.appendFile(p, d, 'utf8'),
  writeFile: (p, d) => fsp.writeFile(p, d, 'utf8'),
  readFile: (p, e) => fsp.readFile(p, e),
  stat: (p) => fsp.stat(p),
  readdir: (p) => fsp.readdir(p),
  unlink: (p) => fsp.unlink(p)
}

export interface TranscriptRecorderOptions {
  /** 记录目录：join(app.getPath('userData'), 'transcripts') */
  dir: string
  now?: () => number
  fs?: TranscriptFs
  /** 攒多久写一次，默认 2 秒 */
  flushMs?: number
  /** 攒够多少句立刻写，默认 20 */
  batchSize?: number
  /** 写失败后多久重试，默认 5 秒 */
  retryMs?: number
  /** 写不进去时内存里最多攒多少行，超出丢最早的，默认 5000 */
  maxPending?: number
  /** 两句之间隔多久算空档，默认 3 分钟 */
  gapMs?: number
  /** 单个文件的保险上限，默认 20 MB */
  maxFileBytes?: number
  /** 软件关掉多久以内重开算同一场，默认 30 分钟 */
  resumeWindowMs?: number
  /** 直播中多久记一次活动，默认 1 分钟 */
  heartbeatMs?: number
  /** 保留天数，默认 90 */
  retentionDays?: number
  /** 告警（写失败一次失败期只调一次；换文件调一次）。文字里不带话术内容 */
  onAlert?: (message: string, key: 'transcriptRecord' | 'transcriptRotate') => void
  /** 写失败后恢复 */
  onRecovered?: () => void
}

export interface TranscriptInfo {
  path: string
  /** 这一场已写入的句数（不含空档行） */
  count: number
  failing: boolean
}

export interface TranscriptRecorder {
  observeTalk: ReturnType<typeof createTalkTracker>['observe']
  /** 收一句识别的最终结果 */
  push(entry: TranscriptEntry): void
  /** 引擎的开播时间变了就调（engine.subscribe 里） */
  setLive(liveStartedAt: number | undefined, source?: LiveStartSource): void | Promise<EndedTranscript>
  /** 当前这一场的文件；没在记录时为 null */
  getInfo(): TranscriptInfo | null
  /** 把攒着的写掉，等所有文件操作做完 */
  flush(): Promise<void>
  /** 删掉 90 天前的文件，返回删了几个（启动时自动跑一次） */
  prune(): Promise<number>
  /** 写完攒着的、停掉定时器。不标“已下播”，下次启动还能续写 */
  dispose(): Promise<void>
}

export interface EndedTranscript {
  talks?: TalkHistory
  file: string
  startedAt: number
  endedAt: number
  source: LiveStartSource
}

export const TRANSCRIPT_COLUMNS = ['时间', '开播时长', '内容', '备注'] as const

/** 开播时间从哪来，写在场次信息行里 */
export const SOURCE_LABELS: Record<LiveStartSource, string> = {
  page: '页面读到的开播时间',
  manual: '运营校正的',
  seen: '软件第一次看到开播的时间，可能比真实开播晚'
}

/** 开播时长 01:23:45（不到 0 按 0） */
export function formatDuration(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000))
  const h = Math.floor(total / 3600)
  const m = Math.floor((total % 3600) / 60)
  const sec = total % 60
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(sec).padStart(2, '0')}`
}
export const TRANSCRIPT_FILE_PATTERN = /^话术-\d{8}-\d{4}(-\d+)?\.csv$/
export const REPORT_FILE_PATTERN = /^话术-\d{8}-\d{4}(-\d+)?\.json$/
const MARKER_FILE = 'current-transcript.json'
const DAY = 24 * 60 * 60 * 1000
const MAX_SEEN = 2000

const pad = (n: number): string => String(n).padStart(2, '0')

/** 话术-20261213-2030.csv；n ≥ 2 时加 -n */
export function transcriptFileName(liveStartedAt: number, n = 1): string {
  const d = new Date(liveStartedAt)
  const base = `话术-${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}`
  return n >= 2 ? `${base}-${n}.csv` : `${base}.csv`
}

export function gapNote(ms: number, where: 'between' | 'end' = 'between'): string {
  const minutes = Math.floor(ms / 60_000)
  return where === 'end' ? `（下播前 ${minutes} 分钟没有识别到语音）` : `（中间 ${minutes} 分钟没有识别到语音）`
}

interface Marker {
  talks?: TalkHistory
  file: string
  liveStartedAt: number
  source?: LiveStartSource
  lastActiveAt: number
  ended: boolean
}

interface Session {
  tracker: ReturnType<typeof createTalkTracker>
  file: string
  path: string
  /** 开播时间 */
  baseline: number
  /** 开播时间的来源（最新的） */
  source: LiveStartSource
  /** 文件里已经写下的行用的开播时间；校正行写进去后才换成新的 */
  fileBaseline: number
  corrected: boolean
  opened: boolean
  /** 这一场的第几个文件（超过大小上限换文件时加一） */
  part: number
  count: number
  bytes: number
  ready: boolean
  seen: Set<string>
  /** 已经写进文件的最后一行的时间，用来算空档 */
  lastAt: number
  rotatedAlerted: boolean
}

/** 攒着的行：句子，或者“下播”（用来补下播前的空档行）。空档行在写的时候按文件里最后一行的时间算 */
type Row =
  | { kind: 'sentence'; at: number; text: string; duringMedia: boolean; note?: string }
  /** 下播：写收尾行（前面空档太长先补空档行） */
  | { kind: 'end'; at: number }
  /** 场次信息：新文件开头、续写、换文件时写 */
  | { kind: 'info'; at: number; note: 'start' | 'resume' }
  /** 开播时间中途校正 */
  | { kind: 'correct'; at: number; baseline: number; source: LiveStartSource }

interface PendingRow {
  s: Session
  row: Row
}

export function createTranscriptRecorder(options: TranscriptRecorderOptions): TranscriptRecorder {
  const fs = options.fs ?? nodeFs
  const now = options.now ?? Date.now
  const dir = options.dir
  const flushMs = options.flushMs ?? 2000
  const batchSize = options.batchSize ?? 20
  const retryMs = options.retryMs ?? 5000
  const maxPending = options.maxPending ?? 5000
  const gapMs = options.gapMs ?? 3 * 60_000
  const maxFileBytes = options.maxFileBytes ?? 20 * 1024 * 1024
  const resumeWindowMs = options.resumeWindowMs ?? 30 * 60_000
  const heartbeatMs = options.heartbeatMs ?? 60_000
  const retentionMs = (options.retentionDays ?? 90) * DAY
  const markerPath = join(dir, MARKER_FILE)

  const safe = (fn: (() => void) | undefined): void => {
    try {
      fn?.()
    } catch {
      // 回调出错不影响记录
    }
  }
  const alert = (message: string, key: 'transcriptRecord' | 'transcriptRotate'): void => safe(() => options.onAlert?.(message, key))

  let lastLive: number | undefined
  let session: Session | undefined
  let pending: PendingRow[] = []
  let failing = false
  let flushTimer: ReturnType<typeof setTimeout> | undefined
  let heartbeat: ReturnType<typeof setInterval> | undefined
  let stopped = false
  let queue: Promise<void> = Promise.resolve()

  const enqueue = (task: () => Promise<void>): Promise<void> => {
    queue = queue.then(task).catch(() => undefined)
    return queue
  }

  const exists = async (path: string): Promise<boolean> => {
    try {
      await fs.stat(path)
      return true
    } catch {
      return false
    }
  }

  const readMarker = async (): Promise<Marker | undefined> => {
    try {
      const m = JSON.parse(await fs.readFile(markerPath, 'utf8')) as Partial<Marker>
      if (typeof m.file !== 'string' || !TRANSCRIPT_FILE_PATTERN.test(m.file)) return undefined
      if (typeof m.liveStartedAt !== 'number' || typeof m.lastActiveAt !== 'number') return undefined
      const source = m.source === 'page' || m.source === 'manual' || m.source === 'seen' ? m.source : undefined
      return { file: m.file, liveStartedAt: m.liveStartedAt, source, lastActiveAt: m.lastActiveAt, ended: m.ended === true, talks: validTalks(m.talks) ? m.talks : undefined }
    } catch {
      return undefined
    }
  }

  const writeMarker = async (s: Session, ended: boolean): Promise<void> => {
    if (!s.opened) return
    const marker: Marker = { file: s.file, liveStartedAt: s.fileBaseline, source: s.source, lastActiveAt: now(), ended }
    if (!ended) marker.talks = s.tracker.result()
    try {
      await fs.mkdir(dir, { recursive: true })
      await fs.writeFile(markerPath, JSON.stringify(marker))
    } catch {
      // 记不下来最多是重启后开新文件
    }
  }

  /** 续写：读回句数、文件大小和最后一行的时间 */
  const loadExisting = async (s: Session): Promise<void> => {
    let content: string
    try {
      content = await fs.readFile(s.path, 'utf8')
    } catch {
      return
    }
    const rows = parseCsv(content)
    if ((rows[0] ?? [])[0] !== TRANSCRIPT_COLUMNS[0]) return
    s.ready = true
    s.bytes = Buffer.byteLength(content, 'utf8')
    for (const r of rows.slice(1)) {
      const at = parseLocalTime(r[0] ?? '')
      if (at !== undefined) s.lastAt = Math.max(s.lastAt, at)
      if ((r[2] ?? '') !== '') s.count++
    }
  }

  /** 这一场下一个还没有的文件名 */
  const nextFreeFile = async (base: string, from: number): Promise<{ file: string; part: number }> => {
    let part = from
    for (;;) {
      const file = part === 1 ? base : base.replace('.csv', `-${part}.csv`)
      if (!(await exists(join(dir, file))) && !(await exists(join(dir, file.replace('.csv', '.json'))))) return { file, part }
      part++
    }
  }

  const openSession = async (s: Session, source: LiveStartSource | undefined): Promise<void> => {
    const marker = await readMarker()
    if (
      marker &&
      !marker.ended &&
      now() - marker.lastActiveAt <= resumeWindowMs &&
      !(source === 'page' && s.baseline > marker.lastActiveAt) &&
      (await exists(join(dir, marker.file)))
    ) {
      s.file = marker.file
      // 重启前未闭合的区间保留次数，不能跨重启补算时长。
      s.tracker.history.interrupted = true
      if (marker.talks) s.tracker.history.starts.unshift(...marker.talks.starts)
      s.path = join(dir, marker.file)
      const m = /-(\d+)\.csv$/.exec(marker.file.replace(/^话术-\d{8}-\d{4}/, ''))
      s.part = m ? Number(m[1]) : 1
      // 文件里已经写下的按上一场记的开播时间算；这次读到更准的（页面、运营校正）就插一行校正
      s.fileBaseline = marker.liveStartedAt
      const markerSource = marker.source ?? 'seen'
      if (!s.corrected && source !== 'page') {
        s.baseline = marker.liveStartedAt
        s.source = markerSource
      }
      s.lastAt = s.fileBaseline
      await loadExisting(s)
      const head: PendingRow[] = [{ s, row: { kind: 'info', at: now(), note: 'resume' } }]
      if (s.baseline !== s.fileBaseline) head.push({ s, row: { kind: 'correct', at: now(), baseline: s.baseline, source: s.source } })
      pending = [...head, ...pending]
    } else {
      const { file, part } = await nextFreeFile(transcriptFileName(s.baseline), 1)
      s.file = file
      s.part = part
      s.path = join(dir, file)
      s.fileBaseline = s.baseline
      pending = [{ s, row: { kind: 'info', at: s.baseline, note: 'start' } }, ...pending]
    }
    s.opened = true
    if (session === s) {
      await writeMarker(s, false)
      startHeartbeat()
    } else {
      await writeMarker(s, true)
    }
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

  /** 把一批行变成 CSV 文字，前面该插空档行的插上；返回写成功后的“最后一行时间” */
  const startNote = (baseline: number, source: LiveStartSource): string => `开播时间 ${formatLocalTime(baseline)}（${SOURCE_LABELS[source]}）`

  /** 把一批行变成 CSV 文字，前面该插空档行的插上；返回写成功后的“最后一行时间”和开播时间 */
  const toLines = (s: Session, rows: Row[]): { text: string; lastAt: number; baseline: number } => {
    let lastAt = s.lastAt
    let baseline = s.fileBaseline
    let text = ''
    for (const row of rows) {
      const time = formatLocalTime(row.at)
      if (row.kind === 'correct') {
        if (row.baseline === baseline) continue
        baseline = row.baseline
        text += csvLine([time, formatDuration(row.at - baseline), '', `开播时间校正为 ${formatLocalTime(baseline)}（${SOURCE_LABELS[row.source]}），之后的开播时长按这个算`])
        continue
      }
      if (row.kind === 'info') {
        const note = row.note === 'resume' ? `软件重新打开，接着记这一场。${startNote(baseline, s.source)}` : startNote(baseline, s.source)
        text += csvLine([time, formatDuration(row.at - baseline), '', note])
        continue
      }
      if (row.at - lastAt > gapMs) text += csvLine([time, formatDuration(row.at - baseline), '', gapNote(row.at - lastAt, row.kind === 'end' ? 'end' : 'between')])
      lastAt = Math.max(lastAt, row.at)
      const duration = formatDuration(row.at - baseline)
      if (row.kind === 'sentence') {
        const remark = [row.duringMedia ? '素材播放中' : '', row.note ?? ''].filter(Boolean).join('；')
        text += csvLine([time, duration, guardFormula(row.text), guardFormula(remark)])
      }
      else text += csvLine([time, duration, '', `下播 ${time}，本场总时长 ${duration}`])
    }
    return { text, lastAt, baseline }
  }

  /** 换到这一场的下一个文件 */
  const rotate = async (s: Session): Promise<void> => {
    // 校正时间之后分卷，仍沿用本场首个文件的前缀。
    const base = s.part === 1 ? s.file : s.file.replace(/-\d+\.csv$/, '.csv')
    const { file, part } = await nextFreeFile(base, s.part + 1)
    s.file = file
    s.part = part
    s.path = join(dir, file)
    s.bytes = 0
    s.ready = false
    if (session === s) await writeMarker(s, false)
    if (!s.rotatedAlerted) {
      s.rotatedAlerted = true
      alert(`话术记录文件超过 ${Math.round(maxFileBytes / 1024 / 1024)} MB，后面的写到新文件 ${file}`, 'transcriptRotate')
    }
  }

  const writeSession = async (s: Session, rows: Row[]): Promise<boolean> => {
    const lines = toLines(s, rows)
    let body = lines.text
    if (!body) return true
    try {
      await fs.mkdir(dir, { recursive: true })
      if (s.ready && s.bytes > 0 && s.bytes + Buffer.byteLength(body, 'utf8') > maxFileBytes) {
        await rotate(s)
        // 新文件开头也写一行场次信息
        const at = rows[0]?.at ?? now()
        body = csvLine([formatLocalTime(at), formatDuration(at - s.fileBaseline), '', `接上一个文件（超过大小上限）。${startNote(s.fileBaseline, s.source)}`]) + body
      }
      let data = body
      if (!s.ready) {
        const size = await fs.stat(s.path).then(
          (st) => st.size,
          () => 0
        )
        if (size === 0) data = CSV_BOM + csvLine(TRANSCRIPT_COLUMNS) + body
        else s.bytes = size
      }
      await fs.appendFile(s.path, data)
      s.ready = true
      s.bytes += Buffer.byteLength(data, 'utf8')
      s.count += rows.filter((r) => r.kind === 'sentence').length
      s.lastAt = lines.lastAt
      const baselineChanged = s.fileBaseline !== lines.baseline
      s.fileBaseline = lines.baseline
      if (baselineChanged && session === s) await writeMarker(s, false)
      return true
    } catch (error) {
      pending = [...rows.map((row) => ({ s, row })), ...pending].slice(-maxPending)
      if (!failing) {
        failing = true
        const code = (error as { code?: string } | null)?.code
        const why =
          code === 'EBUSY' || code === 'EPERM' || code === 'EACCES'
            ? '文件可能被 Excel 打开了，关掉后会接着写'
            : code === 'ENOSPC'
              ? '磁盘满了'
              : '稍后会重试'
        alert(`话术记录写不进去（${why}）`, 'transcriptRecord')
      }
      return false
    }
  }

  const writePending = async (): Promise<void> => {
    const ready = pending.filter((r) => r.s.opened)
    if (ready.length === 0) return
    pending = pending.filter((r) => !r.s.opened)
    const groups = new Map<Session, Row[]>()
    for (const r of ready) {
      const list = groups.get(r.s)
      if (list) list.push(r.row)
      else groups.set(r.s, [r.row])
    }
    let ok = true
    for (const [s, rows] of groups) {
      if (!(await writeSession(s, rows))) ok = false
    }
    if (ok && failing) {
      failing = false
      safe(options.onRecovered)
    }
    if (!ok) scheduleFlush(retryMs)
  }

  const add = (s: Session, row: Row): void => {
    pending.push({ s, row })
    if (pending.length > maxPending) pending = pending.slice(-maxPending)
  }

  void Promise.resolve().then(() => recorder.prune())

  const recorder: TranscriptRecorder = {
    observeTalk(snap) {
      if (!stopped) session?.tracker.observe(snap)
    },
    push(entry) {
      try {
        const s = session
        if (stopped || !s) return
        const text = typeof entry.text === 'string' ? entry.text.trim() : ''
        if (!text) return
        const at = typeof entry.at === 'number' && Number.isFinite(entry.at) ? entry.at : now()
        if (entry.sentenceId) {
          if (s.seen.has(entry.sentenceId)) return
          s.seen.add(entry.sentenceId)
          if (s.seen.size > MAX_SEEN) {
            const oldest = s.seen.values().next().value
            if (oldest !== undefined) s.seen.delete(oldest)
          }
        }
        const note = typeof entry.note === 'string' && entry.note.trim() ? entry.note.trim() : undefined
        add(s, { kind: 'sentence', at, text, duringMedia: entry.duringMedia === true, ...(note ? { note } : {}) })
        if (!s.opened) return
        const queued = pending.filter((r) => r.s === s).length
        if (queued >= batchSize && !failing) {
          if (flushTimer) clearTimeout(flushTimer)
          flushTimer = undefined
          void enqueue(writePending)
        } else scheduleFlush(flushMs)
      } catch {
        // 记录出错不影响识别
      }
    },
    setLive(liveStartedAt, source) {
      if (stopped) return
      const value = typeof liveStartedAt === 'number' && Number.isFinite(liveStartedAt) ? liveStartedAt : undefined
      const prev = lastLive
      lastLive = value
      if (prev === value) return
      if (value === undefined) {
        const s = session
        session = undefined
        stopHeartbeat()
        if (flushTimer) clearTimeout(flushTimer)
        flushTimer = undefined
        if (!s) return
        const endedAt = now()
        add(s, { kind: 'end', at: endedAt })
        return enqueue(async () => {
          await writePending()
          await writeMarker(s, true)
        }).then(() => ({ file: s.file, startedAt: s.baseline, endedAt, source: s.source, talks: s.tracker.result() }))
      }
      if (prev === undefined || !session) {
        const s: Session = {
          tracker: createTalkTracker(),
          file: '',
          path: '',
          baseline: value,
          source: source ?? 'seen',
          fileBaseline: value,
          corrected: false,
          opened: false,
          part: 1,
          count: 0,
          bytes: 0,
          ready: false,
          seen: new Set(),
          lastAt: value,
          rotatedAlerted: false
        }
        session = s
        void enqueue(() => openSession(s, source)).then(() => {
          if (pending.length > 0) scheduleFlush(0)
        })
        return
      }
      const s = session
      s.baseline = value
      s.source = source ?? 'manual'
      s.corrected = true
      // 已经开了文件：插一行校正说明（前面写下的不改）；还没开文件：开文件时的场次信息直接用新的
      if (s.opened) {
        add(s, { kind: 'correct', at: now(), baseline: value, source: s.source })
        scheduleFlush(flushMs)
      }
      void enqueue(() => writeMarker(s, false))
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
          if ((!TRANSCRIPT_FILE_PATTERN.test(name) && !REPORT_FILE_PATTERN.test(name.replace(/\.import\.json$/, '.json'))) || name === session?.file) continue
          try {
            const st = await fs.stat(join(dir, name))
            if (st.mtimeMs < cutoff) {
              await fs.unlink(join(dir, name))
              removed++
            }
          } catch {
            // 删不掉下次再删
          }
        }
      }).then(() => removed)
    },
    async dispose() {
      if (stopped) return
      if (flushTimer) clearTimeout(flushTimer)
      flushTimer = undefined
      stopHeartbeat()
      const s = session
      await enqueue(async () => {
        await writePending()
        if (s) await writeMarker(s, false)
      })
      stopped = true
    }
  }
  return recorder
}
