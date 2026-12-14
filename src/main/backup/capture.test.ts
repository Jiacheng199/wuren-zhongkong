import { describe, expect, it, vi } from 'vitest'
import type { BackupErrorInput } from './backup'
import { captureConsoleError, describeError, isOwnPageUrl, readConsoleMessage, windowLabel } from './capture'
import { registerBackupIpc } from './ipc'
import { createBackupApi } from './preloadApi'
import { BACKUP_IPC, streamObjectName, type BackupSettingsStatus, type BackupStatus } from './types'

describe('收集报错', () => {
  it('console.error：照常打印，再记一条；还原后不再记', () => {
    const printed: unknown[][] = []
    const target = { error: (...args: unknown[]) => void printed.push(args) }
    const seen: BackupErrorInput[] = []
    const restore = captureConsoleError(target, (e) => seen.push(e))
    target.error('[main] 启动失败:', new Error('炸了'))
    expect(printed.length).toBe(1)
    expect(seen.length).toBe(1)
    expect(seen[0]).toMatchObject({ source: 'main', level: 'error' })
    expect(seen[0]!.message).toContain('[main] 启动失败: Error: 炸了')
    expect(seen[0]!.detail).toContain('Error: 炸了')
    restore()
    target.error('还原以后')
    expect(printed.length).toBe(2)
    expect(seen.length).toBe(1)
  })

  it('记录的时候又触发 console.error：不套娃；记录出错不影响打印', () => {
    const printed: unknown[][] = []
    const target = { error: (...args: unknown[]) => void printed.push(args) }
    let calls = 0
    captureConsoleError(target, () => {
      calls++
      target.error('记录过程里的报错')
      throw new Error('记不成')
    })
    expect(() => target.error('外面的报错')).not.toThrow()
    expect(calls).toBe(1)
    expect(printed.map((a) => a[0])).toEqual(['外面的报错', '记录过程里的报错'])
  })

  it('把各种错误说成一句话', () => {
    expect(describeError(new TypeError('x 不是函数'))).toMatchObject({ message: 'TypeError: x 不是函数' })
    expect(describeError('一句话')).toEqual({ message: '一句话' })
    expect(describeError({ code: 1 })).toEqual({ message: '{"code":1}' })
  })

  it('只认我们自己的界面，百应和抖店的页面不算', () => {
    expect(isOwnPageUrl('file:///C:/Program%20Files/app/out/renderer/console/index.html')).toBe(true)
    expect(isOwnPageUrl('http://localhost:5173/console/index.html')).toBe(true)
    expect(isOwnPageUrl('http://dev.test:5173/config/index.html', 'http://dev.test:5173')).toBe(true)
    expect(isOwnPageUrl('https://buyin.jinritemai.com/dashboard/live/control')).toBe(false)
    expect(isOwnPageUrl('')).toBe(false)
    expect(windowLabel('file:///C:/app/out/renderer/console/index.html')).toBe('console')
    expect(windowLabel('http://localhost:5173/media-config/index.html?x=1')).toBe('media-config')
  })

  it('console-message 事件新旧两种形状都认', () => {
    expect(readConsoleMessage([{ level: 'error', message: '新形状', lineNumber: 12, sourceId: 'App.tsx' }])).toEqual({ isError: true, message: '新形状', where: 'App.tsx:12' })
    expect(readConsoleMessage([{ level: 'warning', message: '只是警告' }])).toMatchObject({ isError: false })
    expect(readConsoleMessage([{}, 3, '旧形状', 7, 'main.js'])).toEqual({ isError: true, message: '旧形状', where: 'main.js:7' })
    expect(readConsoleMessage([{}, 1, '旧形状的普通日志', 7, 'main.js'])).toMatchObject({ isError: false })
  })
})

describe('通道', () => {
  const settingsStatus = (enabled: boolean): BackupSettingsStatus => ({ enabled, region: 'cn-test', endpoint: 'oss-cn-test.aliyuncs.com', bucket: 'b', prefix: 'wzk-backup', deviceName: 'd', deviceNameCustom: false, hasAccessKeyId: true, hasAccessKeySecret: true, canStoreKey: true, configured: true })
  const status: BackupStatus = { phase: 'idle', live: false, queuedBytes: 0, queuedChunks: 0, failures: 0, droppedBytes: 0 }

  const setup = () => {
    const handlers = new Map<string, (event: unknown, ...args: unknown[]) => unknown>()
    let enabled = false
    const set = vi.fn((input: { enabled?: boolean; bucket?: string }) => {
      if (input.bucket === 'Bad') throw new Error('桶名不对')
      if (input.enabled !== undefined) enabled = input.enabled
      return settingsStatus(enabled)
    })
    const backup = { settingsChanged: vi.fn(), testUpload: vi.fn(async () => ({ ok: true, message: '通了' })), getStatus: vi.fn(() => status) }
    const switched: boolean[] = []
    registerBackupIpc({
      ipcMain: { handle: (channel, listener) => void handlers.set(channel, listener) },
      settings: { getStatus: () => settingsStatus(enabled), set, getCredentials: () => undefined, getSecrets: () => [] },
      backup: backup as never,
      onSwitch: (e) => switched.push(e)
    })
    return { handlers, set, backup, switched }
  }

  it('保存设置：只收已知的项，马上通知备份；开关变了留一条记录', () => {
    const { handlers, set, backup, switched } = setup()
    const call = handlers.get(BACKUP_IPC.setSettings)!
    expect(call({}, { bucket: 'b', evil: 1, accessKeySecret: 5 })).toMatchObject({ enabled: false })
    expect(set).toHaveBeenLastCalledWith({ bucket: 'b' })
    expect(backup.settingsChanged).toHaveBeenCalledTimes(1)
    expect(switched).toEqual([])
    call({}, { enabled: true })
    call({}, { enabled: true })
    call({}, { enabled: false })
    expect(switched).toEqual([true, false])
  })

  it('不合法：抛出给运营看的话，不通知备份', () => {
    const { handlers, backup } = setup()
    expect(() => handlers.get(BACKUP_IPC.setSettings)!({}, { bucket: 'Bad' })).toThrow('桶名不对')
    expect(backup.settingsChanged).not.toHaveBeenCalled()
  })

  it('界面那一半：调的是同一组通道；订阅状态先回一次现在的', async () => {
    const invoked: string[] = []
    const listeners = new Map<string, (event: unknown, payload: unknown) => void>()
    const api = createBackupApi({
      invoke: async (channel) => {
        invoked.push(channel)
        return channel === BACKUP_IPC.getStatus ? status : undefined
      },
      on: (channel, listener) => void listeners.set(channel, listener),
      removeListener: (channel) => void listeners.delete(channel)
    })
    await api.getSettings()
    await api.setSettings({ bucket: 'b' })
    await api.testUpload()
    expect(invoked).toEqual([BACKUP_IPC.getSettings, BACKUP_IPC.setSettings, BACKUP_IPC.test])
    const seen: BackupStatus[] = []
    const off = api.onStatus((s) => seen.push(s))
    await Promise.resolve()
    await Promise.resolve()
    expect(seen).toEqual([status])
    listeners.get(BACKUP_IPC.statusChanged)!({}, { ...status, phase: 'backingUp' })
    expect(seen.at(-1)!.phase).toBe('backingUp')
    off()
    expect(listeners.size).toBe(0)
  })

  it('云端的文件名', () => {
    expect(streamObjectName('log', 1)).toBe('操作日志.jsonl')
    expect(streamObjectName('transcript', 3)).toBe('话术记录.第3段.csv')
  })
})
