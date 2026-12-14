/**
 * 本机排队：要上传的内容先落到用户数据目录的 backup-queue 里，传上去一批删一批。
 *
 *   backup-queue/<场次>/state.json            这一场的进度（各文件读到哪、云端各文件写到哪、下一个序号）
 *   backup-queue/<场次>/00000012.log.chunk    一批还没传的内容，按序号上传
 *
 * 不丢不重靠两条：
 * 1. 先写批文件，再存 state.json（里面有“源文件读到哪了”和“下一个序号”）。写完批文件、还没存进度就崩溃：
 *    下次启动看到序号 ≥ 进度里“下一个序号”的批文件——来自文件的（操作日志、话术、评论）删掉，反正会从源文件重新读出来；
 *    来自内存的（运行情况、报错）留着，补进进度里。
 * 2. 云端用追加写，位置记在 state.json 里；传完没来得及记就崩溃的，靠追加写的“位置对不上”认出来（见 backup.ts）。
 *
 * 文件操作全部用同步接口：内容很小（每 15 秒几 KB），换来的是崩溃那一刻也能把报错写进队列，逻辑也好测。
 * 总量有上限（默认 200 MB），超了丢最旧的批。
 */
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { STREAMS, type StreamId } from './types'

export interface SourceState {
  stream: 'log' | 'transcript' | 'comments'
  path: string
  /** 已经读进队列的字节数 */
  offset: number
}

export interface StreamState {
  /** 云端的第几段（接不上时换一段） */
  part: number
  /** 云端这一段现在的长度 = 下一次追加写的位置 */
  pos: number
  /** 放进过队列的字节数 */
  spooled: number
  /** 已经传上去的字节数 */
  uploaded: number
  /** 因为排队超过上限丢掉的字节数 */
  dropped: number
}

export interface SessionState {
  v: 1
  /** 20261214-203005，也是队列里的目录名 */
  id: string
  /** 云端目录：前缀/日期/设备名/开始时间。建场次时定下来，中途改设置不变 */
  keyPrefix: string
  /** 场次开始时间（目录名用的） */
  startedAt: number
  liveStartedAt: number
  liveStartSource?: string
  /** 最后一次收集的时间；软件被强关后靠它判断“是不是同一场” */
  lastActiveAt: number
  ended?: { at: number; by: 'offline' | 'recovered' | 'disabled' }
  /** 下一批的序号 */
  nextSeq: number
  /** 操作日志从这个时间起算（开播前 10 分钟） */
  logFrom: number
  sources: Record<string, SourceState>
  streams: Partial<Record<StreamId, StreamState>>
  /** 场次信息里不变的部分：软件版本、设备名、系统 */
  about: Record<string, unknown>
  /** 场次信息传上去过没有（先传它，再传别的） */
  infoUploaded: boolean
  /** 场次信息有变化要重传 */
  infoDirty: boolean
  /** 查过“这个位置是不是公开可读”了 */
  publicChecked: boolean
}

export interface ChunkRef {
  sessionId: string
  seq: number
  stream: StreamId
  path: string
  bytes: number
}

export interface QueueOptions {
  dir: string
  /** 本机排队的上限，默认 200 MB */
  maxBytes?: number
}

export interface DroppedChunk {
  sessionId: string
  stream: StreamId
  bytes: number
}

export interface BackupQueue {
  /** 全部场次，旧的在前 */
  sessions(): SessionState[]
  get(id: string): SessionState | undefined
  /** 新建一场（id 已存在会抛错） */
  create(state: SessionState): void
  /** 把进度存盘 */
  save(state: SessionState): void
  /** 整场删掉（连同没传的批），返回删掉的字节数 */
  remove(id: string): number
  /** 写批文件、推进序号和 spooled。调用方接着改好 sources 的 offset 再 save */
  addChunks(state: SessionState, items: Array<{ stream: StreamId; data: Buffer }>): void
  /** 这一场最前面的那一批 */
  firstChunk(id: string): ChunkRef | undefined
  read(ref: ChunkRef): Buffer | undefined
  deleteChunk(ref: ChunkRef): void
  totals(): { bytes: number; chunks: number }
  /** 超过上限时丢最旧的批，返回丢了哪些（已经记进各场的 dropped 并存盘） */
  enforceCap(): DroppedChunk[]
}

const CHUNK_RE = /^(\d{8})\.([a-z]+)\.chunk$/
const STATE_FILE = 'state.json'

export function newStreamState(): StreamState {
  return { part: 1, pos: 0, spooled: 0, uploaded: 0, dropped: 0 }
}

export function createBackupQueue(options: QueueOptions): BackupQueue {
  const { dir } = options
  const maxBytes = options.maxBytes ?? 200 * 1024 * 1024
  const states = new Map<string, SessionState>()
  const chunks = new Map<string, ChunkRef[]>()

  const sessionDir = (id: string): string => join(dir, id)
  const chunkName = (seq: number, stream: StreamId): string => `${String(seq).padStart(8, '0')}.${stream}.chunk`

  const writeState = (state: SessionState): void => {
    const d = sessionDir(state.id)
    mkdirSync(d, { recursive: true })
    const tmp = join(d, `${STATE_FILE}.tmp`)
    writeFileSync(tmp, JSON.stringify(state), 'utf8')
    renameSync(tmp, join(d, STATE_FILE))
  }

  const load = (): void => {
    let names: string[] = []
    try {
      names = readdirSync(dir)
    } catch {
      return
    }
    for (const id of names.sort()) {
      const d = sessionDir(id)
      let state: SessionState
      try {
        if (!statSync(d).isDirectory()) continue
        state = JSON.parse(readFileSync(join(d, STATE_FILE), 'utf8')) as SessionState
        if (!state || state.v !== 1 || state.id !== id || typeof state.nextSeq !== 'number') throw new Error('bad state')
      } catch {
        // 进度文件没有或坏了：这一场接不上了，清掉
        try {
          rmSync(d, { recursive: true, force: true })
        } catch {
          // 删不掉下次再说
        }
        continue
      }
      const list: ChunkRef[] = []
      let files: string[] = []
      try {
        files = readdirSync(d)
      } catch {
        files = []
      }
      let touched = false
      for (const name of files.sort()) {
        const m = CHUNK_RE.exec(name)
        if (!m) {
          if (name.endsWith('.tmp')) rmSync(join(d, name), { force: true })
          continue
        }
        const seq = Number(m[1])
        const stream = m[2] as StreamId
        const path = join(d, name)
        if (!(stream in STREAMS)) {
          rmSync(path, { force: true })
          continue
        }
        let bytes = 0
        try {
          bytes = statSync(path).size
        } catch {
          continue
        }
        if (seq >= state.nextSeq) {
          // 写了批文件、没来得及存进度
          if (STREAMS[stream].from === 'tail') {
            rmSync(path, { force: true })
            continue
          }
          state.nextSeq = seq + 1
          const st = (state.streams[stream] ??= newStreamState())
          st.spooled += bytes
          touched = true
        }
        list.push({ sessionId: id, seq, stream, path, bytes })
      }
      if (touched) {
        try {
          writeState(state)
        } catch {
          // 存不了不影响接着用
        }
      }
      states.set(id, state)
      chunks.set(id, list)
    }
  }
  load()

  const totals = (): { bytes: number; chunks: number } => {
    let bytes = 0
    let count = 0
    for (const list of chunks.values()) {
      count += list.length
      for (const c of list) bytes += c.bytes
    }
    return { bytes, chunks: count }
  }

  return {
    sessions: () => [...states.keys()].sort().map((id) => states.get(id)!),
    get: (id) => states.get(id),

    create(state) {
      if (states.has(state.id) || existsSync(sessionDir(state.id))) throw new Error(`场次 ${state.id} 已经存在`)
      writeState(state)
      states.set(state.id, state)
      chunks.set(state.id, [])
    },

    save: writeState,

    remove(id) {
      const bytes = (chunks.get(id) ?? []).reduce((n, c) => n + c.bytes, 0)
      states.delete(id)
      chunks.delete(id)
      try {
        rmSync(sessionDir(id), { recursive: true, force: true })
      } catch {
        // 删不掉（被占用）：下次启动时没有进度文件的目录会被清掉
      }
      return bytes
    },

    addChunks(state, items) {
      const d = sessionDir(state.id)
      const list = chunks.get(state.id) ?? []
      chunks.set(state.id, list)
      for (const item of items) {
        if (item.data.length === 0) continue
        const seq = state.nextSeq
        const path = join(d, chunkName(seq, item.stream))
        const tmp = `${path}.tmp`
        writeFileSync(tmp, item.data)
        renameSync(tmp, path)
        state.nextSeq = seq + 1
        const st = (state.streams[item.stream] ??= newStreamState())
        st.spooled += item.data.length
        list.push({ sessionId: state.id, seq, stream: item.stream, path, bytes: item.data.length })
      }
    },

    firstChunk: (id) => chunks.get(id)?.[0],

    read(ref) {
      try {
        return readFileSync(ref.path)
      } catch {
        return undefined
      }
    },

    deleteChunk(ref) {
      const list = chunks.get(ref.sessionId)
      if (list) {
        const i = list.findIndex((c) => c.seq === ref.seq)
        if (i >= 0) list.splice(i, 1)
      }
      try {
        unlinkSync(ref.path)
      } catch {
        // 已经没了
      }
    },

    totals,

    enforceCap() {
      const dropped: DroppedChunk[] = []
      let { bytes } = totals()
      if (bytes <= maxBytes) return dropped
      const touched = new Set<string>()
      for (const id of [...chunks.keys()].sort()) {
        const list = chunks.get(id)!
        while (bytes > maxBytes && list.length > 0) {
          const c = list.shift()!
          try {
            unlinkSync(c.path)
          } catch {
            // 已经没了
          }
          bytes -= c.bytes
          const state = states.get(id)
          if (state) {
            const st = (state.streams[c.stream] ??= newStreamState())
            st.dropped += c.bytes
            touched.add(id)
          }
          dropped.push({ sessionId: id, stream: c.stream, bytes: c.bytes })
        }
        if (bytes <= maxBytes) break
      }
      for (const id of touched) {
        try {
          writeState(states.get(id)!)
        } catch {
          // 存不了不影响接着用
        }
      }
      return dropped
    }
  }
}
