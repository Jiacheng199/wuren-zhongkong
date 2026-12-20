import { createHash, randomUUID } from 'node:crypto'
import { lstat, open, rename, rm, writeFile } from 'node:fs/promises'
import { basename, extname, join } from 'node:path'
import type { BusinessData, ImportKind, RecapReport, RecapSession, ReportPreview, SpendData } from '@shared/recap'
import type { RecapService } from './index'

const labels = { shopId: '店铺 ID', shopName: '店铺', awemeId: '抖音号 ID', awemeName: '抖音号', roomId: '直播间 ID', externalSessionId: '平台场次', advertiserId: '广告主 ID', accountId: '投放账户' }
type Subjects = Partial<Record<keyof typeof labels, string>>
type Identity = Subjects & { startedAt: number; endedAt: number; timezone: string }
type Parser<T> = (session: RecapSession, files: readonly { name: string; bytes: Buffer }[]) => Promise<{ identity: Identity; data: T }>
export interface Parsers {
  business: Parser<BusinessData>
  spend: Parser<SpendData>
}
interface Imported {
  version: string
  identity: Identity
  business?: BusinessData
  spend?: SpendData
}

const MiB = 1024 * 1024
const keys = Object.keys(labels) as (keyof typeof labels)[]
const pathOf = (dir: string, session: RecapSession) => join(dir, session.id + '.import.json')
const sameSession = (s: RecapSession, d: BusinessData | SpendData) =>
  s.state === 'ended' && d.sessionId === s.id && d.from === s.startedAt && d.to === s.endedAt && d.status === 'ok'

// 只允许复盘所需的指标通过存储和 IPC 边界，文件名、单元格原文和原始身份不进入报表。
function metrics(s: RecapSession, kind: ImportKind, data: BusinessData & SpendData) {
  if (!sameSession(s, data) || typeof data.source !== 'string' || typeof data.note !== 'string') throw new Error('报表不属于所选场次。')
  const { sessionId, from, to, source, note, status } = data
  const meta = { sessionId, from, to, source, note, status }
  const check = (...values: unknown[]) => {
    if (values.some(v => v != null && (typeof v !== 'number' || !Number.isFinite(v) || v < 0))) throw new Error('报表含无效的数值。')
  }
  if (kind === 'spend') {
    check(data.spendYuan, data.roi)
    return { ...meta, spendYuan: data.spendYuan, roi: data.roi }
  }
  const { gmvYuan, orders, averageOrderYuan, viewers, peakOnline, averageStaySec, exposures, clickRate, conversionRate } = data
  check(gmvYuan, orders, averageOrderYuan, viewers, peakOnline, averageStaySec, exposures, clickRate, conversionRate)
  for (const p of data.products ?? []) check(p.units, p.clicks, p.orders, p.salesYuan)
  for (const e of data.events ?? []) check(e.at, e.clicks, e.orders, e.salesYuan)
  return {
    ...meta, gmvYuan, orders, averageOrderYuan, viewers, peakOnline, averageStaySec, exposures, clickRate, conversionRate,
    products: data.products?.map(({ cartIndex, units, salesYuan, clicks, orders }) => ({ cartIndex, units, salesYuan, clicks, orders })),
    events: data.events?.map(({ at, cartIndex, clicks, orders, salesYuan }) => ({ at, cartIndex, clicks, orders, salesYuan }))
  }
}

async function boundedRead(path: string, limit: number): Promise<Buffer> {
  const info = await lstat(path)
  if (!info.isFile() || !info.size || info.size > limit) throw new Error('文件为空、过大或不是普通文件')
  const file = await open(path, 'r')
  try {
    const current = await file.stat()
    if (!current.isFile() || current.ino !== info.ino || current.dev !== info.dev || current.size !== info.size) throw new Error('文件已更改')
    const bytes = Buffer.alloc(info.size)
    for (let offset = 0; offset < bytes.length;) {
      const { bytesRead } = await file.read(bytes, offset, bytes.length - offset, offset)
      if (!bytesRead) throw new Error('文件已更改')
      offset += bytesRead
    }
    if ((await file.stat()).size !== info.size) throw new Error('文件已更改')
    return bytes
  } finally {
    await file.close()
  }
}

export async function readImported(dir: string, s: RecapSession): Promise<Imported | undefined> {
  if (s.state !== 'ended' || !/^话术-\d{8}-\d{4}(-\d+)?$/.test(s.id)) return
  try {
    const saved = JSON.parse((await boundedRead(pathOf(dir, s), 16 * MiB)).toString('utf8')) as Imported
    if (!saved.version || !saved.identity || (!saved.business && !saved.spend)) throw new Error()
    if (saved.business) saved.business = metrics(s, 'business', saved.business)
    if (saved.spend) saved.spend = metrics(s, 'spend', saved.spend)
    for (const rows of [saved.business?.products, saved.business?.events]) {
      if (rows != null && (!Array.isArray(rows) || rows.some((r) => !Number.isSafeInteger(r?.cartIndex)))) throw new Error()
    }
    return saved
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw new Error('本场已导入的数据无法核实，已保留原文件。')
  }
}

function checkIdentity(report: RecapReport, b: Identity, existing?: Identity) {
  const s = report.session
  const { startedAt, endedAt, timezone } = b
  if (!Number.isSafeInteger(startedAt) || !Number.isSafeInteger(endedAt) || startedAt >= endedAt || !timezone) throw new Error('需要完整的开播、下播时间和时区。')
  let range: string
  try {
    const fmt = new Intl.DateTimeFormat('zh-CN', { timeZone: timezone, dateStyle: 'short', timeStyle: 'medium', hourCycle: 'h23' })
    range = fmt.format(startedAt) + ' – ' + fmt.format(endedAt) + ' · ' + timezone
  } catch {
    throw new Error('报表时间或时区无效。')
  }
  // 预览允许页面回读与平台记录有一分钟误差，仍需核实主体并由运营确认。
  const late = report.saved?.source === 'seen' && startedAt <= s.startedAt
  if (endedAt <= s.startedAt || startedAt >= s.endedAt || Math.abs(endedAt - s.endedAt) > 60000 ||
      (!late && Math.abs(startedAt - s.startedAt) > 60000)) throw new Error('开播或下播时间与所选场次不符，请核对场次。')
  if (existing && (existing.startedAt !== startedAt || existing.endedAt !== endedAt)) throw new Error('与本场已确认的官方报表起止时间不一致。')
  const identity: Identity = { ...existing, startedAt, endedAt, timezone }
  const display: string[] = []
  let sharedId = false
  for (const key of keys) {
    const v = b[key]?.trim()
    if (!v) continue
    if (v.length > 100 || /[\x00-\x1f\u202a-\u202e\u2066-\u2069]/.test(v) || /^(?:0+|default|-+|未知|暂无|未提供|\*+)$/i.test(v)) throw new Error(labels[key] + ' 无效。')
    const digest = createHash('sha256').update(v).digest('hex')
    if (existing?.[key] && existing[key] !== digest) throw new Error(labels[key] + ' 与已确认的本场报表不符。')
    if (existing?.[key] && key.endsWith('Id') && key !== 'advertiserId' && key !== 'accountId') sharedId = true
    identity[key] = digest
    display.push(labels[key] + ' ' + v)
  }
  if (!b.shopId?.trim() && !b.shopName?.trim() && !b.awemeId?.trim() && !b.awemeName?.trim()) throw new Error('缺少可核对的店铺或抖音号。')
  if (!b.roomId && !b.externalSessionId && !b.shopId && !b.awemeId && !(b.shopName && b.awemeName)) throw new Error('缺少场次编号或可交叉核对的店铺与抖音号。')
  if (existing && !sharedId && !(existing.shopName && existing.awemeName && b.shopName && b.awemeName)) throw new Error('与本场已导入报表没有共同的店铺、抖音号或场次编号，也无法同时核对店铺和抖音号名称。')
  return { identity, display: display.join(' · '), range }
}

async function filesFor(paths: string[], kind: ImportKind) {
  if (!paths.length || paths.length > (kind === 'business' ? 3 : 1) || new Set(paths).size !== paths.length) throw new Error('经营报表最多选 3 份，千川报表限 1 份，请勿重复选择。')
  const files = []
  let total = 0
  for (const path of paths) {
    if (!['.csv', '.xlsx'].includes(extname(path).toLowerCase())) throw new Error('仅支持 CSV 或 XLSX 官方报表。')
    const bytes = await boundedRead(path, Math.min(8 * MiB, 16 * MiB - total)).catch(() => {
      throw new Error('文件无法安全读取。请选非空的本地普通文件，单份不超过 8 MB，合计不超过 16 MB。')
    })
    total += bytes.length
    files.push({ name: basename(path), bytes })
  }
  return files
}

export function createReportImports(dir: string, recap: RecapService, parsers: Parsers) {
  let pending: { token: string; session: RecapSession; version?: string; next: Imported } | undefined
  async function preview(id: string, kind: ImportKind, paths: string[]): Promise<ReportPreview> {
    pending = undefined
    const report = await recap.get(id)
    if (!report || report.session.state !== 'ended') throw new Error('请选择有明确下播记录的场次。')
    const session = report.session
    const old = await readImported(dir, session)
    const files = await filesFor(paths, kind)
    const { identity: b, data } = await parsers[kind]({ ...session }, files)
    if (data.status !== 'ok') throw new Error(data.note || '文件没有可核实的本场数据。')
    const { identity, display, range } = checkIdentity(report, b, old?.identity)
    const other = (await recap.list()).some((s) => s.id !== id && s.state === 'ended' &&
      s.startedAt < b.endedAt && s.endedAt > b.startedAt &&
      ((s.startedAt >= b.startedAt && s.endedAt <= b.endedAt) ||
       (Math.abs(s.startedAt - b.startedAt) <= 60000 && Math.abs(s.endedAt - b.endedAt) <= 60000)))
    if (other) throw new Error('有多个本机场次与报表时间重叠，无法唯一确认。')
    const saved = { ...metrics(session, kind, data), source: '手动导入 · ' + data.source, note: range + ' · ' + data.note }
    const next = { ...old, version: randomUUID(), identity, [kind]: saved }
    const business: BusinessData = data
    const spend: SpendData = data
    const figures = (kind === 'business'
      ? [business.gmvYuan != null && 'GMV ' + business.gmvYuan + ' 元', business.orders != null && business.orders + ' 单', business.products?.length && business.products.length + ' 个链接', business.events?.length && business.events.length + ' 条增量']
      : [spend.spendYuan != null && '消耗 ' + spend.spendYuan + ' 元', spend.roi != null && 'ROI ' + spend.roi + ' 倍']).filter(Boolean).join(' · ')
    const token = randomUUID()
    pending = { token, session, version: old?.version, next }
    return { token, kind, replacing: !!old?.[kind], identity: display, range, source: data.source, note: data.note, figures }
  }
  async function finish(id: string, token: string, confirm: boolean) {
    const draft = pending
    if (!draft || draft.token !== token || draft.session.id !== id) throw new Error('预览已过期，请重新选择报表。')
    pending = undefined
    if (!confirm) return
    const current = (await recap.get(id))?.session
    if (!current || current.state !== 'ended' || current.startedAt !== draft.session.startedAt || current.endedAt !== draft.session.endedAt ||
        (await readImported(dir, current))?.version !== draft.version) throw new Error('场次或报表已变化，请重新核对。')
    const path = pathOf(dir, current)
    const json = JSON.stringify(draft.next)
    if (Buffer.byteLength(json) > 16 * MiB) throw new Error('本场明细过大，请减少导入的明细范围。')
    const temp = path + '.' + token + '.tmp'
    try {
      await writeFile(temp, json, { flag: 'wx', mode: 0o600 })
      await rename(temp, path)
    } catch {
      await rm(temp, { force: true }).catch(() => undefined)
      throw new Error('未能保存报表，请检查本机磁盘空间。原记录已保留。')
    }
  }
  return { preview, finish }
}
