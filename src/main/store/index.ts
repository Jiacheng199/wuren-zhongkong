/**
 * 操作日志存储（安全护栏第 5 条“可追溯”）。
 * 按天分文件的 JSONL：<目录>/2026-12-13.jsonl，一行一条；保存 90 天，更早的整份文件删掉。
 * 只用 node 自带的 fs，没有需要编译的原生依赖。目录由调用方传入（主进程里是 app.getPath('userData') 下的 logs）。
 */
import { appendFileSync, mkdirSync, readFileSync, readdirSync, unlinkSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { LogStore } from '@shared/engine'
import type { LogEntry } from '@shared/types'

export const LOG_RETENTION_DAYS = 90

export type StoredLogEntry = LogEntry
export type LogInput = Parameters<LogStore['append']>[0]

export interface LogStoreOptions {
  /** 日志目录，不存在会自动建 */
  dir: string
  now?: () => number
  retentionDays?: number
}

const FILE_RE = /^(\d{4}-\d{2}-\d{2})\.jsonl$/
const pad = (n: number): string => String(n).padStart(2, '0')

/** 本地时区的日期，用作文件名 */
export function dayKey(at: number): string {
  const d = new Date(at)
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
}

function makeIdGen(): (at: number) => string {
  let seq = 0
  // 带一段随机数：重启后序号从 0 开始，也不会和之前的 id 撞
  const run = Math.random().toString(36).slice(2, 6)
  return (at) => `log-${at.toString(36)}-${run}-${(seq++).toString(36)}`
}

function parseLines(text: string): StoredLogEntry[] {
  const out: StoredLogEntry[] = []
  for (const line of text.split('\n')) {
    if (!line.trim()) continue
    try {
      const entry = JSON.parse(line) as StoredLogEntry
      if (entry && typeof entry.at === 'number' && typeof entry.kind === 'string') out.push(entry)
    } catch {
      // 写到一半断电留下的坏行，跳过
    }
  }
  return out
}

/** 读一段时间（含两端）的日志，按时间先后。给下播复盘用，异步读，不卡主进程 */
export async function readLogRange(dir: string, from: number, to: number): Promise<StoredLogEntry[]> {
  const out: StoredLogEntry[] = []
  const day = new Date(from)
  day.setHours(12, 0, 0, 0)
  const lastDay = dayKey(to)
  for (; dayKey(day.getTime()) <= lastDay; day.setDate(day.getDate() + 1)) {
    const text = await readFile(join(dir, `${dayKey(day.getTime())}.jsonl`), 'utf8').catch(() => '')
    for (const entry of parseLines(text)) if (entry.at >= from && entry.at <= to) out.push(entry)
  }
  return out.sort((a, b) => a.at - b.at)
}

export function createLogStore(options: LogStoreOptions): LogStore {
  const { dir } = options
  const now = options.now ?? (() => Date.now())
  const retentionDays = options.retentionDays ?? LOG_RETENTION_DAYS
  const nextId = makeIdGen()
  let lastDay: string | undefined

  const listDays = (): string[] => {
    let names: string[]
    try {
      names = readdirSync(dir)
    } catch {
      return []
    }
    return names
      .map((n) => FILE_RE.exec(n)?.[1])
      .filter((d): d is string => d !== undefined)
      .sort()
  }

  const prune = (at: number = now()): void => {
    const cutoff = new Date(at)
    cutoff.setDate(cutoff.getDate() - retentionDays)
    const cutoffDay = dayKey(cutoff.getTime())
    for (const day of listDays()) {
      if (day >= cutoffDay) continue
      try {
        unlinkSync(join(dir, `${day}.jsonl`))
      } catch {
        // 删不掉（被占用）就下次再删
      }
    }
  }

  return {
    append(input: LogInput): StoredLogEntry {
      const at = input.at ?? now()
      const entry: StoredLogEntry = { ...input, at, id: nextId(at) }
      const day = dayKey(at)
      if (day !== lastDay) {
        mkdirSync(dir, { recursive: true })
        // 跨天（以及启动后第一次写）时顺手清一次过期文件
        prune(at)
        lastDay = day
      }
      appendFileSync(join(dir, `${day}.jsonl`), JSON.stringify(entry) + '\n', 'utf8')
      return entry
    },

    /** 最近的 limit 条，新的在前 */
    recent(limit: number): StoredLogEntry[] {
      const want = Math.max(0, Math.floor(limit))
      const out: StoredLogEntry[] = []
      const days = listDays()
      for (let i = days.length - 1; i >= 0 && out.length < want; i--) {
        let text: string
        try {
          text = readFileSync(join(dir, `${days[i]}.jsonl`), 'utf8')
        } catch {
          continue
        }
        const entries = parseLines(text)
        for (let j = entries.length - 1; j >= 0 && out.length < want; j--) out.push(entries[j]!)
      }
      return out
    },

    prune
  }
}

/** 只放在内存里的日志存储：测试用，或者还没接上磁盘目录时顶一下 */
export function createMemoryLogStore(options: { now?: () => number; retentionDays?: number; max?: number } = {}): LogStore {
  const now = options.now ?? (() => Date.now())
  const retentionDays = options.retentionDays ?? LOG_RETENTION_DAYS
  const max = options.max ?? 5000
  const nextId = makeIdGen()
  let entries: StoredLogEntry[] = []
  return {
    append(input: LogInput): StoredLogEntry {
      const at = input.at ?? now()
      const entry: StoredLogEntry = { ...input, at, id: nextId(at) }
      entries.push(entry)
      if (entries.length > max) entries = entries.slice(-max)
      return entry
    },
    recent(limit: number): StoredLogEntry[] {
      const want = Math.max(0, Math.floor(limit))
      return want === 0 ? [] : entries.slice(-want).reverse()
    },
    prune(at: number = now()): void {
      const cutoff = at - retentionDays * 24 * 60 * 60 * 1000
      entries = entries.filter((e) => e.at >= cutoff)
    }
  }
}
