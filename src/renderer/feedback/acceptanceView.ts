/** 测试验收（RD-0061）纯视图模型：语义版本排序、分组置顶、筛选搜索与状态合并 */
import { ACCEPTANCE_OUTCOME_LABELS } from '@shared/acceptance'
import type { AcceptanceOutcome, AcceptanceRdItem, AcceptanceState, AcceptanceSyncStatus, AcceptanceTestResult } from '@shared/acceptance'
import type { Tone } from './view'

export type AcceptanceScope = 'pending' | 'all' | 'tested'
export type AcceptanceTypeFilter = 'all' | 'Bug' | '需求'

export interface AcceptanceFilter {
  scope: AcceptanceScope
  type: AcceptanceTypeFilter
  query: string
}

export interface AcceptanceRow {
  item: AcceptanceRdItem
  appVersion: string
  latestSubmission?: AcceptanceTestResult
  submissions: AcceptanceTestResult[]
  isCurrentVersion: boolean
  isPending: boolean
  /** Mac 后台判定的老验收，本机没提交过、也不是当前版本：收进折叠组 */
  isStale: boolean
  isLocallyPassed: boolean
  hasUnsyncedSubmission: boolean
  effectiveStatus: string
  effectiveTone: Tone
  catalogMissing?: boolean
}

export type AcceptanceGroupId = 'current-pending' | 'earlier-pending' | 'done-or-submitted' | 'stale-pending'

export interface AcceptanceGroup {
  id: AcceptanceGroupId
  title: string
  rows: AcceptanceRow[]
}

export interface AcceptancePendingCounts {
  current: number
  earlier: number
  /** 自动收起的，不计入 total 和徽标 */
  stale: number
  total: number
  badge: number
}

interface ParsedVersion {
  nums: number[]
  prerelease: string
}

function parseVersion(raw: string): ParsedVersion | null {
  const trimmed = raw.trim().replace(/^[vV]/, '')
  if (!trimmed) return null
  const dashIdx = trimmed.search(/[-+]/)
  const core = dashIdx >= 0 ? trimmed.slice(0, dashIdx) : trimmed
  const suffix = dashIdx >= 0 && trimmed[dashIdx] === '-' ? trimmed.slice(dashIdx + 1) : ''
  const parts = core.split('.')
  if (parts.length === 0) return null
  const nums: number[] = []
  for (const part of parts) {
    if (!/^\d+$/.test(part.trim())) return null
    nums.push(Number(part.trim()))
  }
  return { nums, prerelease: suffix }
}

/** 语义数字段版本比较：0.1.126 > 0.1.125 > 0.1.99 */
export function compareVersions(a: string, b: string): number {
  const pa = parseVersion(a)
  const pb = parseVersion(b)
  if (!pa && !pb) return a.trim().localeCompare(b.trim())
  if (!pa) return -1
  if (!pb) return 1
  const len = Math.max(pa.nums.length, pb.nums.length)
  for (let i = 0; i < len; i++) {
    const diff = (pa.nums[i] ?? 0) - (pb.nums[i] ?? 0)
    if (diff !== 0) return diff
  }
  if (!pa.prerelease && pb.prerelease) return 1
  if (pa.prerelease && !pb.prerelease) return -1
  return pa.prerelease.localeCompare(pb.prerelease)
}

/** 比较两个版本字符串是否指向同一语义版本 */
export function isSameVersion(a: string, b: string): boolean {
  const ta = a.trim()
  const tb = b.trim()
  if (!ta || !tb) return false
  if (ta === tb) return true
  const pa = parseVersion(ta)
  const pb = parseVersion(tb)
  if (!pa || !pb) return false
  return compareVersions(ta, tb) === 0
}

/** 提取版本号列表中的最高版本；无有效版本时返回 null */
export function latestReleaseVersion(versions: string[]): string | null {
  let best: string | null = null
  for (const v of versions) {
    const trimmed = v.trim()
    if (!trimmed) continue
    if (best === null || compareVersions(trimmed, best) > 0) best = trimmed
  }
  return best
}

/** 从 RD 编号中提取数字用于排序：RD-0061 -> 61 */
export function rdNumber(rdId: string): number {
  const m = /(\d+)/.exec(rdId)
  return m ? Number(m[1]) : -1
}

export function rdTypeKind(type: string): 'bug' | 'feature' | 'other' {
  const normalized = type.trim().toLowerCase()
  if (normalized === 'bug' || normalized.includes('bug') || normalized.includes('缺陷')) return 'bug'
  if (normalized === '需求' || normalized.includes('需求') || normalized.includes('feature')) return 'feature'
  return 'other'
}

export function outcomeTone(outcome: AcceptanceOutcome): Tone {
  if (outcome === 'passed') return 'ok'
  if (outcome === 'failed') return 'error'
  return 'warn'
}

export function syncStatusInfo(status: AcceptanceSyncStatus): { label: string; tone: Tone; canRetry: boolean } {
  switch (status) {
    case 'synced':
      return { label: '已同步飞书', tone: 'ok', canRetry: false }
    case 'pending':
      return { label: '等待同步 Mac', tone: 'warn', canRetry: true }
    case 'failed':
      return { label: '同步失败', tone: 'error', canRetry: true }
    case 'localOnly':
      return { label: '仅存本机', tone: 'warn', canRetry: true }
  }
}

const pad = (n: number): string => String(n).padStart(2, '0')

export function formatHm(at: number): string {
  const d = new Date(at)
  return `${pad(d.getHours())}:${pad(d.getMinutes())}`
}

export function connectionSummary(state: AcceptanceState): { tone: Tone; text: string; showPairAction: boolean } {
  if (!state.paired) {
    return {
      tone: 'warn',
      text: '未配对 Mac 管理后台（结果仅存本机，可一键复制发回；在“开播配置 → 这台电脑”配对后自动同步飞书）',
      showPairAction: true
    }
  }
  if (!state.adminOnline) {
    return {
      tone: 'warn',
      text: 'Mac 后台当前离线，提交将先存本机，连上后自动写回飞书',
      showPairAction: false
    }
  }
  if (state.syncedAt) {
    return {
      tone: 'ok',
      text: `已连接 Mac 后台 · 清单同步于 ${formatHm(state.syncedAt)}`,
      showPairAction: false
    }
  }
  return {
    tone: 'muted',
    text: '已连接，正在同步飞书验收清单…',
    showPairAction: false
  }
}

function computeEffectiveStatus(item: AcceptanceRdItem, latest?: AcceptanceTestResult): { text: string; tone: Tone } {
  if (latest) {
    const outcomeLabel = ACCEPTANCE_OUTCOME_LABELS[latest.outcome]
    if (latest.syncStatus === 'pending') {
      return { text: `${outcomeLabel}（等待同步 Mac）`, tone: 'warn' }
    }
    if (latest.syncStatus === 'failed') {
      return { text: `${outcomeLabel}（同步失败）`, tone: 'error' }
    }
    if (latest.syncStatus === 'localOnly') {
      return { text: `${outcomeLabel}（仅存本机）`, tone: 'warn' }
    }
    // syncStatus === 'synced'
    if (item.status === '待验证') {
      if (latest.outcome === 'passed') {
        return { text: '测试通过（已同步，待清单刷新）', tone: 'ok' }
      }
      if (latest.outcome === 'failed') {
        return { text: '测试失败（已同步飞书）', tone: 'error' }
      }
      return { text: '待复测（已同步飞书）', tone: 'warn' }
    }
  }
  if (item.status === '已完成' || item.status === '已解决' || item.status === '已实现') {
    return { text: item.status, tone: 'ok' }
  }
  if (item.status === '待验证') {
    return { text: '待验证', tone: 'warn' }
  }
  return { text: item.status || '未知状态', tone: 'muted' }
}

/** 将飞书验收清单与本机提交记录按 rdId 合并为统一视图行 */
export function mergeAcceptanceRows(state: AcceptanceState): AcceptanceRow[] {
  const byRd = new Map<string, AcceptanceTestResult[]>()
  for (const sub of state.submissions) {
    const list = byRd.get(sub.rdId)
    if (list) list.push(sub)
    else byRd.set(sub.rdId, [sub])
  }
  for (const list of byRd.values()) {
    list.sort((a, b) => b.testedAt - a.testedAt)
  }

  const seen = new Set<string>()
  const rows: AcceptanceRow[] = []

  const buildRow = (item: AcceptanceRdItem, catalogMissing = false): AcceptanceRow => {
    const submissions = byRd.get(item.rdId) ?? []
    const latestSubmission = submissions[0]
    const isCurrentVersion = item.releaseVersions.some((v) => isSameVersion(v, state.appVersion))
    const isLocallyPassed = latestSubmission?.outcome === 'passed'
    const hasUnsyncedSubmission = !!latestSubmission && latestSubmission.syncStatus !== 'synced'
    const isPending = !catalogMissing && item.status === '待验证' && !(isLocallyPassed && latestSubmission?.syncStatus === 'synced')
    const eff = computeEffectiveStatus(item, latestSubmission)
    return {
      item,
      appVersion: state.appVersion,
      latestSubmission,
      submissions,
      isCurrentVersion,
      isPending,
      isStale: isPending && !!item.stale && !isCurrentVersion && !latestSubmission,
      isLocallyPassed,
      hasUnsyncedSubmission,
      effectiveStatus: eff.text,
      effectiveTone: eff.tone,
      ...(catalogMissing ? { catalogMissing: true } : {})
    }
  }

  for (const item of state.items) {
    seen.add(item.rdId)
    rows.push(buildRow(item, false))
  }

  // 兜底：未配对离线或清单尚未拉回时，本机已有提交的 RD 也能在「本机已测 / 全部」里看到
  for (const [rdId, list] of byRd.entries()) {
    if (seen.has(rdId)) continue
    const latest = list[0]!
    const synthetic: AcceptanceRdItem = {
      rdId,
      title: `${rdId}（等待同步飞书清单）`,
      type: '',
      status: latest.outcome === 'passed' && latest.syncStatus === 'synced' ? '已完成' : '待验证',
      releaseVersions: latest.appVersion ? [latest.appVersion] : [],
      acceptanceCriteria: '',
      updatedAt: new Date(latest.testedAt).toISOString()
    }
    rows.push(buildRow(synthetic, true))
  }

  return rows
}

function matchesType(row: AcceptanceRow, type: AcceptanceTypeFilter): boolean {
  if (type === 'all') return true
  const kind = rdTypeKind(row.item.type)
  return type === 'Bug' ? kind === 'bug' : kind === 'feature'
}

function matchesQuery(row: AcceptanceRow, rawQuery: string): boolean {
  const q = rawQuery.trim().toLowerCase()
  if (!q) return true
  const rdLower = row.item.rdId.toLowerCase()
  if (rdLower.includes(q)) return true
  const compactQ = q.replace(/[-\s]/g, '')
  if (compactQ && rdLower.replace(/[-\s]/g, '').includes(compactQ)) return true
  if (row.item.title.toLowerCase().includes(q)) return true
  if (row.item.releaseVersions.some((v) => v.toLowerCase().includes(q))) return true
  return false
}

function compareRdDesc(a: AcceptanceRow, b: AcceptanceRow): number {
  const diff = rdNumber(b.item.rdId) - rdNumber(a.item.rdId)
  return diff !== 0 ? diff : b.item.rdId.localeCompare(a.item.rdId)
}

function compareEarlierPending(a: AcceptanceRow, b: AcceptanceRow): number {
  const va = latestReleaseVersion(a.item.releaseVersions)
  const vb = latestReleaseVersion(b.item.releaseVersions)
  if (va && !vb) return -1
  if (!va && vb) return 1
  if (va && vb) {
    const vDiff = compareVersions(vb, va)
    if (vDiff !== 0) return vDiff
  }
  return compareRdDesc(a, b)
}

function rowTimestamp(row: AcceptanceRow): number {
  if (row.latestSubmission) return row.latestSubmission.testedAt
  const parsed = Date.parse(row.item.updatedAt)
  return Number.isFinite(parsed) ? parsed : 0
}

function compareDoneOrSubmitted(a: AcceptanceRow, b: AcceptanceRow): number {
  if (a.hasUnsyncedSubmission !== b.hasUnsyncedSubmission) {
    return a.hasUnsyncedSubmission ? -1 : 1
  }
  const timeDiff = rowTimestamp(b) - rowTimestamp(a)
  if (timeDiff !== 0) return timeDiff
  return compareEarlierPending(a, b)
}

/**
 * 按当前版本置顶规则分组并筛选：
 * 1. 当前版本 <appVersion> 待验收（RD 编号倒序）
 * 2. 更早版本待验收（最新版本号倒序，无版本排后，再按 RD 编号倒序）
 * 3. 近期已完成 / 本机已提交（all/tested 显示；pending 下保留本机刚提交待同步或刚通过的条目防止瞬间消失）
 * 4. 较早版本，已自动收起（最后，界面上默认折叠）
 */
export function groupAcceptanceRows(
  rows: AcceptanceRow[],
  filter: AcceptanceFilter,
  appVersion?: string,
  recentRdIds?: ReadonlySet<string>
): AcceptanceGroup[] {
  const ver = (appVersion ?? rows[0]?.appVersion ?? '').trim()
  const filtered = rows.filter((row) => {
    if (!matchesType(row, filter.type)) return false
    if (!matchesQuery(row, filter.query)) return false
    if (filter.scope === 'tested' && !row.latestSubmission) return false
    return true
  })

  const currentPending: AcceptanceRow[] = []
  const earlierPending: AcceptanceRow[] = []
  const doneOrSubmitted: AcceptanceRow[] = []
  const stalePending: AcceptanceRow[] = []

  for (const row of filtered) {
    const activelyPending = row.isPending && !row.isLocallyPassed
    if (activelyPending) {
      if (row.isStale) stalePending.push(row)
      else if (row.isCurrentVersion) currentPending.push(row)
      else earlierPending.push(row)
      continue
    }

    if (filter.scope === 'all' || filter.scope === 'tested') {
      doneOrSubmitted.push(row)
      continue
    }

    // scope === 'pending'：保留本机待同步、刚点通过但清单未刷、或本次会话刚提交的条目
    const keepInPending =
      row.hasUnsyncedSubmission ||
      (row.item.status === '待验证' && row.isLocallyPassed) ||
      !!recentRdIds?.has(row.item.rdId)
    if (keepInPending) {
      doneOrSubmitted.push(row)
    }
  }

  currentPending.sort(compareRdDesc)
  earlierPending.sort(compareEarlierPending)
  doneOrSubmitted.sort(compareDoneOrSubmitted)
  stalePending.sort(compareEarlierPending)

  const groups: AcceptanceGroup[] = []
  if (currentPending.length > 0) {
    groups.push({
      id: 'current-pending',
      title: ver ? `当前版本 ${ver} 待验收` : '当前版本待验收',
      rows: currentPending
    })
  }
  if (earlierPending.length > 0) {
    groups.push({
      id: 'earlier-pending',
      title: '更早版本待验收',
      rows: earlierPending
    })
  }
  if (doneOrSubmitted.length > 0) {
    groups.push({
      id: 'done-or-submitted',
      title: '近期已完成 / 本机已提交',
      rows: doneOrSubmitted
    })
  }
  if (stalePending.length > 0) {
    groups.push({
      id: 'stale-pending',
      title: '较早版本，已自动收起',
      rows: stalePending
    })
  }
  return groups
}

/** 计算待验收计数明细（排除本机已点“测试通过”的条目） */
export function pendingCounts(state: AcceptanceState | null): AcceptancePendingCounts {
  if (!state) return { current: 0, earlier: 0, stale: 0, total: 0, badge: 0 }
  const rows = mergeAcceptanceRows(state)
  let current = 0
  let earlier = 0
  let stale = 0
  for (const row of rows) {
    if (!row.isPending || row.isLocallyPassed) continue
    if (row.isStale) stale++
    else if (row.isCurrentVersion) current++
    else earlier++
  }
  const total = current + earlier
  return { current, earlier, stale, total, badge: current > 0 ? current : total }
}

/** 顶栏「测试验收」页签徽标数：优先显示当前版本待验收数；当前版本为 0 时回退总待验收数 */
export function pendingBadgeCount(state: AcceptanceState | null): number {
  return pendingCounts(state).badge
}

export function isLongCriteria(text: string): boolean {
  const trimmed = text.trim()
  return trimmed.length > 140 || trimmed.split('\n').length > 3
}
