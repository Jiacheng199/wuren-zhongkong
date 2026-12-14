/**
 * 增量读文件：操作日志、话术记录、评论记录都是“只往后追加”的文件，各模块没有对外的订阅口，
 * 所以备份不改它们的代码，只记着“上次读到第几个字节”，每次把新长出来的部分读走。
 * 只切在整行的结尾，云端的文件任何时候打开都是完整的行。
 */
import { closeSync, fstatSync, openSync, readSync, readdirSync } from 'node:fs'
import { join } from 'node:path'

const NEWLINE = 0x0a
const LOG_FILE_RE = /^(\d{4}-\d{2}-\d{2})\.jsonl$/

export interface TailRead {
  data: Buffer
  /** 读完以后的位置 */
  nextOffset: number
  /** 文件比上次记的还短（被换掉了）：这次是从头读的 */
  reset: boolean
  /** 后面还有没读的整行 */
  more: boolean
}

/** 往回退到一个完整的 UTF-8 字符的结尾（只在一行超长、不得不从中间切的时候用） */
function utf8SafeEnd(buf: Buffer, end: number): number {
  let i = end
  // 最多回看 3 个字节：找到最后一个字符的首字节，看它完不完整
  for (let back = 1; back <= 4 && i - back >= 0; back++) {
    const byte = buf[i - back]!
    if ((byte & 0xc0) === 0x80) continue
    const need = byte >= 0xf0 ? 4 : byte >= 0xe0 ? 3 : byte >= 0xc0 ? 2 : 1
    return need > back ? i - back : i
  }
  return i
}

/**
 * 读 path 从 offset 开始新长出来的内容。文件不存在或读不了返回 undefined。
 * final 为 true 时连最后没写完的半行也读走（下播收尾）。
 */
export function readNew(path: string, offset: number, options: { maxBytes?: number; final?: boolean } = {}): TailRead | undefined {
  const maxBytes = options.maxBytes ?? 2 * 1024 * 1024
  let fd: number
  try {
    fd = openSync(path, 'r')
  } catch {
    return undefined
  }
  try {
    const size = fstatSync(fd).size
    let start = offset
    let reset = false
    if (size < start) {
      start = 0
      reset = true
    }
    const want = Math.min(size - start, maxBytes)
    if (want <= 0) return { data: Buffer.alloc(0), nextOffset: start, reset, more: false }
    const buf = Buffer.alloc(want)
    const got = readSync(fd, buf, 0, want, start)
    const reachedEnd = start + got >= size
    let end = got
    const lastNewline = buf.lastIndexOf(NEWLINE, got - 1)
    if (lastNewline >= 0) {
      if (!(options.final && reachedEnd)) end = lastNewline + 1
    } else if (!reachedEnd) {
      // 一行比 maxBytes 还长：只能从中间切，切在完整的字符上
      end = utf8SafeEnd(buf, got)
    } else if (!options.final) {
      // 只有半行，等它写完
      end = 0
    }
    return { data: buf.subarray(0, end), nextOffset: start + end, reset, more: !reachedEnd }
  } catch {
    return undefined
  } finally {
    try {
      closeSync(fd)
    } catch {
      // 关不掉也没办法
    }
  }
}

/** 本地时区的日期，和 src/main/store 的文件名规则一样 */
export function dayKey(at: number): string {
  const d = new Date(at)
  const pad = (n: number): string => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
}

/** 日志目录里，日期不早于 from 那天的文件（按日期排好） */
export function listLogFiles(dir: string, from: number): Array<{ day: string; path: string }> {
  let names: string[]
  try {
    names = readdirSync(dir)
  } catch {
    return []
  }
  const first = dayKey(from)
  return names
    .map((n) => LOG_FILE_RE.exec(n)?.[1])
    .filter((d): d is string => d !== undefined && d >= first)
    .sort()
    .map((day) => ({ day, path: join(dir, `${day}.jsonl`) }))
}

function lineTime(line: Buffer): number | undefined {
  try {
    const at = (JSON.parse(line.toString('utf8')) as { at?: unknown }).at
    return typeof at === 'number' ? at : undefined
  } catch {
    return undefined
  }
}

/** 操作日志文件里，第一条时间不早于 from 的记录从第几个字节开始；都更早就返回文件长度 */
export function findLogOffset(path: string, from: number): number {
  let offset = 0
  for (;;) {
    const r = readNew(path, offset, { maxBytes: 1024 * 1024 })
    if (!r || r.data.length === 0) return r?.nextOffset ?? 0
    let start = 0
    while (start < r.data.length) {
      const nl = r.data.indexOf(NEWLINE, start)
      const end = nl < 0 ? r.data.length : nl + 1
      const at = lineTime(r.data.subarray(start, end))
      if (at !== undefined && at >= from) return offset + start
      start = end
    }
    offset = r.nextOffset
    if (!r.more) return offset
  }
}

export interface RoutedLog {
  /** 全部记录 */
  log: Buffer
  /** 其中“播放素材”的记录，另存一份 */
  media: Buffer
  /** 用掉了多少字节（遇到晚于 until 的记录就停在它前面） */
  consumed: number
  /** 遇到了晚于 until 的记录：这个文件后面的都不属于这一场 */
  finished: boolean
}

/** 把一段操作日志按行分拣。until：只要时间不晚于它的记录（补传上一场时用） */
export function routeLogLines(data: Buffer, until?: number): RoutedLog {
  const media: Buffer[] = []
  let start = 0
  let finished = false
  while (start < data.length) {
    const nl = data.indexOf(NEWLINE, start)
    const end = nl < 0 ? data.length : nl + 1
    const line = data.subarray(start, end)
    let kind: unknown
    let at: unknown
    try {
      const entry = JSON.parse(line.toString('utf8')) as { kind?: unknown; at?: unknown }
      kind = entry.kind
      at = entry.at
    } catch {
      // 坏行照样带上，排查时也许有用
    }
    if (until !== undefined && typeof at === 'number' && at > until) {
      finished = true
      break
    }
    if (kind === 'mediaCue') media.push(line)
    start = end
  }
  return { log: data.subarray(0, start), media: Buffer.concat(media), consumed: start, finished }
}

/** 把一大块按整行切成不超过 maxBytes 的几块（单独一行就超了的，自己一块） */
export function splitByLines(data: Buffer, maxBytes: number): Buffer[] {
  if (data.length <= maxBytes) return data.length ? [data] : []
  const out: Buffer[] = []
  let start = 0
  while (start < data.length) {
    let end = Math.min(start + maxBytes, data.length)
    if (end < data.length) {
      const nl = data.lastIndexOf(NEWLINE, end - 1)
      if (nl >= start) end = nl + 1
      else {
        const next = data.indexOf(NEWLINE, end)
        end = next < 0 ? data.length : next + 1
      }
    }
    out.push(data.subarray(start, end))
    start = end
  }
  return out
}
