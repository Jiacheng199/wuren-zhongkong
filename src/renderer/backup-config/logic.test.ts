import { describe, expect, it } from 'vitest'
import type { BackupSettingsStatus, BackupStatus } from '../../main/backup/types'
import { backupApi, changedFields, clockText, fieldsFrom, formatBytes, ipcErrorText, connectionSummary, panelStatus, pathExample, statusView } from './logic'

const NOW = new Date(2026, 11, 14, 20, 31, 30).getTime()
const status = (patch: Partial<BackupStatus> = {}): BackupStatus => ({ phase: 'idle', live: false, queuedBytes: 0, queuedChunks: 0, failures: 0, droppedBytes: 0, ...patch })
const settings = (patch: Partial<BackupSettingsStatus> = {}): BackupSettingsStatus => ({
  enabled: true,
  region: 'cn-test',
  endpoint: 'oss-cn-test.aliyuncs.com',
  bucket: 'test-bucket',
  prefix: 'wzk-backup',
  deviceName: 'DESKTOP-TEST',
  deviceNameCustom: false,
  hasAccessKeyId: true,
  hasAccessKeySecret: true,
  canStoreKey: true,
  configured: true,
  ...patch
})

describe('备份状态怎么显示', () => {
  it('没开', () => {
    expect(statusView(status({ phase: 'off' }), NOW)).toMatchObject({ tone: 'muted', label: '云备份：没开' })
  })

  it('正在备份：带最近一次成功的时间', () => {
    const v = statusView(status({ phase: 'backingUp', live: true, lastSuccessAt: NOW - 25_000, sessionPath: 'wzk-backup/2026-12-14/DESKTOP-TEST/20-30-05' }), NOW)
    expect(v.tone).toBe('ok')
    expect(v.label).toBe('云备份：正在备份 · 20:31:05')
    expect(v.detail).toContain('最近一次成功 20:31:05')
    expect(v.detail).toContain('wzk-backup/2026-12-14/DESKTOP-TEST/20-30-05')
  })

  it('断线补传中：带排队多少', () => {
    const v = statusView(status({ phase: 'catchingUp', live: true, queuedBytes: 1_300_000, queuedChunks: 14, failures: 2, lastError: '连不上阿里云 OSS，检查网络，以及地域有没有填对' }), NOW)
    expect(v.tone).toBe('warn')
    expect(v.label).toBe('云备份：断线补传中 · 排队 1.2 MB')
    expect(v.detail).toContain('本机排队 1.2 MB（14 批）')
    expect(v.detail).toContain('连不上阿里云 OSS')
  })

  it('失败：带原因，并说明直播不受影响', () => {
    const v = statusView(status({ phase: 'failed', live: true, failures: 5, queuedBytes: 2048, queuedChunks: 3, lastError: 'AccessKey Secret 不对（签名没通过）' }), NOW)
    expect(v.tone).toBe('error')
    expect(v.label).toBe('云备份：失败')
    expect(v.detail).toContain('AccessKey Secret 不对')
    expect(v.detail).toContain('直播不受影响')
  })

  it('开着但没开播、没填全、假页面、读不到', () => {
    expect(statusView(status({ phase: 'idle' }), NOW).label).toBe('云备份：已开，开播后开始')
    expect(statusView(status({ phase: 'notConfigured' }), NOW)).toMatchObject({ tone: 'warn', label: '云备份：没填全' })
    expect(statusView(status({ phase: 'unavailable' }), NOW).label).toBe('云备份：假页面不传')
    expect(statusView(null, NOW).tone).toBe('muted')
  })

  it('丢过内容要说出来', () => {
    expect(statusView(status({ phase: 'backingUp', live: true, lastSuccessAt: NOW, droppedBytes: 5 * 1024 * 1024 }), NOW).detail).toContain('已丢掉最旧的 5.0 MB')
  })

  it('时间：今天的只写时分秒，不是今天的带日期', () => {
    expect(clockText(NOW - 1000, NOW)).toBe('20:31:29')
    expect(clockText(new Date(2026, 11, 13, 9, 5, 0).getTime(), NOW)).toBe('12 月 13 日 09:05:00')
  })

  it('字节数', () => {
    expect(formatBytes(512)).toBe('512 字节')
    expect(formatBytes(2048)).toBe('2.0 KB')
    expect(formatBytes(300 * 1024)).toBe('300 KB')
    expect(formatBytes(3 * 1024 * 1024)).toBe('3.0 MB')
  })
})

describe('面板', () => {
  it('开关下面：没开', () => {
    expect(panelStatus(settings({ enabled: false, configured: false }), status({ phase: 'off' }), NOW)).toEqual({ tone: 'muted', state: '没开' })
    expect(panelStatus(settings({ enabled: false }), status({ phase: 'off', queuedBytes: 2048, queuedChunks: 1 }), NOW)).toMatchObject({ state: '没开，连接已经填好，可以打开', queue: '2.0 KB 还在这台电脑上，打开后会补传' })
  })

  it('开关下面：开着时写状态、上次成功、出错原因', () => {
    expect(panelStatus(settings(), status({ phase: 'backingUp', live: true, lastSuccessAt: NOW - 25_000 }), NOW)).toMatchObject({ tone: 'ok', state: '正在备份这场直播', last: '20:31:05' })
    expect(panelStatus(settings(), status(), NOW)).toMatchObject({ tone: 'ok', last: '还没成功传过' })
    const bad = panelStatus(settings(), status({ phase: 'failed', lastError: '备份位置是公开可读的', queuedBytes: 2048, queuedChunks: 1, droppedBytes: 5 * 1024 * 1024 }), NOW)
    expect(bad).toMatchObject({ tone: 'error', error: '备份位置是公开可读的' })
    // 位置公开可读时已经停了，不能说“会自动补传”
    expect(bad.queue).toContain('修好后会补传')
    expect(bad.queue).toContain('已丢掉最旧的 5.0 MB')
    expect(panelStatus(settings(), status({ phase: 'failed' }), NOW).error).toContain('测试上传')
    expect(panelStatus(settings(), status({ phase: 'notConfigured' }), NOW)).toMatchObject({ tone: 'warn', state: '没在备份' })
    expect(panelStatus(settings(), status({ phase: 'unavailable' }), NOW).state).toContain('假页面')
    expect(panelStatus(settings(), null, NOW).tone).toBe('muted')
  })

  it('连接设置：没填全写还差什么，填好写传到哪', () => {
    expect(connectionSummary(settings())).toBe('已填好：test-bucket（cn-test）')
    expect(connectionSummary(settings({ bucket: '', hasAccessKeySecret: false }))).toBe('还没填：桶名、AccessKey Secret')
  })

  it('只提交改过的项', () => {
    const s = settings()
    expect(fieldsFrom(s)).toEqual({ endpoint: 'cn-test', bucket: 'test-bucket', prefix: 'wzk-backup', deviceName: '' })
    expect(changedFields(fieldsFrom(s), s)).toBeNull()
    expect(changedFields({ ...fieldsFrom(s), bucket: ' other-bucket ', deviceName: '1 号机' }, s)).toEqual({ bucket: 'other-bucket', deviceName: '1 号机' })
    // 设备名自己填过的：清空 = 改回用电脑名
    const custom = settings({ deviceName: '1-号机', deviceNameCustom: true })
    expect(changedFields({ ...fieldsFrom(custom), deviceName: '' }, custom)).toEqual({ deviceName: '' })
  })

  it('备份放在哪', () => {
    expect(pathExample(settings())).toBe('wzk-backup/日期/DESKTOP-TEST/开播时间/')
  })

  it('取接口：没接上返回 undefined', () => {
    expect(backupApi({})).toBeUndefined()
    expect(backupApi({ wzkBackup: {} })).toBeUndefined()
    const api = { getSettings: async () => settings(), getStatus: async () => status() }
    expect(backupApi({ wzkBackup: api })).toBe(api)
  })

  it('主进程抛出来的话去掉前缀', () => {
    expect(ipcErrorText(new Error("Error invoking remote method 'backup:setSettings': Error: 桶名不对"))).toBe('桶名不对')
  })
})
