import { describe, expect, it, vi } from 'vitest'

// 记录有没有碰 Electron 窗口、会话和 WebSocket
const electron = vi.hoisted(() => ({
  app: { isPackaged: false },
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
import { filterEnv, isTrustedAsrUrl } from './devEnv'
import { micPageSource } from './electronMic'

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

  it('安装版不认回放脚本：当作没配，走正常路线（这里没密钥，所以告警没配密钥）', () => {
    const engine = fakeEngine()
    const log = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    expect(startVoiceForApp({ engine, getConfig: () => config, env: { WZK_VOICE_REPLAY: '/某个/脚本.txt' }, isPackaged: true })).toBeNull()
    expect(engine.raiseAlert).toHaveBeenCalledTimes(1)
    expect(engine.raiseAlert.mock.calls[0]?.[0].message).toContain('DASHSCOPE_API_KEY')
    expect(log.mock.calls[0]?.[0]).toContain('WZK_VOICE_REPLAY')
    log.mockRestore()
  })
})

describe('安装版忽略开发用的环境变量', () => {
  it('采集页：开发版认 ELECTRON_RENDERER_URL，安装版一律用本地文件', () => {
    const env = { ELECTRON_RENDERER_URL: 'http://evil.example' }
    expect(micPageSource(false, env)).toEqual({ url: 'http://evil.example/voice/index.html' })
    expect(micPageSource(true, env)).toHaveProperty('file')
    expect(micPageSource(false, {})).toHaveProperty('file')
  })

  it('开发版原样返回', () => {
    const env = { WZK_VOICE_REPLAY: 'a.txt', ELECTRON_RENDERER_URL: 'http://localhost:5173', WZK_ASR_URL: 'ws://localhost:9000' }
    expect(filterEnv(env, false)).toEqual({ env, ignored: [] })
  })

  it('安装版去掉回放、开发服务器地址和不可信的识别地址，其他照留', () => {
    const { env, ignored } = filterEnv(
      { WZK_VOICE_REPLAY: 'a.txt', ELECTRON_RENDERER_URL: 'http://x', WZK_ASR_URL: 'wss://evil.example/ws', DASHSCOPE_API_KEY: 'k', WZK_MIC_LABEL: '麦克风' },
      true
    )
    expect(env).toEqual({ DASHSCOPE_API_KEY: 'k', WZK_MIC_LABEL: '麦克风' })
    expect(ignored.sort()).toEqual(['ELECTRON_RENDERER_URL', 'WZK_ASR_URL', 'WZK_VOICE_REPLAY'])
  })

  it('识别地址只认 wss://*.aliyuncs.com', () => {
    expect(isTrustedAsrUrl('wss://dashscope.aliyuncs.com/api-ws/v1/inference')).toBe(true)
    expect(isTrustedAsrUrl('wss://ws-abc.cn-beijing.maas.aliyuncs.com/api-ws/v1/inference')).toBe(true)
    expect(isTrustedAsrUrl('ws://dashscope.aliyuncs.com/x')).toBe(false)
    expect(isTrustedAsrUrl('wss://aliyuncs.com.evil.example/x')).toBe(false)
    expect(isTrustedAsrUrl('wss://evilaliyuncs.com/x')).toBe(false)
    expect(isTrustedAsrUrl('不是网址')).toBe(false)
    expect(filterEnv({ WZK_ASR_URL: 'wss://dashscope.aliyuncs.com/x' }, true).env.WZK_ASR_URL).toBe('wss://dashscope.aliyuncs.com/x')
  })
})
