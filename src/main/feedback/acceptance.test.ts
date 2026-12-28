/** 测试验收服务（RD-0061）：清单缓存、90 天清理、校验脱敏、反馈联动、离线排队与重试 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ACCEPTANCE_NOTE_MAX, type AcceptanceCatalog, type AcceptanceState, type AcceptanceTestResult } from '@shared/acceptance'
import type { FeedbackInput, FeedbackRecord } from '@shared/feedback'
import type { AcceptanceReceipt, AcceptanceResultReport } from '../admin/wire'
import {
  ACCEPTANCE_RETENTION_MS,
  createAcceptanceService,
  type AcceptanceRelay,
  type AcceptanceServiceOptions
} from './acceptance'

const HOOK = 'https://open.feishu.cn/open-apis/bot/v2/hook/aaaa1111-2222-3333-4444-555566667777'

const SAMPLE_CATALOG: AcceptanceCatalog = {
  rev: 'rev-1',
  syncedAt: new Date(2026, 11, 21, 10, 0, 0).getTime(),
  items: [
    {
      rdId: 'RD-0061',
      title: '内置测试验收与结果自动同步飞书',
      type: '功能',
      priority: 'P0',
      status: '待验证',
      releaseVersions: ['0.1.126'],
      acceptanceCriteria: '主窗口反馈面板可见测试验收页签并同步飞书',
      updatedAt: '2026-12-21T10:00:00+08:00'
    },
    {
      rdId: 'RD-0058',
      title: '下播复盘导出校验',
      type: '优化',
      status: '已完成',
      releaseVersions: ['0.1.125', '0.1.126'],
      acceptanceCriteria: '导出目录不缺文件',
      updatedAt: '2026-12-20T18:30:00+08:00'
    }
  ]
}

const MOCK_FEEDBACK_RECORD: FeedbackRecord = {
  id: '20261221-101500-ab12',
  kind: 'bug',
  createdAt: new Date(2026, 11, 21, 10, 15, 0).getTime(),
  description: '[RD-0061 测试失败 · v0.1.126] 按钮没响应',
  imageCount: 1,
  attached: ['软件和运行状态', '操作日志'],
  delivery: { feishu: { status: 'waiting' }, oss: { status: 'none' } }
}

let dir: string

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'wzk-acceptance-'))
})

afterEach(() => {
  vi.useRealTimers()
  rmSync(dir, { recursive: true, force: true })
})

function setup(over: Partial<AcceptanceServiceOptions> = {}) {
  const changes: AcceptanceState[] = []
  const sent: Array<{ peerId: string; report: AcceptanceResultReport }> = []
  let peer: string | undefined = 'peer-mac-1'
  const sendMock = vi.fn(async (peerId: string, report: AcceptanceResultReport): Promise<AcceptanceReceipt> => {
    sent.push({ peerId, report })
    return { status: 'synced' }
  })
  const relay: AcceptanceRelay = {
    peerId: () => peer,
    send: sendMock
  }
  const service = createAcceptanceService({
    dir,
    version: '0.1.126',
    relay,
    secrets: () => ['myTopSecretToken123'],
    onChange: (state) => changes.push(structuredClone(state)),
    ...over
  })
  return {
    service,
    changes,
    sent,
    sendMock,
    setPeer: (next: string | undefined) => {
      peer = next
    }
  }
}

describe('清单缓存、损坏容错与 90 天清理', () => {
  it('老验收标记只认两种值，重开软件后还在，别的一律丢掉', () => {
    const t = setup()
    const base = SAMPLE_CATALOG.items[0]!
    t.service.updateCatalog({
      ...SAMPLE_CATALOG,
      items: [
        { ...base, rdId: 'RD-0001', stale: 'old' },
        { ...base, rdId: 'RD-0002', stale: 'unreleased' },
        { ...base, rdId: 'RD-0003', stale: 'yes' as 'old' },
        { ...base, rdId: 'RD-0004' }
      ]
    })
    const want = ['old', 'unreleased', undefined, undefined]
    expect(t.service.getState().items.map((i) => i.stale)).toEqual(want)
    expect(setup().service.getState().items.map((i) => i.stale)).toEqual(want)
  })

  it('升级软件后让后台重发一次清单：上一版不认识的标记能补回来，等重发时照常显示旧的', () => {
    const catalog = { ...SAMPLE_CATALOG, items: [{ ...SAMPLE_CATALOG.items[0]!, stale: 'old' as const }] }
    const { stale: _dropped, ...seenByOldVersion } = catalog.items[0]!
    setup({ version: '0.1.125' }).service.updateCatalog({ ...catalog, items: [seenByOldVersion] })

    const upgraded = setup().service
    expect(upgraded.catalogRev()).toBe('')
    expect(upgraded.getState().items.map((i) => i.stale)).toEqual([undefined])
    upgraded.updateCatalog(catalog)
    expect(upgraded.getState().items.map((i) => i.stale)).toEqual(['old'])
    expect(setup().service.catalogRev()).toBe(catalog.rev)
  })

  it('清单落盘重载，非法项过滤与 rdId 去重，相同 rev+syncedAt 不重复落盘或广播', () => {
    const t = setup()
    expect(t.service.catalogRev()).toBe('')
    expect(t.service.getState().items).toEqual([])

    t.service.updateCatalog({
      rev: 'rev-1',
      syncedAt: SAMPLE_CATALOG.syncedAt,
      items: [
        SAMPLE_CATALOG.items[0]!,
        // 重复 rdId 应被去重
        { ...SAMPLE_CATALOG.items[0]!, title: '重复项不应覆盖' },
        // 非法 rdId 应被忽略
        { ...SAMPLE_CATALOG.items[1]!, rdId: 'INVALID' },
        SAMPLE_CATALOG.items[1]!
      ]
    })

    expect(t.service.catalogRev()).toBe('rev-1')
    expect(t.service.getState().items.map((i) => i.rdId)).toEqual(['RD-0061', 'RD-0058'])
    expect(t.service.getState().items[0]?.title).toBe('内置测试验收与结果自动同步飞书')
    expect(t.changes).toHaveLength(1)

    // 相同 rev 和 syncedAt 不触发 onChange
    t.service.updateCatalog({ ...SAMPLE_CATALOG })
    expect(t.changes).toHaveLength(1)

    // syncedAt 变化触发更新
    t.service.updateCatalog({ ...SAMPLE_CATALOG, syncedAt: SAMPLE_CATALOG.syncedAt + 5000 })
    expect(t.changes).toHaveLength(2)

    // 外部修改 getState() 返回值不影响内部快照
    const snap = t.service.getState()
    snap.items[0]!.title = '被外部篡改'
    expect(t.service.getState().items[0]?.title).toBe('内置测试验收与结果自动同步飞书')

    // 重启后从磁盘重载
    const reloaded = setup()
    expect(reloaded.service.catalogRev()).toBe('rev-1')
    expect(reloaded.service.getState().syncedAt).toBe(SAMPLE_CATALOG.syncedAt + 5000)
    expect(reloaded.service.getState().items.map((i) => i.rdId)).toEqual(['RD-0061', 'RD-0058'])
  })

  it('缓存文件损坏时容错为空状态，不抛异常', () => {
    writeFileSync(join(dir, 'acceptance-catalog.json'), '{broken json', 'utf8')
    writeFileSync(join(dir, 'acceptance-results.json'), 'not-json!!!', 'utf8')
    const t = setup()
    expect(t.service.catalogRev()).toBe('')
    expect(t.service.getState().items).toEqual([])
    expect(t.service.getState().submissions).toEqual([])
  })

  it('启动时裁剪 90 天前的旧记录，但保留 90 天内记录和超过 90 天的 pending 待同步项', () => {
    const now = new Date(2026, 11, 21, 12, 0, 0).getTime()
    const seed: AcceptanceTestResult[] = [
      {
        submissionId: 'old-synced',
        rdId: 'RD-0010',
        outcome: 'passed',
        appVersion: '0.1.100',
        testedAt: now - ACCEPTANCE_RETENTION_MS - 10_000,
        note: '旧已同步',
        syncStatus: 'synced',
        syncedAt: now - ACCEPTANCE_RETENTION_MS - 5_000
      },
      {
        submissionId: 'old-failed',
        rdId: 'RD-0011',
        outcome: 'failed',
        appVersion: '0.1.100',
        testedAt: now - ACCEPTANCE_RETENTION_MS - 20_000,
        note: '旧失败',
        syncStatus: 'failed'
      },
      {
        submissionId: 'old-pending',
        rdId: 'RD-0012',
        outcome: 'retest',
        appVersion: '0.1.100',
        testedAt: now - ACCEPTANCE_RETENTION_MS - 30_000,
        note: '超期但仍待同步必须保留',
        syncStatus: 'pending'
      },
      {
        submissionId: 'recent-synced',
        rdId: 'RD-0061',
        outcome: 'passed',
        appVersion: '0.1.126',
        testedAt: now - 3600_000,
        note: '最近通过',
        syncStatus: 'synced',
        syncedAt: now - 3500_000
      }
    ]
    writeFileSync(join(dir, 'acceptance-results.json'), JSON.stringify(seed), 'utf8')

    const t = setup({ now: () => now })
    // 按 testedAt 倒序排列
    expect(t.service.getState().submissions.map((s) => s.submissionId)).toEqual(['recent-synced', 'old-pending'])

    // 磁盘文件已同步裁剪
    const onDisk = JSON.parse(readFileSync(join(dir, 'acceptance-results.json'), 'utf8')) as AcceptanceTestResult[]
    expect(onDisk.map((s) => s.submissionId).sort()).toEqual(['old-pending', 'recent-synced'])
  })
})

describe('校验规则与密钥脱敏', () => {
  it('failed 和 retest 缺备注拒绝，passed 允许空备注，非法字段不落盘不外发', async () => {
    const t = setup()
    for (const bad of [
      null,
      {},
      { rdId: 'RD-12', outcome: 'passed', note: '' },
      { rdId: 'RD-0061', outcome: 'unknown', note: 'x' },
      { rdId: 'RD-0061', outcome: 'failed', note: '   ' },
      { rdId: 'RD-0061', outcome: 'retest', note: '' },
      { rdId: 'RD-0061', outcome: 'passed', note: '超'.repeat(ACCEPTANCE_NOTE_MAX + 1) }
    ]) {
      const r = await t.service.submit(bad)
      expect(r.ok).toBe(false)
      expect(r.message).toBeTruthy()
    }
    expect(t.service.getState().submissions).toEqual([])
    expect(t.sendMock).not.toHaveBeenCalled()

    const passed = await t.service.submit({ rdId: ' RD-0061 ', outcome: 'passed', note: '  ' })
    expect(passed.ok).toBe(true)
    expect(passed.submission).toMatchObject({
      rdId: 'RD-0061',
      outcome: 'passed',
      note: '',
      syncStatus: 'synced'
    })
  })

  it('发送与落盘前用脱敏规则抹除已知密钥、API Key 与飞书 webhook', async () => {
    const t = setup()
    const rawNote = `失败原因：用了 myTopSecretToken123 和 sk-1234567890abcdef123456 以及 ${HOOK}`
    const res = await t.service.submit({ rdId: 'RD-0061', outcome: 'failed', note: rawNote })
    expect(res.ok).toBe(true)

    const disk = readFileSync(join(dir, 'acceptance-results.json'), 'utf8')
    const sentNote = t.sent[0]!.report.note
    const stateNote = t.service.getState().submissions[0]!.note
    for (const text of [disk, sentNote, stateNote]) {
      expect(text).not.toContain('myTopSecretToken123')
      expect(text).not.toContain('sk-1234567890abcdef123456')
      expect(text).not.toContain('aaaa1111')
      expect(text).toContain('***')
    }
  })
})

describe('测试失败联动 submitFeedback', () => {
  it('附带脱敏日志与截图时调用 submitFeedback 并绑定 feedbackId', async () => {
    const fbInputs: FeedbackInput[] = []
    const submitFeedback = vi.fn(async (input: FeedbackInput) => {
      fbInputs.push(input)
      return { ok: true, record: MOCK_FEEDBACK_RECORD }
    })
    const t = setup({ submitFeedback })
    const happenedAt = new Date(2026, 11, 21, 10, 10, 0).getTime()

    const res = await t.service.submit({
      rdId: 'RD-0061',
      outcome: 'failed',
      note: '点提交没反应，令牌 myTopSecretToken123',
      attachFeedback: {
        doing: '验收 RD-0061',
        happenedAt,
        imageIds: ['img-1'],
        sendGroupImages: true,
        previewId: 'pv-1',
        sections: ['basic', 'log']
      }
    })

    expect(res.ok).toBe(true)
    expect(res.feedbackRecord).toEqual(MOCK_FEEDBACK_RECORD)
    expect(res.submission?.feedbackId).toBe(MOCK_FEEDBACK_RECORD.id)
    expect(submitFeedback).toHaveBeenCalledTimes(1)
    expect(fbInputs[0]).toEqual({
      kind: 'bug',
      description: '[RD-0061 测试失败 · v0.1.126] 点提交没反应，令牌 ***',
      doing: '验收 RD-0061',
      happenedAt,
      imageIds: ['img-1'],
      sendGroupImages: true,
      previewId: 'pv-1',
      sections: ['basic', 'log']
    })
    expect(t.sent[0]?.report.feedbackId).toBe(MOCK_FEEDBACK_RECORD.id)
  })

  it('submitFeedback 失败时整笔拒绝，不残留测试记录也不外发', async () => {
    const submitFeedback = vi.fn(async () => ({
      ok: false,
      message: '采集时间或发生时间已变化，请重新核对后提交'
    }))
    const t = setup({ submitFeedback })

    const res = await t.service.submit({
      rdId: 'RD-0061',
      outcome: 'failed',
      note: '预览过期测试',
      attachFeedback: {
        imageIds: [],
        previewId: 'expired-pv',
        sections: ['log']
      }
    })

    expect(res).toEqual({
      ok: false,
      message: '采集时间或发生时间已变化，请重新核对后提交'
    })
    expect(t.service.getState().submissions).toEqual([])
    expect(t.sendMock).not.toHaveBeenCalled()
    expect(t.changes).toEqual([])
  })
})

describe('投递同步、回执更新与离线/周期/手动重试', () => {
  it('同步成功时一并更新回执中的 catalog 并落盘', async () => {
    const t = setup()
    t.sendMock.mockResolvedValueOnce({ status: 'synced', catalog: SAMPLE_CATALOG })
    const res = await t.service.submit({ rdId: 'RD-0061', outcome: 'passed', note: '验证通过' })

    expect(res.ok).toBe(true)
    expect(res.submission?.syncStatus).toBe('synced')
    expect(res.submission?.syncedAt).toBeTypeOf('number')
    expect(res.submission?.syncError).toBeUndefined()
    expect(t.service.catalogRev()).toBe('rev-1')
    expect(t.service.getState().items).toHaveLength(2)

    const persistedCatalog = JSON.parse(readFileSync(join(dir, 'acceptance-catalog.json'), 'utf8')) as AcceptanceCatalog
    expect(persistedCatalog.rev).toBe('rev-1')
  })

  it('waiting 与断网进入 pending，setPeerState 上线后立即自动补传成功', async () => {
    const t = setup()
    t.sendMock
      .mockResolvedValueOnce({ status: 'waiting', message: '飞书限流，稍后重试' })
      .mockRejectedValueOnce(new Error('ECONNREFUSED 192.168.1.9:18641'))
      .mockResolvedValue({ status: 'synced' })

    const r1 = await t.service.submit({ rdId: 'RD-0061', outcome: 'passed', note: '第一条' })
    const r2 = await t.service.submit({ rdId: 'RD-0058', outcome: 'retest', note: '第二条待复测' })

    expect(r1.submission).toMatchObject({ syncStatus: 'pending', syncError: '飞书限流，稍后重试' })
    expect(r2.submission).toMatchObject({
      syncStatus: 'pending',
      syncError: '暂未连上已配对的 Mac 管理后台，连上后自动同步'
    })
    // 底层网络错误地址不应泄露到 syncError
    expect(r2.submission?.syncError).not.toContain('192.168.1.9')

    // 模拟 Mac 管理后台上线 → 立即自动 flush
    t.service.setPeerState({ paired: true, online: true })
    await t.service.settled()

    const state = t.service.getState()
    expect(state.paired).toBe(true)
    expect(state.adminOnline).toBe(true)
    expect(state.submissions.every((s) => s.syncStatus === 'synced')).toBe(true)
    expect(t.sendMock).toHaveBeenCalledTimes(4)
  })

  it('failed 状态不自动空转重试，仅在手动 retry 后重发成功', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'setTimeout', 'clearTimeout', 'Date'] })
    const t = setup({ retryMs: 10_000 })
    t.sendMock.mockResolvedValueOnce({ status: 'failed', message: '飞书表未找到该 RD 编号' })

    const r = await t.service.submit({ rdId: 'RD-0061', outcome: 'failed', note: '找不到记录' })
    expect(r.submission).toMatchObject({ syncStatus: 'failed', syncError: '飞书表未找到该 RD 编号' })

    t.service.start()
    t.service.setPeerState({ paired: true, online: true })
    await vi.advanceTimersByTimeAsync(60_000)
    await t.service.settled()
    // 期间不应对 failed 记录自动重发
    expect(t.sendMock).toHaveBeenCalledTimes(1)

    t.sendMock.mockResolvedValueOnce({ status: 'synced' })
    const retried = await t.service.retry(r.submission!.submissionId)
    expect(retried).toEqual({ ok: true })
    expect(t.service.getState().submissions[0]?.syncStatus).toBe('synced')
    expect(t.sendMock).toHaveBeenCalledTimes(2)
    t.service.stop()
  })

  it('未配对时存为 localOnly 且手动 retry 提示未配对；配对上线或周期扫描后自动升级补传', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'setTimeout', 'clearTimeout', 'Date'] })
    const t = setup({ retryMs: 15_000 })
    t.setPeer(undefined)

    const r1 = await t.service.submit({ rdId: 'RD-0061', outcome: 'passed', note: '未配对先记录' })
    expect(r1.submission?.syncStatus).toBe('localOnly')
    expect(t.sendMock).not.toHaveBeenCalled()

    const retryOffline = await t.service.retry(r1.submission!.submissionId)
    expect(retryOffline).toEqual({
      ok: false,
      message: '尚未配对 Mac 管理后台，可先复制测试结果或配对后自动同步'
    })

    // 配对并上线：localOnly 自动升级并补传
    t.setPeer('peer-mac-new')
    t.service.setPeerState({ paired: true, online: true })
    await t.service.settled()
    expect(t.service.getState().submissions[0]?.syncStatus).toBe('synced')
    expect(t.sendMock).toHaveBeenCalledTimes(1)

    // 再测一次：未配对写入第二条，随后配对但不手动调用 setPeerState，由周期定时器自动升级补传
    t.setPeer(undefined)
    t.service.setPeerState({ paired: false, online: false })
    const r2 = await t.service.submit({ rdId: 'RD-0058', outcome: 'retest', note: '等定时扫描补传' })
    expect(r2.submission?.syncStatus).toBe('localOnly')

    t.service.start()
    t.setPeer('peer-mac-new')
    await vi.advanceTimersByTimeAsync(15_000)
    await t.service.settled()
    expect(t.service.getState().submissions.find((s) => s.submissionId === r2.submission!.submissionId)?.syncStatus).toBe('synced')
    t.service.stop()
  })

  it('同一条记录正在投递时不并发重发', async () => {
    let resolveSend!: (r: AcceptanceReceipt) => void
    const t = setup()
    t.sendMock.mockImplementationOnce(
      () =>
        new Promise<AcceptanceReceipt>((resolve) => {
          resolveSend = resolve
        })
    )

    const submitPromise = t.service.submit({ rdId: 'RD-0061', outcome: 'passed', note: '慢响应' })
    await vi.waitFor(() => expect(t.sendMock).toHaveBeenCalledTimes(1))
    const subId = t.service.getState().submissions[0]!.submissionId

    // 投递期间触发上线 flush 与手动 retry 都不应重复发送
    t.service.setPeerState({ paired: true, online: true })
    const retryWhileBusy = await t.service.retry(subId)
    expect(retryWhileBusy).toEqual({ ok: false, message: '正在同步中，请稍候' })
    expect(t.sendMock).toHaveBeenCalledTimes(1)

    resolveSend({ status: 'synced' })
    const result = await submitPromise
    await t.service.settled()
    expect(result.submission?.syncStatus).toBe('synced')
    expect(t.sendMock).toHaveBeenCalledTimes(1)
  })
})

describe('离线兜底纯文本 formatText', () => {
  it('生成含 RD 标题、结果标签、版本、时间、备注、关联反馈和同步状态的脱敏文本，不含密钥或路径', async () => {
    const fixedNow = new Date(2026, 11, 21, 14, 30, 5).getTime()
    const submitFeedback = vi.fn(async () => ({ ok: true, record: MOCK_FEEDBACK_RECORD }))
    const t = setup({ now: () => fixedNow, submitFeedback })
    t.setPeer(undefined)
    t.service.updateCatalog(SAMPLE_CATALOG)

    const res = await t.service.submit({
      rdId: 'RD-0061',
      outcome: 'failed',
      note: '按钮无响应，误粘密钥 myTopSecretToken123',
      attachFeedback: { imageIds: [], sections: [] }
    })
    const text = t.service.formatText(res.submission!.submissionId)

    expect(text).toContain('RD-0061')
    expect(text).toContain('内置测试验收与结果自动同步飞书')
    expect(text).toContain('测试失败')
    expect(text).toContain('v0.1.126')
    expect(text).toContain('2026-12-21 14:30:05')
    expect(text).toContain('按钮无响应，误粘密钥 ***')
    expect(text).toContain(MOCK_FEEDBACK_RECORD.id)
    expect(text).toContain('仅本机保存')
    expect(text).not.toContain('myTopSecretToken123')
    expect(text).not.toContain(dir)

    // 不存在的记录返回空字符串
    expect(t.service.formatText('non-existent')).toBe('')
  })
})
