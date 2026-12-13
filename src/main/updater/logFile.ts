/**
 * 升级模块的运行日志：落到 userData\updater.log，只留最近约 200 行，方便以后排查“为什么没升级”。
 * 写之前把请求头的值抹掉（升级地址本身可以留：它只有一段随机目录名，不含密钥）。
 */
export interface LogFileFs {
  read(): string | null
  write(text: string): void
}

export interface UpdaterLogOptions {
  fs: LogFileFs
  now?: () => number
  maxLines?: number
  /** 要从日志里抹掉的字符串（请求头的值等） */
  secrets?: () => string[]
  /** 同时打到控制台 */
  echo?: (line: string) => void
}

function stamp(ms: number): string {
  const d = new Date(ms)
  const p = (n: number, w = 2) => String(n).padStart(w, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`
}

export function scrub(text: string, secrets: string[]): string {
  let out = text
  for (const s of secrets) if (s && s.length >= 4) out = out.split(s).join('***')
  return out
}

export function createUpdaterLog(options: UpdaterLogOptions): (message: string) => void {
  const now = options.now ?? Date.now
  const maxLines = options.maxLines ?? 200
  let lines: string[] = []
  try {
    lines = (options.fs.read() ?? '').split(/\r?\n/).filter((l) => l !== '')
  } catch {
    lines = []
  }
  return (message: string) => {
    const clean = scrub(String(message), options.secrets?.() ?? []).replace(/\r?\n/g, ' ⏎ ')
    const line = `${stamp(now())} ${clean}`
    options.echo?.(line)
    lines.push(line)
    if (lines.length > maxLines) lines = lines.slice(lines.length - maxLines)
    try {
      options.fs.write(`${lines.join('\r\n')}\r\n`)
    } catch {
      // 写不了日志不影响升级
    }
  }
}
