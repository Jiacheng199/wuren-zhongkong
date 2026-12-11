import { describe, expect, it, vi } from 'vitest'

// 记录有没有碰 Electron 窗口、会话和 WebSocket
const electron = vi.hoisted(() => ({
  BrowserWindow: vi.fn(),
  ipcMain: { on: vi.fn(), removeListener: vi.fn() },
  session: { fromPartition: vi.fn() },
  systemPreferences: { getMediaAccessStatus: vi.fn(), askForMediaAccess: vi.fn() }
}))
const wsCtor = vi.hoisted(() => vi.fn())
vi.mock('electron', () => electron)
vi.mock('ws', () => ({ default: wsCtor }))

import type { Engine } from '@shared/engine'
import { DEFAULT_LIMITS, DEFAULT_VOICE, type SessionConfig } from '@shared/types'
import { startVoiceForApp } from './app'

const config: SessionConfig = {
  products: [],
  voice: DEFAULT_VOICE,
  timeline: [],
  levels: { F1: 'hint', F2: 'hint', F3: 'hint' },
  limits: DEFAULT_LIMITS
}

const fakeEngine = () =>
  ({ raiseAlert: vi.fn(), clearAlert: vi.fn(), reportMic: vi.fn(), getState: vi.fn(), submit: vi.fn(), takeover: vi.fn() }) as unknown as Engine & {
    raiseAlert: ReturnType<typeof vi.fn>
  }

describe('startVoiceForApp', () => {
  it('没有密钥：告警 asrError、返回 null，不开麦克风、不建任何网络连接', () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch')
    const engine = fakeEngine()
    expect(startVoiceForApp({ engine, getConfig: () => config, env: {} })).toBeNull()
    expect(engine.raiseAlert).toHaveBeenCalledWith(expect.objectContaining({ code: 'asrError', feature: 'F2' }))
    expect(electron.BrowserWindow).not.toHaveBeenCalled()
    expect(electron.session.fromPartition).not.toHaveBeenCalled()
    expect(electron.ipcMain.on).not.toHaveBeenCalled()
    expect(electron.systemPreferences.getMediaAccessStatus).not.toHaveBeenCalled()
    expect(wsCtor).not.toHaveBeenCalled()
    expect(fetchSpy).not.toHaveBeenCalled()
    fetchSpy.mockRestore()
  })

  it('回放脚本读不了：告警 asrError、返回 null，不抛错', () => {
    const engine = fakeEngine()
    expect(startVoiceForApp({ engine, getConfig: () => config, env: { WZK_VOICE_REPLAY: '/不存在/的/脚本.txt' } })).toBeNull()
    expect(engine.raiseAlert).toHaveBeenCalledWith(expect.objectContaining({ code: 'asrError' }))
    expect(electron.BrowserWindow).not.toHaveBeenCalled()
  })
})
