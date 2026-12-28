import { execFile } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

export const BASE_TOKEN = 'WgRbbpPslaiNhwsmu55cKnKKnTR'
export const RD_TABLE = 'tbloEoVBSryQ54fM'
export const RD_VIEW = 'vewwCKdWau'
export const FB_TABLE = 'tblcFZeLOd1AUDZk'
export const VER_TABLE = 'tblWlmc33thkm8kT'
export const PROJECT_ID = 'reczz28mIQzw0TI6'

const CATALOG_FILE = '验收清单.json'
const RECEIPTS_DIR = 'acceptance-receipts'
const DAY_MS = 24 * 60 * 60 * 1000
const RECENT_DONE_MS = 14 * DAY_MS
// 较早版本的验收自动收起：发布满 7 天、之后又正式发过至少 3 个新版；满 30 天不再下发（飞书里还在）
export const STALE_AFTER_MS = 7 * DAY_MS
export const STALE_MIN_NEWER = 3
export const STALE_DROP_MS = 30 * DAY_MS
const CALM_FEEDBACK = new Set(['待验证', '已实现', '已解决'])
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const RD_ID_RE = /^RD-\d{4,6}$/
const FEEDBACK_ID_RE = /^\d{8}-\d{6}-[0-9a-f]{4}$/
const OUTCOMES = new Set(['passed', 'failed', 'retest'])
const RETRY_DELAY_MS = 1200

export const sha256 = text => createHash('sha256').update(text).digest('hex')
const defaultSleep = ms => new Promise(resolve => setTimeout(resolve, ms))

let writeQueue = Promise.resolve()
function enqueue(task) {
  const next = writeQueue.then(task, task)
  writeQueue = next.catch(() => {})
  return next
}

class PermanentError extends Error {
  constructor(message) {
    super(message)
    this.permanent = true
  }
}

export function runLark(args) {
  return new Promise(resolve => {
    const env = {
      ...process.env,
      LARKSUITE_CLI_NO_UPDATE_NOTIFIER: '1',
      LARKSUITE_CLI_NO_SKILLS_NOTIFIER: '1'
    }
    execFile('lark-cli', args, { timeout: 20000, maxBuffer: 8 * 1024 * 1024, env }, (_err, stdout, stderr) => {
      const raw = (stdout && stdout.trim()) ? stdout : stderr
      if (!raw || !raw.trim()) return resolve(null)
      try { resolve(JSON.parse(raw)) } catch { resolve(null) }
    })
  })
}

export function parseRecords(res) {
  const data = res?.data
  if (!data || typeof data !== 'object') return { records: [], hasMore: false }
  if (Array.isArray(data.records)) {
    const records = data.records
      .filter(r => r && typeof r === 'object' && typeof (r.record_id ?? r.recordId) === 'string')
      .map(r => ({ recordId: r.record_id ?? r.recordId, fields: r.fields && typeof r.fields === 'object' ? r.fields : {} }))
    return { records, hasMore: Boolean(data.has_more) }
  }
  const fields = Array.isArray(data.fields) ? data.fields : []
  const ids = Array.isArray(data.record_id_list) ? data.record_id_list : []
  const rows = Array.isArray(data.data) ? data.data : []
  const records = []
  for (let i = 0; i < rows.length; i++) {
    const recordId = ids[i]
    const row = rows[i]
    if (typeof recordId !== 'string' || !Array.isArray(row)) continue
    const map = {}
    for (let j = 0; j < fields.length; j++) map[fields[j]] = row[j]
    records.push({ recordId, fields: map })
  }
  return { records, hasMore: Boolean(data.has_more) }
}

export function errorMessage(res, fallback) {
  const msg = res?.error?.message || res?.message
  return typeof msg === 'string' && msg.trim() ? msg.trim().slice(0, 120) : fallback
}

function isConcurrencyConflict(res) {
  const code = res?.error?.code
  if (code === 1254291 || String(code) === '1254291') return true
  const msg = String(res?.error?.message ?? '')
  return msg.includes('1254291')
}

async function listAllRecords(run, baseArgs) {
  const all = []
  let offset = 0
  for (let page = 0; page < 50; page++) {
    const res = await run([
      'base', '+record-list',
      ...baseArgs,
      '--as', 'user',
      '--format', 'json',
      '--limit', '200',
      '--offset', String(offset)
    ])
    if (!res || res.ok !== true) {
      throw new Error(errorMessage(res, '读取飞书数据失败'))
    }
    const { records, hasMore } = parseRecords(res)
    all.push(...records)
    if (!hasMore || records.length === 0) break
    offset += records.length
  }
  return all
}

async function getRecordsByIds(run, tableId, recordIds, fieldIds = []) {
  const uniqueIds = [...new Set(recordIds.filter(id => typeof id === 'string' && id.trim()))]
  if (!uniqueIds.length) return new Map()
  const result = new Map()
  for (let i = 0; i < uniqueIds.length; i += 100) {
    const batch = uniqueIds.slice(i, i + 100)
    const args = ['base', '+record-get', '--base-token', BASE_TOKEN, '--table-id', tableId]
    for (const id of batch) args.push('--record-id', id)
    for (const f of fieldIds) args.push('--field-id', f)
    args.push('--as', 'user', '--format', 'json')
    const res = await run(args)
    if (!res || res.ok !== true) {
      throw new Error(errorMessage(res, '读取飞书记录失败'))
    }
    const { records } = parseRecords(res)
    for (const rec of records) result.set(rec.recordId, rec)
  }
  return result
}

async function upsertWithRetry(run, sleep, tableId, recordId, fields) {
  const args = [
    'base', '+record-upsert',
    '--base-token', BASE_TOKEN,
    '--table-id', tableId,
    '--record-id', recordId,
    '--as', 'user',
    '--format', 'json',
    '--json', JSON.stringify(fields)
  ]
  let res = await run(args)
  if (res && res.ok !== true && isConcurrencyConflict(res)) {
    await sleep(RETRY_DELAY_MS)
    res = await run(args)
  }
  if (!res || res.ok !== true) {
    throw new Error(errorMessage(res, '写入飞书失败'))
  }
  return res
}

function extractLinkIds(value) {
  if (!Array.isArray(value)) return []
  const ids = []
  const seen = new Set()
  for (const item of value) {
    const id = typeof item === 'string' ? item : item?.id
    if (typeof id === 'string' && id.trim() && !seen.has(id.trim())) {
      seen.add(id.trim())
      ids.push(id.trim())
    }
  }
  return ids
}

function belongsOnlyToProject(value) {
  const ids = extractLinkIds(value)
  return ids.length === 1 && ids[0] === PROJECT_ID
}

export function firstSelect(value) {
  if (typeof value === 'string') return value.trim()
  if (Array.isArray(value)) {
    const first = value.find(v => typeof v === 'string' && v.trim())
    return typeof first === 'string' ? first.trim() : ''
  }
  return ''
}

function extractVersion(name) {
  if (typeof name !== 'string') return ''
  const m = name.match(/(?:^|[^\d.])v?(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)(?:$|[^\d.])/)
  return m ? m[1] : ''
}

function compareVersionsDesc(a, b) {
  const split = v => v.split('-')[0].split('.').map(n => Number.parseInt(n, 10) || 0)
  const pa = split(a)
  const pb = split(b)
  const len = Math.max(pa.length, pb.length)
  for (let i = 0; i < len; i++) {
    const diff = (pb[i] ?? 0) - (pa[i] ?? 0)
    if (diff !== 0) return diff
  }
  return b.localeCompare(a)
}

/**
 * 这条“待验证”是不是已经老到不用再单独测。只判断，不写飞书；拿不准一律返回 null（留在清单里）。
 *
 * rd.notes：验收结果、进展说明的原文。rd.releases / rd.feedbacks：对不上记录的那一项传 undefined。
 */
export function staleAcceptance(rd, releasedVersions, nowMs) {
  if (rd.status !== '待验证') return null
  // 有人实测过却还在待验证：没通过、要复测，或者通过后又被退回
  if (rd.notes.some(text => typeof text === 'string' && text.includes('[实际测试结果'))) return null
  if (rd.feedbacks.some(fb => !fb || !CALM_FEEDBACK.has(fb.status))) return null

  if (rd.releases.length === 0) {
    return rd.updatedAt !== null && nowMs - rd.updatedAt >= STALE_AFTER_MS
      ? { kind: 'unreleased', since: rd.updatedAt }
      : null
  }
  if (rd.releases.some(r => !r || !r.released || r.releasedAt === null)) return null
  const newest = [...rd.releases].sort((a, b) => compareVersionsDesc(a.version, b.version))[0]
  const isNewer = (a, b) => compareVersionsDesc(a, b) < 0
  // 用这一版或更新的版本报过关联反馈，说明没修好
  if (rd.feedbacks.some(fb => !fb.version || !isNewer(newest.version, fb.version))) return null
  if (nowMs - newest.releasedAt < STALE_AFTER_MS) return null
  const newer = new Set(releasedVersions.filter(v => isNewer(v, newest.version)))
  return newer.size >= STALE_MIN_NEWER ? { kind: 'old', since: newest.releasedAt } : null
}

export function sanitizePublicText(raw, maxLen) {
  if (typeof raw !== 'string') return ''
  let text = raw.replace(/\r\n?/g, '\n')
  // 移除飞书/Lark 链接、Markdown 链接、人员/群 ID、本机绝对路径和疑似密钥
  text = text.replace(/\[[^\]]*\]\(https?:\/\/[^\s)]*(?:feishu\.cn|larkoffice\.com|larksuite\.com)[^\s)]*\)/gi, '')
  text = text.replace(/https?:\/\/[^\s)\]]*(?:feishu\.cn|larkoffice\.com|larksuite\.com)[^\s)\]]*/gi, '')
  text = text.replace(/\b(?:ou|oc|on|om)_[A-Za-z0-9]{6,}\b/g, '')
  text = text.replace(/(?:\/Users\/|\/home\/|[A-Za-z]:\\)[^\s,，。；;'"`]+/g, '')
  text = text.replace(/\b(?:sk-[A-Za-z0-9_-]{12,}|Bearer\s+[A-Za-z0-9._-]{12,})\b/g, '')
  text = text.replace(/[ \t]{2,}/g, ' ').replace(/\n{3,}/g, '\n\n').trim()
  return text.slice(0, maxLen).trim()
}

function extractLatestResult(raw, fallbackUpdatedAt) {
  const cleaned = sanitizePublicText(raw, 2000)
  if (!cleaned) return undefined
  const firstParagraph = cleaned.split(/\n{2,}/).find(p => p.trim())?.trim() ?? ''
  if (!firstParagraph) return undefined
  let summary = firstParagraph
  if (firstParagraph.startsWith('[')) {
    const lines = firstParagraph.split('\n').map(l => l.trim()).filter(Boolean)
    const collected = [lines[0]]
    for (let i = 1; i < lines.length; i++) {
      if (lines[i].startsWith('[')) break
      collected.push(lines[i])
    }
    summary = collected.join(' ')
  }
  summary = summary.slice(0, 600).trim()
  if (!summary) return undefined
  const tsMatch = summary.match(/(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2})/)
  const updatedAt = tsMatch
    ? `${tsMatch[1]}T${tsMatch[2]}:00.000+08:00`
    : fallbackUpdatedAt
  return { summary, updatedAt }
}

function parseTimestamp(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value === 'string' && value.trim()) {
    const ms = Date.parse(value)
    if (Number.isFinite(ms)) return ms
  }
  return null
}

function rdNumeric(rdId) {
  const m = rdId.match(/^RD-(\d+)$/)
  return m ? Number.parseInt(m[1], 10) : 0
}

function formatBeijingParts(ms) {
  const d = new Date(ms + 8 * 3600 * 1000)
  const pad = n => String(n).padStart(2, '0')
  return {
    y: d.getUTCFullYear(),
    m: pad(d.getUTCMonth() + 1),
    d: pad(d.getUTCDate()),
    hh: pad(d.getUTCHours()),
    mm: pad(d.getUTCMinutes())
  }
}

function formatBeijingDateTime(ms) {
  const p = formatBeijingParts(ms)
  return `${p.y}-${p.m}-${p.d} ${p.hh}:${p.mm}`
}

function formatBeijingDateStart(ms) {
  const p = formatBeijingParts(ms)
  return `${p.y}-${p.m}-${p.d} 00:00`
}

function prependLine(existing, line) {
  const base = typeof existing === 'string' ? existing.trim() : ''
  if (!base) return line
  if (base.includes(line)) return base
  return `${line}\n${base}`
}

export function isValidAcceptanceCatalog(data) {
  if (!data || typeof data !== 'object') return false
  if (typeof data.rev !== 'string' || !/^[0-9a-f]{16}$/.test(data.rev)) return false
  if (typeof data.syncedAt !== 'number' || !Number.isFinite(data.syncedAt)) return false
  if (!Array.isArray(data.items)) return false
  for (const item of data.items) {
    if (!item || typeof item !== 'object') return false
    if (typeof item.rdId !== 'string' || !RD_ID_RE.test(item.rdId)) return false
    if (typeof item.title !== 'string' || typeof item.type !== 'string' || typeof item.status !== 'string') return false
    if (!Array.isArray(item.releaseVersions) || !item.releaseVersions.every(v => typeof v === 'string')) return false
    if (typeof item.acceptanceCriteria !== 'string' || typeof item.updatedAt !== 'string') return false
    if (item.priority !== undefined && typeof item.priority !== 'string') return false
    if (item.stale !== undefined && item.stale !== 'old' && item.stale !== 'unreleased') return false
    if (item.latestResult !== undefined) {
      if (!item.latestResult || typeof item.latestResult !== 'object') return false
      if (typeof item.latestResult.summary !== 'string' || typeof item.latestResult.updatedAt !== 'string') return false
    }
  }
  return true
}

export function readAcceptanceCatalog(dir) {
  const file = join(dir, CATALOG_FILE)
  if (!existsSync(file)) return null
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8'))
    return isValidAcceptanceCatalog(parsed) ? parsed : null
  } catch {
    return null
  }
}

export async function refreshAcceptanceCatalog(dir, deps = {}) {
  const run = deps.run ?? runLark
  const now = deps.now ?? (() => Date.now())
  const nowMs = now()

  // 1. 分页拉取版本管理，建立 releaseRecordId -> 版本号、发布状态和日期 映射
  const versionRecords = await listAllRecords(run, [
    '--base-token', BASE_TOKEN,
    '--table-id', VER_TABLE,
    '--field-id', '版本名称',
    '--field-id', '所属项目',
    '--field-id', '发布状态',
    '--field-id', '实际发布日'
  ])
  const versionMap = new Map()
  for (const rec of versionRecords) {
    if (rec.fields['所属项目'] !== undefined && rec.fields['所属项目'] !== null && !belongsOnlyToProject(rec.fields['所属项目'])) {
      continue
    }
    const ver = extractVersion(rec.fields['版本名称'])
    if (ver) {
      versionMap.set(rec.recordId, {
        version: ver,
        released: firstSelect(rec.fields['发布状态']) === '已发布',
        releasedAt: parseTimestamp(rec.fields['实际发布日'])
      })
    }
  }
  const releasedVersions = [...versionMap.values()].filter(v => v.released).map(v => v.version)

  // 2. 分页拉取研发任务（限定视图），严格校验所属项目并白名单脱敏
  const rdRecords = await listAllRecords(run, [
    '--base-token', BASE_TOKEN,
    '--table-id', RD_TABLE,
    '--view-id', RD_VIEW,
    '--field-id', '任务编号',
    '--field-id', '任务名称',
    '--field-id', '任务类型',
    '--field-id', '优先级',
    '--field-id', '研发状态',
    '--field-id', '所属项目',
    '--field-id', '发布版本',
    '--field-id', '验收标准',
    '--field-id', '验收结果',
    '--field-id', '进展说明',
    '--field-id', '用户反馈',
    '--field-id', '完成日期',
    '--field-id', '更新时间'
  ])

  // 3. 待验证条目关联的反馈，只用来判断老的验收能不能收起；读不到就整次不更新，沿用上一份清单
  const feedbackMap = await getRecordsByIds(
    run,
    FB_TABLE,
    rdRecords
      .filter(r => belongsOnlyToProject(r.fields['所属项目']) && firstSelect(r.fields['研发状态']) === '待验证')
      .flatMap(r => extractLinkIds(r.fields['用户反馈'])),
    ['处理状态', '反馈版本']
  )

  const items = []
  for (const rec of rdRecords) {
    const f = rec.fields
    if (!belongsOnlyToProject(f['所属项目'])) continue
    const rdId = typeof f['任务编号'] === 'string' ? f['任务编号'].trim() : ''
    if (!RD_ID_RE.test(rdId)) continue
    const status = firstSelect(f['研发状态'])
    if (status !== '待验证' && status !== '已完成') continue
    if (status === '已完成') {
      const doneTs = parseTimestamp(f['完成日期']) ?? parseTimestamp(f['更新时间'])
      if (doneTs === null || (nowMs - doneTs) > RECENT_DONE_MS) continue
    }
    const releases = extractLinkIds(f['发布版本']).map(id => versionMap.get(id))
    const stale = staleAcceptance({
      status,
      notes: [f['验收结果'], f['进展说明']],
      releases,
      feedbacks: extractLinkIds(f['用户反馈']).map(id => {
        const fb = feedbackMap.get(id)?.fields
        return fb && { status: firstSelect(fb['处理状态']), version: extractVersion(fb['反馈版本']) }
      }),
      updatedAt: parseTimestamp(f['更新时间'])
    }, releasedVersions, nowMs)
    if (stale && nowMs - stale.since >= STALE_DROP_MS) continue
    const updatedAt = typeof f['更新时间'] === 'string' && Number.isFinite(Date.parse(f['更新时间']))
      ? f['更新时间']
      : new Date(nowMs).toISOString()
    const releaseVersions = [...new Set(releases.filter(Boolean).map(r => r.version))].sort(compareVersionsDesc)
    const priority = firstSelect(f['优先级']).slice(0, 32)
    const latestResult = extractLatestResult(f['验收结果'], updatedAt)
    const item = {
      rdId,
      title: sanitizePublicText(f['任务名称'], 200),
      type: firstSelect(f['任务类型']).slice(0, 32),
      ...(priority ? { priority } : {}),
      status,
      releaseVersions,
      acceptanceCriteria: sanitizePublicText(f['验收标准'], 800),
      ...(latestResult ? { latestResult } : {}),
      ...(stale ? { stale: stale.kind } : {}),
      updatedAt
    }
    items.push(item)
  }

  items.sort((a, b) => {
    const sa = a.status === '待验证' ? 0 : 1
    const sb = b.status === '待验证' ? 0 : 1
    if (sa !== sb) return sa - sb
    return rdNumeric(b.rdId) - rdNumeric(a.rdId) || b.rdId.localeCompare(a.rdId)
  })

  const rev = sha256(JSON.stringify(items)).slice(0, 16)
  const catalog = { rev, syncedAt: nowMs, items }

  await mkdir(dir, { recursive: true, mode: 0o700 })
  const target = join(dir, CATALOG_FILE)
  const tmp = `${target}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`
  await writeFile(tmp, JSON.stringify(catalog), { mode: 0o600 })
  await rename(tmp, target)
  return catalog
}

function validateReport(report) {
  if (!report || typeof report !== 'object') return null
  const { submissionId, rdId, outcome, appVersion, testedAt, note, feedbackId } = report
  if (typeof submissionId !== 'string' || !UUID_RE.test(submissionId)) return null
  if (typeof rdId !== 'string' || !RD_ID_RE.test(rdId)) return null
  if (typeof outcome !== 'string' || !OUTCOMES.has(outcome)) return null
  if (typeof appVersion !== 'string') return null
  const ver = appVersion.trim()
  if (!ver || ver.length > 64 || /[\r\n\t\0]/.test(ver)) return null
  if (typeof testedAt !== 'number' || !Number.isFinite(testedAt) || testedAt <= 0) return null
  if (typeof note !== 'string' || Array.from(note).length > 1000) return null
  if ((outcome === 'failed' || outcome === 'retest') && !note.trim()) return null
  if (feedbackId !== undefined && (typeof feedbackId !== 'string' || !FEEDBACK_ID_RE.test(feedbackId))) return null
  return {
    submissionId,
    rdId,
    outcome,
    appVersion: ver,
    testedAt,
    note,
    feedbackId
  }
}

export function acceptanceRecorder(dir, deps = {}) {
  const run = deps.run ?? runLark
  const now = deps.now ?? (() => Date.now())
  const sleep = deps.sleep ?? defaultSleep
  const receiptsDir = join(dir, RECEIPTS_DIR)

  return async (_deviceId, rawReport, paired) => {
    if (typeof paired !== 'function' || !paired()) {
      return { status: 'failed', message: '参数格式无效' }
    }
    const report = validateReport(rawReport)
    if (!report) {
      return { status: 'failed', message: '参数格式无效' }
    }

    return enqueue(async () => {
      const key = sha256(report.submissionId)
      const receiptFile = join(receiptsDir, key)
      let locked = false
      try {
        const existing = await readFile(receiptFile, 'utf8').catch(e => {
          if (e.code !== 'ENOENT') throw e
          return undefined
        })
        if (existing === 'synced') {
          const catalog = readAcceptanceCatalog(dir)
          return catalog ? { status: 'synced', catalog } : { status: 'synced' }
        }
        if (existing !== undefined) {
          return { status: 'waiting', message: '正在同步中，请稍后重试' }
        }
        if (!paired()) return { status: 'failed', message: '设备已解除配对' }

        await mkdir(receiptsDir, { recursive: true, mode: 0o700 })
        await writeFile(receiptFile, 'pending', { flag: 'wx', mode: 0o600 })
        locked = true

        // 1. 在研发任务表定位唯一记录并校验所属项目
        const allRds = await listAllRecords(run, [
          '--base-token', BASE_TOKEN,
          '--table-id', RD_TABLE,
          '--field-id', '任务编号',
          '--field-id', '所属项目'
        ])
        const matches = allRds.filter(r => String(r.fields['任务编号'] ?? '').trim() === report.rdId)
        if (matches.length === 0) throw new PermanentError(`未找到研发任务 ${report.rdId}`)
        if (matches.length > 1) throw new PermanentError(`研发任务 ${report.rdId} 存在重复记录`)
        if (!belongsOnlyToProject(matches[0].fields['所属项目'])) {
          throw new PermanentError(`研发任务 ${report.rdId} 不属于当前项目`)
        }
        const rdRecordId = matches[0].recordId

        // 2. +record-get 重读完整记录（保留已有结论，只增量前插，不碰公式/自动编号字段）
        const rdMap = await getRecordsByIds(run, RD_TABLE, [rdRecordId])
        const rdRec = rdMap.get(rdRecordId)
        if (!rdRec) throw new PermanentError(`无法读取研发任务 ${report.rdId}`)
        const rdFields = rdRec.fields
        if (!belongsOnlyToProject(rdFields['所属项目'])) {
          throw new PermanentError(`研发任务 ${report.rdId} 不属于当前项目`)
        }
        if (!paired()) throw new PermanentError('设备已解除配对')

        const timeStr = formatBeijingDateTime(report.testedAt)
        const ver = report.appVersion.replace(/^v/i, '')
        const cleanNote = sanitizePublicText(report.note, 1000).replace(/[\r\n]+/g, ' ').replace(/\s{2,}/g, ' ').trim()
        const safeNote = cleanNote || (report.note.trim() ? '详情已脱敏' : '')
        const fbSuffix = report.feedbackId ? `（关联反馈 ${report.feedbackId}）` : ''

        let entryLine
        if (report.outcome === 'passed') {
          entryLine = `[实际测试结果 · ${timeStr} · v${ver}] 测试通过${safeNote ? `：${safeNote}` : ''}`
        } else if (report.outcome === 'failed') {
          entryLine = `[实际测试结果 · ${timeStr} · v${ver}] 测试失败：${safeNote}${fbSuffix}`
        } else {
          entryLine = `[实际测试结果 · ${timeStr} · v${ver}] 待复测：${safeNote}${fbSuffix}`
        }

        const rdUpdate = {
          '验收结果': prependLine(rdFields['验收结果'], entryLine)
        }
        if (report.outcome === 'passed') {
          rdUpdate['研发状态'] = ['已完成']
          rdUpdate['完成日期'] = formatBeijingDateStart(now())
        } else if (report.outcome === 'failed') {
          rdUpdate['研发状态'] = ['待验证']
          rdUpdate['进展说明'] = prependLine(
            rdFields['进展说明'],
            `[实际测试结果 · ${timeStr} · v${ver}] 实测未通过：${safeNote.slice(0, 200)}${fbSuffix}`
          )
        } else {
          rdUpdate['研发状态'] = ['待验证']
        }

        await upsertWithRetry(run, sleep, RD_TABLE, rdRecordId, rdUpdate)

        // 3. 联动关联的用户反馈
        const linkedFbIds = extractLinkIds(rdFields['用户反馈'])
        if (linkedFbIds.length > 0 && (report.outcome === 'passed' || report.outcome === 'failed')) {
          for (const fbId of linkedFbIds) {
            const fbMap = await getRecordsByIds(run, FB_TABLE, [fbId])
            const fbRec = fbMap.get(fbId)
            if (!fbRec) continue
            const fbFields = fbRec.fields

            if (report.outcome === 'passed') {
              const fbTaskIds = extractLinkIds(fbFields['关联任务'])
              const otherTaskIds = fbTaskIds.filter(id => id !== rdRecordId)
              let allDone = fbTaskIds.length > 0 && fbTaskIds.includes(rdRecordId)
              if (allDone && otherTaskIds.length > 0) {
                const otherMap = await getRecordsByIds(run, RD_TABLE, otherTaskIds, ['研发状态', '任务编号'])
                allDone = otherTaskIds.every(id => firstSelect(otherMap.get(id)?.fields['研发状态']) === '已完成')
              }
              const fbUpdate = {}
              if (allDone) {
                const fbType = firstSelect(fbFields['类型'])
                if (fbType === 'Bug') fbUpdate['处理状态'] = ['已解决']
                else if (fbType === '需求') fbUpdate['处理状态'] = ['已实现']
                fbUpdate['进展说明'] = prependLine(
                  fbFields['进展说明'],
                  `[${timeStr}] 已在 v${ver} 实际测试通过。`
                )
              } else {
                fbUpdate['进展说明'] = prependLine(
                  fbFields['进展说明'],
                  `[${timeStr}] ${report.rdId} 已在 v${ver} 实际测试通过，其余关联任务仍在跟进中。`
                )
              }
              await upsertWithRetry(run, sleep, FB_TABLE, fbId, fbUpdate)
            } else {
              const curStatus = firstSelect(fbFields['处理状态'])
              const fbUpdate = {
                '进展说明': prependLine(
                  fbFields['进展说明'],
                  `[${timeStr}] ${report.rdId} 在 v${ver} 实测未通过，待继续排查。`
                )
              }
              if (curStatus === '已解决' || curStatus === '已实现') {
                fbUpdate['处理状态'] = ['待验证']
              }
              await upsertWithRetry(run, sleep, FB_TABLE, fbId, fbUpdate)
            }
          }
        }

        // 4. 刷新本地验收清单并写入 synced 回执
        const catalog = await refreshAcceptanceCatalog(dir, deps).catch(() => readAcceptanceCatalog(dir))
        await writeFile(receiptFile, 'synced', { mode: 0o600 })
        return catalog ? { status: 'synced', catalog } : { status: 'synced' }
      } catch (err) {
        if (locked) await unlink(receiptFile).catch(() => {})
        if (err?.permanent) {
          return { status: 'failed', message: err.message }
        }
        return { status: 'waiting', message: err?.message || '同步飞书失败，请稍后重试' }
      }
    })
  }
}

export function createAcceptanceBridge(dir, deps = {}) {
  const recordFn = acceptanceRecorder(dir, deps)
  let syncing = false
  let error = ''
  let pendingRefresh = null

  function summary() {
    const catalog = readAcceptanceCatalog(dir)
    const items = catalog?.items ?? []
    return {
      total: items.length,
      pendingCount: items.filter(i => i.status === '待验证' && !i.stale).length,
      staleCount: items.filter(i => i.stale).length,
      syncedAt: catalog ? catalog.syncedAt : null,
      syncing,
      error
    }
  }

  async function refresh() {
    if (pendingRefresh) return pendingRefresh
    syncing = true
    error = ''
    pendingRefresh = (async () => {
      try {
        await refreshAcceptanceCatalog(dir, deps)
        error = ''
      } catch (err) {
        error = err?.message || '刷新验收清单失败'
      } finally {
        syncing = false
        pendingRefresh = null
      }
      return summary()
    })()
    return pendingRefresh
  }

  async function record(deviceId, report, paired) {
    const receipt = await recordFn(deviceId, report, paired)
    if (receipt.status === 'synced') error = ''
    return receipt
  }

  return {
    catalog: () => readAcceptanceCatalog(dir),
    summary,
    refresh,
    record
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (process.argv.includes('--sync')) {
    const dirIdx = process.argv.indexOf('--dir')
    const dir = (dirIdx >= 0 && process.argv[dirIdx + 1])
      ? process.argv[dirIdx + 1]
      : join(homedir(), 'Library/Application Support/无人中控台管理')
    refreshAcceptanceCatalog(dir)
      .then(catalog => {
        console.log(JSON.stringify({
          ok: true,
          rev: catalog.rev,
          syncedAt: catalog.syncedAt,
          total: catalog.items.length,
          pendingCount: catalog.items.filter(i => i.status === '待验证' && !i.stale).length,
          staleCount: catalog.items.filter(i => i.stale).length
        }))
      })
      .catch(err => {
        console.error(err?.message || String(err))
        process.exitCode = 1
      })
  }
}
