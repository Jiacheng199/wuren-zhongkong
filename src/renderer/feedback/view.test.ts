import { describe, expect, it } from 'vitest'
import type { FeedbackDelivery, FeedbackRecord } from '@shared/feedback'
import { destinationText, happenedAtOf, statusText, toInputTime } from './view'

const record = (feishu: FeedbackDelivery, oss: FeedbackDelivery, sending = false): FeedbackRecord => ({ id: 'x', kind: 'bug', createdAt: 0, description: '', imageCount: 0, attached: [], delivery: { feishu, oss }, ...(sending ? { sending } : {}) })

describe('反馈窗口的文字', () => {
  it('文字送达但截图未齐时提示补图，全部送达后不提供重发', () => {
    const r = { ...record({ status: 'sent' }, { status: 'none' }), imageCount: 2 }
    expect(statusText({ ...r, groupImages: { status: 'waiting', sent: 1, message: '离线' } }))
      .toMatchObject({ tone: 'warn', title: '文字已送到飞书群，截图已送达 1/2 张', lines: ['离线。过会儿自动再试'], canRetry: true })
    expect(statusText({ ...r, groupImages: { status: 'sent', sent: 2 } }))
      .toMatchObject({ tone: 'ok', lines: ['截图已送到飞书群，共 2 张'], canRetry: false })
  })

  it('送到没有，说得清楚', () => {
    expect(statusText(record({ status: 'sent' }, { status: 'sent' }))).toMatchObject({ tone: 'ok', title: '已送到飞书群、阿里云', canRetry: false })
    expect(statusText(record({ status: 'sent' }, { status: 'none' }))).toMatchObject({ tone: 'ok', title: '已送到飞书群' })
    const half = statusText(record({ status: 'sent' }, { status: 'waiting', message: '断网' }))
    expect(half).toMatchObject({ title: '已送到飞书群，阿里云还没送到', canRetry: true, lines: ['阿里云：断网。过会儿自动再试'] })
    expect(statusText(record({ status: 'waiting', message: '断网' }, { status: 'none' })).title).toContain('等着重试')
    expect(statusText(record({ status: 'failed', message: '地址无效' }, { status: 'none' }))).toMatchObject({ tone: 'error', title: '没送到，只存在这台电脑上' })
    expect(statusText(record({ status: 'none' }, { status: 'none' })).title).toContain('还没配置')
    expect(statusText(record({ status: 'waiting' }, { status: 'waiting' }, true)).title).toContain('正在发送')
  })

  it('提交前写明送到哪里', () => {
    expect(destinationText({ canStoreKey: true, hasWebhook: false, ossReady: false })).toMatchObject({ tone: 'warn', text: expect.stringContaining('只存在这台电脑上') })
    expect(destinationText({ canStoreKey: true, hasWebhook: true, ossReady: false }).text).toContain('没配阿里云')
  })

  it('大概什么时候', () => {
    const now = new Date(2026, 11, 16, 21, 0).getTime()
    expect(happenedAtOf('now', '', now)).toBeUndefined()
    expect(happenedAtOf('30', '', now)).toBe(now - 30 * 60_000)
    expect(happenedAtOf('custom', toInputTime(now), 0)).toBe(now)
    expect(happenedAtOf('custom', '', now)).toBeUndefined()
  })
})
