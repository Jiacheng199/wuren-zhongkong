/**
 * 运行标记文件：用来判断“上一次是不是异常退出”。只用 node 自带的 fs，不 import electron。
 *
 * 启动时写 <目录>/run-marker.json，正常退出时删掉。
 * 下次启动时这个文件还在 → 上次没走到正常退出（崩溃、被杀进程、断电）→ 算异常退出。
 * 主进程出现未捕获的错误时，会在标记里写上 crashed 和时间，用来限制“崩溃 → 重启 → 又崩溃”的死循环。
 */
import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

export const RUN_MARKER_FILE = 'run-marker.json'

export interface RunMarkerData {
  pid: number
  startedAt: number
  /** 主进程未捕获错误时写上 */
  crashed?: boolean
  crashReason?: string
  /** 最近几次“未捕获错误”的时间，用来限制连续自动重启 */
  recentCrashes?: number[]
}

export interface RunMarkerOptions {
  /** 放标记文件的目录（主进程里是 userData 下的 stability），不存在会自动建 */
  dir: string
  now?: () => number
  pid?: number
  /** 判断某个进程号是不是还活着。默认用 process.kill(pid, 0) */
  isAlive?: (pid: number) => boolean
  /** recentCrashes 只保留这么久以内的，默认 10 分钟 */
  crashWindowMs?: number
}

export interface RunMarker {
  /** 上一次是不是异常退出 */
  readonly crashed: boolean
  /** 上一次留下的标记（没有就是正常退出） */
  readonly previous?: RunMarkerData
  /**
   * 标记文件现在属于另一个还活着的实例（没开“只允许一个实例”时，两个开发版共用用户数据目录）。
   * 这种情况下本实例不写、不删标记。
   */
  readonly ownedByOther: boolean
  /** 记一次未捕获错误，返回时间窗口内（含这次）一共几次 */
  recordCrash(reason: string): number
  /** 正常退出：删掉标记 */
  end(): void
}

function defaultIsAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    // EPERM：进程在，只是没权限发信号
    return (error as NodeJS.ErrnoException).code === 'EPERM'
  }
}

function read(file: string): RunMarkerData | undefined {
  try {
    const data = JSON.parse(readFileSync(file, 'utf8')) as RunMarkerData
    if (data && typeof data.pid === 'number' && typeof data.startedAt === 'number') return data
    // 文件在但内容坏了（写到一半断电）：也说明上次没正常退出
    return { pid: -1, startedAt: 0 }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    return { pid: -1, startedAt: 0 }
  }
}

function write(dir: string, file: string, data: RunMarkerData): void {
  mkdirSync(dir, { recursive: true })
  // 先写临时文件再改名，避免留下写了一半的文件
  const tmp = `${file}.tmp`
  const text = JSON.stringify(data)
  try {
    writeFileSync(tmp, text, 'utf8')
    renameSync(tmp, file)
  } catch {
    // Windows 上目标文件正被别的程序（杀毒软件等）打开时改名会失败：退一步直接写
    writeFileSync(file, text, 'utf8')
  }
}

/** 启动时调用一次：读出上次的标记，再写上这次的 */
export function beginRun(options: RunMarkerOptions): RunMarker {
  const now = options.now ?? (() => Date.now())
  const pid = options.pid ?? process.pid
  const isAlive = options.isAlive ?? defaultIsAlive
  const crashWindowMs = options.crashWindowMs ?? 10 * 60_000
  const file = join(options.dir, RUN_MARKER_FILE)

  const previous = read(file)
  const ownedByOther = previous !== undefined && !previous.crashed && previous.pid > 0 && previous.pid !== pid && isAlive(previous.pid)
  if (ownedByOther) {
    return { crashed: false, previous, ownedByOther: true, recordCrash: () => 1, end: () => {} }
  }

  const within = (list: number[] | undefined): number[] => (list ?? []).filter((at) => now() - at < crashWindowMs)
  let current: RunMarkerData = { pid, startedAt: now() }
  const carried = within(previous?.recentCrashes)
  if (carried.length > 0) current.recentCrashes = carried
  let ended = false
  try {
    write(options.dir, file, current)
  } catch {
    // 目录写不了：下次启动就判断不出异常退出，但不能因此起不来
  }

  return {
    crashed: previous !== undefined,
    previous,
    ownedByOther: false,
    recordCrash(reason) {
      const recentCrashes = [...within(current.recentCrashes), now()]
      current = { ...current, crashed: true, crashReason: reason.slice(0, 500), recentCrashes }
      ended = false
      try {
        write(options.dir, file, current)
      } catch {
        // 写不了也不能挡住后面的重启
      }
      return recentCrashes.length
    },
    end() {
      // 已经记了崩溃的，标记要留给下次启动看
      if (ended || current.crashed) return
      ended = true
      try {
        unlinkSync(file)
      } catch {
        // 已经不在了
      }
    }
  }
}
