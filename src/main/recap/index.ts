/**
 * 下播复盘（CLAUDE.md 第 26 条）：列出播过的场次，按需把某一场的操作日志和话术记录汇总成一份复盘。
 * 只读本机文件，不另存、不上传、不碰百应页面。有哪些场次以话术记录的文件为准（开播就会建，保留 90 天）。
 */
import { readFile, readdir } from 'node:fs/promises'
import { join } from 'node:path'
import type { RecapReport, RecapSession } from '@shared/recap'
import { readLogRange } from '../store'
import { TRANSCRIPT_FILE_PATTERN } from '../voice/transcript'
import { buildRecap } from './report'
import { parseTranscript, type TranscriptData } from './transcriptFile'

const DAY = 24 * 60 * 60 * 1000

export interface RecapServiceOptions {
  transcriptDir: string
  logDir: string
  /** 正在记的那个话术文件（完整路径）；没在直播时为 undefined */
  liveFile: () => string | undefined
  /** 读之前把攒着没写的话术写下去 */
  flush?: () => Promise<void>
  now?: () => number
}

export interface RecapService {
  /** 播过的场次，新的在前 */
  list(): Promise<RecapSession[]>
  /** 某一场的复盘；没有这一场时为 null */
  get(id: string): Promise<RecapReport | null>
}

/** 话术-20261213-2030-2.csv → 话术-20261213-2030：开播时间一样的几个文件是同一场 */
const baseOf = (file: string): string => /^话术-\d{8}-\d{4}/.exec(file)![0]
const partOf = (file: string): number => Number(/^话术-\d{8}-\d{4}-(\d+)\.csv$/.exec(file)?.[1] ?? 1)

export function createRecapService(options: RecapServiceOptions): RecapService {
  const now = options.now ?? Date.now

  const groups = async (): Promise<Map<string, string[]>> => {
    const names = await readdir(options.transcriptDir).catch(() => [] as string[])
    const map = new Map<string, string[]>()
    for (const name of names.filter((n) => TRANSCRIPT_FILE_PATTERN.test(n)).sort((a, b) => partOf(a) - partOf(b))) {
      const files = map.get(baseOf(name))
      if (files) files.push(name)
      else map.set(baseOf(name), [name])
    }
    return map
  }

  /** 软件关掉前最后一次“还在播”的时间（每分钟记一次），比最后一句话更接近真正的结束 */
  const lastActive = async (): Promise<{ file: string; at: number } | undefined> => {
    try {
      const m = JSON.parse(await readFile(join(options.transcriptDir, 'current-transcript.json'), 'utf8')) as { file?: unknown; lastActiveAt?: unknown }
      return typeof m.file === 'string' && typeof m.lastActiveAt === 'number' ? { file: m.file, at: m.lastActiveAt } : undefined
    } catch {
      return undefined
    }
  }

  const load = async (id: string, files: readonly string[], marker: { file: string; at: number } | undefined): Promise<{ session: RecapSession; transcript: TranscriptData } | undefined> => {
    const contents = await Promise.all(files.map((f) => readFile(join(options.transcriptDir, f), 'utf8').catch(() => '')))
    const transcript = parseTranscript(contents)
    const { startedAt, endedAt, lastAt } = transcript
    if (startedAt === undefined) return undefined
    const live = options.liveFile()
    if (live && files.some((f) => join(options.transcriptDir, f) === live)) return { session: { id, startedAt, endedAt: now(), state: 'live' }, transcript }
    if (endedAt !== undefined) return { session: { id, startedAt, endedAt, state: 'ended' }, transcript }
    const seen = marker && files.includes(marker.file) ? marker.at : 0
    return { session: { id, startedAt, endedAt: Math.max(startedAt, lastAt ?? startedAt, seen), state: 'cut' }, transcript }
  }

  const flush = async (): Promise<void> => {
    await options.flush?.().catch(() => undefined)
  }

  return {
    async list() {
      await flush()
      const marker = await lastActive()
      const loaded = await Promise.all([...(await groups())].map(([id, files]) => load(id, files, marker)))
      return loaded.flatMap((x) => (x ? [x.session] : [])).sort((a, b) => b.startedAt - a.startedAt)
    },

    async get(id) {
      await flush()
      const files = (await groups()).get(id)
      const loaded = files && (await load(id, files, await lastActive()))
      if (!loaded) return null
      const { session, transcript } = loaded
      // 往前多读三天：开播那一刻是不是暂停着，要看开播前的最后一次接管或恢复
      const logs = await readLogRange(options.logDir, session.startedAt - 3 * DAY, session.endedAt + 1000)
      return buildRecap(session, logs, transcript)
    }
  }
}
