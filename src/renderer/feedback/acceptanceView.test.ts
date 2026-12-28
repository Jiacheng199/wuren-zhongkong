import { describe, expect, it } from 'vitest'
import type { AcceptanceRdItem, AcceptanceState, AcceptanceTestResult } from '@shared/acceptance'
import {
  compareVersions,
  connectionSummary,
  groupAcceptanceRows,
  mergeAcceptanceRows,
  pendingBadgeCount,
  pendingCounts,
  rdNumber
} from './acceptanceView'

function item(overrides: Partial<AcceptanceRdItem> & Pick<AcceptanceRdItem, 'rdId'>): AcceptanceRdItem {
  return {
    title: `标题 ${overrides.rdId}`,
    type: 'Bug',
    status: '待验证',
    releaseVersions: ['0.1.126'],
    acceptanceCriteria: '操作正常',
    updatedAt: '2026-12-21T10:00:00.000Z',
    ...overrides
  }
}

function sub(overrides: Partial<AcceptanceTestResult> & Pick<AcceptanceTestResult, 'rdId'>): AcceptanceTestResult {
  return {
    submissionId: `sub-${overrides.rdId}`,
    outcome: 'passed',
    appVersion: '0.1.126',
    testedAt: Date.parse('2026-12-21T10:05:00.000Z'),
    note: '',
    syncStatus: 'synced',
    ...overrides
  }
}

function makeState(overrides: Partial<AcceptanceState> = {}): AcceptanceState {
  return {
    appVersion: '0.1.126',
    paired: true,
    adminOnline: true,
    syncedAt: new Date(2026, 11, 21, 14, 5).getTime(),
    items: [],
    submissions: [],
    ...overrides
  }
}

describe('acceptanceView 纯视图模型', () => {
  it('按语义数字段比较版本号，避免字符串比较把 0.1.99 排在 0.1.126 前面', () => {
    expect(compareVersions('0.1.126', '0.1.125')).toBeGreaterThan(0)
    expect(compareVersions('0.1.125', '0.1.99')).toBeGreaterThan(0)
    expect(compareVersions('0.1.126', '0.1.99')).toBeGreaterThan(0)
    expect(compareVersions('0.1.10', '0.1.9')).toBeGreaterThan(0)
    expect(compareVersions('0.2.0', '0.1.999')).toBeGreaterThan(0)
    expect(compareVersions('v0.1.126', '0.1.126')).toBe(0)
    expect(compareVersions('1.0', '1.0.0')).toBe(0)
    expect(compareVersions('0.1.126', '0.1.126-beta.1')).toBeGreaterThan(0)
    expect(compareVersions('0.1.126', '')).toBeGreaterThan(0)
    expect(compareVersions('', '0.1.126')).toBeLessThan(0)

    const sorted = ['0.1.99', '0.1.125', '0.1.126', '0.1.9', '0.1.10'].sort((a, b) => compareVersions(b, a))
    expect(sorted).toEqual(['0.1.126', '0.1.125', '0.1.99', '0.1.10', '0.1.9'])
  })

  it('提取 RD 编号按数值大小排序', () => {
    expect(rdNumber('RD-0061')).toBe(61)
    expect(rdNumber('RD-0058')).toBe(58)
    expect(rdNumber('RD-0061')).toBeGreaterThan(rdNumber('RD-0058'))
    expect(rdNumber('RD-1000')).toBe(1000)
    expect(rdNumber('unknown')).toBe(-1)
  })

  it('按当前版本置顶、更早版本倒序（无版本靠后）和 RD 编号倒序分组', () => {
    const state = makeState({
      appVersion: '0.1.126',
      items: [
        item({ rdId: 'RD-0040', releaseVersions: [], status: '待验证' }),
        item({ rdId: 'RD-0045', releaseVersions: ['0.1.99'], status: '待验证' }),
        item({ rdId: 'RD-0050', releaseVersions: ['0.1.125'], status: '待验证' }),
        item({ rdId: 'RD-0052', releaseVersions: ['0.1.125'], status: '待验证' }),
        item({ rdId: 'RD-0058', releaseVersions: ['0.1.125', '0.1.126'], status: '待验证' }),
        item({ rdId: 'RD-0061', releaseVersions: ['0.1.126'], status: '待验证' }),
        item({ rdId: 'RD-0030', releaseVersions: ['0.1.98'], status: '已完成' })
      ]
    })

    const rows = mergeAcceptanceRows(state)
    const pendingGroups = groupAcceptanceRows(rows, { scope: 'pending', type: 'all', query: '' })
    expect(pendingGroups.map((g) => g.title)).toEqual(['当前版本 0.1.126 待验收', '更早版本待验收'])
    expect(pendingGroups[0]!.rows.map((r) => r.item.rdId)).toEqual(['RD-0061', 'RD-0058'])
    expect(pendingGroups[1]!.rows.map((r) => r.item.rdId)).toEqual(['RD-0052', 'RD-0050', 'RD-0045', 'RD-0040'])

    const allGroups = groupAcceptanceRows(rows, { scope: 'all', type: 'all', query: '' })
    expect(allGroups.map((g) => g.title)).toEqual(['当前版本 0.1.126 待验收', '更早版本待验收', '近期已完成 / 本机已提交'])
    expect(allGroups[2]!.rows.map((r) => r.item.rdId)).toEqual(['RD-0030'])
  })

  it('合并本机多条提交与飞书状态，妥善呈现待同步与刚通过待刷清单状态，防止刚点记录在待验收模式消失', () => {
    const state = makeState({
      appVersion: '0.1.126',
      items: [
        item({ rdId: 'RD-0061', status: '待验证' }),
        item({ rdId: 'RD-0060', status: '待验证' }),
        item({ rdId: 'RD-0059', status: '待验证' }),
        item({ rdId: 'RD-0058', status: '已完成' })
      ],
      submissions: [
        sub({ submissionId: 's1', rdId: 'RD-0061', outcome: 'failed', syncStatus: 'synced', testedAt: 1000 }),
        sub({ submissionId: 's2', rdId: 'RD-0061', outcome: 'passed', syncStatus: 'synced', testedAt: 2000 }),
        sub({ submissionId: 's3', rdId: 'RD-0060', outcome: 'passed', syncStatus: 'pending', testedAt: 3000 }),
        sub({ submissionId: 's4', rdId: 'RD-0059', outcome: 'failed', syncStatus: 'failed', syncError: '网络超时', testedAt: 4000 })
      ]
    })

    const rows = mergeAcceptanceRows(state)
    const byId = Object.fromEntries(rows.map((r) => [r.item.rdId, r]))

    expect(byId['RD-0061']!.latestSubmission?.submissionId).toBe('s2')
    expect(byId['RD-0061']!.submissions).toHaveLength(2)
    expect(byId['RD-0061']!.isPending).toBe(false)
    expect(byId['RD-0061']!.effectiveStatus).toContain('已同步')

    expect(byId['RD-0060']!.hasUnsyncedSubmission).toBe(true)
    expect(byId['RD-0060']!.effectiveStatus).toContain('等待同步')

    expect(byId['RD-0059']!.isPending).toBe(true)
    expect(byId['RD-0059']!.effectiveStatus).toContain('同步失败')

    // pending 模式下，RD-0059 仍在当前版本待验收；RD-0060（待同步）和 RD-0061（已通过待清单刷新）留在“近期已完成 / 本机已提交”，不会瞬间消失；RD-0058（无本机提交已完成）不显示
    const pendingGroups = groupAcceptanceRows(rows, { scope: 'pending', type: 'all', query: '' })
    expect(pendingGroups[0]!.rows.map((r) => r.item.rdId)).toEqual(['RD-0059'])
    expect(pendingGroups[1]!.title).toBe('近期已完成 / 本机已提交')
    expect(pendingGroups[1]!.rows.map((r) => r.item.rdId)).toEqual(['RD-0060', 'RD-0061'])

    // 本机已测模式只展示有本机提交的条目
    const testedGroups = groupAcceptanceRows(rows, { scope: 'tested', type: 'all', query: '' })
    const testedIds = testedGroups.flatMap((g) => g.rows.map((r) => r.item.rdId))
    expect(testedIds).toEqual(['RD-0059', 'RD-0060', 'RD-0061'])
  })

  it('支持按类型和关键词（RD 编号不区分大小写、标题、版本号）实时过滤', () => {
    const state = makeState({
      appVersion: '0.1.126',
      items: [
        item({ rdId: 'RD-0058', type: 'Bug', title: '125% 缩放下讲解卡错位', releaseVersions: ['0.1.126'] }),
        item({ rdId: 'RD-0061', type: '需求', title: '主窗口内置测试验收页签', releaseVersions: ['0.1.126'] }),
        item({ rdId: 'RD-0049', type: 'Bug', title: '复盘导入超时', releaseVersions: ['0.1.124'] })
      ]
    })
    const rows = mergeAcceptanceRows(state)

    expect(groupAcceptanceRows(rows, { scope: 'pending', type: 'Bug', query: '' }).flatMap((g) => g.rows.map((r) => r.item.rdId))).toEqual([
      'RD-0058',
      'RD-0049'
    ])
    expect(groupAcceptanceRows(rows, { scope: 'pending', type: '需求', query: '' }).flatMap((g) => g.rows.map((r) => r.item.rdId))).toEqual([
      'RD-0061'
    ])
    expect(groupAcceptanceRows(rows, { scope: 'pending', type: 'all', query: '58' }).flatMap((g) => g.rows.map((r) => r.item.rdId))).toEqual([
      'RD-0058'
    ])
    expect(groupAcceptanceRows(rows, { scope: 'pending', type: 'all', query: 'rd-0061' }).flatMap((g) => g.rows.map((r) => r.item.rdId))).toEqual([
      'RD-0061'
    ])
    expect(groupAcceptanceRows(rows, { scope: 'pending', type: 'all', query: '缩放' }).flatMap((g) => g.rows.map((r) => r.item.rdId))).toEqual([
      'RD-0058'
    ])
    expect(groupAcceptanceRows(rows, { scope: 'pending', type: 'all', query: '0.1.124' }).flatMap((g) => g.rows.map((r) => r.item.rdId))).toEqual([
      'RD-0049'
    ])
  })

  it('徽标计数优先返回当前版本待验收数，当前版本为 0 时回退总待验收数', () => {
    expect(pendingBadgeCount(null)).toBe(0)

    const mixed = makeState({
      appVersion: '0.1.126',
      items: [
        item({ rdId: 'RD-0061', releaseVersions: ['0.1.126'], status: '待验证' }),
        item({ rdId: 'RD-0060', releaseVersions: ['0.1.126'], status: '待验证' }),
        item({ rdId: 'RD-0050', releaseVersions: ['0.1.125'], status: '待验证' })
      ],
      submissions: [sub({ rdId: 'RD-0060', outcome: 'passed', syncStatus: 'pending' })]
    })
    expect(pendingCounts(mixed)).toEqual({ current: 1, earlier: 1, stale: 0, total: 2, badge: 1 })
    expect(pendingBadgeCount(mixed)).toBe(1)

    const onlyEarlier = makeState({
      appVersion: '0.1.126',
      items: [
        item({ rdId: 'RD-0061', releaseVersions: ['0.1.126'], status: '已完成' }),
        item({ rdId: 'RD-0050', releaseVersions: ['0.1.125'], status: '待验证' }),
        item({ rdId: 'RD-0049', releaseVersions: ['0.1.99'], status: '待验证' })
      ]
    })
    expect(pendingCounts(onlyEarlier)).toEqual({ current: 0, earlier: 2, stale: 0, total: 2, badge: 2 })
    expect(pendingBadgeCount(onlyEarlier)).toBe(2)
  })

  it('老验收单独收在最后一组，不计入徽标；本机提交过或就是当前版本的不收', () => {
    const items = [
      item({ rdId: 'RD-0061' }),
      item({ rdId: 'RD-0017', releaseVersions: ['0.1.97'], stale: 'old' }),
      item({ rdId: 'RD-0016', releaseVersions: ['0.1.96'], stale: 'old' }),
      item({ rdId: 'RD-0060', releaseVersions: ['0.1.126'], stale: 'old' })
    ]
    const ids = (state: AcceptanceState, scope: 'pending' | 'all' | 'tested' = 'pending', query = '') =>
      Object.fromEntries(groupAcceptanceRows(mergeAcceptanceRows(state), { scope, type: 'all', query }).map((g) => [g.id, g.rows.map((r) => r.item.rdId)]))

    const state = makeState({ items })
    expect(ids(state)).toEqual({ 'current-pending': ['RD-0061', 'RD-0060'], 'stale-pending': ['RD-0017', 'RD-0016'] })
    expect(ids(state, 'all')['stale-pending']).toEqual(['RD-0017', 'RD-0016'])
    expect(ids(state, 'pending', '17')).toEqual({ 'stale-pending': ['RD-0017'] })
    expect(pendingCounts(state)).toEqual({ current: 2, earlier: 0, stale: 2, total: 2, badge: 2 })
    expect(pendingBadgeCount(makeState({ items: [items[1]!, items[2]!] }))).toBe(0)

    for (const outcome of ['retest', 'failed'] as const) {
      const back = makeState({ items, submissions: [sub({ rdId: 'RD-0017', outcome, syncStatus: 'localOnly' })] })
      expect(ids(back)['earlier-pending']).toEqual(['RD-0017'])
      expect(ids(back)['stale-pending']).toEqual(['RD-0016'])
    }
  })

  it('正确生成 Mac 后台连接态文案', () => {
    expect(connectionSummary(makeState({ paired: false, adminOnline: false }))).toMatchObject({
      tone: 'warn',
      showPairAction: true,
      text: expect.stringContaining('未配对 Mac 管理后台')
    })
    expect(connectionSummary(makeState({ paired: true, adminOnline: false }))).toMatchObject({
      tone: 'warn',
      showPairAction: false,
      text: expect.stringContaining('Mac 后台当前离线')
    })
    expect(connectionSummary(makeState({ paired: true, adminOnline: true, syncedAt: new Date(2026, 11, 21, 9, 7).getTime() }))).toMatchObject({
      tone: 'ok',
      text: '已连接 Mac 后台 · 清单同步于 09:07'
    })
    expect(connectionSummary(makeState({ paired: true, adminOnline: true, syncedAt: undefined }))).toMatchObject({
      tone: 'muted',
      text: expect.stringContaining('正在同步飞书验收清单')
    })
  })
})
