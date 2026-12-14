import { afterEach, describe, expect, it, vi } from 'vitest'
import { fakeTimers } from '../testkit'
import { createObsConnection, type ObsStatus } from './connection'
import { FakeObs, flush } from './fakeObs'
import { OBS_SUBPROTOCOL, obsAuthentication } from './protocol'

function setup(obs: FakeObs, opts: { password?: string; enabled?: boolean; url?: string } = {}) {
  const timers = fakeTimers()
  const states: ObsStatus[] = []
  const settings = { enabled: opts.enabled ?? true, url: opts.url ?? 'ws://127.0.0.1:4455' }
  let password = opts.password
  const conn = createObsConnection({
    getSettings: () => settings,
    getPassword: () => password,
    socketFactory: obs.factory,
    timers,
    onStatus: (s) => states.push(s)
  })
  return { conn, timers, states, settings, setPassword: (p?: string) => (password = p) }
}

afterEach(() => vi.restoreAllMocks())

describe('连 OBS（obs-websocket 5.x）', () => {
  it('OBS 没设密码：Identify 不带鉴权，连上后读到版本；子协议是 obswebsocket.json', async () => {
    const obs = new FakeObs()
    const t = setup(obs)
    t.conn.start()
    await flush()
    expect(t.conn.status()).toMatchObject({ state: 'connected', obsVersion: '31.0.0', wsVersion: '5.5.0' })
    expect(obs.sockets[0]!.protocols).toEqual([OBS_SUBPROTOCOL])
    const identify = JSON.parse(obs.sockets[0]!.raw[0]!)
    expect(identify).toMatchObject({ op: 1, d: { rpcVersion: 1, eventSubscriptions: (1 << 0) | (1 << 2) | (1 << 8) } })
    expect(identify.d).not.toHaveProperty('authentication')
  })
  it('OBS 设了密码、软件里填对了：按文档算鉴权字符串，连上', async () => {
    const obs = new FakeObs('s3cret-测试')
    const t = setup(obs, { password: 's3cret-测试' })
    t.conn.start()
    await flush()
    expect(t.conn.status().state).toBe('connected')
  })
  it('密码不对（OBS 以 4009 关连接）：说“密码不对”，不重连', async () => {
    const obs = new FakeObs('right')
    const t = setup(obs, { password: 'wrong' })
    t.conn.start()
    await flush()
    expect(t.conn.status()).toMatchObject({ state: 'authFailed', message: 'OBS 的 WebSocket 密码不对' })
    t.timers.advance(60_000)
    await flush()
    expect(obs.sockets).toHaveLength(1)
  })
  it('OBS 要密码但软件里没填：说清楚，不重连', async () => {
    const obs = new FakeObs('right')
    const t = setup(obs)
    t.conn.start()
    await flush()
    expect(t.conn.status()).toMatchObject({ state: 'authFailed', message: 'OBS 设了 WebSocket 密码，软件里还没填' })
    t.timers.advance(60_000)
    await flush()
    expect(obs.sockets).toHaveLength(1)
  })
  it('OBS 没开：按 1、2、4 秒退避重连；OBS 开了就连上', async () => {
    const obs = new FakeObs()
    obs.down = true
    const t = setup(obs)
    t.conn.start()
    await flush()
    expect(t.conn.status().state).toBe('reconnecting')
    expect(t.conn.status().message).toMatch(/连不上 OBS.*1 秒后重连/)
    t.timers.advance(1000)
    await flush()
    expect(obs.sockets).toHaveLength(2)
    expect(t.conn.status().message).toMatch(/2 秒后重连/)
    t.timers.advance(1999)
    await flush()
    expect(obs.sockets).toHaveLength(2)
    obs.down = false
    t.timers.advance(1)
    await flush()
    expect(t.conn.status().state).toBe('connected')
  })
  it('连上后断线：自动重连；断线时挂着的请求被拒绝', async () => {
    const obs = new FakeObs()
    const t = setup(obs)
    t.conn.start()
    await flush()
    obs.hold = true
    const pending = t.conn.request('GetSceneList')
    await flush()
    obs.sockets[0]!.drop(1006)
    await expect(pending).rejects.toThrow('断了')
    expect(t.conn.status()).toMatchObject({ state: 'reconnecting', message: expect.stringMatching(/和 OBS 的连接断了/) })
    obs.hold = false
    t.timers.advance(1000)
    await flush()
    expect(t.conn.status().state).toBe('connected')
  })
  it('设置里没打开：不连', async () => {
    const obs = new FakeObs()
    const t = setup(obs, { enabled: false })
    t.conn.start()
    await flush()
    expect(t.conn.status().state).toBe('off')
    expect(obs.sockets).toHaveLength(0)
  })
  it('地址不对：不连，说清楚', async () => {
    const obs = new FakeObs()
    const t = setup(obs, { url: 'http://127.0.0.1:4455' })
    t.conn.start()
    await flush()
    expect(t.conn.status()).toMatchObject({ state: 'authFailed', message: expect.stringMatching(/ws:\/\//) })
  })
  it('没连上时请求直接拒绝；OBS 不回应时超时', async () => {
    const obs = new FakeObs()
    const t = setup(obs)
    await expect(t.conn.request('GetSceneList')).rejects.toThrow('OBS 没连上')
    t.conn.start()
    await flush()
    obs.hold = true
    const p = t.conn.request('GetSceneList')
    t.timers.advance(5000)
    await expect(p).rejects.toThrow('5 秒没回应')
  })
  it('请求失败带上 OBS 的状态码（场景不存在是 600）', async () => {
    const obs = new FakeObs()
    const t = setup(obs)
    t.conn.start()
    await flush()
    await expect(t.conn.request('SetCurrentProgramScene', { sceneName: '没有这个' })).rejects.toMatchObject({ code: 600 })
  })
  it('改了密码 restart：断开重连，用新密码', async () => {
    const obs = new FakeObs('new')
    const t = setup(obs, { password: 'old' })
    t.conn.start()
    await flush()
    expect(t.conn.status().state).toBe('authFailed')
    t.setPassword('new')
    t.conn.restart()
    await flush()
    expect(t.conn.status().state).toBe('connected')
  })
  it('密码不进状态、不进日志、不明文发出去', async () => {
    const logs: string[] = []
    for (const k of ['log', 'warn', 'error', 'info', 'debug'] as const) vi.spyOn(console, k).mockImplementation((...a: unknown[]) => void logs.push(a.map(String).join(' ')))
    const pw = 'pa55-不能泄露'
    const obs = new FakeObs(pw)
    const t = setup(obs, { password: pw })
    t.conn.start()
    await flush()
    obs.sockets[0]!.drop(1006)
    await flush()
    t.timers.advance(1000)
    await flush()
    const wrong = new FakeObs('other')
    const t2 = setup(wrong, { password: pw })
    t2.conn.start()
    await flush()
    const everything = JSON.stringify([t.states, t2.states, logs, obs.sockets.map((s) => s.raw), wrong.sockets.map((s) => s.raw)])
    expect(everything).not.toContain(pw)
    expect(obs.sockets[0]!.raw[0]).toContain(obsAuthentication(pw, obs.salt, obs.challenge))
  })
})
