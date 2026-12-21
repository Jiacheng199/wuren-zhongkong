/** 下播自动保存本机汇总，旧场次和复盘明细仍按需读取。 */
import { randomUUID } from 'node:crypto'
import { mkdir, open, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import type { BusinessData, RecapReport, RecapSession, SessionReport, SpendData } from '@shared/recap'
import { validTalks } from './talks'
import { readImported } from './imports'
import { verifyBinding, type SessionBinding } from './binding'
import { RECORD_FILE_PATTERN } from '../comments/csv'
import { correctedViewerCount } from '../comments/history'
import type { CommentRecorder } from '../comments/recorder'
import { readLogRange } from '../store'
import { formatDuration, REPORT_FILE_PATTERN, TRANSCRIPT_FILE_PATTERN, type EndedTranscript } from '../voice/transcript'
import { buildRecap } from './report'
import { parseTranscript, type TranscriptData } from './transcriptFile'

const DAY = 24 * 60 * 60 * 1000

type Reader<T> = (session: RecapSession & { binding?: SessionBinding }, userDataDir: string) => Promise<T>

async function readMetrics<T extends BusinessData | SpendData>(reader: Reader<T> | undefined, session: RecapSession, dir: string, binding?: SessionBinding) {
  if (!reader || session.state !== 'ended') return undefined
  const missing = { sessionId: session.id, from: session.startedAt, to: session.endedAt, status: 'missing' as const, source: '' }
  try {
    const data = await reader({ ...session, binding }, dirname(dir))
    if (data.status === 'ok' && !binding) return { ...missing, status: 'unavailable' as const, note: '尚未核实外部场次和账号' }
    if (data.sessionId !== session.id || data.from !== session.startedAt || data.to !== session.endedAt) {
      return { ...missing, note: '场次或时间范围不一致，已排除' }
    }
    return data
  } catch {
    return { ...missing, note: '读取失败，可刷新重试' }
  }
}

export interface RecapServiceOptions {
  readBinding?: (session: RecapSession, userDataDir: string) => Promise<SessionBinding | undefined>
  readBusiness?: Reader<BusinessData>
  readSpend?: Reader<SpendData>
  transcriptDir: string
  logDir: string
  /** 正在记的那个话术文件（完整路径）；没在直播时为 undefined */
  liveFile: () => string | undefined
  /** 读之前把攒着没写的话术写下去 */
  flush?: () => Promise<void>
  now?: () => number
}

export interface RecapService {
  finish(ended: Promise<EndedTranscript>, comments: ReturnType<CommentRecorder['setLive']>): Promise<void>
  pending(): Promise<void>
  /** 播过的场次，新的在前 */
  list(): Promise<RecapSession[]>
  /** 某一场的复盘；没有这一场时为 null */
  get(id: string): Promise<RecapReport | null>
}

/** 同分钟重开也会加序号，只有带续写标记的分卷才并入上一场。 */
async function continuation(path: string): Promise<boolean> {
  const file = await open(path, 'r')
  try {
    const { buffer, bytesRead } = await file.read(Buffer.alloc(512), 0, 512, 0)
    return buffer.toString('utf8', 0, bytesRead).split('\n')[1]?.includes('接上一个文件（超过大小上限）') ?? false
  } finally {
    await file.close()
  }
}

function summary(r: RecapReport, comments: number | null): string {
  const parts = [`本场时长 ${formatDuration(r.durationMs)}`]
  if (comments !== null) parts.push(`记录到 ${comments} 条可见观众评论`)
  if (!r.logsMissing) {
    parts.push(`软件发出 ${r.replies.sent} 条回复`)
    const top = r.products[0]
    parts.push(top ? `通过软件讲解了 ${r.products.length} 个商品，其中 ${top.cartIndex} 号讲解 ${top.count} 次` : '未记录到软件成功切换讲解')
  }
  return parts.join('，') + '。'
}

export function createRecapService(options: RecapServiceOptions): RecapService {
  const now = options.now ?? Date.now
  const dir = options.transcriptDir
  let pending = Promise.resolve()

  const groups = async (): Promise<Map<string, string[]>> => {
    const names = (await readdir(dir, { withFileTypes: true }).catch((e: NodeJS.ErrnoException) => {
      if (e.code === 'ENOENT') return []
      throw e
    })).filter((e) => e.isFile()).map((e) => e.name)
    const map = new Map<string, string[]>()
    let previous = ''
    const csvs = names.filter((n) => TRANSCRIPT_FILE_PATTERN.test(n))
    for (const name of csvs.sort((a, b) => a.slice(0, -4).localeCompare(b.slice(0, -4), 'zh-CN', { numeric: true }))) {
      const id = name.slice(0, -4)
      const prefix = /^话术-\d{8}-\d{4}/.exec(id)![0]
      if (previous.startsWith(prefix) && await continuation(join(dir, name)).catch(() => false)) {
        map.get(previous)!.push(name)
      } else {
        previous = id
        map.set(id, [name])
      }
    }
    for (const name of names.filter((n) => REPORT_FILE_PATTERN.test(n))) {
      const id = name.slice(0, -5)
      if (!map.has(id)) map.set(id, [])
    }
    return map
  }

  const readSaved = async (id: string): Promise<SessionReport | undefined> => {
    try {
      const r = JSON.parse(await readFile(join(dir, id + '.json'), 'utf8')) as SessionReport
      const s = r.session
      if (s.id !== id || s.state !== 'ended' || !Number.isSafeInteger(s.startedAt) || !Number.isSafeInteger(s.endedAt) || s.endedAt < s.startedAt) return
      if (!['page', 'seen', 'manual'].includes(r.source) || typeof r.summary !== 'string') return
      if (r.commentFile !== null && (typeof r.commentFile !== 'string' || !RECORD_FILE_PATTERN.test(r.commentFile))) return
      if (!validTalks(r.talks)) delete r.talks
      if ([r.comments, r.replies, r.explains, r.products].every((v) => v === null || (Number.isSafeInteger(v) && v >= 0))) return r
    } catch {
      // 汇总缺失或损坏，退回原有的按场复盘。
    }
    return undefined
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

  const load = async (id: string, files: readonly string[], marker: { file: string; at: number } | undefined, saved?: SessionReport): Promise<{ session: RecapSession; transcript: TranscriptData } | undefined> => {
    const contents = await Promise.all(files.map((f) => readFile(join(options.transcriptDir, f), 'utf8').catch(() => '')))
    const transcript = parseTranscript(contents)
    if (saved) return { session: saved.session, transcript }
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
    await pending
  }

  return {
    pending: () => pending,
    finish(ended, comments) {
      // 按下播顺序串行收尾，绑定当时的记录器结果，不读取下一场的当前文件。
      const task = pending.then(async () => {
        const [end, interaction] = await Promise.all([ended, comments])
        if (!TRANSCRIPT_FILE_PATTERN.test(end.file)) throw new Error('下播场次无效')
        const id = [...(await groups())].find(([, files]) => files.includes(end.file))?.[0] ?? end.file.slice(0, -4)
        if (await readSaved(id)) return
        const { startedAt, endedAt, source } = end
        const session: RecapSession = { id, startedAt, endedAt, state: 'ended' }
        const logs = await readLogRange(options.logDir, startedAt, endedAt)
        const report = buildRecap(session, logs, parseTranscript([]))
        const count = interaction?.comments ?? null
        const saved: SessionReport = {
          talks: end.talks,
          session, source, comments: count, commentFile: interaction?.file ?? null,
          replies: logs.length ? report.replies.sent : null,
          explains: logs.length ? report.products.reduce((sum, p) => sum + p.count, 0) : null,
          products: logs.length ? report.products.length : null,
          summary: summary(report, count)
        }
        await mkdir(dir, { recursive: true })
        const target = join(dir, id + '.json')
        const temp = `${target}.${randomUUID()}.tmp`
        try {
          await writeFile(temp, JSON.stringify(saved), { flag: 'wx' })
          await rename(temp, target)
        } catch (error) {
          await rm(temp, { force: true }).catch(() => undefined)
          throw error
        }
      })
      pending = task.catch(() => undefined)
      return task
    },
    async list() {
      await flush()
      const marker = await lastActive()
      const loaded = await Promise.all([...(await groups())].map(async ([id, files]) => await readSaved(id) ?? load(id, files, marker)))
      return loaded.flatMap((x) => (x ? [x.session] : [])).sort((a, b) => b.startedAt - a.startedAt)
    },

    async get(id) {
      await flush()
      const files = (await groups()).get(id)
      if (!files) return null
      const saved = await readSaved(id)
      const loaded = await load(id, files, await lastActive(), saved)
      if (!loaded) return null
      const { session, transcript } = loaded
      // 往前多读三天：开播那一刻是不是暂停着，要看开播前的最后一次接管或恢复
      // 旧 CSV 只精确到秒，新报表有毫秒边界。
      const logs = await readLogRange(options.logDir, session.startedAt - 3 * DAY, session.endedAt + (saved ? 0 : 999))
      if (saved?.commentFile && saved.comments !== null) {
        const count = await correctedViewerCount(join(dir, '..', 'comments'), saved.commentFile).catch(() => undefined)
        if (count !== undefined) {
          saved.comments = count
          saved.summary = saved.summary.replace(/记录到 \d+ 条可见观众评论/, `记录到 ${count} 条可见观众评论`)
        }
      }
      const binding = session.state === 'ended' && options.readBinding
        ? await options.readBinding({ ...session }, dirname(dir)).then((b) => verifyBinding(session, b)).catch(() => undefined)
        : undefined
      const [business, spend] = await Promise.all([
        readMetrics(options.readBusiness, session, dir, binding),
        readMetrics(options.readSpend, session, dir, binding)
      ])
      const report = { ...buildRecap(session, logs, transcript), saved, business, spend }
      try {
        const manual = await readImported(dir, session)
        if (manual?.business) report.business = manual.business
        if (manual?.spend) report.spend = manual.spend
        return report
      } catch {
        return { ...report, importError: '本场导入文件损坏或与场次不符，已保留原文件，未采用其中数据。' }
      }
    }
  }
}
