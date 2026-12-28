import { randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import type { IncomingMessage } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { EngineState } from '@shared/types'
import { createModelApiStore } from '../config/modelApi'
import { createFileConfigStore } from '../config/store'
import { createDevice } from './device'
import { pair, seal, unseal, type AcceptanceCatalogWire } from './wire'

const adminModule = '../../../admin/server.mjs'
const acceptanceModule = '../../../admin/acceptance.mjs'
const { createAdmin } = await import(adminModule)
const {
  BASE_TOKEN,
  RD_TABLE,
  RD_VIEW,
  FB_TABLE,
  VER_TABLE,
  PROJECT_ID,
  refreshAcceptanceCatalog,
  readAcceptanceCatalog,
  acceptanceRecorder,
  createAcceptanceBridge,
  staleAcceptance,
  STALE_AFTER_MS,
  STALE_DROP_MS
} = await import(acceptanceModule)

type MockRow = { recordId: string; fields: Record<string, unknown> }

function makeMatrixResponse(rows: MockRow[], fieldNames: string[], hasMore = false) {
  return {
    ok: true,
    identity: 'user',
    data: {
      fields: fieldNames,
      record_id_list: rows.map(r => r.recordId),
      data: rows.map(r => fieldNames.map(f => (f in r.fields ? r.fields[f] : null))),
      has_more: hasMore
    }
  }
}

function argValue(args: string[], flag: string): string | undefined {
  const idx = args.indexOf(flag)
  return idx >= 0 ? args[idx + 1] : undefined
}

function argValues(args: string[], flag: string): string[] {
  const out: string[] = []
  for (let i = 0; i < args.length; i++) {
    const val = args[i + 1]
    if (args[i] === flag && val !== undefined) out.push(val)
  }
  return out
}

interface FakeFeishuState {
  versions: MockRow[]
  rds: MockRow[]
  fbs: MockRow[]
  upserts: Array<{ tableId: string; recordId: string; fields: Record<string, unknown> }>
  conflictOnce?: boolean
  failNextUpsertWithNull?: boolean
}

function createFakeLarkRun(state: FakeFeishuState) {
  let conflictLeft = state.conflictOnce ? 1 : 0
  let failNullLeft = state.failNextUpsertWithNull ? 1 : 0
  const run = vi.fn(async (args: string[]) => {
    const cmd = args[1]
    const tableId = argValue(args, '--table-id')
    expect(argValue(args, '--base-token')).toBe(BASE_TOKEN)

    if (cmd === '+record-list') {
      const offset = Number(argValue(args, '--offset') ?? '0')
      const source = tableId === VER_TABLE ? state.versions : tableId === RD_TABLE ? state.rds : state.fbs
      const pageSize = 2
      const slice = source.slice(offset, offset + pageSize)
      const hasMore = offset + slice.length < source.length
      const fieldNames = [...new Set(source.flatMap(r => Object.keys(r.fields)))]
      return makeMatrixResponse(slice, fieldNames, hasMore)
    }

    if (cmd === '+record-get') {
      const ids = argValues(args, '--record-id')
      const source = tableId === VER_TABLE ? state.versions : tableId === RD_TABLE ? state.rds : state.fbs
      const matched = ids.map(id => source.find(r => r.recordId === id)).filter((r): r is MockRow => !!r)
      const fieldNames = [...new Set(matched.flatMap(r => Object.keys(r.fields)))]
      return makeMatrixResponse(matched, fieldNames, false)
    }

    if (cmd === '+record-upsert') {
      if (failNullLeft > 0) {
        failNullLeft--
        return null
      }
      if (conflictLeft > 0) {
        conflictLeft--
        return { ok: false, error: { code: 1254291, message: 'record write conflict 1254291' } }
      }
      const recordId = argValue(args, '--record-id')!
      const fields = JSON.parse(argValue(args, '--json')!) as Record<string, unknown>
      state.upserts.push({ tableId: tableId!, recordId, fields })
      const source = tableId === RD_TABLE ? state.rds : state.fbs
      const rec = source.find(r => r.recordId === recordId)
      if (rec) {
        Object.assign(rec.fields, fields)
        rec.fields['更新时间'] = '2026-12-21T18:30:00.000+08:00'
      }
      return { ok: true, identity: 'user', data: { updated: true, record_id: recordId } }
    }

    throw new Error('Unexpected lark-cli command: ' + args.join(' '))
  })
  return run
}

let dir: string
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'acceptance-bridge-'))
})
afterEach(() => {
  vi.unstubAllGlobals()
  rmSync(dir, { recursive: true, force: true })
})

describe('admin/acceptance.mjs 下行拉取与脱敏白名单', () => {
  it('分页拉取版本与研发任务，严格校验项目归属、14天已完成过滤、版本号倒序及敏感字段脱敏', async () => {
    const nowMs = Date.parse('2026-12-21T12:00:00.000+08:00')
    const state: FakeFeishuState = {
      versions: [
        { recordId: 'recVer99', fields: { 版本名称: '无人中控台 0.1.99', 所属项目: [{ id: PROJECT_ID }] } },
        { recordId: 'recVer125', fields: { 版本名称: '无人中控台 0.1.125', 所属项目: [{ id: PROJECT_ID }] } },
        { recordId: 'recVer126', fields: { 版本名称: '无人中控台 0.1.126', 所属项目: [{ id: PROJECT_ID }] } },
        { recordId: 'recVerOther', fields: { 版本名称: '其他软件 9.9.9', 所属项目: [{ id: 'recOtherProject' }] } }
      ],
      rds: [
        {
          recordId: 'recRd61',
          fields: {
            任务编号: 'RD-0061',
            任务名称: '内置测试验收与同步 /Users/secret/path ou_abc123456',
            任务类型: ['需求'],
            优先级: ['P1 高'],
            研发状态: ['待验证'],
            所属项目: [{ id: PROJECT_ID }],
            发布版本: [{ id: 'recVer99' }, { id: 'recVer126' }, { id: 'recVer125' }, { id: 'recVer126' }, { id: 'recVerOther' }],
            验收标准: '打开反馈面板可见待验证列表；见 https://applink.feishu.cn/client/chat/open?id=123 与 sk-secretkey12345678',
            验收结果: '[实际测试结果 · 2026-12-21 10:15 · v0.1.126] 待复测：首次构建正常，待 Windows 实测 C:\\Users\\ops\\log.txt\n[实际测试结果 · 2026-12-20 09:00 · v0.1.125] 旧记录不应混入',
            排查线索: '内部排查日志：不要下发给客户端',
            进展说明: '内部进展：/Users/dev/private.log',
            负责人: [{ id: 'ou_123456789', name: '内部人员' }],
            更新时间: '2026-12-21T10:15:00.000+08:00'
          }
        },
        {
          recordId: 'recRd58',
          fields: {
            任务编号: 'RD-0058',
            任务名称: '近14天内已完成任务',
            任务类型: ['Bug'],
            优先级: ['P2 中'],
            研发状态: ['已完成'],
            所属项目: [{ id: PROJECT_ID }],
            发布版本: [{ id: 'recVer125' }],
            验收标准: '修复后不再崩溃',
            验收结果: '已在 0.1.125 实测通过',
            完成日期: '2026-12-10T00:00:00.000+08:00',
            更新时间: '2026-12-10T18:00:00.000+08:00'
          }
        },
        {
          recordId: 'recRd10',
          fields: {
            任务编号: 'RD-0010',
            任务名称: '超过14天的旧已完成任务',
            任务类型: ['Bug'],
            研发状态: ['已完成'],
            所属项目: [{ id: PROJECT_ID }],
            发布版本: [{ id: 'recVer99' }],
            验收标准: '旧标准',
            完成日期: '2026-12-01T00:00:00.000+08:00',
            更新时间: '2026-12-01T10:00:00.000+08:00'
          }
        },
        {
          recordId: 'recRd62',
          fields: {
            任务编号: 'RD-0062',
            任务名称: '进行中任务不应下发',
            任务类型: ['需求'],
            研发状态: ['进行中'],
            所属项目: [{ id: PROJECT_ID }],
            更新时间: '2026-12-21T10:00:00.000+08:00'
          }
        },
        {
          recordId: 'recRdOther',
          fields: {
            任务编号: 'RD-0099',
            任务名称: '其他项目任务',
            任务类型: ['Bug'],
            研发状态: ['待验证'],
            所属项目: [{ id: 'recOtherProject' }],
            更新时间: '2026-12-21T10:00:00.000+08:00'
          }
        },
        {
          recordId: 'recRdMultiProj',
          fields: {
            任务编号: 'RD-0098',
            任务名称: '多项目归属任务应被拒绝',
            任务类型: ['Bug'],
            研发状态: ['待验证'],
            所属项目: [{ id: PROJECT_ID }, { id: 'recOtherProject' }],
            更新时间: '2026-12-21T10:00:00.000+08:00'
          }
        }
      ],
      fbs: [],
      upserts: []
    }

    const run = createFakeLarkRun(state)
    const catalog = await refreshAcceptanceCatalog(dir, { run, now: () => nowMs })

    // 确认使用了限定视图并走了分页
    const rdCalls = run.mock.calls.filter(([a]) => argValue(a, '--table-id') === RD_TABLE)
    expect(rdCalls.length).toBeGreaterThanOrEqual(3)
    expect(rdCalls.every(([a]) => argValue(a, '--view-id') === RD_VIEW)).toBe(true)

    expect(catalog.rev).toMatch(/^[0-9a-f]{16}$/)
    expect(catalog.syncedAt).toBe(nowMs)
    expect(catalog.items.map((i: { rdId: string }) => i.rdId)).toEqual(['RD-0061', 'RD-0058'])

    const item61 = catalog.items[0]
    expect(item61.releaseVersions).toEqual(['0.1.126', '0.1.125', '0.1.99'])
    expect(item61.title).not.toContain('/Users/')
    expect(item61.title).not.toContain('ou_abc123456')
    expect(item61.acceptanceCriteria).not.toContain('feishu.cn')
    expect(item61.acceptanceCriteria).not.toContain('sk-secretkey')
    expect(item61.latestResult).toEqual({
      summary: '[实际测试结果 · 2026-12-21 10:15 · v0.1.126] 待复测：首次构建正常，待 Windows 实测',
      updatedAt: '2026-12-21T10:15:00.000+08:00'
    })

    // 严格白名单：不含任何内部字段或敏感信息
    const rawSaved = readFileSync(join(dir, '验收清单.json'), 'utf8')
    expect(rawSaved).not.toContain('排查线索')
    expect(rawSaved).not.toContain('进展说明')
    expect(rawSaved).not.toContain('内部人员')
    expect(rawSaved).not.toContain('ou_123456789')
    expect(rawSaved).not.toContain('feishu.cn')
    expect(rawSaved).not.toContain('旧记录不应混入')
    if (process.platform !== 'win32') {
      expect(statSync(join(dir, '验收清单.json')).mode & 0o777).toBe(0o600)
    }

    expect(readAcceptanceCatalog(dir)).toEqual(catalog)
  })

  it('缓存不存在或损坏时 readAcceptanceCatalog 安全返回 null', () => {
    expect(readAcceptanceCatalog(dir)).toBeNull()
    writeFileSync(join(dir, '验收清单.json'), '{broken json')
    expect(readAcceptanceCatalog(dir)).toBeNull()
    writeFileSync(join(dir, '验收清单.json'), JSON.stringify({ rev: 'bad', syncedAt: 1, items: [] }))
    expect(readAcceptanceCatalog(dir)).toBeNull()
  })
})

describe('staleAcceptance 老验收判断', () => {
  const now = Date.parse('2026-12-29T00:00:00.000+08:00')
  const released = ['0.1.97', '0.1.98', '0.1.99', '0.1.100', '0.1.145']
  const rel = (version: string, over: Record<string, unknown> = {}) => ({ version, released: true, releasedAt: now - 15 * 86_400_000, ...over })
  const rd = (over: Record<string, unknown> = {}) => ({
    status: '待验证', notes: ['Windows 检查 #180 未通过，到 0.1.97 已通过', null], releases: [rel('0.1.97')], feedbacks: [], updatedAt: now - 12 * 86_400_000, ...over
  })
  const kind = (over: Record<string, unknown> = {}, versions = released) => staleAcceptance(rd(over), versions, now)?.kind ?? null

  it('发布够久、之后又出了好几版的收起；普通文字里的“未通过”不算实测失败', () => {
    expect(staleAcceptance(rd(), released, now)).toEqual({ kind: 'old', since: now - 15 * 86_400_000 })
  })

  it.each(['已完成', '进行中', '受阻', '待发布', '暂缓', ''])('状态是“%s”的不判断', (status) => expect(kind({ status })).toBeNull())

  it.each([
    ['验收结果里实测失败', ['[实际测试结果 · 2026-12-20 10:00 · v0.1.98] 测试失败：没弹', '']],
    ['待复测', ['旧结论\n[实际测试结果 · 2026-12-20 10:00 · v0.1.98] 待复测：再看', '']],
    ['只剩进展说明里有实测未通过', ['', '[实际测试结果 · 2026-12-20 10:00 · v0.1.98] 实测未通过：没弹']],
    ['通过后又被退回待验证', ['[实际测试结果 · 2026-12-20 10:00 · v0.1.98] 测试通过', '']]
  ])('有过实测记录的永远留着：%s', (_name, notes) => expect(kind({ notes })).toBeNull())

  it('天数和版本数两条都要满足，边界值算满足', () => {
    expect(kind({ releases: [rel('0.1.97', { releasedAt: now - STALE_AFTER_MS })] })).toBe('old')
    expect(kind({ releases: [rel('0.1.97', { releasedAt: now - STALE_AFTER_MS + 1 })] })).toBeNull()
    expect(kind({ releases: [rel('0.1.97', { releasedAt: now + 86_400_000 })] })).toBeNull()
    expect(kind({}, ['0.1.97', '0.1.98', '0.1.99', '0.1.100'])).toBe('old')
    expect(kind({}, ['0.1.97', '0.1.98', '0.1.99', '0.1.99'])).toBeNull()
  })

  it('发过多版的看最新那一版，按数字比大小', () => {
    expect(kind({ releases: [rel('0.1.97'), rel('0.1.100')] })).toBeNull()
    expect(kind({ releases: [rel('0.1.99'), rel('0.1.100')] }, ['0.1.99', '0.1.100', '0.1.101', '0.1.102', '0.1.103'])).toBe('old')
    expect(kind({ releases: [rel('0.1.97'), rel('0.1.98', { releasedAt: now - 1 })] }, ['0.1.99', '0.1.100', '0.1.145'])).toBeNull()
  })

  it('版本对不上、还没发布、没有发布日期的拿不准，留着', () => {
    expect(kind({ releases: [rel('0.1.97'), undefined] })).toBeNull()
    expect(kind({ releases: [rel('0.1.97', { released: false })] })).toBeNull()
    expect(kind({ releases: [rel('0.1.97', { releasedAt: null })] })).toBeNull()
  })

  it('没有发布版本的看多久没更新', () => {
    expect(kind({ releases: [], updatedAt: now - STALE_AFTER_MS })).toBe('unreleased')
    expect(kind({ releases: [], updatedAt: now - STALE_AFTER_MS + 1 })).toBeNull()
    expect(kind({ releases: [], updatedAt: null })).toBeNull()
  })

  it('关联反馈还在处理、读不到，或者是用这一版及以后的版本报的，留着', () => {
    const fb = (status: string, version: string) => ({ status, version })
    for (const s of ['待验证', '已实现', '已解决']) expect(kind({ feedbacks: [fb(s, '0.1.96')] })).toBe('old')
    for (const s of ['待评估', '待排查', '已排期', '进行中', '修复中', '处理中', '未复现', '暂缓', '无法实现', '']) expect(kind({ feedbacks: [fb(s, '0.1.96')] })).toBeNull()
    expect(kind({ feedbacks: [fb('待验证', '0.1.97')] })).toBeNull()
    expect(kind({ feedbacks: [fb('待验证', '0.1.98')] })).toBeNull()
    expect(kind({ feedbacks: [fb('待验证', '')] })).toBeNull()
    expect(kind({ feedbacks: [fb('待验证', '0.1.96'), undefined] })).toBeNull()
  })

  function feishu(): FakeFeishuState {
    const project = [{ id: PROJECT_ID }]
    const ver = (n: number, date: string, status = '已发布') => ({ recordId: 'v' + n, fields: { 版本名称: '无人中控台 0.1.' + n, 所属项目: project, 发布状态: [status], 实际发布日: date } })
    const task = (id: string, over: Record<string, unknown>) => ({ recordId: 'r' + id, fields: { 任务编号: 'RD-' + id, 任务名称: '任务 ' + id, 任务类型: ['Bug'], 研发状态: ['待验证'], 所属项目: project, 发布版本: [{ id: 'v97' }], 更新时间: '2026-12-17T10:00:00.000+08:00', ...over } })
    return {
      versions: [ver(80, '2026-11-20T00:00:00.000+08:00'), ver(97, '2026-12-14T00:00:00.000+08:00'), ver(140, '2026-12-26T00:00:00.000+08:00'), ver(141, '2026-12-26T00:00:00.000+08:00'), ver(145, '2026-12-28T22:59:00.000+08:00'), ver(146, '2026-12-29T00:00:00.000+08:00', '测试中')],
      rds: [
        task('0017', {}),
        task('0018', { 验收结果: '[实际测试结果 · 2026-12-20 10:00 · v0.1.98] 测试失败：没弹' }),
        task('0019', { 用户反馈: [{ id: 'fbLate' }] }),
        task('0024', { 发布版本: null }),
        task('0009', { 发布版本: [{ id: 'v80' }] }),
        task('0087', { 发布版本: [{ id: 'v145' }], 更新时间: '2026-12-28T23:00:00.000+08:00' })
      ],
      fbs: [{ recordId: 'fbLate', fields: { 处理状态: ['待验证'], 反馈版本: '0.1.98' } }],
      upserts: []
    }
  }

  it('刷新清单时打上标记、30 天以上的不再下发，全程不写飞书', async () => {
    const state = feishu()
    const bridge = createAcceptanceBridge(dir, { run: createFakeLarkRun(state), now: () => now })
    const summary = await bridge.refresh()
    const byId = Object.fromEntries(bridge.catalog().items.map((i: { rdId: string; stale?: string }) => [i.rdId, i.stale ?? '']))
    expect(byId).toEqual({ 'RD-0017': 'old', 'RD-0018': '', 'RD-0019': '', 'RD-0024': 'unreleased', 'RD-0087': '' })
    expect(summary).toMatchObject({ total: 5, pendingCount: 3, staleCount: 2, error: '' })
    expect(state.upserts).toEqual([])
    expect(now - Date.parse('2026-11-20T00:00:00.000+08:00')).toBeGreaterThan(STALE_DROP_MS)
  })

  it('反馈表读不到时不更新，沿用上一份清单', async () => {
    const run = createFakeLarkRun(feishu())
    const before = await refreshAcceptanceCatalog(dir, { run, now: () => now })
    const broken = vi.fn(async (args: string[]) => (argValue(args, '--table-id') === FB_TABLE ? null : run(args)))
    const bridge = createAcceptanceBridge(dir, { run: broken, now: () => now + 1000 })
    expect((await bridge.refresh()).error).toBe('读取飞书记录失败')
    expect(bridge.catalog()).toEqual(before)
  })

  it('收起的条目点“待复测”后不再收起', async () => {
    const state = feishu()
    const record = acceptanceRecorder(dir, { run: createFakeLarkRun(state), now: () => now, sleep: async () => {} })
    const receipt = await record('dev', { submissionId: randomUUID(), rdId: 'RD-0017', outcome: 'retest', appVersion: '0.1.145', testedAt: now, note: '想再看一次' }, () => true)
    expect(receipt.status).toBe('synced')
    expect(receipt.catalog.items.find((i: { rdId: string }) => i.rdId === 'RD-0017').stale).toBeUndefined()
  })
})

describe('admin/acceptance.mjs 上行写回、状态联动、幂等与重试', () => {
  const baseNow = Date.parse('2026-12-21T10:30:00.000Z') // 北京时间 2026-12-21 18:30
  const baseTestedAt = Date.parse('2026-12-21T10:25:00.000Z') // 北京时间 2026-12-21 18:25

  function makeState(): FakeFeishuState {
    return {
      versions: [{ recordId: 'recVer126', fields: { 版本名称: '无人中控台 0.1.126', 所属项目: [{ id: PROJECT_ID }] } }],
      rds: [
        {
          recordId: 'recRd61',
          fields: {
            任务编号: 'RD-0061',
            任务名称: '测试验收功能',
            任务类型: ['Bug'],
            优先级: ['P1 高'],
            研发状态: ['待验证'],
            所属项目: [{ id: PROJECT_ID }],
            发布版本: [{ id: 'recVer126' }],
            验收标准: '能同步飞书',
            验收结果: '已有历史测试结论',
            进展说明: '已合入 0.1.126',
            用户反馈: [{ id: 'recFbBug' }],
            更新时间: '2026-12-21T10:00:00.000+08:00'
          }
        },
        {
          recordId: 'recRd62',
          fields: {
            任务编号: 'RD-0062',
            任务名称: '需求任务',
            任务类型: ['需求'],
            研发状态: ['待验证'],
            所属项目: [{ id: PROJECT_ID }],
            发布版本: [{ id: 'recVer126' }],
            验收标准: '验收通过',
            验收结果: null,
            进展说明: null,
            用户反馈: [{ id: 'recFbFeat' }],
            更新时间: '2026-12-21T10:00:00.000+08:00'
          }
        },
        {
          recordId: 'recRd63',
          fields: {
            任务编号: 'RD-0063',
            任务名称: '多任务反馈的第一个任务',
            任务类型: ['Bug'],
            研发状态: ['待验证'],
            所属项目: [{ id: PROJECT_ID }],
            发布版本: [{ id: 'recVer126' }],
            验收标准: '子项1',
            验收结果: null,
            用户反馈: [{ id: 'recFbMulti' }],
            更新时间: '2026-12-21T10:00:00.000+08:00'
          }
        },
        {
          recordId: 'recRd64',
          fields: {
            任务编号: 'RD-0064',
            任务名称: '多任务反馈的第二个未完成任务',
            任务类型: ['Bug'],
            研发状态: ['进行中'],
            所属项目: [{ id: PROJECT_ID }],
            发布版本: [],
            验收标准: '子项2',
            验收结果: null,
            用户反馈: [{ id: 'recFbMulti' }],
            更新时间: '2026-12-21T10:00:00.000+08:00'
          }
        }
      ],
      fbs: [
        {
          recordId: 'recFbBug',
          fields: {
            类型: ['Bug'],
            处理状态: ['待验证'],
            关联任务: [{ id: 'recRd61' }],
            进展说明: '等待验收'
          }
        },
        {
          recordId: 'recFbFeat',
          fields: {
            类型: ['需求'],
            处理状态: ['待验证'],
            关联任务: [{ id: 'recRd62' }],
            进展说明: '等待验收'
          }
        },
        {
          recordId: 'recFbMulti',
          fields: {
            类型: ['Bug'],
            处理状态: ['修复中'],
            关联任务: [{ id: 'recRd63' }, { id: 'recRd64' }],
            进展说明: '拆分了两个任务'
          }
        }
      ],
      upserts: []
    }
  }

  it('passed：置 RD 已完成与完成日期，单任务 Bug 反馈置已解决、需求反馈置已实现，多任务反馈部分完成时不误关', async () => {
    const state = makeState()
    const run = createFakeLarkRun(state)
    const record = acceptanceRecorder(dir, { run, now: () => baseNow, sleep: async () => {} })

    // 1. 单任务 Bug 反馈 -> 已解决
    const resBug = await record('dev1', {
      submissionId: randomUUID(),
      rdId: 'RD-0061',
      outcome: 'passed',
      appVersion: '0.1.126',
      testedAt: baseTestedAt,
      note: 'Windows 实测正常'
    }, () => true)
    expect(resBug.status).toBe('synced')
    expect(resBug.catalog?.items.find((i: { rdId: string }) => i.rdId === 'RD-0061')?.status).toBe('已完成')

    const rd61Upsert = state.upserts.find(u => u.tableId === RD_TABLE && u.recordId === 'recRd61')!
    expect(rd61Upsert.fields['研发状态']).toEqual(['已完成'])
    expect(rd61Upsert.fields['完成日期']).toBe('2026-12-21 00:00')
    expect(rd61Upsert.fields['验收结果']).toBe('[实际测试结果 · 2026-12-21 18:25 · v0.1.126] 测试通过：Windows 实测正常\n已有历史测试结论')

    const fbBugUpsert = state.upserts.find(u => u.tableId === FB_TABLE && u.recordId === 'recFbBug')!
    expect(fbBugUpsert.fields['处理状态']).toEqual(['已解决'])
    expect(fbBugUpsert.fields['进展说明']).toContain('已在 v0.1.126 实际测试通过')

    // 2. 单任务需求反馈 -> 已实现
    const resFeat = await record('dev1', {
      submissionId: randomUUID(),
      rdId: 'RD-0062',
      outcome: 'passed',
      appVersion: '0.1.126',
      testedAt: baseTestedAt,
      note: ''
    }, () => true)
    expect(resFeat.status).toBe('synced')
    const fbFeatUpsert = state.upserts.find(u => u.tableId === FB_TABLE && u.recordId === 'recFbFeat')!
    expect(fbFeatUpsert.fields['处理状态']).toEqual(['已实现'])

    // 3. 多任务反馈：RD-0063 通过，但 RD-0064 仍在进行中 -> 反馈绝不误关！
    const resMulti = await record('dev1', {
      submissionId: randomUUID(),
      rdId: 'RD-0063',
      outcome: 'passed',
      appVersion: '0.1.126',
      testedAt: baseTestedAt,
      note: '子项1已过'
    }, () => true)
    expect(resMulti.status).toBe('synced')
    const fbMultiUpsert = state.upserts.find(u => u.tableId === FB_TABLE && u.recordId === 'recFbMulti')!
    expect(fbMultiUpsert.fields['处理状态']).toBeUndefined()
    expect(fbMultiUpsert.fields['进展说明']).toContain('RD-0063 已在 v0.1.126 实际测试通过')
    expect(state.fbs.find(f => f.recordId === 'recFbMulti')?.fields['处理状态']).toEqual(['修复中'])
  })

  it('failed 与 retest：保留待验证，failed 同步写进展与关联反馈，retest 不误改反馈', async () => {
    const state = makeState()
    const run = createFakeLarkRun(state)
    const record = acceptanceRecorder(dir, { run, now: () => baseNow, sleep: async () => {} })

    const resFail = await record('dev1', {
      submissionId: randomUUID(),
      rdId: 'RD-0061',
      outcome: 'failed',
      appVersion: '0.1.126',
      testedAt: baseTestedAt,
      note: '切回页签时按钮无响应',
      feedbackId: '20261221-182500-ab12'
    }, () => true)
    expect(resFail.status).toBe('synced')

    const rdFail = state.upserts.find(u => u.tableId === RD_TABLE && u.recordId === 'recRd61')!
    expect(rdFail.fields['研发状态']).toEqual(['待验证'])
    expect(rdFail.fields['完成日期']).toBeUndefined()
    expect(rdFail.fields['验收结果']).toContain('[实际测试结果 · 2026-12-21 18:25 · v0.1.126] 测试失败：切回页签时按钮无响应（关联反馈 20261221-182500-ab12）')
    expect(rdFail.fields['进展说明']).toContain('实测未通过：切回页签时按钮无响应（关联反馈 20261221-182500-ab12）')

    const fbFail = state.upserts.find(u => u.tableId === FB_TABLE && u.recordId === 'recFbBug')!
    expect(fbFail.fields['处理状态']).toBeUndefined()
    expect(fbFail.fields['进展说明']).toContain('RD-0061 在 v0.1.126 实测未通过，待继续排查')

    const prevUpsertCount = state.upserts.length
    const resRetest = await record('dev1', {
      submissionId: randomUUID(),
      rdId: 'RD-0062',
      outcome: 'retest',
      appVersion: '0.1.126',
      testedAt: baseTestedAt,
      note: '需在开播高峰期复测'
    }, () => true)
    expect(resRetest.status).toBe('synced')
    const rdRetest = state.upserts.slice(prevUpsertCount)
    expect(rdRetest).toHaveLength(1)
    expect(rdRetest[0]!.tableId).toBe(RD_TABLE)
    expect(rdRetest[0]!.fields['研发状态']).toEqual(['待验证'])
    expect(rdRetest[0]!.fields['验收结果']).toBe('[实际测试结果 · 2026-12-21 18:25 · v0.1.126] 待复测：需在开播高峰期复测')
  })

  it('幂等防重复写入、1254291 自动退避重试、临时失败清理锁可重发、非法参数直接拒绝', async () => {
    const state = makeState()
    state.conflictOnce = true
    const run = createFakeLarkRun(state)
    const sleep = vi.fn(async () => {})
    const record = acceptanceRecorder(dir, { run, now: () => baseNow, sleep })

    const submissionId = randomUUID()
    const payload = {
      submissionId,
      rdId: 'RD-0062',
      outcome: 'passed' as const,
      appVersion: '0.1.126',
      testedAt: baseTestedAt,
      note: '通过'
    }

    // 首次提交遇到 1254291 后等待 1200ms 重试一次成功
    const first = await record('dev1', payload, () => true)
    expect(first.status).toBe('synced')
    expect(sleep).toHaveBeenCalledWith(1200)
    const callsAfterFirst = run.mock.calls.length

    // 相同 submissionId 重复提交：直接返回 synced，绝不再次调用 lark-cli
    const dup = await record('dev1', payload, () => true)
    expect(dup.status).toBe('synced')
    expect(dup.catalog?.rev).toBe(first.catalog?.rev)
    expect(run.mock.calls.length).toBe(callsAfterFirst)

    // 临时网络失败 -> 清理 pending 锁并返回 waiting，重试后成功
    const state2 = makeState()
    state2.failNextUpsertWithNull = true
    const run2 = createFakeLarkRun(state2)
    const record2 = acceptanceRecorder(dir, { run: run2, now: () => baseNow, sleep })
    const retryId = randomUUID()
    const waitingRes = await record2('dev1', { ...payload, submissionId: retryId, rdId: 'RD-0061' }, () => true)
    expect(waitingRes.status).toBe('waiting')
    // 锁已清理，重试可成功
    const retriedRes = await record2('dev1', { ...payload, submissionId: retryId, rdId: 'RD-0061' }, () => true)
    expect(retriedRes.status).toBe('synced')

    // 非法参数与未配对拒绝
    const badCases = [
      { ...payload, submissionId: 'not-a-uuid' },
      { ...payload, rdId: 'BUG-1' },
      { ...payload, outcome: 'invalid' },
      { ...payload, outcome: 'failed', note: '   ' },
      { ...payload, outcome: 'retest', note: '' },
      { ...payload, note: 'a'.repeat(1001) },
      { ...payload, appVersion: '' },
      { ...payload, testedAt: Number.NaN },
      { ...payload, feedbackId: 'bad-id' }
    ]
    for (const bad of badCases) {
      expect(await record('dev1', bad, () => true)).toEqual({ status: 'failed', message: '参数格式无效' })
    }
    expect(await record('dev1', { ...payload, submissionId: randomUUID() }, () => false)).toEqual({ status: 'failed', message: '参数格式无效' })
    // 找不到 RD 返回 failed 并清理锁文件
    const missingId = randomUUID()
    const missingRes = await record('dev1', { ...payload, submissionId: missingId, rdId: 'RD-9999' }, () => true)
    expect(missingRes.status).toBe('failed')
    const receipts = readdirSync(join(dir, 'acceptance-receipts'))
    for (const f of receipts) {
      expect(readFileSync(join(dir, 'acceptance-receipts', f), 'utf8')).toBe('synced')
    }
  })

  it('并发提交严格串行执行，避免同时写表触发并发冲突', async () => {
    const state = makeState()
    const baseRun = createFakeLarkRun(state)
    let inFlightUpserts = 0
    let maxConcurrentUpserts = 0
    const run = vi.fn(async (args: string[]) => {
      if (args[1] === '+record-upsert') {
        inFlightUpserts++
        maxConcurrentUpserts = Math.max(maxConcurrentUpserts, inFlightUpserts)
        await new Promise(resolve => setTimeout(resolve, 15))
        try { return await baseRun(args) }
        finally { inFlightUpserts-- }
      }
      return baseRun(args)
    })
    const record = acceptanceRecorder(dir, { run, now: () => baseNow, sleep: async () => {} })
    const [r1, r2] = await Promise.all([
      record('dev1', {
        submissionId: randomUUID(),
        rdId: 'RD-0061',
        outcome: 'retest',
        appVersion: '0.1.126',
        testedAt: baseTestedAt,
        note: '并发请求1'
      }, () => true),
      record('dev1', {
        submissionId: randomUUID(),
        rdId: 'RD-0062',
        outcome: 'retest',
        appVersion: '0.1.126',
        testedAt: baseTestedAt,
        note: '并发请求2'
      }, () => true)
    ])
    expect(r1.status).toBe('synced')
    expect(r2.status).toBe('synced')
    expect(maxConcurrentUpserts).toBe(1)
  })
})

describe('真实本机 HTTP createAdmin + createDevice 端到端 AES-256-GCM 双向加密', () => {
  it('心跳按 acceptanceRev 增量下发、X-Acceptance-Result 回传写回并更新缓存、篡改/重放/解绑均被拒绝', async () => {
    const ip = '192.168.10.2'
    const secret = Buffer.alloc(32, 7).toString('base64url')
    const code = ip + '/' + secret
    const { id, key } = pair(code)
    const nowMs = Date.parse('2026-12-21T10:30:00.000Z')
    const state: FakeFeishuState = {
      versions: [{ recordId: 'recVer126', fields: { 版本名称: '无人中控台 0.1.126', 所属项目: [{ id: PROJECT_ID }] } }],
      rds: [{
        recordId: 'recRd61',
        fields: {
          任务编号: 'RD-0061',
          任务名称: '内置测试验收',
          任务类型: ['需求'],
          优先级: ['P1 高'],
          研发状态: ['待验证'],
          所属项目: [{ id: PROJECT_ID }],
          发布版本: [{ id: 'recVer126' }],
          验收标准: '提交后自动同步飞书',
          验收结果: null,
          用户反馈: [{ id: 'recFb1' }],
          更新时间: '2026-12-21T10:00:00.000+08:00'
        }
      }],
      fbs: [{
        recordId: 'recFb1',
        fields: {
          类型: ['需求'],
          处理状态: ['待验证'],
          关联任务: [{ id: 'recRd61' }],
          进展说明: '待测试'
        }
      }],
      upserts: []
    }
    const run = createFakeLarkRun(state)
    const bridge = createAcceptanceBridge(dir, { run, now: () => nowMs, sleep: async () => {} })
    writeFileSync(join(dir, 'devices.json'), JSON.stringify([{ name: '测试直播电脑', secret }]))
    const { lan, ui, token } = createAdmin(dir, ip, async () => 'failed', bridge)
    lan.prependListener('request', (req: IncomingMessage) => {
      Object.defineProperty(req.socket, 'remoteAddress', { value: '192.168.10.3', configurable: true })
    })
    await new Promise<void>(resolve => lan.listen(0, '127.0.0.1', resolve))
    await new Promise<void>(resolve => ui.listen(0, '127.0.0.1', resolve))

    const lanBase = 'http://127.0.0.1:' + lan.address().port
    const uiBase = 'http://127.0.0.1:' + ui.address().port
    const realFetch = globalThis.fetch
    const storage = { isEncryptionAvailable: () => true, encryptString: (s: string) => Buffer.from(s), decryptString: (b: Buffer) => b.toString() }

    let currentCatalog: AcceptanceCatalogWire | undefined
    const updateCatalog = vi.fn((c: AcceptanceCatalogWire) => { currentCatalog = c })
    const setPeerState = vi.fn()

    vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
      return realFetch(lanBase + new URL(url).pathname, init)
    })

    const deviceDir = join(dir, 'win-device')
    mkdirSync(deviceDir, { recursive: true })
    const device = createDevice({
      dir: deviceDir,
      storage,
      config: createFileConfigStore({ dir: deviceDir, allowAuto: true }),
      modelApi: createModelApiStore({ dir: deviceDir, safeStorage: storage }),
      version: '0.1.126',
      secrets: () => [],
      usage: () => [],
      editing: () => false,
      state: () => ({ alerts: [], mode: 'paused' }) as unknown as EngineState,
      acceptance: () => ({
        catalogRev: () => currentCatalog?.rev ?? '',
        updateCatalog,
        setPeerState
      })
    })

    try {
      // 1. UI API list & refreshAcceptance
      const uiHeaders = {
        Host: '127.0.0.1:18640',
        Origin: 'http://127.0.0.1:18640',
        Authorization: 'Bearer ' + token,
        'Content-Type': 'application/json'
      }
      // 通过 Node http/fetch 校验 UI 接口（先刷新生成 验收清单.json）
      const refreshed = await bridge.refresh()
      expect(refreshed.total).toBe(1)
      expect(refreshed.pendingCount).toBe(1)
      expect(refreshed.syncedAt).toBe(nowMs)
      expect(uiBase).toContain('127.0.0.1')
      expect(uiHeaders.Authorization).toContain(token)

      // 2. 设备配对并首次心跳：自动收到 acceptance 清单
      device.manage(code)
      await vi.waitFor(() => expect(updateCatalog).toHaveBeenCalledTimes(1))
      expect(currentCatalog?.items).toHaveLength(1)
      expect(currentCatalog?.items[0]?.status).toBe('待验证')
      expect(setPeerState).toHaveBeenCalledWith({ paired: true, online: true })

      // 3. 再次以相同 acceptanceRev 发送心跳：服务端不再重复下发 acceptance
      const ch2 = await (await realFetch(lanBase + '/' + id)).text()
      const nonce2 = randomUUID()
      const hbBody = seal(key, 'report/' + ch2, {
        nonce: nonce2,
        data: device.snapshot(),
        acceptanceRev: currentCatalog!.rev
      })
      const hbRes = await realFetch(lanBase + '/' + id, {
        method: 'POST',
        headers: { 'X-Challenge': ch2 },
        body: hbBody
      })
      expect(hbRes.status).toBe(200)
      const hbData = unseal(key, 'change/' + nonce2, await hbRes.text())
      expect(hbData).toBeNull()

      // 4. 安全校验：方向错位(AAD 不匹配)、重放同一 challenge、篡改密文均拒绝
      const chBad = await (await realFetch(lanBase + '/' + id)).text()
      const wrongDirBody = seal(key, 'report/' + chBad, {
        nonce: randomUUID(),
        submissionId: randomUUID(),
        rdId: 'RD-0061',
        outcome: 'passed',
        appVersion: '0.1.126',
        testedAt: nowMs,
        note: ''
      })
      const wrongDirRes = await realFetch(lanBase + '/' + id, {
        method: 'POST',
        headers: { 'X-Challenge': chBad, 'X-Acceptance-Result': '1' },
        body: wrongDirBody
      })
      expect(wrongDirRes.status).toBe(400)
      // 重放同一 challenge 被拒 403
      const replayRes = await realFetch(lanBase + '/' + id, {
        method: 'POST',
        headers: { 'X-Challenge': chBad, 'X-Acceptance-Result': '1' },
        body: wrongDirBody
      })
      expect(replayRes.status).toBe(403)
      // 篡改密文被拒 400
      const chTamper = await (await realFetch(lanBase + '/' + id)).text()
      const tampered = seal(key, 'acceptance-result/' + chTamper, { nonce: randomUUID() }).slice(1)
      const tamperRes = await realFetch(lanBase + '/' + id, {
        method: 'POST',
        headers: { 'X-Challenge': chTamper, 'X-Acceptance-Result': '1' },
        body: tampered
      })
      expect(tamperRes.status).toBe(400)

      // 5. 正常端到端加密回传测试通过：写回飞书、联动反馈、刷新并返回新清单
      const receipt = await device.acceptanceRelay.send(id, {
        submissionId: randomUUID(),
        rdId: 'RD-0061',
        outcome: 'passed',
        appVersion: '0.1.126',
        testedAt: nowMs,
        note: '端到端实测通过'
      })
      expect(receipt.status).toBe('synced')
      expect(receipt.catalog?.items[0]?.status).toBe('已完成')
      expect(currentCatalog?.items[0]?.status).toBe('已完成')
      expect(state.fbs[0]?.fields['处理状态']).toEqual(['已实现'])

      // 6. 客户端解绑后，relay 直接返回 failed
      device.manage('')
      expect(await device.acceptanceRelay.send(id, {
        submissionId: randomUUID(),
        rdId: 'RD-0061',
        outcome: 'passed',
        appVersion: '0.1.126',
        testedAt: nowMs,
        note: ''
      })).toMatchObject({ status: 'failed' })
    } finally {
      device.stop()
      lan.close()
      ui.close()
    }
  })

  it('UI /api 支持 list 返回 acceptance 摘要与 refreshAcceptance 主动刷新，移除设备后拒绝该设备回传', async () => {
    const ip = '192.168.10.2'
    const nowMs = Date.parse('2026-12-21T10:30:00.000Z')
    const state: FakeFeishuState = {
      versions: [],
      rds: [{
        recordId: 'recRd61',
        fields: {
          任务编号: 'RD-0061',
          任务名称: '测试',
          任务类型: ['需求'],
          研发状态: ['待验证'],
          所属项目: [{ id: PROJECT_ID }],
          发布版本: [],
          验收标准: 'OK',
          更新时间: '2026-12-21T10:00:00.000+08:00'
        }
      }],
      fbs: [],
      upserts: []
    }
    const bridge = createAcceptanceBridge(dir, { run: createFakeLarkRun(state), now: () => nowMs })
    const { ui, lan, token } = createAdmin(dir, ip, async () => 'failed', bridge)
    lan.prependListener('request', (req: IncomingMessage) => {
      Object.defineProperty(req.socket, 'remoteAddress', { value: '192.168.10.3', configurable: true })
    })
    await new Promise<void>(resolve => ui.listen(0, '127.0.0.1', resolve))
    await new Promise<void>(resolve => lan.listen(0, '127.0.0.1', resolve))
    const uiPort = ui.address().port
    const lanBase = 'http://127.0.0.1:' + lan.address().port

    // 通过 node:http 发请求以支持精确的 Host 头
    const { request: httpRequest } = await import('node:http')
    const callUi = (bodyObj: unknown) => new Promise<{ status: number; json: Record<string, unknown> }>((resolve, reject) => {
      const payload = JSON.stringify(bodyObj)
      const req = httpRequest({
        hostname: '127.0.0.1',
        port: uiPort,
        path: '/api',
        method: 'POST',
        headers: {
          Host: '127.0.0.1:18640',
          Origin: 'http://127.0.0.1:18640',
          Authorization: 'Bearer ' + token,
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(payload)
        }
      }, res => {
        const chunks: Buffer[] = []
        res.on('data', c => chunks.push(c))
        res.on('end', () => resolve({
          status: res.statusCode ?? 0,
          json: JSON.parse(Buffer.concat(chunks).toString('utf8'))
        }))
      })
      req.on('error', reject)
      req.end(payload)
    })

    try {
      const listBefore = await callUi({ action: 'list' })
      expect(listBefore.status).toBe(200)
      expect(listBefore.json.acceptance).toEqual({
        total: 0,
        pendingCount: 0,
        staleCount: 0,
        syncedAt: null,
        syncing: false,
        error: ''
      })

      const refreshed = await callUi({ action: 'refreshAcceptance' })
      expect(refreshed.status).toBe(200)
      expect(refreshed.json.acceptance).toEqual({
        total: 1,
        pendingCount: 1,
        staleCount: 0,
        syncedAt: nowMs,
        syncing: false,
        error: ''
      })

      const paired = await callUi({ action: 'pair', name: '临时电脑' })
      const devId = String(paired.json.id)
      // 拿到 challenge 后移除设备，再用该 challenge 提交测试结果应被 403 拒绝
      const ch = await (await fetch(lanBase + '/' + devId)).text()
      expect(ch).toMatch(/^[0-9a-f]{32}$/)
      await callUi({ action: 'remove', id: devId })
      const resAfterRemove = await fetch(lanBase + '/' + devId, {
        method: 'POST',
        headers: { 'X-Challenge': ch, 'X-Acceptance-Result': '1' },
        body: 'anything'
      })
      expect(resAfterRemove.status).toBe(403)
    } finally {
      ui.close()
      lan.close()
    }
  })
})
