import { describe, expect, it } from 'vitest'
import type { BackupPhase, BackupStatus } from '../../main/backup/types'
import { alertFocus, alertSection, backupNotice, plainText, upcomingMode } from './notices'

const T = 1_765_000_000_000

describe('告警的“去设置”', () => {
  it('能在开播配置里处理的才有', () => {
    // 开播配置里没有麦克风的设置，怎么处理写在告警里
    expect(alertSection('micSilent')).toBeUndefined()
    expect(alertSection('asrError')).toBe('computer')
    expect(alertSection('backupFailed')).toBe('computer')
    expect(alertSection('mediaPlayFailed')).toBe('media')
    expect(alertSection('voiceJudgeDown')).toBe('ai')
    // 还要指到那一页里判断口令用的模型那一格
    expect(alertFocus('voiceJudgeDown')).toBe('intentModel')
    expect(alertFocus('asrError')).toBeUndefined()
    expect(alertSection('loginExpired')).toBeUndefined()
    expect(alertSection('offline')).toBeUndefined()
  })
})

describe('内部说法换成看得懂的', () => {
  it('续弹、回读、F2', () => {
    expect(plainText('续弹讲解卡 3 号 小白鞋')).toBe('再弹讲解卡 3 号 小白鞋')
    expect(plainText('持续讲解已停（F2 功能已关闭），这次续弹取消')).toBe('持续讲解已停（讲解功能已关闭），这次再弹取消')
    expect(plainText('点完回读页面，对不上')).toBe('点完核对页面，对不上')
  })

  it('商品名里的型号不动', () => {
    expect(plainText('讲解 3 号 F2 蓝牙耳机 三档位')).toBe('讲解 3 号 F2 蓝牙耳机 三档位')
  })
})

describe('即将执行占不占位置', () => {
  const item = { id: 'u', ruleId: 'r', dueAt: T, summary: 'x', skipped: false }
  const rule = (enabled: boolean) => ({ id: 'r', name: 'r', enabled, trigger: { type: 'atMinute' as const, minute: 1 }, action: { kind: 'prompterNotice' as const } })

  it('有动作列出来；脚本开着但没动作占一行；没有启用的脚本不显示', () => {
    expect(upcomingMode([item], undefined)).toBe('list')
    expect(upcomingMode([], [rule(false), rule(true)])).toBe('line')
    expect(upcomingMode([], [rule(false)])).toBe('hidden')
    expect(upcomingMode([], undefined)).toBe('hidden')
  })
})

describe('云端备份要不要展开说', () => {
  const status = (phase: BackupPhase): BackupStatus => ({ phase, live: true, queuedBytes: 4096, queuedChunks: 2, failures: 0, droppedBytes: 0, lastError: '没有权限' })

  it('正常、没开、没开播、假页面：只有小点', () => {
    for (const p of ['backingUp', 'off', 'idle', 'unavailable'] as const) expect(backupNotice(status(p), [], T), p).toBeNull()
    expect(backupNotice(null, [], T)).toBeNull()
    expect(backupNotice(undefined, [], T)).toBeNull()
  })

  it('没填全、补传中、失败：展开，失败写出原因', () => {
    expect(backupNotice(status('notConfigured'), [], T)?.tone).toBe('warn')
    expect(backupNotice(status('catchingUp'), [], T)?.tone).toBe('warn')
    expect(backupNotice(status('failed'), [], T)).toMatchObject({ tone: 'error', detail: expect.stringContaining('没有权限') })
  })

  it('已经有备份失败的告警：不重复说', () => {
    expect(backupNotice(status('failed'), [{ code: 'backupFailed' }], T)).toBeNull()
    expect(backupNotice(status('failed'), [{ code: 'offline' }], T)).not.toBeNull()
  })
})
